import { getDatabase, withDbTransaction } from '@/database/sqlite';
import {
  createSaleInTxn,
  type SaleDetails,
} from '@/database/repositories/salesRepo';
import { enqueueOutbox } from '@/database/repositories/syncRepo';
import { roundMoney, subtractMoney } from '@/features/finance/money';
import { assertActiveSubscriptionEntitlement } from '@/services/entitlementGuard';
import { assertStaffPermission } from '@/services/staffPermissionGuard';
import {
  calculatePosTotals,
  type PaymentAllocation,
  type PosCartItemInput,
} from '@/features/pos/calculator';
import type {
  PaymentMethod,
  Quotation,
  QuotationItem,
  QuotationStatus,
} from '@/types/database';
import { generateId, nowIso } from '@/utils/id';

export interface QuotationDetails {
  quotation: Quotation;
  items: QuotationItem[];
}

interface RawQuotationRow extends Omit<Quotation, 'is_gst'> {
  is_gst: number;
}

function mapQuotation(row: RawQuotationRow): Quotation {
  return {
    ...row,
    is_gst: Boolean(row.is_gst),
  };
}

export interface CreateQuotationInput {
  businessId: string;
  customerId?: string | null;
  customerName?: string | null;
  items: PosCartItemInput[];
  gstEnabled: boolean;
  billDiscountType: 'flat' | 'percent';
  billDiscountValue: number;
  validUntil?: string | null;
  notes?: string | null;
  staffId?: string | null;
  staffName?: string | null;
}

/**
 * Creates a quotation/estimate WITHOUT deducting inventory or creating ledger entries.
 */
