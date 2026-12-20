import { createInMemoryTestDb } from './helpers/sqliteTestDb';
import { __setTestDatabase, getDatabase } from '@/database/sqlite';
import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import {
  DuplicateCustomerPhoneError,
  findCustomerByPhone,
  getCustomerById,
  listCustomers,
  normalizePhoneDigits,
  saveCustomer,
} from '@/database/repositories/customerRepo';
import { saveProduct } from '@/database/repositories/productRepo';
import { createSale } from '@/database/repositories/salesRepo';
import {
  getDueOutboxItems,
  getPendingOutboxCount,
  markOutboxItemSynced,
} from '@/database/repositories/syncRepo';
import { calculatePosTotals } from '@/features/pos/calculator';
import { partySchema } from '@/features/validation/schemas';
import { usePosStore } from '@/stores/posStore';

describe('Quick Add Customer from POS Billing', () => {
  const ownerId = 'owner-1111-4111-8111-111111111111';
  let businessId: string;

  beforeEach(async () => {
    createInMemoryTestDb();
    usePosStore.getState().resetCart(true);

    const { business } = await saveBusinessAndSettings({
      owner_id: ownerId,
      name: 'Shree Ganesh Store',
      owner_name: 'Vikram Gupta',
      category: 'General Store',
      phone: '9876500000',
      currency: 'INR',
      financial_year: '2026-27',
      invoice_prefix: 'INV',
      gst_enabled: true,
      default_gst_rate: 5,
      allow_negative_stock: false,
    });
    businessId = business.id;
  });

  afterEach(() => {
    usePosStore.getState().resetCart(true);
    __setTestDatabase(null);
  });

  it('adds a customer while preserving active POS cart items, discounts, GST, and notes', async () => {
    const sugar = await saveProduct({
      business_id: businessId,
      name: 'Refined Sugar',
      category_name: 'Groceries',
      unit: 'kg',
      purchase_price: 38,
      selling_price: 45,
      gst_rate: 5,
      opening_stock: 50,
      min_stock_level: 5,
    });

    const store = usePosStore.getState();
    store.addProduct(sugar);
    store.updateQuantity(sugar.id, 3);
    store.setItemDiscount(sugar.id, 5);
    store.setBillDiscount('flat', 10);
    store.setGstEnabled(true);
    store.setNotes('Deliver by 6 PM');

    const beforeCart = usePosStore.getState();
    expect(beforeCart.items).toHaveLength(1);
    expect(beforeCart.items[0].quantity).toBe(3);

    // Quick Add validation succeeds
    const parsed = partySchema.safeParse({
      name: 'Ramesh Patel',
      phone: '9876543210',
      address: '21 Gandhi Nagar',
      email: 'ramesh@example.com',
      notes: 'Regular customer',
    });
    expect(parsed.success).toBe(true);

    // Save locally + enqueue sync outbox (works offline too)
    const created = await saveCustomer({
      business_id: businessId,
      ...parsed.data!,
    });
    expect(created.sync_status).toBe('pending');
    expect(created.name).toBe('Ramesh Patel');
    expect(created.phone).toBe('9876543210');

    // Auto-select customer on the exact same bill without resetting state
    usePosStore.getState().setSelectedCustomer(created);

    const afterCart = usePosStore.getState();
    expect(afterCart.selectedCustomer?.id).toBe(created.id);
    expect(afterCart.selectedCustomer?.name).toBe('Ramesh Patel');
    expect(afterCart.selectedCustomer?.phone).toBe('9876543210');
    expect(afterCart.items).toEqual(beforeCart.items);
    expect(afterCart.billDiscountType).toBe('flat');
    expect(afterCart.billDiscountValue).toBe(10);
    expect(afterCart.gstEnabled).toBe(true);
    expect(afterCart.notes).toBe('Deliver by 6 PM');

    // Complete sale for newly created customer
    const totals = calculatePosTotals({
      items: afterCart.items,
      gstEnabled: afterCart.gstEnabled,
      billDiscountType: afterCart.billDiscountType,
      billDiscountValue: afterCart.billDiscountValue,
      paidAmount: 0,
    });
    const saleResult = await createSale({
      businessId,
      customerId: afterCart.selectedCustomer!.id,
      customerName: afterCart.selectedCustomer!.name,
      gstEnabled: true,
      billDiscountType: 'flat',
      billDiscountValue: 10,
      notes: afterCart.notes,
      items: afterCart.items,
      paidAmount: totals.totalAmount,
      paymentMethod: 'cash',
      payments: [{ method: 'cash', amount: totals.totalAmount }],
    });

    expect(saleResult.sale.customer_id).toBe(created.id);
    expect(saleResult.sale.customer_name).toBe('Ramesh Patel');
    expect(saleResult.sale.total_amount).toBe(totals.totalAmount);
  });

  it('prevents duplicate mobile numbers across formats and isolates checks per business', async () => {
    expect(normalizePhoneDigits('+91 98765-43210')).toBe('9876543210');
    expect(normalizePhoneDigits('09876543210')).toBe('9876543210');

    const existing = await saveCustomer({
      business_id: businessId,
      name: 'Mahesh Traders',
      phone: '98765 43210',
    });

    const found = await findCustomerByPhone(businessId, '+919876543210');
    expect(found?.id).toBe(existing.id);

    // Trying to add another customer with same normalized phone throws DuplicateCustomerPhoneError
    let caught: unknown;
    try {
      await saveCustomer({
        business_id: businessId,
        name: 'Duplicate Name',
        phone: '09876543210',
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DuplicateCustomerPhoneError);
    expect((caught as DuplicateCustomerPhoneError).existingCustomer.id).toBe(existing.id);

    // Another business can still have its own customer with the same mobile number
    const { business: otherBiz } = await saveBusinessAndSettings({
      owner_id: 'owner-2222-4222-8222-222222222222',
      name: 'Second Shop',
      owner_name: 'Anita',
      category: 'Retail',
      phone: '9999988888',
      currency: 'INR',
      financial_year: '2026-27',
      invoice_prefix: 'INV',
      gst_enabled: true,
      default_gst_rate: 5,
      allow_negative_stock: false,
    });
    const otherCust = await saveCustomer({
      business_id: otherBiz.id,
      name: 'Same Phone Other Biz',
      phone: '9876543210',
    });
    expect(otherCust.business_id).toBe(otherBiz.id);
  });

  it('rejects empty name or invalid phone/email without creating records and supports Walk-in Customer', async () => {
    expect(partySchema.safeParse({ name: '   ', phone: '9876543210' }).success).toBe(false);
    expect(partySchema.safeParse({ name: 'Valid Name', phone: '123' }).success).toBe(false);
    expect(
      partySchema.safeParse({ name: 'Valid Name', phone: '9876543210', email: 'not-an-email' }).success,
    ).toBe(false);

    const listBefore = await listCustomers(businessId);
    expect(listBefore).toHaveLength(0);

    // Walk-in Customer billing works with selectedCustomer = null
    const tea = await saveProduct({
      business_id: businessId,
      name: 'Assam Tea',
      category_name: 'Beverages',
      unit: 'pkt',
      purchase_price: 90,
      selling_price: 120,
      gst_rate: 5,
      opening_stock: 20,
      min_stock_level: 2,
    });
    usePosStore.getState().addProduct(tea);
    usePosStore.getState().setSelectedCustomer(null);

    const walkInSale = await createSale({
      businessId,
      customerId: null,
      customerName: null,
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      items: usePosStore.getState().items,
      paidAmount: 120,
      paymentMethod: 'cash',
      payments: [{ method: 'cash', amount: 120 }],
    });
    expect(walkInSale.sale.customer_id).toBeNull();
    expect(walkInSale.sale.payment_status).toBe('paid');
  });

  it('persists offline customer to sync outbox and syncs cleanly without duplicates', async () => {
    const offlineCust = await saveCustomer({
      business_id: businessId,
      name: 'Offline Customer',
      phone: '9123456789',
    });

    const pendingCount = await getPendingOutboxCount(businessId);
    expect(pendingCount).toBeGreaterThanOrEqual(1);

    const dueItems = await getDueOutboxItems(businessId);
    const custOutbox = dueItems.find(
      (item) => item.table_name === 'customers' && item.record_id === offlineCust.id,
    );
    expect(custOutbox).toBeDefined();
    expect(custOutbox?.operation).toBe('upsert');

    // Simulate reload / lookup from SQLite persistence
    const db = await getDatabase();
    const reloaded = await getCustomerById(offlineCust.id);
    expect(reloaded?.name).toBe('Offline Customer');
    expect(reloaded?.sync_status).toBe('pending');
    expect(db).toBeDefined();

    // Simulate successful cloud sync completion
    await markOutboxItemSynced(custOutbox!);
    const afterSync = await getCustomerById(offlineCust.id);
    expect(afterSync?.sync_status).toBe('synced');

    // Re-listing confirms only one record exists
    const allCustomers = await listCustomers(businessId);
    expect(allCustomers.filter((c) => c.id === offlineCust.id)).toHaveLength(1);
  });
});
