import type * as SQLite from 'expo-sqlite';
import { getDatabase, withDbTransaction } from '@/database/sqlite';
import { enqueueOutbox } from '@/database/repositories/syncRepo';
import { roundMoney } from '@/features/finance/money';
import type { AppNotification, NotificationType } from '@/types/database';
import { toDateInputString } from '@/utils/date';
import { generateId, nowIso } from '@/utils/id';

interface RawNotifRow extends Omit<AppNotification, 'is_read'> {
  is_read: number;
}

const inFlightAlertScans = new Map<string, Promise<AppNotification[]>>();

function mapNotificationRow(row: RawNotifRow): AppNotification {
  return {
    ...row,
    event_key: row.event_key ?? null,
    read_at: row.read_at ?? null,
    is_read: Boolean(row.is_read),
  };
}

function toNotificationOutboxPayload(row: {
  id: string;
  business_id: string;
  type: NotificationType;
  title: string;
  body: string;
  entity_type: string | null;
  entity_id: string | null;
  event_key?: string | null;
  is_read: boolean | number;
  read_at?: string | null;
  scheduled_for: string | null;
  created_at: string;
  updated_at: string;
}): Record<string, unknown> {
  return {
    id: row.id,
    business_id: row.business_id,
    type: row.type,
    title: row.title,
    body: row.body,
    entity_type: row.entity_type ?? null,
    entity_id: row.entity_id ?? null,
    event_key: row.event_key ?? null,
    is_read: Boolean(row.is_read),
    read_at: row.read_at ?? null,
    scheduled_for: row.scheduled_for ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function buildCustomerDueEventKey(
  customerId: string,
  periodDate: string,
  outstandingBalance: number,
): string {
  const normalizedAmount = roundMoney(Math.max(0, outstandingBalance)).toFixed(2);
  return `customer_due:${customerId}:${periodDate}:${normalizedAmount}`;
}

export function buildStockAlertEventKey(
  type: 'low_stock' | 'out_of_stock',
  productId: string,
  periodDate: string = toDateInputString(),
): string {
  return `${type}:${productId}:${periodDate}`;
}

export function buildExpiryAlertEventKey(
  productId: string,
  expired: boolean,
  expiryDate: string,
  periodDate: string = toDateInputString(),
): string {
  return `expiry:${productId}:${expired ? 'expired' : 'soon'}:${expiryDate}:${periodDate}`;
}

export async function listNotifications(businessId: string): Promise<AppNotification[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<RawNotifRow>(
    'SELECT * FROM notifications WHERE business_id = ? ORDER BY created_at DESC LIMIT 100',
    businessId,
  );
  return rows.map(mapNotificationRow);
}

export async function getUnreadNotificationCount(businessId: string): Promise<number> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ cnt: number }>(
    'SELECT COUNT(*) as cnt FROM notifications WHERE business_id = ? AND is_read = 0',
    businessId,
  );
  return row?.cnt ?? 0;
}

export async function markNotificationRead(
  id: string,
  businessId?: string,
): Promise<boolean> {
  const now = nowIso();
  return withDbTransaction(async (txn) => {
    const existing = businessId
      ? await txn.getFirstAsync<RawNotifRow>(
          'SELECT * FROM notifications WHERE id = ? AND business_id = ?',
          id,
          businessId,
        )
      : await txn.getFirstAsync<RawNotifRow>(
          'SELECT * FROM notifications WHERE id = ?',
          id,
        );

    if (!existing || existing.is_read === 1) {
      return false;
    }

    await txn.runAsync(
      `UPDATE notifications
       SET is_read = 1, read_at = COALESCE(read_at, ?), updated_at = ?, sync_status = 'pending'
       WHERE id = ?`,
      now,
      now,
      existing.id,
    );

    const readAt = existing.read_at ?? now;
    await enqueueOutbox(txn, {
      businessId: existing.business_id,
      tableName: 'notifications',
      recordId: existing.id,
      operation: 'upsert',
      idempotencyKey: `notif_read:${existing.id}:${now}`,
      payload: toNotificationOutboxPayload({
        ...existing,
        is_read: true,
        read_at: readAt,
        updated_at: now,
      }),
    });

    return true;
  });
}

