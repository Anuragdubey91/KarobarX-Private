import type * as SQLite from 'expo-sqlite';
import { getDatabase, withDbTransaction } from '@/database/sqlite';
import {
  buildStockAlertEventKey,
  createNotificationWithConn,
} from '@/database/repositories/notificationsRepo';
import { enqueueOutbox } from '@/database/repositories/syncRepo';
import { addMoney, roundMoney, subtractMoney } from '@/features/finance/money';
import { assertActiveSubscriptionEntitlement } from '@/services/entitlementGuard';
import { assertStaffPermission } from '@/services/staffPermissionGuard';
import {
  calculatePosTotals,
  calculateSplitPayments,
  type PaymentAllocation,
  type PosCartItemInput,
} from '@/features/pos/calculator';
import { isDisallowedCentralUpiId } from '@/services/upiService';
import type {
  PaymentMethod,
  Sale,
  SaleAuditLog,
  SaleItem,
  SalePayment,
  UpiVerificationMethod,
  UpiVerificationSource,
} from '@/types/database';
import { toDateInputString } from '@/utils/date';
import { generateId, nowIso } from '@/utils/id';

export interface CreateSaleInput {
  businessId: string;
  customerId?: string | null;
  customerName?: string | null;
  items: PosCartItemInput[];
  gstEnabled: boolean;
  billDiscountType: 'flat' | 'percent';
  billDiscountValue: number;
  paidAmount: number;
  paymentMethod: PaymentMethod;
  /** Optional split payment legs; overrides single paymentMethod/paidAmount when provided */
  payments?: PaymentAllocation[];
  cashReceived?: number | null;
  changeReturned?: number | null;
  referenceNo?: string | null;
  upiVpa?: string | null;
  upiTrRef?: string | null;
  verifiedBy?: UpiVerificationSource | null;
  verificationMethod?: UpiVerificationMethod | null;
  verifiedByStaffId?: string | null;
  paymentVerificationStatus?: 'verified' | 'pending';
  notes?: string | null;
  saleDate?: string;
  staffId?: string | null;
  staffName?: string | null;
  quotationId?: string | null;
  deliveryOrderId?: string | null;
  idempotencyKey?: string;
}

export interface SaleDetails {
  sale: Sale;
  items: SaleItem[];
  payments: SalePayment[];
  auditLogs: SaleAuditLog[];
}

function validateDigitalPaymentConfirmation(leg: PaymentAllocation): void {
  if (leg.method === 'upi' && isDisallowedCentralUpiId(leg.upiVpa)) {
    throw new Error('Central/shared KarobarX UPI IDs are not permitted. Use your business UPI ID.');
  }
  if (leg.method === 'card') {
    if (leg.verificationStatus !== 'verified') {
      throw new Error(
        'CARD payment must be confirmed with an authorization reference before completing the bill.',
      );
    }
    if (!leg.referenceNo || leg.referenceNo.trim().length < 4) {
      throw new Error('Enter at least 4 characters of the CARD reference / Auth code to confirm payment.');
    }
    return;
  }
  if (leg.method === 'upi') {
    // Allow saving QR-initiated UPI payments as 'pending' without marking invoice paid.
    // On manual verification, UTR is optional; if entered, require >= 4 chars. Gateway mode always requires UTR.
    const cleanRef = leg.referenceNo?.trim() ?? '';
    if (leg.verificationStatus === 'verified') {
      if (leg.verifiedBy === 'merchant_gateway' && cleanRef.length < 4) {
        throw new Error('Gateway-verified UPI payment requires a valid transaction UTR reference.');
      }
      if (cleanRef.length > 0 && cleanRef.length < 4) {
        throw new Error('Entered UPI UTR / Reference ID must be at least 4 characters (or leave blank).');
      }
    }
  }
}

async function appendSaleAuditAndActivity(
  txn: SQLite.SQLiteDatabase,
  params: {
    businessId: string;
    saleId: string;
    action: SaleAuditLog['action'];
    staffId?: string | null;
    staffName?: string | null;
    previousTotal: number | null;
    newTotal: number | null;
    summary: string;
    details?: Record<string, unknown>;
    now: string;
  },
): Promise<SaleAuditLog> {
  const auditId = generateId();
  const auditIdem = `saudit:${params.saleId}:${params.action}:${auditId}`;
  const log: SaleAuditLog = {
    id: auditId,
    business_id: params.businessId,
    sale_id: params.saleId,
    action: params.action,
    staff_id: params.staffId ?? null,
    staff_name: params.staffName ?? null,
    previous_total: params.previousTotal,
    new_total: params.newTotal,
    summary: params.summary,
    details_json: params.details ? JSON.stringify(params.details) : null,
    idempotency_key: auditIdem,
    created_at: params.now,
    updated_at: params.now,
    sync_status: 'pending',
  };

  await txn.runAsync(
    `INSERT INTO sale_audit_logs (
      id, business_id, sale_id, action, staff_id, staff_name, previous_total, new_total,
      summary, details_json, idempotency_key, created_at, updated_at, sync_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
    log.id,
    log.business_id,
    log.sale_id,
    log.action,
    log.staff_id,
    log.staff_name,
    log.previous_total,
    log.new_total,
    log.summary,
    log.details_json,
    log.idempotency_key,
    log.created_at,
    log.updated_at,
  );

  await enqueueOutbox(txn, {
    businessId: params.businessId,
    tableName: 'sale_audit_logs',
    recordId: log.id,
    operation: 'upsert',
    idempotencyKey: auditIdem,
    payload: { ...log, sync_status: undefined },
  });

  if (params.staffName || params.staffId) {
    const actId = generateId();
    const actIdem = `sact:${actId}`;
    const actRow = {
      id: actId,
      business_id: params.businessId,
      staff_id: params.staffId ?? null,
      staff_name: params.staffName ?? 'Owner',
      action: `bill_${params.action}`,
      entity_type: 'sale',
      entity_id: params.saleId,
      description: params.summary,
      idempotency_key: actIdem,
      created_at: params.now,
      updated_at: params.now,
    };
    await txn.runAsync(
      `INSERT INTO staff_activity_logs (
        id, business_id, staff_id, staff_name, action, entity_type, entity_id, description,
        idempotency_key, created_at, updated_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      actRow.id,
      actRow.business_id,
      actRow.staff_id,
      actRow.staff_name,
      actRow.action,
      actRow.entity_type,
      actRow.entity_id,
      actRow.description,
      actRow.idempotency_key,
      actRow.created_at,
      actRow.updated_at,
    );
    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'staff_activity_logs',
      recordId: actRow.id,
      operation: 'upsert',
      idempotencyKey: actIdem,
      payload: actRow,
    });
  }

  return log;
}

