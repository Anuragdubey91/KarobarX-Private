import * as Crypto from 'expo-crypto';
import { getDatabase, withDbTransaction } from '@/database/sqlite';
import { enqueueOutbox } from '@/database/repositories/syncRepo';
import { roundMoney } from '@/features/finance/money';
import { assertActiveSubscriptionEntitlement } from '@/services/entitlementGuard';
import { assertStaffPermission } from '@/services/staffPermissionGuard';
import {
  assertRateLimitNotBlocked,
  consumeRateLimitAttempt,
  resetRateLimitBucket,
} from '@/services/rateLimitService';
import { getSupabase, isSupabaseConfigured } from '@/services/supabase';
import { DEFAULT_ROLE_PERMISSIONS, type ActiveStaffOperator } from '@/stores/authStore';
import type {
  StaffActivityLog,
  StaffMember,
  StaffPermissions,
} from '@/types/database';
import { generateId, nowIso } from '@/utils/id';

const SAFE_STAFF_COLUMNS =
  'id, business_id, name, phone, email, role, permissions_json, is_active, created_at, updated_at, deleted_at, sync_status';

interface RawStaffRow extends Omit<StaffMember, 'is_active' | 'pin_hash'> {
  is_active: number;
  pin_hash?: string;
}

function mapStaff(row: RawStaffRow): StaffMember {
  return {
    ...row,
    pin_hash: '',
    is_active: Boolean(row.is_active),
  };
}

export async function hashStaffPin(pin: string, businessId: string): Promise<string> {
  const normalized = `${businessId}:karobarx-staff:${pin.trim()}`;
  return Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, normalized);
}

export function parseStaffPermissions(
  permissionsJson: string,
  role: 'manager' | 'cashier',
): StaffPermissions {
  const defaults = DEFAULT_ROLE_PERMISSIONS[role];
  try {
    const parsed = JSON.parse(permissionsJson) as Partial<StaffPermissions>;
    return { ...defaults, ...parsed };
  } catch {
    return { ...defaults };
  }
}

export function toActiveStaffOperator(staff: StaffMember): ActiveStaffOperator {
  return {
    id: staff.id,
    name: staff.name,
    role: staff.role,
    permissions: parseStaffPermissions(staff.permissions_json, staff.role),
  };
}

export async function listStaffMembers(businessId: string): Promise<StaffMember[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<RawStaffRow>(
    `SELECT ${SAFE_STAFF_COLUMNS} FROM staff_members WHERE business_id = ? AND deleted_at IS NULL ORDER BY created_at DESC`,
    businessId,
  );
  return rows.map(mapStaff);
}

export async function getStaffMemberById(staffId: string): Promise<StaffMember | null> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<RawStaffRow>(
    `SELECT ${SAFE_STAFF_COLUMNS} FROM staff_members WHERE id = ? AND deleted_at IS NULL`,
    staffId,
  );
  return row ? mapStaff(row) : null;
}

export async function saveStaffMember(input: {
  id?: string;
  businessId: string;
  name: string;
  phone?: string | null;
  email?: string | null;
  role: 'manager' | 'cashier';
  pin?: string;
  permissions: StaffPermissions;
  isActive?: boolean;
}): Promise<StaffMember> {
  assertActiveSubscriptionEntitlement('managing staff members');
  assertStaffPermission('owner_only', 'managing staff members');
  const cleanName = input.name.trim();
  if (cleanName.length < 2) {
    throw new Error('Staff name must be at least 2 characters.');
  }

  const now = nowIso();
  const pinHash =
    input.pin && input.pin.trim().length > 0
      ? await hashStaffPin(input.pin, input.businessId)
      : null;

  return withDbTransaction(async (txn) => {
    const existing = input.id
      ? await txn.getFirstAsync<RawStaffRow>(
          'SELECT * FROM staff_members WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
          input.id,
          input.businessId,
        )
      : null;

    if (!existing && !pinHash) {
      throw new Error('4 to 6 digit PIN is required for new staff members.');
    }

    const id = existing?.id ?? input.id ?? generateId();
    const effectivePinHash = pinHash ?? existing?.pin_hash ?? '';
    if (!effectivePinHash.trim()) {
      throw new Error('4 to 6 digit PIN is required for staff members.');
    }

    const staff: StaffMember = {
      id,
      business_id: input.businessId,
      name: cleanName,
      phone: input.phone?.trim() || null,
      email: input.email?.trim() || null,
      role: input.role,
      pin_hash: effectivePinHash,
      permissions_json: JSON.stringify(input.permissions),
      is_active: input.isActive ?? (existing ? existing.is_active === 1 : true),
      created_at: existing?.created_at ?? now,
      updated_at: now,
      deleted_at: null,
      sync_status: 'pending',
    };

    await txn.runAsync(
      `INSERT OR REPLACE INTO staff_members (
        id, business_id, name, phone, email, role, pin_hash, permissions_json, is_active,
        created_at, updated_at, deleted_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pending')`,
      staff.id,
      staff.business_id,
      staff.name,
      staff.phone,
      staff.email,
      staff.role,
      staff.pin_hash,
      staff.permissions_json,
      staff.is_active ? 1 : 0,
      staff.created_at,
      staff.updated_at,
    );

    const outboxPayload: Record<string, unknown> = {
      ...staff,
      sync_status: undefined,
    };
    if (!pinHash && effectivePinHash === '__PIN_SET_REMOTELY__') {
      delete outboxPayload.pin_hash;
    }

    await enqueueOutbox(txn, {
      businessId: input.businessId,
      tableName: 'staff_members',
      recordId: staff.id,
      operation: 'upsert',
      payload: outboxPayload,
    });

    const actId = generateId();
    const actIdem = `staff-act:${staff.id}:${now}`;
    const actDesc = `${existing ? 'Updated' : 'Added'} ${staff.role} ${staff.name}`;
    await txn.runAsync(
      `INSERT INTO staff_activity_logs (
        id, business_id, staff_id, staff_name, action, entity_type, entity_id, description,
        idempotency_key, created_at, updated_at, sync_status
      ) VALUES (?, ?, NULL, 'Owner', ?, 'staff_member', ?, ?, ?, ?, ?, 'pending')`,
      actId,
      input.businessId,
      existing ? 'staff_updated' : 'staff_created',
      staff.id,
      actDesc,
      actIdem,
      now,
      now,
    );

    return { ...staff, pin_hash: '' };
  });
}

