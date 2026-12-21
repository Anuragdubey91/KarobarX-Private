import { getDatabase, withDbTransaction } from '@/database/sqlite';
import {
  createSaleInTxn,
  type SaleDetails,
} from '@/database/repositories/salesRepo';
import { enqueueOutbox } from '@/database/repositories/syncRepo';
import { addMoney, roundMoney } from '@/features/finance/money';
import { assertActiveSubscriptionEntitlement } from '@/services/entitlementGuard';
import { assertStaffPermission } from '@/services/staffPermissionGuard';
import {
  calculatePosTotals,
  type PaymentAllocation,
  type PosCartItemInput,
} from '@/features/pos/calculator';
import type {
  DeliveryOrder,
  DeliveryOrderItem,
  DeliveryOrderStatus,
  PaymentMethod,
} from '@/types/database';
import { generateId, nowIso } from '@/utils/id';

export interface DeliveryOrderDetails {
  order: DeliveryOrder;
  items: DeliveryOrderItem[];
}

export interface CreateDeliveryOrderInput {
  businessId: string;
  customerId?: string | null;
  customerName: string;
  customerPhone: string;
  deliveryAddress: string;
  scheduledDate?: string | null;
  deliveryCharge: number;
  items: PosCartItemInput[];
  gstEnabled: boolean;
  billDiscountType: 'flat' | 'percent';
  billDiscountValue: number;
  notes?: string | null;
  staffId?: string | null;
  staffName?: string | null;
}