export async function createQuotation(input: CreateQuotationInput): Promise<QuotationDetails> {
  assertActiveSubscriptionEntitlement('creating quotations');
  assertStaffPermission('quotations', 'creating quotations');
  if (input.items.length === 0) {
    throw new Error('Add at least one item to create a quotation.');
  }

  const now = nowIso();
  const totals = calculatePosTotals({
    items: input.items,
    gstEnabled: input.gstEnabled,
    billDiscountType: input.billDiscountType,
    billDiscountValue: input.billDiscountValue,
    paidAmount: 0,
  });

  return withDbTransaction(async (txn) => {
    const countRow = await txn.getFirstAsync<{ cnt: number }>(
      'SELECT COUNT(*) as cnt FROM quotations WHERE business_id = ?',
      input.businessId,
    );
    const seq = (countRow?.cnt ?? 0) + 1;
    const quotationNumber = `QT-${String(seq).padStart(4, '0')}`;
    const quotationId = generateId();
    const idemKey = `quot:${quotationId}`;

    const quotation: Quotation = {
      id: quotationId,
      business_id: input.businessId,
      customer_id: input.customerId ?? null,
      customer_name: input.customerName?.trim() || 'Walk-in Customer',
      quotation_number: quotationNumber,
      quotation_date: now,
      valid_until: input.validUntil?.trim() || null,
      is_gst: input.gstEnabled,
      subtotal: totals.subtotal,
      discount_amount: totals.totalDiscount,
      tax_amount: totals.taxAmount,
      total_amount: totals.totalAmount,
      status: 'draft',
      converted_sale_id: null,
      notes: input.notes?.trim() || null,
      staff_id: input.staffId ?? null,
      staff_name: input.staffName ?? null,
      idempotency_key: idemKey,
      created_at: now,
      updated_at: now,
      deleted_at: null,
      sync_status: 'pending',
    };

    await txn.runAsync(
      `INSERT INTO quotations (
        id, business_id, customer_id, customer_name, quotation_number, quotation_date, valid_until,
        is_gst, subtotal, discount_amount, tax_amount, total_amount, status, converted_sale_id,
        notes, staff_id, staff_name, idempotency_key, created_at, updated_at, deleted_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, 'pending')`,
      quotation.id,
      quotation.business_id,
      quotation.customer_id,
      quotation.customer_name,
      quotation.quotation_number,
      quotation.quotation_date,
      quotation.valid_until,
      quotation.is_gst ? 1 : 0,
      quotation.subtotal,
      quotation.discount_amount,
      quotation.tax_amount,
      quotation.total_amount,
      quotation.status,
      quotation.notes,
      quotation.staff_id,
      quotation.staff_name,
      quotation.idempotency_key,
      now,
      now,
    );

    await enqueueOutbox(txn, {
      businessId: input.businessId,
      tableName: 'quotations',
      recordId: quotation.id,
      operation: 'upsert',
      idempotencyKey: idemKey,
      payload: { ...quotation, sync_status: undefined },
    });

    const createdItems: QuotationItem[] = [];
    for (const line of totals.lines) {
      const qItem: QuotationItem = {
        id: generateId(),
        business_id: input.businessId,
        quotation_id: quotation.id,
        product_id: line.productId && line.productId.trim() ? line.productId : null,
        product_name: line.productName,
        unit: line.unit,
        quantity: line.quantity,
        unit_price: roundMoney(line.unitPrice),
        purchase_cost: roundMoney(line.purchaseCost),
        discount_amount: line.discountAmount,
        tax_rate: line.taxRate,
        tax_amount: line.taxAmount,
        line_total: line.lineTotal,
        created_at: now,
        updated_at: now,
        sync_status: 'pending',
      };
      createdItems.push(qItem);

      await txn.runAsync(
        `INSERT INTO quotation_items (
          id, business_id, quotation_id, product_id, product_name, unit, quantity,
          unit_price, purchase_cost, discount_amount, tax_rate, tax_amount, line_total,
          created_at, updated_at, sync_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        qItem.id,
        qItem.business_id,
        qItem.quotation_id,
        qItem.product_id,
        qItem.product_name,
        qItem.unit,
        qItem.quantity,
        qItem.unit_price,
        qItem.purchase_cost,
        qItem.discount_amount,
        qItem.tax_rate,
        qItem.tax_amount,
        qItem.line_total,
        now,
        now,
      );

      await enqueueOutbox(txn, {
        businessId: input.businessId,
        tableName: 'quotation_items',
        recordId: qItem.id,
        operation: 'upsert',
        payload: { ...qItem, sync_status: undefined },
      });
    }

    return { quotation, items: createdItems };
  });
}

export async function listQuotations(
  businessId: string,
  status?: QuotationStatus | 'all',
): Promise<Quotation[]> {
  const db = await getDatabase();
  const clauses = ['business_id = ?', 'deleted_at IS NULL'];
  const params: (string | number)[] = [businessId];
  if (status && status !== 'all') {
    clauses.push('status = ?');
    params.push(status);
  }
  const rows = await db.getAllAsync<RawQuotationRow>(
    `SELECT * FROM quotations WHERE ${clauses.join(' AND ')} ORDER BY quotation_date DESC`,
    ...params,
  );
  return rows.map(mapQuotation);
}

export async function getQuotationDetails(quotationId: string): Promise<QuotationDetails | null> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<RawQuotationRow>(
    'SELECT * FROM quotations WHERE id = ? AND deleted_at IS NULL',
    quotationId,
  );
  if (!row) return null;
  const items = await db.getAllAsync<QuotationItem>(
    'SELECT * FROM quotation_items WHERE quotation_id = ?',
    quotationId,
  );
  return { quotation: mapQuotation(row), items };
}

export async function updateQuotationStatus(
  businessId: string,
  quotationId: string,
  status: Exclude<QuotationStatus, 'converted'>,
): Promise<void> {
  assertActiveSubscriptionEntitlement('updating quotation status');
  assertStaffPermission('quotations', 'updating quotation status');
  const now = nowIso();
  await withDbTransaction(async (txn) => {
    const row = await txn.getFirstAsync<RawQuotationRow>(
      'SELECT * FROM quotations WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
      quotationId,
      businessId,
    );
    if (!row) throw new Error('Quotation not found');
    if (row.status === 'converted' || row.converted_sale_id) {
      throw new Error('Converted quotations cannot be changed');
    }

    await txn.runAsync(
      `UPDATE quotations SET status = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      status,
      now,
      quotationId,
    );
    await enqueueOutbox(txn, {
      businessId,
      tableName: 'quotations',
      recordId: quotationId,
      operation: 'upsert',
      payload: {
        ...mapQuotation(row),
        status,
        updated_at: now,
        sync_status: undefined,
      },
    });
  });
}

/**
 * Converts a quotation into an invoice inside a single transaction.
 * Prevents duplicate billing or double inventory deduction using `converted_sale_id` + idempotency key.
 */
export async function convertQuotationToInvoice(params: {
  businessId: string;
  quotationId: string;
  paymentMethod: PaymentMethod;
  paidAmount: number;
  payments?: PaymentAllocation[];
  referenceNo?: string | null;
  paymentVerificationStatus?: 'verified' | 'pending';
  staffId?: string | null;
  staffName?: string | null;
}): Promise<SaleDetails> {
  assertStaffPermission('quotations', 'converting quotation to invoice');
  assertStaffPermission('pos', 'converting quotation to invoice');
  return withDbTransaction(
    async (txn) => {
      const row = await txn.getFirstAsync<RawQuotationRow>(
        'SELECT * FROM quotations WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
        params.quotationId,
        params.businessId,
      );
      if (!row) throw new Error('Quotation not found.');
      if (row.converted_sale_id || row.status === 'converted') {
        throw new Error('This quotation has already been converted into an invoice.');
      }
      if (row.status === 'rejected' || row.status === 'expired') {
        throw new Error(`Cannot convert a ${row.status} quotation.`);
      }

      const qItems = await txn.getAllAsync<QuotationItem>(
        'SELECT * FROM quotation_items WHERE quotation_id = ?',
        row.id,
      );
      if (qItems.length === 0) {
        throw new Error('Quotation has no items.');
      }

      const itemDiscountSum = qItems.reduce((sum, i) => sum + Number(i.discount_amount ?? 0), 0);
      const billDiscount = Math.max(0, subtractMoney(row.discount_amount, itemDiscountSum));

      const cartItems: PosCartItemInput[] = qItems.map((i) => ({
        productId: i.product_id ?? '',
        productName: i.product_name,
        unit: i.unit,
        quantity: i.quantity,
        unitPrice: i.unit_price,
        purchaseCost: i.purchase_cost,
        discountAmount: i.discount_amount,
        taxRate: i.tax_rate,
      }));

      const saleDetails = await createSaleInTxn(txn, {
        businessId: params.businessId,
        customerId: row.customer_id,
        customerName: row.customer_name,
        items: cartItems,
        gstEnabled: Boolean(row.is_gst),
        billDiscountType: 'flat',
        billDiscountValue: billDiscount,
        paidAmount: params.paidAmount,
        paymentMethod: params.paymentMethod,
        payments: params.payments,
        referenceNo: params.referenceNo,
        paymentVerificationStatus: params.paymentVerificationStatus,
        notes: row.notes ? `${row.notes} (From ${row.quotation_number})` : `Converted from ${row.quotation_number}`,
        staffId: params.staffId,
        staffName: params.staffName,
        quotationId: row.id,
        idempotencyKey: `sale:quot:${row.id}`,
      });

      const now = nowIso();
      await txn.runAsync(
        `UPDATE quotations SET status = 'converted', converted_sale_id = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
        saleDetails.sale.id,
        now,
        row.id,
      );

      await enqueueOutbox(txn, {
        businessId: params.businessId,
        tableName: 'quotations',
        recordId: row.id,
        operation: 'upsert',
        payload: {
          ...mapQuotation(row),
          status: 'converted',
          converted_sale_id: saleDetails.sale.id,
          updated_at: now,
          sync_status: undefined,
        },
      });

      return saleDetails;
    },
    { dedupeKey: `quot-conv:${params.quotationId}` },
  );
}
