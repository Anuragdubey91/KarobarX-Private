import { getDatabase, withDbTransaction } from '@/database/sqlite';
import { enqueueOutbox } from '@/database/repositories/syncRepo';
import { addMoney, multiplyMoney, roundMoney, subtractMoney } from '@/features/finance/money';
import { assertActiveSubscriptionEntitlement } from '@/services/entitlementGuard';
import { assertStaffPermission } from '@/services/staffPermissionGuard';
import type {
  PaymentMethod,
  Purchase,
  PurchaseItem,
  PurchasePayment,
} from '@/types/database';
import { generateId, nowIso } from '@/utils/id';

export interface PurchaseCartItemInput {
  productId: string;
  productName: string;
  unit: string;
  quantity: number;
  unitCost: number;
  taxAmount?: number;
}

export interface CreatePurchaseInput {
  businessId: string;
  supplierId?: string | null;
  supplierName?: string | null;
  invoiceNumber: string;
  purchaseDate: string;
  items: PurchaseCartItemInput[];
  additionalCosts: number;
  paidAmount: number;
  paymentMethod: PaymentMethod;
  notes?: string | null;
}

export interface PurchaseDetails {
  purchase: Purchase;
  items: PurchaseItem[];
  payments: PurchasePayment[];
}

export async function createPurchase(input: CreatePurchaseInput): Promise<PurchaseDetails> {
  assertActiveSubscriptionEntitlement('creating purchases');
  assertStaffPermission('purchases', 'creating purchases');
  if (input.items.length === 0) {
    throw new Error('Add at least one item to save a purchase.');
  }

  const now = nowIso();

  return withDbTransaction(async (txn) => {
    let subtotal = 0;
    let taxTotal = 0;

    const preparedItems = input.items.map((item) => {
      const base = multiplyMoney(item.unitCost, item.quantity);
      const tax = roundMoney(Math.max(0, item.taxAmount ?? 0));
      const lineTotal = addMoney(base, tax);
      subtotal = addMoney(subtotal, base);
      taxTotal = addMoney(taxTotal, tax);
      return { ...item, tax, lineTotal };
    });

    const addCosts = roundMoney(Math.max(0, input.additionalCosts));
    const totalAmount = addMoney(subtotal, taxTotal, addCosts);
    const paidAmount =
      input.paymentMethod === 'credit'
        ? 0
        : Math.min(totalAmount, Math.max(0, roundMoney(input.paidAmount)));
    const dueAmount = subtractMoney(totalAmount, paidAmount);

    if (dueAmount > 0 && !input.supplierId) {
      throw new Error('Select a supplier for credit or partial payment purchases.');
    }

    const paymentStatus =
      totalAmount === 0 || dueAmount === 0
        ? 'paid'
        : paidAmount > 0
          ? 'partial'
          : 'unpaid';

    const purchaseId = generateId();
    const purIdem = `purchase:${purchaseId}`;
    const invoiceNumber =
      input.invoiceNumber.trim() || `PUR-${String(Date.now()).slice(-6)}`;

    const purchase: Purchase = {
      id: purchaseId,
      business_id: input.businessId,
      supplier_id: input.supplierId ?? null,
      supplier_name: input.supplierName ?? null,
      invoice_number: invoiceNumber,
      purchase_date: input.purchaseDate || now,
      subtotal,
      additional_costs: addCosts,
      tax_amount: taxTotal,
      total_amount: totalAmount,
      paid_amount: paidAmount,
      due_amount: dueAmount,
      payment_status: paymentStatus,
      status: 'completed',
      notes: input.notes?.trim() || null,
      idempotency_key: purIdem,
      created_at: now,
      updated_at: now,
      deleted_at: null,
      sync_status: 'pending',
    };

    await txn.runAsync(
      `INSERT INTO purchases (
        id, business_id, supplier_id, supplier_name, invoice_number, purchase_date,
        subtotal, additional_costs, tax_amount, total_amount, paid_amount, due_amount,
        payment_status, status, notes, idempotency_key, created_at, updated_at, deleted_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, NULL, 'pending')`,
      purchase.id,
      purchase.business_id,
      purchase.supplier_id,
      purchase.supplier_name,
      purchase.invoice_number,
      purchase.purchase_date,
      purchase.subtotal,
      purchase.additional_costs,
      purchase.tax_amount,
      purchase.total_amount,
      purchase.paid_amount,
      purchase.due_amount,
      purchase.payment_status,
      purchase.notes,
      purchase.idempotency_key,
      now,
      now,
    );

    await enqueueOutbox(txn, {
      businessId: input.businessId,
      tableName: 'purchases',
      recordId: purchase.id,
      operation: 'upsert',
      idempotencyKey: purIdem,
      payload: { ...purchase, sync_status: undefined },
    });

    const createdItems: PurchaseItem[] = [];
    for (const line of preparedItems) {
      const itemId = generateId();
      const item: PurchaseItem = {
        id: itemId,
        business_id: input.businessId,
        purchase_id: purchaseId,
        product_id: line.productId,
        product_name: line.productName,
        unit: line.unit,
        quantity: line.quantity,
        unit_cost: roundMoney(line.unitCost),
        tax_amount: line.tax,
        line_total: line.lineTotal,
        created_at: now,
        updated_at: now,
        sync_status: 'pending',
      };
      createdItems.push(item);

      await txn.runAsync(
        `INSERT INTO purchase_items (
          id, business_id, purchase_id, product_id, product_name, unit, quantity, unit_cost,
          tax_amount, line_total, created_at, updated_at, sync_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        item.id,
        item.business_id,
        item.purchase_id,
        item.product_id,
        item.product_name,
        item.unit,
        item.quantity,
        item.unit_cost,
        item.tax_amount,
        item.line_total,
        now,
        now,
      );

      await enqueueOutbox(txn, {
        businessId: input.businessId,
        tableName: 'purchase_items',
        recordId: item.id,
        operation: 'upsert',
        payload: { ...item, sync_status: undefined },
      });

      // Increase product stock & update latest purchase cost
      const prod = await txn.getFirstAsync<Record<string, unknown>>(
        'SELECT * FROM products WHERE id = ? AND business_id = ?',
        line.productId,
        input.businessId,
      );
      if (prod) {
        const nextStock = Number((Number(prod.current_stock ?? 0) + line.quantity).toFixed(3));
        const nextCost = line.unitCost > 0 ? roundMoney(line.unitCost) : Number(prod.purchase_price ?? 0);
        await txn.runAsync(
          `UPDATE products SET current_stock = ?, purchase_price = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
          nextStock,
          nextCost,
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
            purchase_price: nextCost,
            is_active: Boolean(prod.is_active),
            updated_at: now,
            sync_status: undefined,
          },
        });

        const movId = generateId();
        const movIdem = `mov:purchase:${purchaseId}:${itemId}`;
        await txn.runAsync(
          `INSERT INTO inventory_movements (
            id, business_id, product_id, movement_type, quantity_delta, stock_after, unit_cost,
            reference_type, reference_id, notes, idempotency_key, created_at, updated_at, sync_status
          ) VALUES (?, ?, ?, 'purchase', ?, ?, ?, 'purchase', ?, ?, ?, ?, ?, 'pending')`,
          movId,
          input.businessId,
          line.productId,
          line.quantity,
          nextStock,
          nextCost,
          purchaseId,
          `Purchase ${invoiceNumber}`,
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
            movement_type: 'purchase',
            quantity_delta: line.quantity,
            stock_after: nextStock,
            unit_cost: nextCost,
            reference_type: 'purchase',
            reference_id: purchaseId,
            notes: `Purchase ${invoiceNumber}`,
            idempotency_key: movIdem,
            created_at: now,
            updated_at: now,
          },
        });
      }
    }

    const payments: PurchasePayment[] = [];
    if (paidAmount > 0) {
      const payId = generateId();
      const payIdem = `ppay:${purchaseId}:${payId}`;
      const pay: PurchasePayment = {
        id: payId,
        business_id: input.businessId,
        purchase_id: purchaseId,
        supplier_id: input.supplierId ?? null,
        amount: paidAmount,
        payment_method: input.paymentMethod === 'credit' ? 'cash' : input.paymentMethod,
        reference_no: null,
        payment_date: purchase.purchase_date,
        notes: `Paid for ${invoiceNumber}`,
        idempotency_key: payIdem,
        created_at: now,
        updated_at: now,
        sync_status: 'pending',
      };
      payments.push(pay);

      await txn.runAsync(
        `INSERT INTO purchase_payments (
          id, business_id, purchase_id, supplier_id, amount, payment_method, reference_no,
          payment_date, notes, idempotency_key, created_at, updated_at, sync_status
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'pending')`,
        pay.id,
        pay.business_id,
        pay.purchase_id,
        pay.supplier_id,
        pay.amount,
        pay.payment_method,
        pay.payment_date,
        pay.notes,
        pay.idempotency_key,
        now,
        now,
      );
      await enqueueOutbox(txn, {
        businessId: input.businessId,
        tableName: 'purchase_payments',
        recordId: pay.id,
        operation: 'upsert',
        idempotencyKey: payIdem,
        payload: { ...pay, sync_status: undefined },
      });
    }

    if (dueAmount > 0 && input.supplierId) {
      const sup = await txn.getFirstAsync<Record<string, unknown>>(
        'SELECT * FROM suppliers WHERE id = ?',
        input.supplierId,
      );
      if (sup) {
        const nextBalance = addMoney(Number(sup.current_balance ?? 0), dueAmount);
        await txn.runAsync(
          `UPDATE suppliers SET current_balance = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
          nextBalance,
          now,
          input.supplierId,
        );
        await enqueueOutbox(txn, {
          businessId: input.businessId,
          tableName: 'suppliers',
          recordId: input.supplierId,
          operation: 'upsert',
          payload: { ...sup, current_balance: nextBalance, updated_at: now, sync_status: undefined },
        });

        const ledgerId = generateId();
        const ledgerIdem = `sledger:pur:${purchaseId}`;
        await txn.runAsync(
          `INSERT INTO supplier_ledger (
            id, business_id, supplier_id, entry_type, direction, amount, balance_after,
            payment_method, reference_type, reference_id, entry_date, notes,
            idempotency_key, created_at, updated_at, sync_status
          ) VALUES (?, ?, ?, 'purchase', 'debit', ?, ?, 'credit', 'purchase', ?, ?, ?, ?, ?, ?, 'pending')`,
          ledgerId,
          input.businessId,
          input.supplierId,
          dueAmount,
          nextBalance,
          purchaseId,
          purchase.purchase_date,
          `Payable for ${invoiceNumber}`,
          ledgerIdem,
          now,
          now,
        );
        await enqueueOutbox(txn, {
          businessId: input.businessId,
          tableName: 'supplier_ledger',
          recordId: ledgerId,
          operation: 'upsert',
          idempotencyKey: ledgerIdem,
          payload: {
            id: ledgerId,
            business_id: input.businessId,
            supplier_id: input.supplierId,
            entry_type: 'purchase',
            direction: 'debit',
            amount: dueAmount,
            balance_after: nextBalance,
            payment_method: 'credit',
            reference_type: 'purchase',
            reference_id: purchaseId,
            entry_date: purchase.purchase_date,
            notes: `Payable for ${invoiceNumber}`,
            idempotency_key: ledgerIdem,
            created_at: now,
            updated_at: now,
          },
        });
      }
    }

    return { purchase, items: createdItems, payments };
  });
}

export async function listPurchases(businessId: string, search?: string): Promise<Purchase[]> {
  const db = await getDatabase();
  if (search && search.trim()) {
    const q = `%${search.trim()}%`;
    return db.getAllAsync<Purchase>(
      `SELECT * FROM purchases
       WHERE business_id = ? AND deleted_at IS NULL AND (invoice_number LIKE ? OR supplier_name LIKE ?)
       ORDER BY purchase_date DESC, created_at DESC LIMIT 150`,
      businessId,
      q,
      q,
    );
  }
  return db.getAllAsync<Purchase>(
    `SELECT * FROM purchases WHERE business_id = ? AND deleted_at IS NULL ORDER BY purchase_date DESC, created_at DESC LIMIT 150`,
    businessId,
  );
}

export async function getPurchaseDetails(purchaseId: string): Promise<PurchaseDetails | null> {
  const db = await getDatabase();
  const purchase = await db.getFirstAsync<Purchase>(
    'SELECT * FROM purchases WHERE id = ? AND deleted_at IS NULL',
    purchaseId,
  );
  if (!purchase) return null;

  const items = await db.getAllAsync<PurchaseItem>(
    'SELECT * FROM purchase_items WHERE purchase_id = ?',
    purchaseId,
  );
  const payments = await db.getAllAsync<PurchasePayment>(
    'SELECT * FROM purchase_payments WHERE purchase_id = ? ORDER BY payment_date DESC',
    purchaseId,
  );
  return { purchase, items, payments };
}

export async function returnPurchase(params: {
  businessId: string;
  purchaseId: string;
  reason?: string;
}): Promise<void> {
  assertActiveSubscriptionEntitlement('returning purchases');
  assertStaffPermission('purchases', 'returning purchases');
  const now = nowIso();
  await withDbTransaction(async (txn) => {
    const purchase = await txn.getFirstAsync<Purchase>(
      'SELECT * FROM purchases WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
      params.purchaseId,
      params.businessId,
    );
    if (!purchase) throw new Error('Purchase not found');
    if (purchase.status !== 'completed') throw new Error(`Purchase is already ${purchase.status}`);

    const settings = await txn.getFirstAsync<{ allow_negative_stock: number }>(
      'SELECT allow_negative_stock FROM business_settings WHERE business_id = ?',
      params.businessId,
    );
    const allowNegative = Boolean(settings?.allow_negative_stock ?? 0);

    const items = await txn.getAllAsync<PurchaseItem>(
      'SELECT * FROM purchase_items WHERE purchase_id = ?',
      purchase.id,
    );

    for (const item of items) {
      if (!item.product_id) continue;
      const prod = await txn.getFirstAsync<Record<string, unknown>>(
        'SELECT * FROM products WHERE id = ?',
        item.product_id,
      );
      if (prod) {
        const nextStock = Number((Number(prod.current_stock ?? 0) - item.quantity).toFixed(3));
        if (!allowNegative && nextStock < 0) {
          throw new Error(`Cannot return purchase: stock of ${item.product_name} already sold.`);
        }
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
        const movIdem = `mov:pret:${purchase.id}:${item.id}`;
        await txn.runAsync(
          `INSERT INTO inventory_movements (
            id, business_id, product_id, movement_type, quantity_delta, stock_after, unit_cost,
            reference_type, reference_id, notes, idempotency_key, created_at, updated_at, sync_status
          ) VALUES (?, ?, ?, 'purchase_return', ?, ?, ?, 'purchase', ?, ?, ?, ?, ?, 'pending')`,
          movId,
          params.businessId,
          item.product_id,
          -item.quantity,
          nextStock,
          item.unit_cost,
          purchase.id,
          `Purchase return: ${purchase.invoice_number}`,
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
            movement_type: 'purchase_return',
            quantity_delta: -item.quantity,
            stock_after: nextStock,
            unit_cost: item.unit_cost,
            reference_type: 'purchase',
            reference_id: purchase.id,
            notes: `Purchase return: ${purchase.invoice_number}`,
            idempotency_key: movIdem,
            created_at: now,
            updated_at: now,
          },
        });
      }
    }

    if (purchase.due_amount > 0 && purchase.supplier_id) {
      const sup = await txn.getFirstAsync<Record<string, unknown>>(
        'SELECT * FROM suppliers WHERE id = ?',
        purchase.supplier_id,
      );
      if (sup) {
        const nextBalance = subtractMoney(Number(sup.current_balance ?? 0), purchase.due_amount);
        await txn.runAsync(
          `UPDATE suppliers SET current_balance = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
          nextBalance,
          now,
          purchase.supplier_id,
        );
        await enqueueOutbox(txn, {
          businessId: params.businessId,
          tableName: 'suppliers',
          recordId: purchase.supplier_id,
          operation: 'upsert',
          payload: { ...sup, current_balance: nextBalance, updated_at: now, sync_status: undefined },
        });

        const ledgerId = generateId();
        const ledgerIdem = `sledger:ret:${purchase.id}`;
        await txn.runAsync(
          `INSERT INTO supplier_ledger (
            id, business_id, supplier_id, entry_type, direction, amount, balance_after,
            payment_method, reference_type, reference_id, entry_date, notes,
            idempotency_key, created_at, updated_at, sync_status
          ) VALUES (?, ?, ?, 'return', 'credit', ?, ?, NULL, 'purchase', ?, ?, ?, ?, ?, ?, 'pending')`,
          ledgerId,
          params.businessId,
          purchase.supplier_id,
          purchase.due_amount,
          nextBalance,
          purchase.id,
          now,
          `Purchase return ${purchase.invoice_number}`,
          ledgerIdem,
          now,
          now,
        );
        await enqueueOutbox(txn, {
          businessId: params.businessId,
          tableName: 'supplier_ledger',
          recordId: ledgerId,
          operation: 'upsert',
          idempotencyKey: ledgerIdem,
          payload: {
            id: ledgerId,
            business_id: params.businessId,
            supplier_id: purchase.supplier_id,
            entry_type: 'return',
            direction: 'credit',
            amount: purchase.due_amount,
            balance_after: nextBalance,
            payment_method: null,
            reference_type: 'purchase',
            reference_id: purchase.id,
            entry_date: now,
            notes: `Purchase return ${purchase.invoice_number}`,
            idempotency_key: ledgerIdem,
            created_at: now,
            updated_at: now,
          },
        });
      }
    }

    await txn.runAsync(
      `UPDATE purchases SET status = 'returned', notes = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      params.reason ?? purchase.notes,
      now,
      purchase.id,
    );

    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'purchases',
      recordId: purchase.id,
      operation: 'upsert',
      payload: {
        ...purchase,
        status: 'returned',
        notes: params.reason ?? purchase.notes,
        updated_at: now,
        sync_status: undefined,
      },
    });
  });
}

export async function recordPurchasePayment(params: {
  businessId: string;
  purchaseId: string;
  amount: number;
  paymentMethod: PaymentMethod;
  notes?: string;
}): Promise<void> {
  assertActiveSubscriptionEntitlement('recording purchase payments');
  assertStaffPermission('purchases', 'recording purchase payments');
  if (params.amount <= 0) throw new Error('Payment amount must be positive');
  const now = nowIso();

  await withDbTransaction(async (txn) => {
    const purchase = await txn.getFirstAsync<Purchase>(
      'SELECT * FROM purchases WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
      params.purchaseId,
      params.businessId,
    );
    if (!purchase) throw new Error('Purchase not found');
    if (purchase.due_amount <= 0) throw new Error('Purchase is already paid');

    const payAmount = Math.min(purchase.due_amount, roundMoney(params.amount));
    const nextPaid = addMoney(purchase.paid_amount, payAmount);
    const nextDue = subtractMoney(purchase.total_amount, nextPaid);
    const nextStatus = nextDue === 0 ? 'paid' : 'partial';

    await txn.runAsync(
      `UPDATE purchases SET paid_amount = ?, due_amount = ?, payment_status = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      nextPaid,
      nextDue,
      nextStatus,
      now,
      purchase.id,
    );

    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'purchases',
      recordId: purchase.id,
      operation: 'upsert',
      payload: {
        ...purchase,
        paid_amount: nextPaid,
        due_amount: nextDue,
        payment_status: nextStatus,
        updated_at: now,
        sync_status: undefined,
      },
    });

    const payId = generateId();
    const payIdem = `ppay:${purchase.id}:${payId}`;
    await txn.runAsync(
      `INSERT INTO purchase_payments (
        id, business_id, purchase_id, supplier_id, amount, payment_method, reference_no,
        payment_date, notes, idempotency_key, created_at, updated_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'pending')`,
      payId,
      params.businessId,
      purchase.id,
      purchase.supplier_id,
      payAmount,
      params.paymentMethod,
      now,
      params.notes?.trim() || `Payment for ${purchase.invoice_number}`,
      payIdem,
      now,
      now,
    );
    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'purchase_payments',
      recordId: payId,
      operation: 'upsert',
      idempotencyKey: payIdem,
      payload: {
        id: payId,
        business_id: params.businessId,
        purchase_id: purchase.id,
        supplier_id: purchase.supplier_id,
        amount: payAmount,
        payment_method: params.paymentMethod,
        reference_no: null,
        payment_date: now,
        notes: params.notes?.trim() || `Payment for ${purchase.invoice_number}`,
        idempotency_key: payIdem,
        created_at: now,
        updated_at: now,
      },
    });

    if (purchase.supplier_id) {
      const sup = await txn.getFirstAsync<Record<string, unknown>>(
        'SELECT * FROM suppliers WHERE id = ?',
        purchase.supplier_id,
      );
      if (sup) {
        const nextBalance = subtractMoney(Number(sup.current_balance ?? 0), payAmount);
        await txn.runAsync(
          `UPDATE suppliers SET current_balance = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
          nextBalance,
          now,
          purchase.supplier_id,
        );
        await enqueueOutbox(txn, {
          businessId: params.businessId,
          tableName: 'suppliers',
          recordId: purchase.supplier_id,
          operation: 'upsert',
          payload: { ...sup, current_balance: nextBalance, updated_at: now, sync_status: undefined },
        });

        const ledgerId = generateId();
        const ledgerIdem = `sledger:pay:${payId}`;
        await txn.runAsync(
          `INSERT INTO supplier_ledger (
            id, business_id, supplier_id, entry_type, direction, amount, balance_after,
            payment_method, reference_type, reference_id, entry_date, notes,
            idempotency_key, created_at, updated_at, sync_status
          ) VALUES (?, ?, ?, 'payment', 'credit', ?, ?, ?, 'purchase', ?, ?, ?, ?, ?, ?, 'pending')`,
          ledgerId,
          params.businessId,
          purchase.supplier_id,
          payAmount,
          nextBalance,
          params.paymentMethod,
          purchase.id,
          now,
          `Paid supplier for ${purchase.invoice_number}`,
          ledgerIdem,
          now,
          now,
        );
        await enqueueOutbox(txn, {
          businessId: params.businessId,
          tableName: 'supplier_ledger',
          recordId: ledgerId,
          operation: 'upsert',
          idempotencyKey: ledgerIdem,
          payload: {
            id: ledgerId,
            business_id: params.businessId,
            supplier_id: purchase.supplier_id,
            entry_type: 'payment',
            direction: 'credit',
            amount: payAmount,
            balance_after: nextBalance,
            payment_method: params.paymentMethod,
            reference_type: 'purchase',
            reference_id: purchase.id,
            entry_date: now,
            notes: `Paid supplier for ${purchase.invoice_number}`,
            idempotency_key: ledgerIdem,
            created_at: now,
            updated_at: now,
          },
        });
      }
    }
  });
}
