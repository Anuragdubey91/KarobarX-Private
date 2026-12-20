import { getDatabase, withDbTransaction } from '@/database/sqlite';
import { enqueueOutbox } from '@/database/repositories/syncRepo';
import type { PosCartItemInput } from '@/features/pos/calculator';
import type { HeldBill } from '@/types/database';
import { generateId, nowIso } from '@/utils/id';

export interface HoldBillInput {
  id?: string;
  businessId: string;
  label: string;
  customerId?: string | null;
  customerName?: string | null;
  items: PosCartItemInput[];
  gstEnabled: boolean;
  billDiscountType: 'flat' | 'percent';
  billDiscountValue: number;
  notes?: string | null;
  staffId?: string | null;
  staffName?: string | null;
}

type RawHeldBillRow = Omit<HeldBill, 'gst_enabled'> & { gst_enabled: number };

export async function listHeldBills(businessId: string): Promise<HeldBill[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<RawHeldBillRow>(
    `SELECT * FROM held_bills WHERE business_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC`,
    businessId,
  );
  return rows.map((r) => ({ ...r, gst_enabled: Boolean(r.gst_enabled) }));
}

export async function holdBill(input: HoldBillInput): Promise<HeldBill> {
  if (input.items.length === 0) {
    throw new Error('Cannot hold an empty cart.');
  }

  const now = nowIso();
  const id = input.id ?? generateId();

  return withDbTransaction(async (txn) => {
    const existing = input.id
      ? await txn.getFirstAsync<RawHeldBillRow>('SELECT * FROM held_bills WHERE id = ?', input.id)
      : null;

    const held: HeldBill = {
      id,
      business_id: input.businessId,
      label: input.label.trim() || `Hold #${now.slice(11, 16)}`,
      customer_id: input.customerId ?? null,
      customer_name: input.customerName ?? null,
      items_json: JSON.stringify(input.items),
      gst_enabled: input.gstEnabled,
      bill_discount_type: input.billDiscountType,
      bill_discount_value: input.billDiscountValue,
      notes: input.notes?.trim() || null,
      staff_id: input.staffId ?? null,
      staff_name: input.staffName ?? null,
      created_at: existing?.created_at ?? now,
      updated_at: now,
      deleted_at: null,
      sync_status: 'pending',
    };

    await txn.runAsync(
      `INSERT OR REPLACE INTO held_bills (
        id, business_id, label, customer_id, customer_name, items_json, gst_enabled,
        bill_discount_type, bill_discount_value, notes, staff_id, staff_name,
        created_at, updated_at, deleted_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pending')`,
      held.id,
      held.business_id,
      held.label,
      held.customer_id,
      held.customer_name,
      held.items_json,
      held.gst_enabled ? 1 : 0,
      held.bill_discount_type,
      held.bill_discount_value,
      held.notes,
      held.staff_id,
      held.staff_name,
      held.created_at,
      held.updated_at,
    );

    await enqueueOutbox(txn, {
      businessId: input.businessId,
      tableName: 'held_bills',
      recordId: held.id,
      operation: 'upsert',
      payload: { ...held, sync_status: undefined },
    });

    return held;
  });
}

export async function deleteHeldBill(businessId: string, heldBillId: string): Promise<void> {
  const now = nowIso();
  await withDbTransaction(async (txn) => {
    const existing = await txn.getFirstAsync<RawHeldBillRow>(
      'SELECT * FROM held_bills WHERE id = ? AND business_id = ?',
      heldBillId,
      businessId,
    );
    if (!existing) return;

    await txn.runAsync(
      `UPDATE held_bills SET deleted_at = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      now,
      now,
      heldBillId,
    );

    await enqueueOutbox(txn, {
      businessId,
      tableName: 'held_bills',
      recordId: heldBillId,
      operation: 'upsert',
      payload: {
        ...existing,
        gst_enabled: Boolean(existing.gst_enabled),
        deleted_at: now,
        updated_at: now,
        sync_status: undefined,
      },
    });
  });
}