export async function markAllNotificationsRead(businessId: string): Promise<number> {
  const now = nowIso();
  return withDbTransaction(async (txn) => {
    const unreadRows = await txn.getAllAsync<RawNotifRow>(
      'SELECT * FROM notifications WHERE business_id = ? AND is_read = 0',
      businessId,
    );
    if (unreadRows.length === 0) {
      return 0;
    }

    await txn.runAsync(
      `UPDATE notifications
       SET is_read = 1, read_at = COALESCE(read_at, ?), updated_at = ?, sync_status = 'pending'
       WHERE business_id = ? AND is_read = 0`,
      now,
      now,
      businessId,
    );

    for (const row of unreadRows) {
      const readAt = row.read_at ?? now;
      await enqueueOutbox(txn, {
        businessId: row.business_id,
        tableName: 'notifications',
        recordId: row.id,
        operation: 'upsert',
        idempotencyKey: `notif_read:${row.id}:${now}`,
        payload: toNotificationOutboxPayload({
          ...row,
          is_read: true,
          read_at: readAt,
          updated_at: now,
        }),
      });
    }

    return unreadRows.length;
  });
}

export interface CreateLocalNotificationInput {
  businessId: string;
  type: NotificationType;
  title: string;
  body: string;
  entityType?: string | null;
  entityId?: string | null;
  eventKey?: string | null;
  periodDate?: string;
}

export async function createNotificationWithConn(
  txn: SQLite.SQLiteDatabase,
  params: CreateLocalNotificationInput,
): Promise<{ notification: AppNotification; created: boolean }> {
  const eventKey = params.eventKey?.trim() || null;

  if (eventKey) {
    const byKey = await txn.getFirstAsync<RawNotifRow>(
      'SELECT * FROM notifications WHERE business_id = ? AND event_key = ? LIMIT 1',
      params.businessId,
      eventKey,
    );
    if (byKey) {
      return { notification: mapNotificationRow(byKey), created: false };
    }

    // Match legacy pre-migration rows on the same local calendar period without event_key
    // so read or unread notifications from earlier versions are never duplicated across UTC midnight offsets.
    if (params.entityId && params.periodDate) {
      const legacyCandidates = await txn.getAllAsync<RawNotifRow>(
        `SELECT * FROM notifications
         WHERE business_id = ? AND event_key IS NULL AND type = ?
           AND COALESCE(entity_id, '') = ?
         ORDER BY created_at DESC`,
        params.businessId,
        params.type,
        params.entityId,
      );
      const legacy = legacyCandidates.find((row) => {
        if (row.created_at.slice(0, 10) === params.periodDate) return true;
        const parsed = new Date(row.created_at);
        return !Number.isNaN(parsed.getTime()) && toDateInputString(parsed) === params.periodDate;
      });
      if (legacy) {
        await txn.runAsync(
          'UPDATE notifications SET event_key = ? WHERE id = ? AND event_key IS NULL',
          eventKey,
          legacy.id,
        );
        return {
          notification: mapNotificationRow({ ...legacy, event_key: eventKey }),
          created: false,
        };
      }
    }
  }

  const now = nowIso();
  const notif: AppNotification = {
    id: generateId(),
    business_id: params.businessId,
    type: params.type,
    title: params.title,
    body: params.body,
    entity_type: params.entityType ?? null,
    entity_id: params.entityId ?? null,
    event_key: eventKey,
    is_read: false,
    read_at: null,
    scheduled_for: null,
    created_at: now,
    updated_at: now,
    sync_status: 'pending',
  };

  const res = await txn.runAsync(
    `INSERT OR IGNORE INTO notifications (
      id, business_id, type, title, body, entity_type, entity_id, event_key, is_read, read_at, scheduled_for, created_at, updated_at, sync_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, ?, 'pending')`,
    notif.id,
    notif.business_id,
    notif.type,
    notif.title,
    notif.body,
    notif.entity_type,
    notif.entity_id,
    notif.event_key ?? null,
    now,
    now,
  );

  if (res.changes === 0 && eventKey) {
    const existing = await txn.getFirstAsync<RawNotifRow>(
      'SELECT * FROM notifications WHERE business_id = ? AND event_key = ? LIMIT 1',
      params.businessId,
      eventKey,
    );
    if (existing) {
      return { notification: mapNotificationRow(existing), created: false };
    }
  }

  await enqueueOutbox(txn, {
    businessId: notif.business_id,
    tableName: 'notifications',
    recordId: notif.id,
    operation: 'upsert',
    idempotencyKey: eventKey ? `notif:${notif.business_id}:${eventKey}` : `notif:${notif.id}`,
    payload: toNotificationOutboxPayload(notif),
  });

  return { notification: notif, created: true };
}

export async function createLocalNotification(
  params: CreateLocalNotificationInput,
): Promise<AppNotification> {
  return withDbTransaction(async (txn) => {
    const res = await createNotificationWithConn(txn, params);
    return res.notification;
  });
}