export async function createDeliveryOrder(
  input: CreateDeliveryOrderInput,
): Promise<DeliveryOrderDetails> {
  assertActiveSubscriptionEntitlement('creating delivery orders');
  assertStaffPermission('deliveries', 'creating delivery orders');
  if (input.items.length === 0) {
    throw new Error('Add at least one item for the delivery order.');
  }

  const now = nowIso();
  const totals = calculatePosTotals({
    items: input.items,
    gstEnabled: input.gstEnabled,
    billDiscountType: input.billDiscountType,
    billDiscountValue: input.billDiscountValue,
    paidAmount: 0,
  });
  const deliveryCharge = Math.max(0, roundMoney(input.deliveryCharge));
  const grandTotal = addMoney(totals.totalAmount, deliveryCharge);

  return withDbTransaction(async (txn) => {
    const countRow = await txn.getFirstAsync<{ cnt: number }>(
      'SELECT COUNT(*) as cnt FROM delivery_orders WHERE business_id = ?',
      input.businessId,
    );
    const seq = (countRow?.cnt ?? 0) + 1;
    const orderNumber = `DL-${String(seq).padStart(4, '0')}`;
    const orderId = generateId();
    const idemKey = `deliv:${orderId}`;

    const order: DeliveryOrder = {
      id: orderId,
      business_id: input.businessId,
      customer_id: input.customerId ?? null,
      customer_name: input.customerName.trim(),
      customer_phone: input.customerPhone.trim(),
      delivery_address: input.deliveryAddress.trim(),
      order_number: orderNumber,
      order_date: now,
      scheduled_date: input.scheduledDate?.trim() || null,
      delivery_charge: deliveryCharge,
      subtotal: totals.subtotal,
      discount_amount: totals.totalDiscount,
      tax_amount: totals.taxAmount,
      total_amount: grandTotal,
      status: 'pending',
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
      `INSERT INTO delivery_orders (
        id, business_id, customer_id, customer_name, customer_phone, delivery_address,
        order_number, order_date, scheduled_date, delivery_charge, subtotal, discount_amount,
        tax_amount, total_amount, status, converted_sale_id, notes, staff_id, staff_name,
        idempotency_key, created_at, updated_at, deleted_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?, ?, ?, ?, NULL, 'pending')`,
      order.id,
      order.business_id,
      order.customer_id,
      order.customer_name,
      order.customer_phone,
      order.delivery_address,
      order.order_number,
      order.order_date,
      order.scheduled_date,
      order.delivery_charge,
      order.subtotal,
      order.discount_amount,
      order.tax_amount,
      order.total_amount,
      order.notes,
      order.staff_id,
      order.staff_name,
      order.idempotency_key,
      now,
      now,
    );

    await enqueueOutbox(txn, {
      businessId: input.businessId,
      tableName: 'delivery_orders',
      recordId: order.id,
      operation: 'upsert',
      idempotencyKey: idemKey,
      payload: { ...order, sync_status: undefined },
    });

    const createdItems: DeliveryOrderItem[] = [];
    for (const line of totals.lines) {
      const dItem: DeliveryOrderItem = {
        id: generateId(),
        business_id: input.businessId,
        delivery_order_id: order.id,
        product_id: line.productId && line.productId.trim() ? line.productId : null,
        product_name: line.productName,
        unit: line.unit,
        quantity: line.quantity,
        unit_price: roundMoney(line.unitPrice),
        purchase_cost: roundMoney(line.purchaseCost),
        tax_rate: line.taxRate,
        tax_amount: line.taxAmount,
        line_total: line.lineTotal,
        created_at: now,
        updated_at: now,
        sync_status: 'pending',
      };
      createdItems.push(dItem);

      await txn.runAsync(
        `INSERT INTO delivery_order_items (
          id, business_id, delivery_order_id, product_id, product_name, unit, quantity,
          unit_price, purchase_cost, tax_rate, tax_amount, line_total,
          created_at, updated_at, sync_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        dItem.id,
        dItem.business_id,
        dItem.delivery_order_id,
        dItem.product_id,
        dItem.product_name,
        dItem.unit,
        dItem.quantity,
        dItem.unit_price,
        dItem.purchase_cost,
        dItem.tax_rate,
        dItem.tax_amount,
        dItem.line_total,
        now,
        now,
      );

      await enqueueOutbox(txn, {
        businessId: input.businessId,
        tableName: 'delivery_order_items',
        recordId: dItem.id,
        operation: 'upsert',
        payload: { ...dItem, sync_status: undefined },
      });
    }

    return { order, items: createdItems };
  });
}

export async function listDeliveryOrders(
  businessId: string,
  status?: DeliveryOrderStatus | 'all',
): Promise<DeliveryOrder[]> {
  const db = await getDatabase();
  const clauses = ['business_id = ?', 'deleted_at IS NULL'];
  const params: (string | number)[] = [businessId];
  if (status && status !== 'all') {
    clauses.push('status = ?');
    params.push(status);
  }
  return db.getAllAsync<DeliveryOrder>(
    `SELECT * FROM delivery_orders WHERE ${clauses.join(' AND ')} ORDER BY order_date DESC`,
    ...params,
  );
}

export async function getDeliveryOrderDetails(
  orderId: string,
): Promise<DeliveryOrderDetails | null> {
  const db = await getDatabase();
  const order = await db.getFirstAsync<DeliveryOrder>(
    'SELECT * FROM delivery_orders WHERE id = ? AND deleted_at IS NULL',
    orderId,
  );
  if (!order) return null;
  const items = await db.getAllAsync<DeliveryOrderItem>(
    'SELECT * FROM delivery_order_items WHERE delivery_order_id = ?',
    orderId,
  );
  return { order, items };
}

export async function updateDeliveryOrderStatus(
  businessId: string,
  orderId: string,
  status: DeliveryOrderStatus,
): Promise<void> {
  assertActiveSubscriptionEntitlement('updating delivery status');
  assertStaffPermission('deliveries', 'updating delivery status');
  const now = nowIso();
  await withDbTransaction(async (txn) => {
    const existing = await txn.getFirstAsync<DeliveryOrder>(
      'SELECT * FROM delivery_orders WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
      orderId,
      businessId,
    );
    if (!existing) throw new Error('Delivery order not found.');

    await txn.runAsync(
      `UPDATE delivery_orders SET status = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      status,
      now,
      orderId,
    );

    await enqueueOutbox(txn, {
      businessId,
      tableName: 'delivery_orders',
      recordId: orderId,
      operation: 'upsert',
      payload: {
        ...existing,
        status,
        updated_at: now,
        sync_status: undefined,
      },
    });
  });
}

/**
 * Converts a delivery order into an invoice inside one atomic transaction,
 * preserving delivery charges as a line item and blocking duplicate conversions.
 */
export async function convertDeliveryOrderToInvoice(params: {
  businessId: string;
  orderId: string;
  gstEnabled: boolean;
  paymentMethod: PaymentMethod;
  paidAmount: number;
  payments?: PaymentAllocation[];
  referenceNo?: string | null;
  paymentVerificationStatus?: 'verified' | 'pending';
  staffId?: string | null;
  staffName?: string | null;
}): Promise<SaleDetails> {
  assertStaffPermission('deliveries', 'converting delivery order to invoice');
  assertStaffPermission('pos', 'converting delivery order to invoice');
  return withDbTransaction(
    async (txn) => {
      const order = await txn.getFirstAsync<DeliveryOrder>(
        'SELECT * FROM delivery_orders WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
        params.orderId,
        params.businessId,
      );
      if (!order) throw new Error('Delivery order not found.');
      if (order.converted_sale_id) {
        throw new Error('This delivery order has already been converted into an invoice.');
      }
      if (order.status === 'cancelled') {
        throw new Error('Cancelled delivery orders cannot be converted to an invoice.');
      }

      const dItems = await txn.getAllAsync<DeliveryOrderItem>(
        'SELECT * FROM delivery_order_items WHERE delivery_order_id = ?',
        order.id,
      );
      if (dItems.length === 0) {
        throw new Error('Delivery order has no items.');
      }

      const cartItems: PosCartItemInput[] = dItems.map((i) => ({
        productId: i.product_id ?? '',
        productName: i.product_name,
        unit: i.unit,
        quantity: i.quantity,
        unitPrice: i.unit_price,
        purchaseCost: i.purchase_cost,
        discountAmount: 0,
        taxRate: i.tax_rate,
      }));

      if (order.delivery_charge > 0) {
        cartItems.push({
          productId: '',
          productName: 'Home Delivery Charge',
          unit: 'service',
          quantity: 1,
          unitPrice: order.delivery_charge,
          purchaseCost: 0,
          discountAmount: 0,
          taxRate: 0,
        });
      }

      const saleDetails = await createSaleInTxn(txn, {
        businessId: params.businessId,
        customerId: order.customer_id,
        customerName: order.customer_name,
        items: cartItems,
        gstEnabled: params.gstEnabled,
        billDiscountType: 'flat',
        billDiscountValue: Math.max(0, roundMoney(order.discount_amount)),
        paidAmount: params.paidAmount,
        paymentMethod: params.paymentMethod,
        payments: params.payments,
        referenceNo: params.referenceNo,
        paymentVerificationStatus: params.paymentVerificationStatus,
        notes: `Delivery ${order.order_number} to ${order.delivery_address}`,
        staffId: params.staffId,
        staffName: params.staffName,
        deliveryOrderId: order.id,
        idempotencyKey: `sale:deliv:${order.id}`,
      });

      const nextStatus: DeliveryOrderStatus =
        order.status === 'pending' ? 'confirmed' : order.status;
      const now = nowIso();
      await txn.runAsync(
        `UPDATE delivery_orders SET status = ?, converted_sale_id = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
        nextStatus,
        saleDetails.sale.id,
        now,
        order.id,
      );

      await enqueueOutbox(txn, {
        businessId: params.businessId,
        tableName: 'delivery_orders',
        recordId: order.id,
        operation: 'upsert',
        payload: {
          ...order,
          status: nextStatus,
          converted_sale_id: saleDetails.sale.id,
          updated_at: now,
          sync_status: undefined,
        },
      });

      return saleDetails;
    },
    { dedupeKey: `deliv-conv:${params.orderId}` },
  );
}
