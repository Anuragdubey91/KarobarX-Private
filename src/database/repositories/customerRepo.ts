import type * as SQLite from 'expo-sqlite';
import { getDatabase, withDbTransaction } from '@/database/sqlite';
import { enqueueOutbox } from '@/database/repositories/syncRepo';
import { assertActiveSubscriptionEntitlement } from '@/services/entitlementGuard';
import {
  assertStaffPermission,
  checkStaffPermission,
} from '@/services/staffPermissionGuard';
import type { Customer, Sale } from '@/types/database';
import { generateId, nowIso } from '@/utils/id';

export class DuplicateCustomerPhoneError extends Error {
  readonly existingCustomer: Customer;

  constructor(existingCustomer: Customer) {
    super(
      `Customer "${existingCustomer.name}" already exists with mobile number ${existingCustomer.phone ?? ''}.`.trim(),
    );
    this.name = 'DuplicateCustomerPhoneError';
    this.existingCustomer = existingCustomer;
  }
}

/**
 * Extracts normalized digits for duplicate mobile matching across formats
 * such as "9876543210", "+91 98765 43210", or "09876543210".
 */
export function normalizePhoneDigits(phone?: string | null): string {
  const digits = (phone ?? '').replace(/[^0-9]/g, '');
  if (digits.length === 11 && digits.startsWith('0')) {
    return digits.slice(1);
  }
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  return digits;
}

async function findDuplicateCustomerByPhoneWithConn(
  conn: Pick<SQLite.SQLiteDatabase, 'getAllAsync'>,
  businessId: string,
  phone: string,
  excludeCustomerId?: string,
): Promise<Customer | null> {
  const targetDigits = normalizePhoneDigits(phone);
  if (targetDigits.length < 8) return null;

  const candidates = await conn.getAllAsync<Customer>(
    `SELECT * FROM customers
     WHERE business_id = ? AND deleted_at IS NULL AND phone IS NOT NULL AND TRIM(phone) != ''`,
    businessId,
  );
  return (
    candidates.find((c) => {
      if (excludeCustomerId && c.id === excludeCustomerId) return false;
      return normalizePhoneDigits(c.phone) === targetDigits;
    }) ?? null
  );
}

export async function findCustomerByPhone(
  businessId: string,
  phone: string,
  excludeCustomerId?: string,
): Promise<Customer | null> {
  const db = await getDatabase();
  return findDuplicateCustomerByPhoneWithConn(db, businessId, phone, excludeCustomerId);
}

export interface SavePartyInput {
  id?: string;
  business_id: string;
  name: string;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  gstin?: string | null;
  notes?: string | null;
}

export async function listCustomers(businessId: string, search?: string): Promise<Customer[]> {
  const db = await getDatabase();
  if (search && search.trim()) {
    const q = `%${search.trim()}%`;
    return db.getAllAsync<Customer>(
      `SELECT * FROM customers
       WHERE business_id = ? AND deleted_at IS NULL AND (name LIKE ? OR phone LIKE ?)
       ORDER BY current_balance DESC, name COLLATE NOCASE ASC`,
      businessId,
      q,
      q,
    );
  }
  return db.getAllAsync<Customer>(
    `SELECT * FROM customers
     WHERE business_id = ? AND deleted_at IS NULL
     ORDER BY current_balance DESC, name COLLATE NOCASE ASC`,
    businessId,
  );
}

export async function getCustomerById(customerId: string): Promise<Customer | null> {
  const db = await getDatabase();
  return db.getFirstAsync<Customer>(
    'SELECT * FROM customers WHERE id = ? AND deleted_at IS NULL',
    customerId,
  );
}

export async function saveCustomer(input: SavePartyInput): Promise<Customer> {
  assertActiveSubscriptionEntitlement('saving customers');
  if (!checkStaffPermission('khata') && !checkStaffPermission('pos')) {
    assertStaffPermission('khata', 'saving customers');
  }
  const now = nowIso();
  return withDbTransaction(async (txn) => {
    const existing = input.id
      ? await txn.getFirstAsync<Customer>('SELECT * FROM customers WHERE id = ?', input.id)
      : null;

    const cleanPhone = input.phone?.trim() || null;
    if (cleanPhone) {
      const duplicate = await findDuplicateCustomerByPhoneWithConn(
        txn,
        input.business_id,
        cleanPhone,
        existing?.id ?? input.id,
      );
      if (duplicate) {
        throw new DuplicateCustomerPhoneError(duplicate);
      }
    }

    const customer: Customer = {
      id: existing?.id ?? input.id ?? generateId(),
      business_id: input.business_id,
      name: input.name.trim(),
      phone: cleanPhone,
      email: input.email?.trim() || null,
      address: input.address?.trim() || null,
      gstin: input.gstin?.trim().toUpperCase() || null,
      notes: input.notes?.trim() || null,
      current_balance: existing?.current_balance ?? 0,
      created_at: existing?.created_at ?? now,
      updated_at: now,
      deleted_at: null,
      sync_status: 'pending',
    };

    await txn.runAsync(
      `INSERT OR REPLACE INTO customers (
        id, business_id, name, phone, email, address, gstin, notes, current_balance,
        created_at, updated_at, deleted_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pending')`,
      customer.id,
      customer.business_id,
      customer.name,
      customer.phone,
      customer.email,
      customer.address,
      customer.gstin,
      customer.notes,
      customer.current_balance,
      customer.created_at,
      customer.updated_at,
    );

    await enqueueOutbox(txn, {
      businessId: customer.business_id,
      tableName: 'customers',
      recordId: customer.id,
      operation: 'upsert',
      payload: { ...customer, sync_status: undefined },
    });

    return customer;
  });
}

export async function softDeleteCustomer(businessId: string, customerId: string): Promise<void> {
  assertActiveSubscriptionEntitlement('deleting customers');
  assertStaffPermission('khata', 'deleting customers');
  await withDbTransaction(async (txn) => {
    const existing = await txn.getFirstAsync<Customer>(
      'SELECT * FROM customers WHERE id = ? AND business_id = ?',
      customerId,
      businessId,
    );
    if (!existing) return;

    if (Math.abs(existing.current_balance) > 0.01) {
      throw new Error('Cannot delete customer with non-zero udhaar balance. Settle balance first.');
    }

    const now = nowIso();
    await txn.runAsync(
      `UPDATE customers SET deleted_at = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      now,
      now,
      customerId,
    );

    await enqueueOutbox(txn, {
      businessId,
      tableName: 'customers',
      recordId: customerId,
      operation: 'upsert',
      payload: { ...existing, deleted_at: now, updated_at: now, sync_status: undefined },
    });
  });
}

export async function getCustomerStats(
  businessId: string,
  customerId: string,
): Promise<{ salesCount: number; totalPurchased: number; recentSales: Sale[] }> {
  const db = await getDatabase();
  const agg = await db.getFirstAsync<{ cnt: number; total: number }>(
    `SELECT COUNT(*) as cnt, COALESCE(SUM(total_amount), 0) as total
     FROM sales
     WHERE business_id = ? AND customer_id = ? AND status = 'completed' AND deleted_at IS NULL`,
    businessId,
    customerId,
  );
  const recentSales = await db.getAllAsync<Sale>(
    `SELECT * FROM sales
     WHERE business_id = ? AND customer_id = ? AND deleted_at IS NULL
     ORDER BY sale_date DESC LIMIT 20`,
    businessId,
    customerId,
  );
  return {
    salesCount: agg?.cnt ?? 0,
    totalPurchased: agg?.total ?? 0,
    recentSales,
  };
}