async function runScanBusinessAlerts(
  businessId: string,
  nowDate: Date,
): Promise<AppNotification[]> {
  const periodDate = toDateInputString(nowDate);
  const expiryCutoff = toDateInputString(
    new Date(nowDate.getTime() + 15 * 24 * 60 * 60 * 1000),
  );

  return withDbTransaction(async (txn) => {
    const created: AppNotification[] = [];

    const lowStockProducts = await txn.getAllAsync<{
      id: string;
      name: string;
      current_stock: number;
      min_stock_level: number;
      unit: string;
    }>(
      `SELECT id, name, current_stock, min_stock_level, unit
       FROM products
       WHERE business_id = ? AND deleted_at IS NULL AND current_stock <= min_stock_level`,
      businessId,
    );

    for (const prod of lowStockProducts) {
      const type: 'low_stock' | 'out_of_stock' =
        prod.current_stock <= 0 ? 'out_of_stock' : 'low_stock';
      const eventKey = buildStockAlertEventKey(type, prod.id, periodDate);
      const res = await createNotificationWithConn(txn, {
        businessId,
        type,
        title: prod.current_stock <= 0 ? `Out of Stock: ${prod.name}` : `Low Stock: ${prod.name}`,
        body:
          prod.current_stock <= 0
            ? `${prod.name} has 0 ${prod.unit} remaining.`
            : `${prod.name} has ${prod.current_stock} ${prod.unit} left (min ${prod.min_stock_level}).`,
        entityType: 'product',
        entityId: prod.id,
        eventKey,
        periodDate,
      });
      if (res.created) {
        created.push(res.notification);
      }
    }

    const overdueCustomers = await txn.getAllAsync<{
      id: string;
      name: string;
      current_balance: number;
    }>(
      `SELECT id, name, current_balance FROM customers
       WHERE business_id = ? AND deleted_at IS NULL AND current_balance > 0
       ORDER BY current_balance DESC LIMIT 5`,
      businessId,
    );

    for (const cust of overdueCustomers) {
      const eventKey = buildCustomerDueEventKey(cust.id, periodDate, cust.current_balance);
      const res = await createNotificationWithConn(txn, {
        businessId,
        type: 'customer_due',
        title: `Payment Reminder: ${cust.name}`,
        body: `${cust.name} has pending udhaar of ${roundMoney(cust.current_balance).toFixed(2)}.`,
        entityType: 'customer',
        entityId: cust.id,
        eventKey,
        periodDate,
      });
      if (res.created) {
        created.push(res.notification);
      }
    }

    const expiringProducts = await txn.getAllAsync<{
      id: string;
      name: string;
      expiry_date: string;
      current_stock: number;
      unit: string;
    }>(
      `SELECT id, name, expiry_date, current_stock, unit
       FROM products
       WHERE business_id = ? AND deleted_at IS NULL
         AND expiry_date IS NOT NULL AND expiry_date != ''
         AND expiry_date <= ? AND current_stock > 0`,
      businessId,
      expiryCutoff,
    );

    for (const prod of expiringProducts) {
      const expired = prod.expiry_date <= periodDate;
      const eventKey = buildExpiryAlertEventKey(prod.id, expired, prod.expiry_date, periodDate);
      const res = await createNotificationWithConn(txn, {
        businessId,
        type: 'expiry',
        title: expired ? `Expired Stock: ${prod.name}` : `Expiring Soon: ${prod.name}`,
        body: expired
          ? `${prod.name} (${prod.current_stock} ${prod.unit}) expired on ${prod.expiry_date}.`
          : `${prod.name} (${prod.current_stock} ${prod.unit}) expires on ${prod.expiry_date}.`,
        entityType: 'product',
        entityId: prod.id,
        eventKey,
        periodDate,
      });
      if (res.created) {
        created.push(res.notification);
      }
    }

    return created;
  });
}

/**
 * Generates business alerts idempotently using deterministic per-period event keys.
 * Concurrent calls for the same business coalesce onto a single scan to avoid race duplicates.
 */
export async function scanBusinessAlerts(
  businessId: string,
  options?: { now?: Date },
): Promise<AppNotification[]> {
  if (options?.now) {
    return runScanBusinessAlerts(businessId, options.now);
  }

  const existing = inFlightAlertScans.get(businessId);
  if (existing) {
    return existing;
  }

  const promise = runScanBusinessAlerts(businessId, new Date()).finally(() => {
    inFlightAlertScans.delete(businessId);
  });
  inFlightAlertScans.set(businessId, promise);
  return promise;
}