export async function createSaleInTxn(
  txn: SQLite.SQLiteDatabase,
  input: CreateSaleInput,
): Promise<SaleDetails> {
  assertActiveSubscriptionEntitlement('billing and creating invoices');
  assertStaffPermission('pos', 'creating bills and invoices');
  if (
    (input.billDiscountValue ?? 0) > 0 ||
    input.items.some((item) => (item.discountAmount ?? 0) > 0)
  ) {
    assertStaffPermission('discounts', 'applying discounts on invoices');
  }
  if (input.items.length === 0) {
    throw new Error('Add at least one item to create a bill.');
  }

  const now = nowIso();
  const saleDate = input.saleDate ?? now;

  // Idempotency guard against duplicate conversion/submission
  if (input.idempotencyKey) {
    const existingByIdem = await txn.getFirstAsync<RawSaleRow>(
      'SELECT * FROM sales WHERE idempotency_key = ? AND deleted_at IS NULL',
      input.idempotencyKey,
    );
    if (existingByIdem) {
      const items = await txn.getAllAsync<SaleItem>('SELECT * FROM sale_items WHERE sale_id = ?', existingByIdem.id);
      const payments = await txn.getAllAsync<SalePayment>('SELECT * FROM sale_payments WHERE sale_id = ?', existingByIdem.id);
      const auditLogs = await txn.getAllAsync<SaleAuditLog>('SELECT * FROM sale_audit_logs WHERE sale_id = ?', existingByIdem.id);
      return {
        sale: { ...existingByIdem, is_gst_invoice: Boolean(existingByIdem.is_gst_invoice) },
        items,
        payments,
        auditLogs,
      };
    }
  }

  const settings = await txn.getFirstAsync<{
    id: string;
    invoice_prefix: string;
    next_invoice_number: number;
    allow_negative_stock: number;
  }>(
    'SELECT id, invoice_prefix, next_invoice_number, allow_negative_stock FROM business_settings WHERE business_id = ?',
    input.businessId,
  );

  const allowNegativeStock = Boolean(settings?.allow_negative_stock ?? 0);
  const prefix = settings?.invoice_prefix || 'KX';
  const nextNum = settings?.next_invoice_number ?? 1;
  const invoiceNumber = `${prefix}-${String(nextNum).padStart(4, '0')}`;

  const baseTotals = calculatePosTotals({
    items: input.items,
    gstEnabled: input.gstEnabled,
    billDiscountType: input.billDiscountType,
    billDiscountValue: input.billDiscountValue,
    paidAmount: input.paymentMethod === 'credit' ? 0 : input.paidAmount,
  });

  // Resolve payment allocations (single or split)
  // Pending UPI legs are recorded for tracking/reconciliation, NOT counted toward paid_amount yet.
  let paymentLegs: PaymentAllocation[] = [];
  let pendingUpiAmount = 0;
  let verifiedPaidAmount = 0;

  if (input.payments && input.payments.length > 0) {
    const split = calculateSplitPayments(baseTotals.totalAmount, input.payments);
    for (const leg of split.paidLegs) {
      validateDigitalPaymentConfirmation(leg);
      if (leg.method === 'upi' && leg.verificationStatus === 'pending') {
        pendingUpiAmount = addMoney(pendingUpiAmount, leg.amount);
      } else {
        verifiedPaidAmount = addMoney(verifiedPaidAmount, leg.amount);
      }
    }
    paymentLegs = split.paidLegs;
  } else if (baseTotals.paidAmount > 0) {
    const singleMethod = input.paymentMethod === 'credit' ? 'cash' : input.paymentMethod;
    const verStatus =
      singleMethod === 'upi' || singleMethod === 'card'
        ? input.paymentVerificationStatus ?? 'pending'
        : 'verified';
    const leg: PaymentAllocation = {
      method: singleMethod,
      amount: baseTotals.paidAmount,
      referenceNo: input.referenceNo ?? null,
      verificationStatus: verStatus,
      verifiedAt: verStatus === 'verified' ? now : null,
      upiVpa: input.upiVpa ?? null,
      upiTrRef: input.upiTrRef ?? null,
      verifiedBy:
        verStatus === 'verified'
          ? input.verifiedBy ?? (singleMethod === 'upi' ? 'manual_cashier' : null)
          : null,
      verificationMethod:
        verStatus === 'verified' && singleMethod === 'upi'
          ? input.verificationMethod ?? (input.verifiedBy === 'merchant_gateway' ? 'GATEWAY' : 'MANUAL')
          : null,
      verifiedByStaffId:
        verStatus === 'verified' && singleMethod === 'upi'
          ? input.verifiedByStaffId ?? input.staffId ?? null
          : null,
    };
    validateDigitalPaymentConfirmation(leg);
    paymentLegs = [leg];
    if (singleMethod === 'upi' && verStatus === 'pending') {
      pendingUpiAmount = baseTotals.paidAmount;
    } else {
      verifiedPaidAmount = baseTotals.paidAmount;
    }
  }

  const paidAmount = verifiedPaidAmount;
  const dueAmount = Math.max(0, subtractMoney(baseTotals.totalAmount, paidAmount));
  const paymentStatus =
    baseTotals.totalAmount === 0 || dueAmount === 0
      ? 'paid'
      : paidAmount > 0
        ? 'partial'
        : 'unpaid';
  const genuineCreditDue = Math.max(0, subtractMoney(dueAmount, pendingUpiAmount));

  if (genuineCreditDue > 0 && !input.customerId) {
    throw new Error('Select a customer for credit or partial payment bills.');
  }

  // Validate quantities and aggregated stock per productId (prevents split duplicate lines from bypassing stock check)
  const requestedByProductId = new Map<string, { qty: number; productName: string }>();
  for (const line of baseTotals.lines) {
    if (!Number.isFinite(line.quantity) || line.quantity <= 0) {
      throw new Error(`Enter a valid quantity (> 0) for "${line.productName}".`);
    }
    if (!line.productId || !line.productId.trim()) continue;
    const prev = requestedByProductId.get(line.productId);
    requestedByProductId.set(line.productId, {
      qty: Number(((prev?.qty ?? 0) + line.quantity).toFixed(3)),
      productName: prev?.productName ?? line.productName,
    });
  }

  for (const [productId, reqInfo] of requestedByProductId.entries()) {
    const prod = await txn.getFirstAsync<{
      id: string;
      name: string;
      unit: string;
      current_stock: number;
    }>(
      'SELECT id, name, unit, current_stock FROM products WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
      productId,
      input.businessId,
    );
    if (!prod) {
      throw new Error(`Product "${reqInfo.productName}" is no longer available.`);
    }
    const nextStock = Number((prod.current_stock - reqInfo.qty).toFixed(3));
    if (!allowNegativeStock && nextStock < 0) {
      throw new Error(
        `Insufficient stock for ${prod.name}. Available: ${prod.current_stock} ${prod.unit}, Requested: ${reqInfo.qty}`,
      );
    }
  }

  const saleId = generateId();
  const saleIdem = input.idempotencyKey ?? `sale:${saleId}`;
  const sale: Sale = {
    id: saleId,
    business_id: input.businessId,
    customer_id: input.customerId ?? null,
    customer_name: input.customerName ?? null,
    invoice_number: invoiceNumber,
    sale_date: saleDate,
    is_gst_invoice: input.gstEnabled,
    subtotal: baseTotals.subtotal,
    discount_amount: baseTotals.totalDiscount,
    tax_amount: baseTotals.taxAmount,
    total_amount: baseTotals.totalAmount,
    paid_amount: paidAmount,
    due_amount: dueAmount,
    payment_status: paymentStatus,
    status: 'completed',
    notes: input.notes?.trim() || null,
    staff_id: input.staffId ?? null,
    staff_name: input.staffName ?? null,
    quotation_id: input.quotationId ?? null,
    delivery_order_id: input.deliveryOrderId ?? null,
    cash_received: input.cashReceived ?? null,
    change_returned: input.changeReturned ?? null,
    edited_at: null,
    edit_count: 0,
    idempotency_key: saleIdem,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    sync_status: 'pending',
  };

  await txn.runAsync(
    `INSERT INTO sales (
      id, business_id, customer_id, customer_name, invoice_number, sale_date, is_gst_invoice,
      subtotal, discount_amount, tax_amount, total_amount, paid_amount, due_amount,
      payment_status, status, notes, staff_id, staff_name, quotation_id, delivery_order_id,
      cash_received, change_returned, edited_at, edit_count,
      idempotency_key, created_at, updated_at, deleted_at, sync_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, NULL, 'pending')`,
    sale.id,
    sale.business_id,
    sale.customer_id,
    sale.customer_name,
    sale.invoice_number,
    sale.sale_date,
    sale.is_gst_invoice ? 1 : 0,
    sale.subtotal,
    sale.discount_amount,
    sale.tax_amount,
    sale.total_amount,
    sale.paid_amount,
    sale.due_amount,
    sale.payment_status,
    sale.notes,
    sale.staff_id ?? null,
    sale.staff_name ?? null,
    sale.quotation_id ?? null,
    sale.delivery_order_id ?? null,
    sale.cash_received ?? null,
    sale.change_returned ?? null,
    sale.idempotency_key,
    sale.created_at,
    sale.updated_at,
  );

  await enqueueOutbox(txn, {
    businessId: input.businessId,
    tableName: 'sales',
    recordId: sale.id,
    operation: 'upsert',
    idempotencyKey: saleIdem,
    payload: { ...sale, sync_status: undefined },
  });

  const createdItems: SaleItem[] = [];
  for (const line of baseTotals.lines) {
    const itemId = generateId();
    const saleItem: SaleItem = {
      id: itemId,
      business_id: input.businessId,
      sale_id: saleId,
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
    createdItems.push(saleItem);

    await txn.runAsync(
      `INSERT INTO sale_items (
        id, business_id, sale_id, product_id, product_name, unit, quantity, unit_price,
        purchase_cost, discount_amount, tax_rate, tax_amount, line_total, created_at, updated_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      saleItem.id,
      saleItem.business_id,
      saleItem.sale_id,
      saleItem.product_id,
      saleItem.product_name,
      saleItem.unit,
      saleItem.quantity,
      saleItem.unit_price,
      saleItem.purchase_cost,
      saleItem.discount_amount,
      saleItem.tax_rate,
      saleItem.tax_amount,
      saleItem.line_total,
      now,
      now,
    );

    await enqueueOutbox(txn, {
      businessId: input.businessId,
      tableName: 'sale_items',
      recordId: saleItem.id,
      operation: 'upsert',
      payload: { ...saleItem, sync_status: undefined },
    });

    // Deduct stock and record inventory movement when linked to a catalog product
    const prod = saleItem.product_id
      ? await txn.getFirstAsync<Record<string, unknown>>(
          'SELECT * FROM products WHERE id = ?',
          saleItem.product_id,
        )
      : null;
    if (prod) {
      const currentStock = Number(prod.current_stock ?? 0);
      const nextStock = Number((currentStock - line.quantity).toFixed(3));
      await txn.runAsync(
        `UPDATE products SET current_stock = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
        nextStock,
        now,
        line.productId,
      );
      await enqueueOutbox(txn, {
        businessId: input.businessId,
        tableName: 'products',
        recordId: line.productId,
        operation: 'upsert',
        payload: {
          ...prod,
          current_stock: nextStock,
          is_active: Boolean(prod.is_active),
          updated_at: now,
          sync_status: undefined,
        },
      });

      const movId = generateId();
      const movIdem = `mov:sale:${saleId}:${itemId}`;
      await txn.runAsync(
        `INSERT INTO inventory_movements (
          id, business_id, product_id, movement_type, quantity_delta, stock_after, unit_cost,
          reference_type, reference_id, notes, idempotency_key, created_at, updated_at, sync_status
        ) VALUES (?, ?, ?, 'sale', ?, ?, ?, 'sale', ?, ?, ?, ?, ?, 'pending')`,
        movId,
        input.businessId,
        line.productId,
        -line.quantity,
        nextStock,
        line.purchaseCost,
        saleId,
        `Invoice ${invoiceNumber}`,
        movIdem,
        now,
        now,
      );

      await enqueueOutbox(txn, {
        businessId: input.businessId,
        tableName: 'inventory_movements',
        recordId: movId,
        operation: 'upsert',
        idempotencyKey: movIdem,
        payload: {
          id: movId,
          business_id: input.businessId,
          product_id: line.productId,
          movement_type: 'sale',
          quantity_delta: -line.quantity,
          stock_after: nextStock,
          unit_cost: line.purchaseCost,
          reference_type: 'sale',
          reference_id: saleId,
          notes: `Invoice ${invoiceNumber}`,
          idempotency_key: movIdem,
          created_at: now,
          updated_at: now,
        },
      });

      const minLevel = Number(prod.min_stock_level ?? 0);
      if (nextStock <= 0 || nextStock <= minLevel) {
        const notifType = nextStock <= 0 ? 'out_of_stock' : 'low_stock';
        const periodDate = toDateInputString();
        const title = nextStock <= 0 ? `Out of Stock: ${line.productName}` : `Low Stock: ${line.productName}`;
        const body =
          nextStock <= 0
            ? `${line.productName} is now out of stock after invoice ${invoiceNumber}.`
            : `${line.productName} is down to ${nextStock} ${line.unit} (min ${minLevel}).`;
        await createNotificationWithConn(txn, {
          businessId: input.businessId,
          type: notifType,
          title,
          body,
          entityType: 'product',
          entityId: line.productId,
          eventKey: buildStockAlertEventKey(notifType, line.productId, periodDate),
          periodDate,
        });
      }
    }
  }

  // Record individual payment legs
  const payments: SalePayment[] = [];
  for (const leg of paymentLegs) {
    const payId = generateId();
    const payIdem = `spay:${saleId}:${payId}`;
    const verStatus = leg.verificationStatus ?? 'verified';
    const verMethod: UpiVerificationMethod | null =
      verStatus === 'verified' && leg.method === 'upi'
        ? leg.verificationMethod ?? (leg.verifiedBy === 'merchant_gateway' ? 'GATEWAY' : 'MANUAL')
        : null;
    const verStaffId =
      verStatus === 'verified' && leg.method === 'upi'
        ? leg.verifiedByStaffId ?? input.staffId ?? null
        : null;
    const payment: SalePayment = {
      id: payId,
      business_id: input.businessId,
      sale_id: saleId,
      customer_id: input.customerId ?? null,
      amount: roundMoney(leg.amount),
      payment_method: leg.method,
      reference_no: leg.referenceNo?.trim() || null,
      payment_date: saleDate,
      notes:
        verStatus === 'pending'
          ? `Pending UPI settlement (${leg.upiTrRef || leg.referenceNo || invoiceNumber})`
          : verMethod === 'MANUAL'
            ? `Manually Verified by Shopkeeper${leg.referenceNo?.trim() ? ` (UTR: ${leg.referenceNo.trim()})` : ''}`
            : `Payment for ${invoiceNumber}`,
      verification_status: verStatus,
      verified_at: verStatus === 'verified' ? leg.verifiedAt ?? now : null,
      upi_vpa: leg.upiVpa ?? null,
      upi_tr_ref: leg.upiTrRef ?? null,
      verified_by:
        verStatus === 'verified'
          ? leg.verifiedBy ?? (leg.method === 'upi' ? 'manual_cashier' : null)
          : null,
      verification_method: verMethod,
      verified_by_staff_id: verStaffId,
      idempotency_key: payIdem,
      created_at: now,
      updated_at: now,
      sync_status: 'pending',
    };
    payments.push(payment);

    await txn.runAsync(
      `INSERT INTO sale_payments (
        id, business_id, sale_id, customer_id, amount, payment_method, reference_no,
        payment_date, notes, verification_status, verified_at, upi_vpa, upi_tr_ref, verified_by,
        verification_method, verified_by_staff_id,
        idempotency_key, created_at, updated_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      payment.id,
      payment.business_id,
      payment.sale_id,
      payment.customer_id,
      payment.amount,
      payment.payment_method,
      payment.reference_no,
      payment.payment_date,
      payment.notes,
      payment.verification_status ?? 'verified',
      payment.verified_at ?? null,
      payment.upi_vpa ?? null,
      payment.upi_tr_ref ?? null,
      payment.verified_by ?? null,
      payment.verification_method ?? null,
      payment.verified_by_staff_id ?? null,
      payment.idempotency_key,
      now,
      now,
    );

    await enqueueOutbox(txn, {
      businessId: input.businessId,
      tableName: 'sale_payments',
      recordId: payment.id,
      operation: 'upsert',
      idempotencyKey: payIdem,
      payload: { ...payment, sync_status: undefined },
    });
  }

  // Record customer udhaar ledger entry only for credit balance (excluding pending UPI scans)
  if (genuineCreditDue > 0 && input.customerId) {
    const cust = await txn.getFirstAsync<Record<string, unknown>>(
      'SELECT * FROM customers WHERE id = ? AND business_id = ?',
      input.customerId,
      input.businessId,
    );
    if (cust) {
      const nextBalance = addMoney(Number(cust.current_balance ?? 0), genuineCreditDue);
      await txn.runAsync(
        `UPDATE customers SET current_balance = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
        nextBalance,
        now,
        input.customerId,
      );
      await enqueueOutbox(txn, {
        businessId: input.businessId,
        tableName: 'customers',
        recordId: input.customerId,
        operation: 'upsert',
        payload: { ...cust, current_balance: nextBalance, updated_at: now, sync_status: undefined },
      });

      const ledgerId = generateId();
      const ledgerIdem = `cledger:sale:${saleId}`;
      await txn.runAsync(
        `INSERT INTO customer_ledger (
          id, business_id, customer_id, entry_type, direction, amount, balance_after,
          payment_method, reference_type, reference_id, entry_date, notes,
          idempotency_key, created_at, updated_at, sync_status
        ) VALUES (?, ?, ?, 'sale', 'debit', ?, ?, 'credit', 'sale', ?, ?, ?, ?, ?, ?, 'pending')`,
        ledgerId,
        input.businessId,
        input.customerId,
        genuineCreditDue,
        nextBalance,
        saleId,
        saleDate,
        `Credit due on ${invoiceNumber}`,
        ledgerIdem,
        now,
        now,
      );
      await enqueueOutbox(txn, {
        businessId: input.businessId,
        tableName: 'customer_ledger',
        recordId: ledgerId,
        operation: 'upsert',
        idempotencyKey: ledgerIdem,
        payload: {
          id: ledgerId,
          business_id: input.businessId,
          customer_id: input.customerId,
          entry_type: 'sale',
          direction: 'debit',
          amount: genuineCreditDue,
          balance_after: nextBalance,
          payment_method: 'credit',
          reference_type: 'sale',
          reference_id: saleId,
          entry_date: saleDate,
          notes: `Credit due on ${invoiceNumber}`,
          idempotency_key: ledgerIdem,
          created_at: now,
          updated_at: now,
        },
      });
    }
  }

  // Increment invoice counter
  if (settings) {
    await txn.runAsync(
      `UPDATE business_settings SET next_invoice_number = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      nextNum + 1,
      now,
      settings.id,
    );
    const updatedSettings = await txn.getFirstAsync<Record<string, unknown>>(
      'SELECT * FROM business_settings WHERE id = ?',
      settings.id,
    );
    if (updatedSettings) {
      await enqueueOutbox(txn, {
        businessId: input.businessId,
        tableName: 'business_settings',
        recordId: settings.id,
        operation: 'upsert',
        payload: {
          ...updatedSettings,
          gst_enabled: Boolean(updatedSettings.gst_enabled),
          allow_negative_stock: Boolean(updatedSettings.allow_negative_stock),
          sync_status: undefined,
        },
      });
    }
  }

  const auditLog = await appendSaleAuditAndActivity(txn, {
    businessId: input.businessId,
    saleId: sale.id,
    action: 'created',
    staffId: input.staffId,
    staffName: input.staffName,
    previousTotal: null,
    newTotal: sale.total_amount,
    summary: `Created invoice ${invoiceNumber} (${sale.total_amount.toFixed(2)})`,
    details: {
      itemCount: createdItems.length,
      paymentCount: payments.length,
      dueAmount,
    },
    now,
  });

  return { sale, items: createdItems, payments, auditLogs: [auditLog] };
}

export async function createSale(input: CreateSaleInput): Promise<SaleDetails> {
  return withDbTransaction(
    async (txn) => createSaleInTxn(txn, input),
    input.idempotencyKey ? { dedupeKey: input.idempotencyKey } : undefined,
  );
}

type RawSaleRow = Omit<Sale, 'is_gst_invoice'> & { is_gst_invoice: number };

export async function listSales(
  businessId: string,
  options?: { status?: 'all' | 'completed' | 'returned' | 'cancelled'; search?: string; limit?: number },
): Promise<Sale[]> {
  const db = await getDatabase();
  const clauses = ['business_id = ?', 'deleted_at IS NULL'];
  const params: (string | number)[] = [businessId];

  if (options?.status && options.status !== 'all') {
    clauses.push('status = ?');
    params.push(options.status);
  }
  if (options?.search && options.search.trim()) {
    const q = `%${options.search.trim()}%`;
    clauses.push('(invoice_number LIKE ? OR customer_name LIKE ? OR staff_name LIKE ?)');
    params.push(q, q, q);
  }

  const rows = await db.getAllAsync<RawSaleRow>(
    `SELECT * FROM sales WHERE ${clauses.join(' AND ')} ORDER BY sale_date DESC, created_at DESC LIMIT ?`,
    ...params,
    options?.limit ?? 150,
  );
  return rows.map((r) => ({ ...r, is_gst_invoice: Boolean(r.is_gst_invoice) }));
}

export async function getSaleDetails(saleId: string): Promise<SaleDetails | null> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<RawSaleRow>(
    'SELECT * FROM sales WHERE id = ? AND deleted_at IS NULL',
    saleId,
  );
  if (!row) return null;

  const items = await db.getAllAsync<SaleItem>('SELECT * FROM sale_items WHERE sale_id = ?', saleId);
  const payments = await db.getAllAsync<SalePayment>(
    'SELECT * FROM sale_payments WHERE sale_id = ? ORDER BY payment_date DESC',
    saleId,
  );
  const auditLogs = await db.getAllAsync<SaleAuditLog>(
    'SELECT * FROM sale_audit_logs WHERE sale_id = ? ORDER BY created_at DESC',
    saleId,
  );
  return {
    sale: { ...row, is_gst_invoice: Boolean(row.is_gst_invoice) },
    items,
    payments,
    auditLogs,
  };
}

export interface EditSaleInput {
  businessId: string;
  saleId: string;
  items: PosCartItemInput[];
  gstEnabled: boolean;
  billDiscountType: 'flat' | 'percent';
  billDiscountValue: number;
  notes?: string | null;
  editReason: string;
  staffId?: string | null;
  staffName?: string | null;
}

/**
 * Edits an existing completed invoice safely inside a single transaction:
 * - Restores previous item stock & deducts updated item stock (recording adjustment movements)
 * - Preserves existing payment receipts and adjusts remaining due + customer_ledger via an adjustment entry
 * - Writes an immutable `sale_audit_logs` snapshot of before/after values.
 */
export async function editSale(input: EditSaleInput): Promise<SaleDetails> {
  assertActiveSubscriptionEntitlement('editing invoices');
  assertStaffPermission('edit_invoice', 'editing invoices');
  if (input.items.length === 0) {
    throw new Error('Invoice must contain at least one item.');
  }

  const now = nowIso();

  return withDbTransaction(async (txn) => {
    const existingRow = await txn.getFirstAsync<RawSaleRow>(
      'SELECT * FROM sales WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
      input.saleId,
      input.businessId,
    );
    if (!existingRow) throw new Error('Invoice not found');
    if (existingRow.status !== 'completed') {
      throw new Error(`Cannot edit a ${existingRow.status} invoice.`);
    }

    const settings = await txn.getFirstAsync<{ allow_negative_stock: number }>(
      'SELECT allow_negative_stock FROM business_settings WHERE business_id = ?',
      input.businessId,
    );
    const allowNegativeStock = Boolean(settings?.allow_negative_stock ?? 0);

    const oldItems = await txn.getAllAsync<SaleItem>(
      'SELECT * FROM sale_items WHERE sale_id = ?',
      existingRow.id,
    );

    // 1. Restore old quantities back to inventory before applying updated quantities
    for (const oldItem of oldItems) {
      if (!oldItem.product_id) continue;
      const prod = await txn.getFirstAsync<Record<string, unknown>>(
        'SELECT * FROM products WHERE id = ?',
        oldItem.product_id,
      );
      if (prod) {
        const nextStock = Number((Number(prod.current_stock ?? 0) + oldItem.quantity).toFixed(3));
        await txn.runAsync(
          `UPDATE products SET current_stock = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
          nextStock,
          now,
          oldItem.product_id,
        );
        await enqueueOutbox(txn, {
          businessId: input.businessId,
          tableName: 'products',
          recordId: oldItem.product_id,
          operation: 'upsert',
          payload: {
            ...prod,
            current_stock: nextStock,
            is_active: Boolean(prod.is_active),
            updated_at: now,
            sync_status: undefined,
          },
        });
        const movId = generateId();
        const movIdem = `mov:edit-rev:${existingRow.id}:${oldItem.id}:${now}`;
        await txn.runAsync(
          `INSERT INTO inventory_movements (
            id, business_id, product_id, movement_type, quantity_delta, stock_after, unit_cost,
            reference_type, reference_id, notes, idempotency_key, created_at, updated_at, sync_status
          ) VALUES (?, ?, ?, 'adjustment_in', ?, ?, ?, 'sale_edit', ?, ?, ?, ?, ?, 'pending')`,
          movId,
          input.businessId,
          oldItem.product_id,
          oldItem.quantity,
          nextStock,
          oldItem.purchase_cost,
          existingRow.id,
          `Edit reversal on ${existingRow.invoice_number}`,
          movIdem,
          now,
          now,
        );
        await enqueueOutbox(txn, {
          businessId: input.businessId,
          tableName: 'inventory_movements',
          recordId: movId,
          operation: 'upsert',
          idempotencyKey: movIdem,
          payload: {
            id: movId,
            business_id: input.businessId,
            product_id: oldItem.product_id,
            movement_type: 'adjustment_in',
            quantity_delta: oldItem.quantity,
            stock_after: nextStock,
            unit_cost: oldItem.purchase_cost,
            reference_type: 'sale_edit',
            reference_id: existingRow.id,
            notes: `Edit reversal on ${existingRow.invoice_number}`,
            idempotency_key: movIdem,
            created_at: now,
            updated_at: now,
          },
        });
      }
    }

    const pendingUpiRow = await txn.getFirstAsync<{ pending_sum: number }>(
      `SELECT COALESCE(SUM(amount), 0) as pending_sum
       FROM sale_payments
       WHERE sale_id = ? AND business_id = ? AND payment_method = 'upi' AND verification_status = 'pending' AND amount > 0`,
      existingRow.id,
      input.businessId,
    );
    const pendingUpiSum = roundMoney(Number(pendingUpiRow?.pending_sum ?? 0));

    // 2. Compute new totals keeping paid_amount clamped cleanly to new total
    const newTotals = calculatePosTotals({
      items: input.items,
      gstEnabled: input.gstEnabled,
      billDiscountType: input.billDiscountType,
      billDiscountValue: input.billDiscountValue,
      paidAmount: existingRow.paid_amount,
    });
    const overpaidDelta = Math.max(0, subtractMoney(existingRow.paid_amount, newTotals.totalAmount));
    const genuineCreditDueNew = Math.max(0, subtractMoney(newTotals.dueAmount, pendingUpiSum));
    const genuineCreditDueOld = Math.max(0, subtractMoney(existingRow.due_amount, pendingUpiSum));

    if (genuineCreditDueNew > 0 && !existingRow.customer_id) {
      throw new Error('Cannot increase total above paid amount on a walk-in bill without a customer.');
    }

    // 3. Delete old items locally AND enqueue cloud deletes, then validate & deduct updated stock
    await txn.runAsync('DELETE FROM sale_items WHERE sale_id = ?', existingRow.id);
    for (const oldItem of oldItems) {
      await enqueueOutbox(txn, {
        businessId: input.businessId,
        tableName: 'sale_items',
        recordId: oldItem.id,
        operation: 'delete',
        idempotencyKey: `del:sale_item:${oldItem.id}:${now}`,
        payload: {
          id: oldItem.id,
          business_id: input.businessId,
          sale_id: existingRow.id,
          updated_at: now,
        },
      });
    }

    const newItems: SaleItem[] = [];
    for (const line of newTotals.lines) {
      if (!Number.isFinite(line.quantity) || line.quantity <= 0) {
        throw new Error(`Enter a valid quantity (> 0) for "${line.productName}".`);
      }
      const prod = await txn.getFirstAsync<Record<string, unknown>>(
        'SELECT * FROM products WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
        line.productId,
        input.businessId,
      );
      if (!prod) {
        throw new Error(`Product "${line.productName}" not found.`);
      }
      const nextStock = Number((Number(prod.current_stock ?? 0) - line.quantity).toFixed(3));
      if (!allowNegativeStock && nextStock < 0) {
        throw new Error(`Insufficient stock for ${line.productName}. Available: ${prod.current_stock}`);
      }

      await txn.runAsync(
        `UPDATE products SET current_stock = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
        nextStock,
        now,
        line.productId,
      );
      await enqueueOutbox(txn, {
        businessId: input.businessId,
        tableName: 'products',
        recordId: line.productId,
        operation: 'upsert',
        payload: {
          ...prod,
          current_stock: nextStock,
          is_active: Boolean(prod.is_active),
          updated_at: now,
          sync_status: undefined,
        },
      });

      const itemId = generateId();
      const saleItem: SaleItem = {
        id: itemId,
        business_id: input.businessId,
        sale_id: existingRow.id,
        product_id: line.productId,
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
      newItems.push(saleItem);

      await txn.runAsync(
        `INSERT INTO sale_items (
          id, business_id, sale_id, product_id, product_name, unit, quantity, unit_price,
          purchase_cost, discount_amount, tax_rate, tax_amount, line_total, created_at, updated_at, sync_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        saleItem.id,
        saleItem.business_id,
        saleItem.sale_id,
        saleItem.product_id,
        saleItem.product_name,
        saleItem.unit,
        saleItem.quantity,
        saleItem.unit_price,
        saleItem.purchase_cost,
        saleItem.discount_amount,
        saleItem.tax_rate,
        saleItem.tax_amount,
        saleItem.line_total,
        now,
        now,
      );
      await enqueueOutbox(txn, {
        businessId: input.businessId,
        tableName: 'sale_items',
        recordId: saleItem.id,
        operation: 'upsert',
        payload: { ...saleItem, sync_status: undefined },
      });

      const movId = generateId();
      const movIdem = `mov:edit-new:${existingRow.id}:${itemId}:${now}`;
      await txn.runAsync(
        `INSERT INTO inventory_movements (
          id, business_id, product_id, movement_type, quantity_delta, stock_after, unit_cost,
          reference_type, reference_id, notes, idempotency_key, created_at, updated_at, sync_status
        ) VALUES (?, ?, ?, 'adjustment_out', ?, ?, ?, 'sale_edit', ?, ?, ?, ?, ?, 'pending')`,
        movId,
        input.businessId,
        line.productId,
        -line.quantity,
        nextStock,
        line.purchaseCost,
        existingRow.id,
        `Edited invoice ${existingRow.invoice_number}`,
        movIdem,
        now,
        now,
      );
      await enqueueOutbox(txn, {
        businessId: input.businessId,
        tableName: 'inventory_movements',
        recordId: movId,
        operation: 'upsert',
        idempotencyKey: movIdem,
        payload: {
          id: movId,
          business_id: input.businessId,
          product_id: line.productId,
          movement_type: 'adjustment_out',
          quantity_delta: -line.quantity,
          stock_after: nextStock,
          unit_cost: line.purchaseCost,
          reference_type: 'sale_edit',
          reference_id: existingRow.id,
          notes: `Edited invoice ${existingRow.invoice_number}`,
          idempotency_key: movIdem,
          created_at: now,
          updated_at: now,
        },
      });
    }

    // 4. Reconcile customer due delta with an immutable adjustment ledger entry
    const dueDelta = subtractMoney(genuineCreditDueNew, genuineCreditDueOld);
    if (Math.abs(dueDelta) > 0 && existingRow.customer_id) {
      const cust = await txn.getFirstAsync<Record<string, unknown>>(
        'SELECT * FROM customers WHERE id = ?',
        existingRow.customer_id,
      );
      if (cust) {
        const nextBalance = addMoney(Number(cust.current_balance ?? 0), dueDelta);
        await txn.runAsync(
          `UPDATE customers SET current_balance = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
          nextBalance,
          now,
          existingRow.customer_id,
        );
        await enqueueOutbox(txn, {
          businessId: input.businessId,
          tableName: 'customers',
          recordId: existingRow.customer_id,
          operation: 'upsert',
          payload: { ...cust, current_balance: nextBalance, updated_at: now, sync_status: undefined },
        });

        const ledgerId = generateId();
        const ledgerIdem = `cledger:edit:${existingRow.id}:${now}`;
        const direction = dueDelta > 0 ? 'debit' : 'credit';
        const absDelta = Math.abs(dueDelta);
        const adjNote = `Invoice ${existingRow.invoice_number} edit adjustment (${input.editReason})`;
        await txn.runAsync(
          `INSERT INTO customer_ledger (
            id, business_id, customer_id, entry_type, direction, amount, balance_after,
            payment_method, reference_type, reference_id, entry_date, notes,
            idempotency_key, created_at, updated_at, sync_status
          ) VALUES (?, ?, ?, 'adjustment', ?, ?, ?, NULL, 'sale', ?, ?, ?, ?, ?, ?, 'pending')`,
          ledgerId,
          input.businessId,
          existingRow.customer_id,
          direction,
          absDelta,
          nextBalance,
          existingRow.id,
          now,
          adjNote,
          ledgerIdem,
          now,
          now,
        );
        await enqueueOutbox(txn, {
          businessId: input.businessId,
          tableName: 'customer_ledger',
          recordId: ledgerId,
          operation: 'upsert',
          idempotencyKey: ledgerIdem,
          payload: {
            id: ledgerId,
            business_id: input.businessId,
            customer_id: existingRow.customer_id,
            entry_type: 'adjustment',
            direction,
            amount: absDelta,
            balance_after: nextBalance,
            payment_method: null,
            reference_type: 'sale',
            reference_id: existingRow.id,
            entry_date: now,
            notes: adjNote,
            idempotency_key: ledgerIdem,
            created_at: now,
            updated_at: now,
          },
        });
      }
    }

    const nextEditCount = (existingRow.edit_count ?? 0) + 1;
    const nextNotes = input.notes !== undefined ? input.notes?.trim() || null : existingRow.notes;

    await txn.runAsync(
      `UPDATE sales SET
        is_gst_invoice = ?, subtotal = ?, discount_amount = ?, tax_amount = ?,
        total_amount = ?, paid_amount = ?, due_amount = ?, payment_status = ?, notes = ?,
        edited_at = ?, edit_count = ?, updated_at = ?, sync_status = 'pending'
       WHERE id = ?`,
      input.gstEnabled ? 1 : 0,
      newTotals.subtotal,
      newTotals.totalDiscount,
      newTotals.taxAmount,
      newTotals.totalAmount,
      newTotals.paidAmount,
      newTotals.dueAmount,
      newTotals.paymentStatus,
      nextNotes,
      now,
      nextEditCount,
      now,
      existingRow.id,
    );

    const updatedRow = await txn.getFirstAsync<RawSaleRow>('SELECT * FROM sales WHERE id = ?', existingRow.id);
    const updatedSale: Sale = {
      ...(updatedRow ?? existingRow),
      is_gst_invoice: Boolean((updatedRow ?? existingRow).is_gst_invoice),
    };

    await enqueueOutbox(txn, {
      businessId: input.businessId,
      tableName: 'sales',
      recordId: updatedSale.id,
      operation: 'upsert',
      payload: { ...updatedSale, sync_status: undefined },
    });

    await appendSaleAuditAndActivity(txn, {
      businessId: input.businessId,
      saleId: updatedSale.id,
      action: 'edited',
      staffId: input.staffId,
      staffName: input.staffName,
      previousTotal: existingRow.total_amount,
      newTotal: updatedSale.total_amount,
      summary: `Edited ${updatedSale.invoice_number}: ${input.editReason} (${existingRow.total_amount.toFixed(2)} -> ${updatedSale.total_amount.toFixed(2)})${overpaidDelta > 0 ? ` | Paid clamped by ${overpaidDelta.toFixed(2)}` : ''}`,
      details: {
        reason: input.editReason,
        previousItems: oldItems.map((i) => ({ name: i.product_name, qty: i.quantity, total: i.line_total })),
        newItems: newItems.map((i) => ({ name: i.product_name, qty: i.quantity, total: i.line_total })),
      },
      now,
    });

    const payments = await txn.getAllAsync<SalePayment>(
      'SELECT * FROM sale_payments WHERE sale_id = ? ORDER BY payment_date DESC',
      updatedSale.id,
    );
    const auditLogs = await txn.getAllAsync<SaleAuditLog>(
      'SELECT * FROM sale_audit_logs WHERE sale_id = ? ORDER BY created_at DESC',
      updatedSale.id,
    );

    return { sale: updatedSale, items: newItems, payments, auditLogs };
  });
}

export async function reverseSale(params: {
  businessId: string;
  saleId: string;
  targetStatus: 'returned' | 'cancelled';
  reason?: string;
  staffId?: string | null;
  staffName?: string | null;
}): Promise<void> {
  assertActiveSubscriptionEntitlement('returning or cancelling invoices');
  assertStaffPermission('cancel_bill', 'returning or cancelling invoices');
  const now = nowIso();
  await withDbTransaction(async (txn) => {
    const sale = await txn.getFirstAsync<RawSaleRow>(
      'SELECT * FROM sales WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
      params.saleId,
      params.businessId,
    );
    if (!sale) throw new Error('Invoice not found');
    if (sale.status !== 'completed') {
      throw new Error(`Invoice is already ${sale.status}`);
    }

    const items = await txn.getAllAsync<SaleItem>('SELECT * FROM sale_items WHERE sale_id = ?', sale.id);

    for (const item of items) {
      if (!item.product_id) continue;
      const prod = await txn.getFirstAsync<Record<string, unknown>>(
        'SELECT * FROM products WHERE id = ?',
        item.product_id,
      );
      if (prod) {
        const nextStock = Number((Number(prod.current_stock ?? 0) + item.quantity).toFixed(3));
        await txn.runAsync(
          `UPDATE products SET current_stock = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
          nextStock,
          now,
          item.product_id,
        );
        await enqueueOutbox(txn, {
          businessId: params.businessId,
          tableName: 'products',
          recordId: item.product_id,
          operation: 'upsert',
          payload: {
            ...prod,
            current_stock: nextStock,
            is_active: Boolean(prod.is_active),
            updated_at: now,
            sync_status: undefined,
          },
        });

        const movId = generateId();
        const movIdem = `mov:${params.targetStatus}:${sale.id}:${item.id}`;
        await txn.runAsync(
          `INSERT INTO inventory_movements (
            id, business_id, product_id, movement_type, quantity_delta, stock_after, unit_cost,
            reference_type, reference_id, notes, idempotency_key, created_at, updated_at, sync_status
          ) VALUES (?, ?, ?, 'sale_return', ?, ?, ?, 'sale', ?, ?, ?, ?, ?, 'pending')`,
          movId,
          params.businessId,
          item.product_id,
          item.quantity,
          nextStock,
          item.purchase_cost,
          sale.id,
          `${params.targetStatus === 'returned' ? 'Sales return' : 'Cancelled'}: ${sale.invoice_number}`,
          movIdem,
          now,
          now,
        );
        await enqueueOutbox(txn, {
          businessId: params.businessId,
          tableName: 'inventory_movements',
          recordId: movId,
          operation: 'upsert',
          idempotencyKey: movIdem,
          payload: {
            id: movId,
            business_id: params.businessId,
            product_id: item.product_id,
            movement_type: 'sale_return',
            quantity_delta: item.quantity,
            stock_after: nextStock,
            unit_cost: item.purchase_cost,
            reference_type: 'sale',
            reference_id: sale.id,
            notes: `${params.targetStatus}: ${sale.invoice_number}`,
            idempotency_key: movIdem,
            created_at: now,
            updated_at: now,
          },
        });
      }
    }

    // Void any unverified pending UPI legs BEFORE computing credit reversal so pending UPI never reverses unrelated customer balance
    const pendingPayments = await txn.getAllAsync<SalePayment>(
      `SELECT * FROM sale_payments
       WHERE sale_id = ? AND business_id = ? AND payment_method = 'upi' AND verification_status = 'pending' AND amount > 0`,
      sale.id,
      params.businessId,
    );
    let pendingUpiSum = 0;
    for (const p of pendingPayments) {
      pendingUpiSum = addMoney(pendingUpiSum, p.amount);
      const voidNote = `Voided on bill ${params.targetStatus}`;
      await txn.runAsync(
        `UPDATE sale_payments SET amount = 0, notes = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
        voidNote,
        now,
        p.id,
      );
      await enqueueOutbox(txn, {
        businessId: params.businessId,
        tableName: 'sale_payments',
        recordId: p.id,
        operation: 'upsert',
        payload: { ...p, amount: 0, notes: voidNote, updated_at: now, sync_status: undefined },
      });
    }

    const creditDueToReverse = Math.max(0, subtractMoney(sale.due_amount, pendingUpiSum));
    if (creditDueToReverse > 0 && sale.customer_id) {
      const cust = await txn.getFirstAsync<Record<string, unknown>>(
        'SELECT * FROM customers WHERE id = ?',
        sale.customer_id,
      );
      if (cust) {
        const nextBalance = subtractMoney(Number(cust.current_balance ?? 0), creditDueToReverse);
        await txn.runAsync(
          `UPDATE customers SET current_balance = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
          nextBalance,
          now,
          sale.customer_id,
        );
        await enqueueOutbox(txn, {
          businessId: params.businessId,
          tableName: 'customers',
          recordId: sale.customer_id,
          operation: 'upsert',
          payload: { ...cust, current_balance: nextBalance, updated_at: now, sync_status: undefined },
        });

        const ledgerId = generateId();
        const ledgerIdem = `cledger:rev:${sale.id}`;
        await txn.runAsync(
          `INSERT INTO customer_ledger (
            id, business_id, customer_id, entry_type, direction, amount, balance_after,
            payment_method, reference_type, reference_id, entry_date, notes,
            idempotency_key, created_at, updated_at, sync_status
          ) VALUES (?, ?, ?, 'return', 'credit', ?, ?, NULL, 'sale', ?, ?, ?, ?, ?, ?, 'pending')`,
          ledgerId,
          params.businessId,
          sale.customer_id,
          creditDueToReverse,
          nextBalance,
          sale.id,
          now,
          `Reversal for ${params.targetStatus} ${sale.invoice_number}`,
          ledgerIdem,
          now,
          now,
        );
        await enqueueOutbox(txn, {
          businessId: params.businessId,
          tableName: 'customer_ledger',
          recordId: ledgerId,
          operation: 'upsert',
          idempotencyKey: ledgerIdem,
          payload: {
            id: ledgerId,
            business_id: params.businessId,
            customer_id: sale.customer_id,
            entry_type: 'return',
            direction: 'credit',
            amount: creditDueToReverse,
            balance_after: nextBalance,
            payment_method: null,
            reference_type: 'sale',
            reference_id: sale.id,
            entry_date: now,
            notes: `Reversal for ${params.targetStatus} ${sale.invoice_number}`,
            idempotency_key: ledgerIdem,
            created_at: now,
            updated_at: now,
          },
        });
      }
    }

    const updatedNotes = params.reason ? `${sale.notes ? `${sale.notes} | ` : ''}${params.reason}` : sale.notes;
    await txn.runAsync(
      `UPDATE sales SET status = ?, notes = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      params.targetStatus,
      updatedNotes,
      now,
      sale.id,
    );

    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'sales',
      recordId: sale.id,
      operation: 'upsert',
      payload: {
        ...sale,
        is_gst_invoice: Boolean(sale.is_gst_invoice),
        status: params.targetStatus,
        notes: updatedNotes,
        updated_at: now,
        sync_status: undefined,
      },
    });

    await appendSaleAuditAndActivity(txn, {
      businessId: params.businessId,
      saleId: sale.id,
      action: params.targetStatus,
      staffId: params.staffId,
      staffName: params.staffName,
      previousTotal: sale.total_amount,
      newTotal: 0,
      summary: `${params.targetStatus === 'returned' ? 'Returned' : 'Cancelled'} invoice ${sale.invoice_number}${params.reason ? `: ${params.reason}` : ''}`,
      now,
    });
  });
}

export async function recordSalePayment(params: {
  businessId: string;
  saleId: string;
  amount: number;
  paymentMethod: PaymentMethod;
  referenceNo?: string | null;
  upiVpa?: string | null;
  upiTrRef?: string | null;
  verifiedBy?: UpiVerificationSource | null;
  verificationStatus?: 'verified' | 'pending';
  notes?: string;
  staffId?: string | null;
  staffName?: string | null;
}): Promise<void> {
  assertActiveSubscriptionEntitlement('recording invoice payments');
  assertStaffPermission('pos', 'recording invoice payments');
  if (params.amount <= 0) throw new Error('Payment amount must be positive');
  const now = nowIso();
  const verStatus =
    params.paymentMethod === 'upi' || params.paymentMethod === 'card'
      ? params.verificationStatus ?? 'verified'
      : 'verified';

  if (params.paymentMethod === 'upi' || params.paymentMethod === 'card') {
    validateDigitalPaymentConfirmation({
      method: params.paymentMethod,
      amount: params.amount,
      referenceNo: params.referenceNo,
      upiVpa: params.upiVpa,
      verificationStatus: verStatus,
    });
  }

  await withDbTransaction(async (txn) => {
    const sale = await txn.getFirstAsync<RawSaleRow>(
      'SELECT * FROM sales WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
      params.saleId,
      params.businessId,
    );
    if (!sale) throw new Error('Sale not found');
    if (sale.status !== 'completed') throw new Error('Cannot record payment on returned/cancelled bill');
    if (sale.due_amount <= 0) throw new Error('Invoice is already fully paid');

    const payAmount = Math.min(sale.due_amount, roundMoney(params.amount));
    const isVerifiedPayment = verStatus === 'verified';
    const nextPaid = isVerifiedPayment ? addMoney(sale.paid_amount, payAmount) : sale.paid_amount;
    const nextDue = subtractMoney(sale.total_amount, nextPaid);
    const nextStatus = nextDue === 0 ? 'paid' : nextPaid > 0 ? 'partial' : 'unpaid';

    if (isVerifiedPayment) {
      await txn.runAsync(
        `UPDATE sales SET paid_amount = ?, due_amount = ?, payment_status = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
        nextPaid,
        nextDue,
        nextStatus,
        now,
        sale.id,
      );

      await enqueueOutbox(txn, {
        businessId: params.businessId,
        tableName: 'sales',
        recordId: sale.id,
        operation: 'upsert',
        payload: {
          ...sale,
          is_gst_invoice: Boolean(sale.is_gst_invoice),
          paid_amount: nextPaid,
          due_amount: nextDue,
          payment_status: nextStatus,
          updated_at: now,
          sync_status: undefined,
        },
      });
    }

    const payId = generateId();
    const payIdem = `spay:${sale.id}:${payId}`;
    const resolvedVerifiedBy = isVerifiedPayment
      ? params.verifiedBy ?? (params.paymentMethod === 'upi' ? 'manual_cashier' : null)
      : null;
    const resolvedVerMethod: UpiVerificationMethod | null =
      isVerifiedPayment && params.paymentMethod === 'upi'
        ? resolvedVerifiedBy === 'merchant_gateway'
          ? 'GATEWAY'
          : 'MANUAL'
        : null;
    const resolvedStaffId =
      isVerifiedPayment && params.paymentMethod === 'upi' ? params.staffId ?? null : null;

    await txn.runAsync(
      `INSERT INTO sale_payments (
        id, business_id, sale_id, customer_id, amount, payment_method, reference_no,
        payment_date, notes, verification_status, verified_at, upi_vpa, upi_tr_ref, verified_by,
        verification_method, verified_by_staff_id,
        idempotency_key, created_at, updated_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      payId,
      params.businessId,
      sale.id,
      sale.customer_id,
      payAmount,
      params.paymentMethod,
      params.referenceNo?.trim() || null,
      now,
      params.notes?.trim() ||
        (isVerifiedPayment
          ? resolvedVerMethod === 'MANUAL'
            ? `Manually Verified by Shopkeeper`
            : `Due payment for ${sale.invoice_number}`
          : `Pending UPI payment for ${sale.invoice_number}`),
      verStatus,
      isVerifiedPayment ? now : null,
      params.upiVpa ?? null,
      params.upiTrRef ?? null,
      resolvedVerifiedBy,
      resolvedVerMethod,
      resolvedStaffId,
      payIdem,
      now,
      now,
    );

    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'sale_payments',
      recordId: payId,
      operation: 'upsert',
      idempotencyKey: payIdem,
      payload: {
        id: payId,
        business_id: params.businessId,
        sale_id: sale.id,
        customer_id: sale.customer_id,
        amount: payAmount,
        payment_method: params.paymentMethod,
        reference_no: params.referenceNo?.trim() || null,
        payment_date: now,
        notes:
          params.notes?.trim() ||
          (isVerifiedPayment
            ? `Due payment for ${sale.invoice_number}`
            : `Pending UPI payment for ${sale.invoice_number}`),
        verification_status: verStatus,
        verified_at: isVerifiedPayment ? now : null,
        upi_vpa: params.upiVpa ?? null,
        upi_tr_ref: params.upiTrRef ?? null,
        verified_by: resolvedVerifiedBy,
        verification_method: resolvedVerMethod,
        verified_by_staff_id: resolvedStaffId,
        idempotency_key: payIdem,
        created_at: now,
        updated_at: now,
      },
    });

    if (isVerifiedPayment && sale.customer_id) {
      const cust = await txn.getFirstAsync<Record<string, unknown>>(
        'SELECT * FROM customers WHERE id = ?',
        sale.customer_id,
      );
      if (cust && Number(cust.current_balance ?? 0) > 0) {
        const reduceAmt = Math.min(Number(cust.current_balance ?? 0), payAmount);
        const nextBalance = subtractMoney(Number(cust.current_balance ?? 0), reduceAmt);
        await txn.runAsync(
          `UPDATE customers SET current_balance = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
          nextBalance,
          now,
          sale.customer_id,
        );
        await enqueueOutbox(txn, {
          businessId: params.businessId,
          tableName: 'customers',
          recordId: sale.customer_id,
          operation: 'upsert',
          payload: { ...cust, current_balance: nextBalance, updated_at: now, sync_status: undefined },
        });

        const ledgerId = generateId();
        const ledgerIdem = `cledger:pay:${payId}`;
        await txn.runAsync(
          `INSERT INTO customer_ledger (
            id, business_id, customer_id, entry_type, direction, amount, balance_after,
            payment_method, reference_type, reference_id, entry_date, notes,
            idempotency_key, created_at, updated_at, sync_status
          ) VALUES (?, ?, ?, 'payment', 'credit', ?, ?, ?, 'sale', ?, ?, ?, ?, ?, ?, 'pending')`,
          ledgerId,
          params.businessId,
          sale.customer_id,
          reduceAmt,
          nextBalance,
          params.paymentMethod,
          sale.id,
          now,
          `Payment received for ${sale.invoice_number}`,
          ledgerIdem,
          now,
          now,
        );
        await enqueueOutbox(txn, {
          businessId: params.businessId,
          tableName: 'customer_ledger',
          recordId: ledgerId,
          operation: 'upsert',
          idempotencyKey: ledgerIdem,
          payload: {
            id: ledgerId,
            business_id: params.businessId,
            customer_id: sale.customer_id,
            entry_type: 'payment',
            direction: 'credit',
            amount: reduceAmt,
            balance_after: nextBalance,
            payment_method: params.paymentMethod,
            reference_type: 'sale',
            reference_id: sale.id,
            entry_date: now,
            notes: `Payment received for ${sale.invoice_number}`,
            idempotency_key: ledgerIdem,
            created_at: now,
            updated_at: now,
          },
        });
      }
    }

    await appendSaleAuditAndActivity(txn, {
      businessId: params.businessId,
      saleId: sale.id,
      action: 'payment_added',
      staffId: params.staffId,
      staffName: params.staffName,
      previousTotal: sale.due_amount,
      newTotal: nextDue,
      summary: isVerifiedPayment
        ? `Collected ${payAmount.toFixed(2)} via ${params.paymentMethod.toUpperCase()} on ${sale.invoice_number}`
        : `Initiated pending UPI ${payAmount.toFixed(2)} on ${sale.invoice_number} (awaiting verification)`,
      now,
    });
  });
}

