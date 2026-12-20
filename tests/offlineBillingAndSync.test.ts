import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import { getCustomerById, saveCustomer } from '@/database/repositories/customerRepo';
import { listCustomerLedger } from '@/database/repositories/khataRepo';
import { getProductById, saveProduct } from '@/database/repositories/productRepo';
import {
  createSale,
  getSaleDetails,
  recordSalePayment,
  reverseSale,
} from '@/database/repositories/salesRepo';
import {
  enqueueOutbox,
  getDueOutboxItems,
  getPendingOutboxCount,
  markOutboxItemFailed,
  markOutboxItemSynced,
} from '@/database/repositories/syncRepo';
import { getDatabase } from '@/database/sqlite';
import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';

describe('Offline Billing, Sales Returns & Sync Outbox', () => {
  let businessId = '';

  beforeEach(async () => {
    createInMemoryTestDb();
    const res = await saveBusinessAndSettings({
      owner_id: 'user-1',
      name: 'Offline Mart',
      owner_name: 'Owner',
      category: 'Retail',
      phone: '9988776655',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'OM',
      gst_enabled: true,
      default_gst_rate: 18,
      allow_negative_stock: false,
    });
    businessId = res.business.id;
  });

  afterEach(() => {
    teardownTestDb();
  });

  it('bills offline, updates stock & customer udhaar, collects due, and reverses cleanly on return', async () => {
    const product = await saveProduct({
      business_id: businessId,
      category_name: 'Electronics',
      name: 'USB-C Cable',
      unit: 'pcs',
      purchase_price: 100,
      selling_price: 200,
      gst_rate: 18,
      opening_stock: 10,
      min_stock_level: 2,
    });

    const customer = await saveCustomer({
      business_id: businessId,
      name: 'Aman Verma',
      phone: '9123456780',
    });

    // Partial payment sale: 2 * 200 = 400 + 18% GST (72) = 472, paid 200, due 272
    const created = await createSale({
      businessId,
      customerId: customer.id,
      customerName: customer.name,
      items: [
        {
          productId: product.id,
          productName: product.name,
          unit: product.unit,
          quantity: 2,
          unitPrice: 200,
          purchaseCost: 100,
          taxRate: 18,
        },
      ],
      gstEnabled: true,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 200,
      paymentMethod: 'cash',
    });

    expect(created.sale.invoice_number).toBe('OM-0001');
    expect(created.sale.total_amount).toBe(472);
    expect(created.sale.due_amount).toBe(272);
    expect(created.sale.payment_status).toBe('partial');

    const prodAfterSale = await getProductById(product.id);
    expect(prodAfterSale?.current_stock).toBe(8);

    const custAfterSale = await getCustomerById(customer.id);
    expect(custAfterSale?.current_balance).toBe(272);

    // Collect Rs 100 follow-up payment
    await recordSalePayment({
      businessId,
      saleId: created.sale.id,
      amount: 100,
      paymentMethod: 'upi',
      referenceNo: 'UTR-OFF-1',
      verificationStatus: 'verified',
    });

    const afterPayDetails = await getSaleDetails(created.sale.id);
    expect(afterPayDetails?.sale.paid_amount).toBe(300);
    expect(afterPayDetails?.sale.due_amount).toBe(172);
    expect((await getCustomerById(customer.id))?.current_balance).toBe(172);

    // Process sales return -> restores 2 units & reverses remaining due 172
    await reverseSale({
      businessId,
      saleId: created.sale.id,
      targetStatus: 'returned',
    });

    const prodAfterReturn = await getProductById(product.id);
    expect(prodAfterReturn?.current_stock).toBe(10);

    const custAfterReturn = await getCustomerById(customer.id);
    expect(custAfterReturn?.current_balance).toBe(0);

    const ledger = await listCustomerLedger(businessId, customer.id);
    // 3 entries: sale debit (272), payment credit (100), return credit (172)
    expect(ledger).toHaveLength(3);
  });

  it('queues outbox with idempotency keys, prevents duplicate entries on retry, and backs off failures', async () => {
    const db = await getDatabase();
    const idem = 'sale:unique-idem-001';

    await enqueueOutbox(db, {
      businessId,
      tableName: 'sales',
      recordId: 'sale-1',
      operation: 'upsert',
      payload: { id: 'sale-1', total_amount: 100 },
      idempotencyKey: idem,
    });

    // Re-enqueuing with same idempotencyKey replaces cleanly without duplicating
    await enqueueOutbox(db, {
      businessId,
      tableName: 'sales',
      recordId: 'sale-1',
      operation: 'upsert',
      payload: { id: 'sale-1', total_amount: 100 },
      idempotencyKey: idem,
    });

    const due = await getDueOutboxItems(businessId, 100);
    const matching = due.filter((d) => d.idempotency_key === idem);
    expect(matching).toHaveLength(1);

    // Failure schedules retry backoff
    await markOutboxItemFailed(matching[0].id, 0, 'Network timeout');
    const dueAfterFail = await getDueOutboxItems(businessId, 100);
    expect(dueAfterFail.some((d) => d.idempotency_key === idem)).toBe(false);

    // Mark synced removes from outbox
    const beforeCount = await getPendingOutboxCount(businessId);
    await markOutboxItemSynced(matching[0]);
    const afterCount = await getPendingOutboxCount(businessId);
    expect(afterCount).toBe(beforeCount - 1);
  });
});