export async function authenticateStaffPin(
  businessId: string,
  pin: string,
): Promise<StaffMember> {
  await assertRateLimitNotBlocked('staff_pin', businessId);
  const cleanPin = pin.trim();
  if (!/^\d{4,6}$/.test(cleanPin)) {
    throw new Error('Enter a valid 4 to 6 digit PIN.');
  }
  const pinHash = await hashStaffPin(cleanPin, businessId);
  const db = await getDatabase();
  let row = await db.getFirstAsync<RawStaffRow>(
    `SELECT ${SAFE_STAFF_COLUMNS} FROM staff_members
     WHERE business_id = ? AND pin_hash = ? AND is_active = 1 AND deleted_at IS NULL
     LIMIT 1`,
    businessId,
    pinHash,
  );

  // Fallback for a synced secondary device where pin_hash is not stored in local SQLite
  let serverRemainingAttempts: number | null = null;
  if (!row && isSupabaseConfigured) {
    const supabase = getSupabase();
    if (supabase) {
      let rateLimitErrorMsg: string | null = null;
      try {
        const { data, error: rpcErr } = await supabase.rpc('verify_staff_pin', {
          p_business_id: businessId,
          p_pin_hash: pinHash,
        });
        if (rpcErr?.message) {
          if (rpcErr.message.includes('Too many invalid staff PIN attempts')) {
            rateLimitErrorMsg = rpcErr.message;
          }
        } else if (data && typeof data === 'object') {
          const payload = data as {
            verified?: boolean;
            rate_limited?: boolean;
            remaining_attempts?: number;
            retry_after_seconds?: number;
            staff?: {
              id?: string;
              name?: string;
              role?: string;
              permissions_json?: string;
              is_active?: boolean;
            } | null;
          };

          if (payload.rate_limited) {
            const waitSecs = Math.max(1, Number(payload.retry_after_seconds ?? 120));
            rateLimitErrorMsg = `Too many invalid staff PIN attempts. Locked for ${waitSecs}s.`;
          } else if (payload.verified && payload.staff?.id) {
            const match = payload.staff;
            row = {
              id: String(match.id),
              business_id: businessId,
              name: String(match.name ?? ''),
              phone: null,
              email: null,
              role: match.role === 'manager' ? 'manager' : 'cashier',
              permissions_json: String(match.permissions_json ?? '{}'),
              is_active: match.is_active ? 1 : 0,
              created_at: nowIso(),
              updated_at: nowIso(),
              deleted_at: null,
              sync_status: 'synced',
            };
          } else if (typeof payload.remaining_attempts === 'number') {
            serverRemainingAttempts = Math.max(0, payload.remaining_attempts);
          }
        }
      } catch {
        // Ignore network/offline failure and fall through to local SQLite rate-limit & PIN check
      }

      if (rateLimitErrorMsg) {
        throw new Error(rateLimitErrorMsg);
      }
    }
  }

  if (!row) {
    const rl = await consumeRateLimitAttempt('staff_pin', businessId);
    if (!rl.allowed) {
      throw new Error(
        `Too many invalid staff PIN attempts. Locked for ${rl.retryAfterSeconds}s.`,
      );
    }
    const remaining =
      serverRemainingAttempts !== null
        ? Math.min(rl.remainingAttempts, serverRemainingAttempts)
        : rl.remainingAttempts;
    throw new Error(`Invalid or inactive staff PIN (${remaining} attempt(s) left before cooldown).`);
  }
  await resetRateLimitBucket('staff_pin', businessId);
  const staff = mapStaff(row);
  await recordStaffActivity({
    businessId,
    staffId: staff.id,
    staffName: staff.name,
    action: 'staff_login',
    entityType: 'staff_member',
    entityId: staff.id,
    description: `${staff.name} (${staff.role}) signed in via PIN`,
  });
  return staff;
}