/**
 * Reconciles a Pending UPI payment on an invoice:
 * - 'manual_confirm' / 'gateway_verify': requires >=4 char UTR, confirms receipt, updates invoice paid/due/status & customer ledger.
 * - 'cancel_pending': voids the unconfirmed pending QR attempt without marking invoice paid.
 */
export async function reconcilePendingUpiPayment(params: {
  businessId: string;
  saleId: string;
  paymentId: string;
  action: 'manual_confirm' | 'gateway_verify' | 'cancel_pending';
  utrReference?: string;
  confirmedAmount?: number;
  notes?: string;
  staffId?: string | null;
  staffName?: string | null;
}): Promise<void> {
  assertActiveSubscriptionEntitlement('reconciling pending UPI payments');
  assertStaffPermission('pos', 'reconciling pending UPI payments');
  const now = nowIso();
  const cleanUtr = params.utrReference?.trim() ?? '';
  if (params.action === 'gateway_verify' && cleanUtr.length < 4) {
    throw new Error('Gateway verification requires a valid transaction UTR reference.');
  }
  if (params.action === 'manual_confirm' && cleanUtr.length > 0 && cleanUtr.length < 4) {
    throw new Error('If entering a UTR / Transaction ID, enter at least 4 characters (or leave blank).');
  }

  await withDbTransaction(async (txn) => {
    const sale = await txn.getFirstAsync<RawSaleRow>(
      'SELECT * FROM sales WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
      params.saleId,
      params.businessId,
    );
    if (!sale) throw new Error('Invoice not found.');
    if (sale.status !== 'completed') throw new Error('Cannot reconcile a returned or cancelled invoice.');
    if (params.action !== 'cancel_pending' && sale.due_amount <= 0) {
      throw new Error('Invoice is already fully paid.');
    }

    const payment = await txn.getFirstAsync<SalePayment>(
      'SELECT * FROM sale_payments WHERE id = ? AND sale_id = ? AND business_id = ?',
      params.paymentId,
      params.saleId,
      params.businessId,
    );
    if (!payment) throw new Error('Payment record not found.');
    if (payment.verification_status !== 'pending') {
      throw new Error('This payment has already been verified.');
    }

    if (params.action === 'cancel_pending') {
      if (payment.amount <= 0) {
        throw new Error('This pending UPI payment attempt has already been cancelled.');
      }
      const cancelNote = params.notes?.trim() || 'Pending UPI cancelled — not received in bank';
      await txn.runAsync(
        `UPDATE sale_payments SET amount = 0, notes = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
        cancelNote,
        now,
        payment.id,
      );
      await enqueueOutbox(txn, {
        businessId: params.businessId,
        tableName: 'sale_payments',
        recordId: payment.id,
        operation: 'upsert',
        payload: { ...payment, amount: 0, notes: cancelNote, updated_at: now, sync_status: undefined },
      });

      if (sale.customer_id && sale.due_amount > 0) {
        const cust = await txn.getFirstAsync<Record<string, unknown>>(
          'SELECT * FROM customers WHERE id = ?',
          sale.customer_id,
        );
        if (cust) {
          const addCredit = Math.min(sale.due_amount, payment.amount);
          const nextBal = addMoney(Number(cust.current_balance ?? 0), addCredit);
          await txn.runAsync(
            `UPDATE customers SET current_balance = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
            nextBal,
            now,
            sale.customer_id,
          );
          await enqueueOutbox(txn, {
            businessId: params.businessId,
            tableName: 'customers',
            recordId: sale.customer_id,
            operation: 'upsert',
            payload: { ...cust, current_balance: nextBal, updated_at: now, sync_status: undefined },
          });
          const ledgerId = generateId();
          const ledgerIdem = `cledger:upifail:${payment.id}`;
          await txn.runAsync(
            `INSERT INTO customer_ledger (
              id, business_id, customer_id, entry_type, direction, amount, balance_after,
              payment_method, reference_type, reference_id, entry_date, notes,
              idempotency_key, created_at, updated_at, sync_status
            ) VALUES (?, ?, ?, 'adjustment', 'debit', ?, ?, 'credit', 'sale', ?, ?, ?, ?, ?, ?, 'pending')`,
            ledgerId,
            params.businessId,
            sale.customer_id,
            addCredit,
            nextBal,
            sale.id,
            now,
            `Unpaid pending UPI on ${sale.invoice_number}`,
            ledgerIdem,
            now,
            now,
          );
          await enqueueOutbox(txn, {
            businessId: params.businessId,
            tableName: 'customer_ledger',
            recordId: ledgerId,
            operation: 'upsert',
            idempotencyKey: ledgerIdem,
            payload: {
              id: ledgerId,
              business_id: params.businessId,
              customer_id: sale.customer_id,
              entry_type: 'adjustment',
              direction: 'debit',
              amount: addCredit,
              balance_after: nextBal,
              payment_method: 'credit',
              reference_type: 'sale',
              reference_id: sale.id,
              entry_date: now,
              notes: `Unpaid pending UPI on ${sale.invoice_number}`,
              idempotency_key: ledgerIdem,
              created_at: now,
              updated_at: now,
            },
          });
        }
      }

      await appendSaleAuditAndActivity(txn, {
        businessId: params.businessId,
        saleId: sale.id,
        action: 'payment_added',
        staffId: params.staffId,
        staffName: params.staffName,
        previousTotal: sale.due_amount,
        newTotal: sale.due_amount,
        summary: `Cancelled unconfirmed UPI attempt (${payment.amount.toFixed(2)}) on ${sale.invoice_number}`,
        now,
      });
      return;
    }

    const utr = cleanUtr || null;
    if (utr) {
      const duplicateUtr = await txn.getFirstAsync<{ id: string }>(
        `SELECT id FROM sale_payments
         WHERE business_id = ? AND payment_method = 'upi' AND verification_status = 'verified'
           AND reference_no = ? AND id != ?
         LIMIT 1`,
        params.businessId,
        utr,
        payment.id,
      );
      if (duplicateUtr) {
        throw new Error(`Duplicate UTR reference "${utr}" is already reconciled on another payment.`);
      }
    }

    const verifiedBy: UpiVerificationSource =
      params.action === 'gateway_verify' ? 'merchant_gateway' : 'manual_cashier';
    const verMethod: UpiVerificationMethod =
      params.action === 'gateway_verify' ? 'GATEWAY' : 'MANUAL';
    const staffId = params.staffId ?? null;
    const confirmNote =
      verMethod === 'GATEWAY'
        ? `Gateway verified UPI (${utr})`
        : `Manually Verified by Shopkeeper${utr ? ` (UTR: ${utr})` : ''}`;

    const originalPendingAmt = roundMoney(payment.amount);
    if (originalPendingAmt <= 0) {
      throw new Error('Cancelled pending UPI payment cannot be verified.');
    }

    const requestedAmt =
      params.confirmedAmount !== undefined && Number.isFinite(params.confirmedAmount)
        ? roundMoney(params.confirmedAmount)
        : originalPendingAmt;
    if (requestedAmt <= 0) {
      throw new Error('Verified payment amount must be greater than zero.');
    }
    const applyAmt = Math.min(sale.due_amount, requestedAmt);
    const nextPaid = addMoney(sale.paid_amount, applyAmt);
    const nextDue = subtractMoney(sale.total_amount, nextPaid);
    const nextStatus = nextDue === 0 ? 'paid' : 'partial';

    await txn.runAsync(
      `UPDATE sale_payments
       SET amount = ?, verification_status = 'verified', verified_at = ?, verified_by = ?, verification_method = ?, verified_by_staff_id = ?, reference_no = ?, notes = ?, updated_at = ?, sync_status = 'pending'
       WHERE id = ?`,
      applyAmt,
      now,
      verifiedBy,
      verMethod,
      staffId,
      utr,
      confirmNote,
      now,
      payment.id,
    );
    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'sale_payments',
      recordId: payment.id,
      operation: 'upsert',
      payload: {
        ...payment,
        amount: applyAmt,
        verification_status: 'verified',
        verified_at: now,
        verified_by: verifiedBy,
        verification_method: verMethod,
        verified_by_staff_id: staffId,
        reference_no: utr,
        notes: confirmNote,
        updated_at: now,
        sync_status: undefined,
      },
    });

    await txn.runAsync(
      `UPDATE sales SET paid_amount = ?, due_amount = ?, payment_status = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      nextPaid,
      nextDue,
      nextStatus,
      now,
      sale.id,
    );
    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'sales',
      recordId: sale.id,
      operation: 'upsert',
      payload: {
        ...sale,
        is_gst_invoice: Boolean(sale.is_gst_invoice),
        paid_amount: nextPaid,
        due_amount: nextDue,
        payment_status: nextStatus,
        updated_at: now,
        sync_status: undefined,
      },
    });

    const shortfall = Math.max(0, subtractMoney(originalPendingAmt, applyAmt));
    const excessCreditPaid = Math.max(0, subtractMoney(applyAmt, originalPendingAmt));

    if (sale.customer_id && (shortfall > 0 || excessCreditPaid > 0)) {
      const cust = await txn.getFirstAsync<Record<string, unknown>>(
        'SELECT * FROM customers WHERE id = ?',
        sale.customer_id,
      );
      if (cust) {
        const curBal = Number(cust.current_balance ?? 0);
        if (shortfall > 0) {
          const nextBal = addMoney(curBal, shortfall);
          await txn.runAsync(
            `UPDATE customers SET current_balance = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
            nextBal,
            now,
            sale.customer_id,
          );
          await enqueueOutbox(txn, {
            businessId: params.businessId,
            tableName: 'customers',
            recordId: sale.customer_id,
            operation: 'upsert',
            payload: { ...cust, current_balance: nextBal, updated_at: now, sync_status: undefined },
          });
          const ledgerId = generateId();
          const ledgerIdem = `cledger:upishort:${payment.id}`;
          const note = `Shortfall on pending UPI for ${sale.invoice_number}`;
          await txn.runAsync(
            `INSERT INTO customer_ledger (
              id, business_id, customer_id, entry_type, direction, amount, balance_after,
              payment_method, reference_type, reference_id, entry_date, notes,
              idempotency_key, created_at, updated_at, sync_status
            ) VALUES (?, ?, ?, 'adjustment', 'debit', ?, ?, 'credit', 'sale', ?, ?, ?, ?, ?, ?, 'pending')`,
            ledgerId,
            params.businessId,
            sale.customer_id,
            shortfall,
            nextBal,
            sale.id,
            now,
            note,
            ledgerIdem,
            now,
            now,
          );
          await enqueueOutbox(txn, {
            businessId: params.businessId,
            tableName: 'customer_ledger',
            recordId: ledgerId,
            operation: 'upsert',
            idempotencyKey: ledgerIdem,
            payload: {
              id: ledgerId,
              business_id: params.businessId,
              customer_id: sale.customer_id,
              entry_type: 'adjustment',
              direction: 'debit',
              amount: shortfall,
              balance_after: nextBal,
              payment_method: 'credit',
              reference_type: 'sale',
              reference_id: sale.id,
              entry_date: now,
              notes: note,
              idempotency_key: ledgerIdem,
              created_at: now,
              updated_at: now,
            },
          });
        } else if (excessCreditPaid > 0 && curBal > 0) {
          const reduceAmt = Math.min(curBal, excessCreditPaid);
          const nextBal = subtractMoney(curBal, reduceAmt);
          await txn.runAsync(
            `UPDATE customers SET current_balance = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
            nextBal,
            now,
            sale.customer_id,
          );
          await enqueueOutbox(txn, {
            businessId: params.businessId,
            tableName: 'customers',
            recordId: sale.customer_id,
            operation: 'upsert',
            payload: { ...cust, current_balance: nextBal, updated_at: now, sync_status: undefined },
          });
          const ledgerId = generateId();
          const ledgerIdem = `cledger:upiexcess:${payment.id}`;
          const note = `Excess UPI applied to Udhaar on ${sale.invoice_number}`;
          await txn.runAsync(
            `INSERT INTO customer_ledger (
              id, business_id, customer_id, entry_type, direction, amount, balance_after,
              payment_method, reference_type, reference_id, entry_date, notes,
              idempotency_key, created_at, updated_at, sync_status
            ) VALUES (?, ?, ?, 'payment', 'credit', ?, ?, 'upi', 'sale', ?, ?, ?, ?, ?, ?, 'pending')`,
            ledgerId,
            params.businessId,
            sale.customer_id,
            reduceAmt,
            nextBal,
            sale.id,
            now,
            note,
            ledgerIdem,
            now,
            now,
          );
          await enqueueOutbox(txn, {
            businessId: params.businessId,
            tableName: 'customer_ledger',
            recordId: ledgerId,
            operation: 'upsert',
            idempotencyKey: ledgerIdem,
            payload: {
              id: ledgerId,
              business_id: params.businessId,
              customer_id: sale.customer_id,
              entry_type: 'payment',
              direction: 'credit',
              amount: reduceAmt,
              balance_after: nextBal,
              payment_method: 'upi',
              reference_type: 'sale',
              reference_id: sale.id,
              entry_date: now,
              notes: note,
              idempotency_key: ledgerIdem,
              created_at: now,
              updated_at: now,
            },
          });
        }
      }
    }

    await appendSaleAuditAndActivity(txn, {
      businessId: params.businessId,
      saleId: sale.id,
      action: 'payment_added',
      staffId: params.staffId,
      staffName: params.staffName,
      previousTotal: sale.due_amount,
      newTotal: nextDue,
      summary: `${confirmNote} for ${applyAmt.toFixed(2)} on ${sale.invoice_number}`,
      now,
    });
  });
}
