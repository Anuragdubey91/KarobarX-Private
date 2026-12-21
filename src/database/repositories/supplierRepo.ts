import { getDatabase, withDbTransaction } from '@/database/sqlite';
import { enqueueOutbox } from '@/database/repositories/syncRepo';
import type { SavePartyInput } from '@/database/repositories/customerRepo';
import { assertActiveSubscriptionEntitlement } from '@/services/entitlementGuard';
import { assertStaffPermission } from '@/services/staffPermissionGuard';
import type { Purchase, Supplier } from '@/types/database';
import { generateId, nowIso } from '@/utils/id';

export async function listSuppliers(businessId: string, search?: string): Promise<Supplier[]> {
  const db = await getDatabase();
  if (search && search.trim()) {
    const q = `%${search.trim()}%`;
    return db.getAllAsync<Supplier>(
      `SELECT * FROM suppliers
       WHERE business_id = ? AND deleted_at IS NULL AND (name LIKE ? OR phone LIKE ?)
       ORDER BY current_balance DESC, name COLLATE NOCASE ASC`,
      businessId,
      q,
      q,
    );
  }
  return db.getAllAsync<Supplier>(
    `SELECT * FROM suppliers
     WHERE business_id = ? AND deleted_at IS NULL
     ORDER BY current_balance DESC, name COLLATE NOCASE ASC`,
    businessId,
  );
}

export async function getSupplierById(supplierId: string): Promise<Supplier | null> {
  const db = await getDatabase();
  return db.getFirstAsync<Supplier>(
    'SELECT * FROM suppliers WHERE id = ? AND deleted_at IS NULL',
    supplierId,
  );
}

export async function saveSupplier(input: SavePartyInput): Promise<Supplier> {
  assertActiveSubscriptionEntitlement('saving suppliers');
  assertStaffPermission('purchases', 'saving suppliers');
  const now = nowIso();
  return withDbTransaction(async (txn) => {
    const existing = input.id
      ? await txn.getFirstAsync<Supplier>('SELECT * FROM suppliers WHERE id = ?', input.id)
      : null;

    const supplier: Supplier = {
      id: existing?.id ?? input.id ?? generateId(),
      business_id: input.business_id,
      name: input.name.trim(),
      phone: input.phone?.trim() || null,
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
      `INSERT OR REPLACE INTO suppliers (
        id, business_id, name, phone, email, address, gstin, notes, current_balance,
        created_at, updated_at, deleted_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pending')`,
      supplier.id,
      supplier.business_id,
      supplier.name,
      supplier.phone,
      supplier.email,
      supplier.address,
      supplier.gstin,
      supplier.notes,
      supplier.current_balance,
      supplier.created_at,
      supplier.updated_at,
    );

    await enqueueOutbox(txn, {
      businessId: supplier.business_id,
      tableName: 'suppliers',
      recordId: supplier.id,
      operation: 'upsert',
      payload: { ...supplier, sync_status: undefined },
    });

    return supplier;
  });
}

export async function softDeleteSupplier(businessId: string, supplierId: string): Promise<void> {
  assertActiveSubscriptionEntitlement('deleting suppliers');
  assertStaffPermission('purchases', 'deleting suppliers');
  await withDbTransaction(async (txn) => {
    const existing = await txn.getFirstAsync<Supplier>(
      'SELECT * FROM suppliers WHERE id = ? AND business_id = ?',
      supplierId,
      businessId,
    );
    if (!existing) return;

    if (Math.abs(existing.current_balance) > 0.01) {
      throw new Error('Cannot delete supplier with non-zero payable balance. Settle balance first.');
    }

    const now = nowIso();
    await txn.runAsync(
      `UPDATE suppliers SET deleted_at = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      now,
      now,
      supplierId,
    );

    await enqueueOutbox(txn, {
      businessId,
      tableName: 'suppliers',
      recordId: supplierId,
      operation: 'upsert',
      payload: { ...existing, deleted_at: now, updated_at: now, sync_status: undefined },
    });
  });
}

export async function getSupplierStats(
  businessId: string,
  supplierId: string,
): Promise<{ purchaseCount: number; totalSupplied: number; recentPurchases: Purchase[] }> {
  const db = await getDatabase();
  const agg = await db.getFirstAsync<{ cnt: number; total: number }>(
    `SELECT COUNT(*) as cnt, COALESCE(SUM(total_amount), 0) as total
     FROM purchases
     WHERE business_id = ? AND supplier_id = ? AND status = 'completed' AND deleted_at IS NULL`,
    businessId,
    supplierId,
  );
  const recentPurchases = await db.getAllAsync<Purchase>(
    `SELECT * FROM purchases
     WHERE business_id = ? AND supplier_id = ? AND deleted_at IS NULL
     ORDER BY purchase_date DESC LIMIT 20`,
    businessId,
    supplierId,
  );
  return {
    purchaseCount: agg?.cnt ?? 0,
    totalSupplied: agg?.total ?? 0,
    recentPurchases,
  };
}
