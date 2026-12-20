import type * as SQLite from 'expo-sqlite';
import { getDatabase, withDbTransaction } from '@/database/sqlite';
import type { SyncOutboxItem } from '@/types/database';
import { generateId, nowIso } from '@/utils/id';

export async function enqueueOutbox(
  db: SQLite.SQLiteDatabase,
  params: {
    businessId: string;
    tableName: string;
    recordId: string;
    operation: 'upsert' | 'delete';
    payload: Record<string, unknown>;
    idempotencyKey?: string;
  },
): Promise<void> {
  const now = nowIso();
  const idempotencyKey =
    params.idempotencyKey ?? `${params.tableName}:${params.recordId}:${params.operation}:${now}:${generateId()}`;

  await db.runAsync(
    `INSERT OR REPLACE INTO sync_outbox (
      id, business_id, table_name, record_id, operation, payload, idempotency_key,
      attempts, last_error, next_retry_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, ?)`,
    generateId(),
    params.businessId,
    params.tableName,
    params.recordId,
    params.operation,
    JSON.stringify(params.payload),
    idempotencyKey,
    now,
    now,
  );
}

export async function getPendingOutboxCount(businessId?: string): Promise<number> {
  const db = await getDatabase();
  const row = businessId
    ? await db.getFirstAsync<{ cnt: number }>(
        'SELECT COUNT(*) as cnt FROM sync_outbox WHERE business_id = ?',
        businessId,
      )
    : await db.getFirstAsync<{ cnt: number }>('SELECT COUNT(*) as cnt FROM sync_outbox');
  return row?.cnt ?? 0;
}

export async function getFailedOutboxCount(businessId?: string): Promise<number> {
  const db = await getDatabase();
  const row = businessId
    ? await db.getFirstAsync<{ cnt: number }>(
        'SELECT COUNT(*) as cnt FROM sync_outbox WHERE business_id = ? AND attempts > 0 AND last_error IS NOT NULL',
        businessId,
      )
    : await db.getFirstAsync<{ cnt: number }>(
        'SELECT COUNT(*) as cnt FROM sync_outbox WHERE attempts > 0 AND last_error IS NOT NULL',
      );
  return row?.cnt ?? 0;
}

export async function getDueOutboxItems(businessId: string, limit = 50): Promise<SyncOutboxItem[]> {
  const db = await getDatabase();
  const now = nowIso();
  return db.getAllAsync<SyncOutboxItem>(
    `SELECT * FROM sync_outbox
     WHERE business_id = ?
       AND (next_retry_at IS NULL OR next_retry_at <= ?)
     ORDER BY created_at ASC
     LIMIT ?`,
    businessId,
    now,
    limit,
  );
}

export async function markOutboxItemSynced(
  item: SyncOutboxItem,
): Promise<void> {
  const allowedTables = new Set([
    'businesses',
    'business_settings',
    'staff_members',
    'staff_activity_logs',
    'product_categories',
    'products',
    'inventory_movements',
    'customers',
    'suppliers',
    'quotations',
    'quotation_items',
    'delivery_orders',
    'delivery_order_items',
    'sales',
    'sale_items',
    'sale_payments',
    'sale_audit_logs',
    'held_bills',
    'purchases',
    'purchase_items',
    'purchase_payments',
    'expense_categories',
    'expenses',
    'customer_ledger',
    'supplier_ledger',
    'notifications',
  ]);

  await withDbTransaction(async (txn) => {
    await txn.runAsync('DELETE FROM sync_outbox WHERE id = ?', item.id);
    if (allowedTables.has(item.table_name)) {
      const remaining = await txn.getFirstAsync<{ cnt: number }>(
        'SELECT COUNT(*) as cnt FROM sync_outbox WHERE table_name = ? AND record_id = ?',
        item.table_name,
        item.record_id,
      );
      if ((remaining?.cnt ?? 0) === 0) {
        await txn.runAsync(
          `UPDATE ${item.table_name} SET sync_status = 'synced' WHERE id = ?`,
          item.record_id,
        );
      }
    }
  });
}

export async function markOutboxItemFailed(id: string, attempts: number, error: string): Promise<void> {
  const nextAttempts = attempts + 1;
  // Exponential backoff capped at 30 minutes
  const delaySeconds = Math.min(1800, Math.pow(2, Math.min(nextAttempts, 10)) * 5);
  const nextRetry = new Date(Date.now() + delaySeconds * 1000).toISOString();

  await withDbTransaction(async (txn) => {
    await txn.runAsync(
      `UPDATE sync_outbox SET attempts = ?, last_error = ?, next_retry_at = ?, updated_at = ? WHERE id = ?`,
      nextAttempts,
      error.slice(0, 500),
      nextRetry,
      nowIso(),
      id,
    );
  });
}

export async function resetFailedOutboxRetries(businessId: string): Promise<void> {
  await withDbTransaction(async (txn) => {
    await txn.runAsync(
      'UPDATE sync_outbox SET next_retry_at = NULL, updated_at = ? WHERE business_id = ?',
      nowIso(),
      businessId,
    );
  });
}

export async function getSyncMeta(key: string): Promise<string | null> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ value: string }>(
    'SELECT value FROM sync_metadata WHERE key = ?',
    key,
  );
  return row?.value ?? null;
}

export async function setSyncMeta(key: string, value: string): Promise<void> {
  await withDbTransaction(async (txn) => {
    await txn.runAsync(
      'INSERT OR REPLACE INTO sync_metadata (key, value, updated_at) VALUES (?, ?, ?)',
      key,
      value,
      nowIso(),
    );
  });
}