export async function softDeleteStaffMember(businessId: string, staffId: string): Promise<void> {
  assertActiveSubscriptionEntitlement('removing staff members');
  assertStaffPermission('owner_only', 'removing staff members');
  const now = nowIso();
  await withDbTransaction(async (txn) => {
    const existing = await txn.getFirstAsync<RawStaffRow>(
      `SELECT ${SAFE_STAFF_COLUMNS}, pin_hash FROM staff_members WHERE id = ? AND business_id = ?`,
      staffId,
      businessId,
    );
    if (!existing) return;

    await txn.runAsync(
      `UPDATE staff_members SET deleted_at = ?, is_active = 0, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      now,
      now,
      staffId,
    );
    const deletePayload: Record<string, unknown> = {
      ...mapStaff(existing),
      is_active: false,
      deleted_at: now,
      updated_at: now,
      sync_status: undefined,
    };
    if (existing.pin_hash && existing.pin_hash !== '__PIN_SET_REMOTELY__') {
      deletePayload.pin_hash = existing.pin_hash;
    } else {
      delete deletePayload.pin_hash;
    }
    await enqueueOutbox(txn, {
      businessId,
      tableName: 'staff_members',
      recordId: staffId,
      operation: 'upsert',
      payload: deletePayload,
    });
  });
}

export async function recordStaffActivity(params: {
  businessId: string;
  staffId?: string | null;
  staffName: string;
  action: string;
  entityType?: string | null;
  entityId?: string | null;
  description: string;
}): Promise<void> {
  const now = nowIso();
  const id = generateId();
  const idem = `act:${id}`;
  await withDbTransaction(async (txn) => {
    await txn.runAsync(
      `INSERT INTO staff_activity_logs (
        id, business_id, staff_id, staff_name, action, entity_type, entity_id, description,
        idempotency_key, created_at, updated_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      id,
      params.businessId,
      params.staffId ?? null,
      params.staffName,
      params.action,
      params.entityType ?? null,
      params.entityId ?? null,
      params.description,
      idem,
      now,
      now,
    );
    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'staff_activity_logs',
      recordId: id,
      operation: 'upsert',
      idempotencyKey: idem,
      payload: {
        id,
        business_id: params.businessId,
        staff_id: params.staffId ?? null,
        staff_name: params.staffName,
        action: params.action,
        entity_type: params.entityType ?? null,
        entity_id: params.entityId ?? null,
        description: params.description,
        idempotency_key: idem,
        created_at: now,
        updated_at: now,
      },
    });
  });
}

export async function listStaffActivityLogs(
  businessId: string,
  limit = 100,
): Promise<StaffActivityLog[]> {
  const db = await getDatabase();
  return db.getAllAsync<StaffActivityLog>(
    'SELECT * FROM staff_activity_logs WHERE business_id = ? ORDER BY created_at DESC LIMIT ?',
    businessId,
    limit,
  );
}

export async function getStaffSalesSummary(businessId: string): Promise<
  {
    staffName: string;
    billCount: number;
    totalSales: number;
    cancelledCount: number;
  }[]
> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<{
    staff_name: string;
    bill_count: number;
    total_sales: number;
    cancelled_count: number;
  }>(
    `SELECT
      COALESCE(NULLIF(staff_name, ''), 'Owner') as staff_name,
      COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) as bill_count,
      COALESCE(SUM(CASE WHEN status = 'completed' THEN total_amount ELSE 0 END), 0) as total_sales,
      COALESCE(SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END), 0) as cancelled_count
     FROM sales
     WHERE business_id = ? AND deleted_at IS NULL
     GROUP BY COALESCE(NULLIF(staff_name, ''), 'Owner')
     ORDER BY total_sales DESC`,
    businessId,
  );
  return rows.map((r) => ({
    staffName: r.staff_name,
    billCount: r.bill_count,
    totalSales: roundMoney(r.total_sales),
    cancelledCount: r.cancelled_count,
  }));
}
