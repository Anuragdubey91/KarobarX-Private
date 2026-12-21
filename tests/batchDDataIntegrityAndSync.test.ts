import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';

describe('KarobarX Batch D — Sync, Sales, Purchases, Inventory & Ledger Integrity', () => {
  afterEach(() => {
    try {
      const { useAuthStore } = require('@/stores/authStore') as typeof import('@/stores/authStore');
      useAuthStore.getState().clearSession();
    } catch {
      // ignore if isolated
    }
    teardownTestDb();
    jest.restoreAllMocks();
  });

  it('AUD-C5: editSale enqueues item deletes, restored stock/movements, customer_ledger adjustment, and clamps paid_amount', async () => {
    const db = createInMemoryTestDb();
    require('@/database/sqlite').__setTestDatabase(db);

    const { saveBusinessAndSettings } = require('@/database/repositories/businessRepo');
    const { saveProduct, getProductById } = require('@/database/repositories/productRepo');
    const { saveCustomer, getCustomerById } = require('@/database/repositories/customerRepo');
    const { createSale, editSale, getSaleDetails } = require('@/database/repositories/salesRepo');

    const { business } = await saveBusinessAndSettings({
      id: 'biz-d-1',
      owner_id: 'owner-d-1',
      name: 'Integrity Kirana',
      owner_name: 'Vikram',
      category: 'Kirana',
      phone: '9876543210',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'IK',
      gst_enabled: false,
      default_gst_rate: 0,
      allow_negative_stock: false,
    });

    const prodA = await saveProduct({
      business_id: business.id,
      category_name: 'Grocery',
      name: 'Sugar 1kg',
      unit: 'kg',
      purchase_price: 40,
      selling_price: 50,
      gst_rate: 0,
      opening_stock: 10,
      min_stock_level: 1,
    });
    const prodB = await saveProduct({
      business_id: business.id,
      category_name: 'Grocery',
      name: 'Tea 250g',
      unit: 'pack',
      purchase_price: 80,
      selling_price: 100,
      gst_rate: 0,
      opening_stock: 10,
      min_stock_level: 1,
    });
    const cust = await saveCustomer({
      business_id: business.id,
      name: 'Suresh',
      phone: '9876500001',
    });

    // Bill: 2 Sugar (100) + 1 Tea (100) = 200; paid 150, credit due 50
    const created = await createSale({
      businessId: business.id,
      customerId: cust.id,
      customerName: cust.name,
      items: [
        {
          productId: prodA.id,
          productName: prodA.name,
          unit: prodA.unit,
          quantity: 2,
          unitPrice: 50,
          purchaseCost: 40,
          taxRate: 0,
        },
        {
          productId: prodB.id,
          productName: prodB.name,
          unit: prodB.unit,
          quantity: 1,
          unitPrice: 100,
          purchaseCost: 80,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 150,
      paymentMethod: 'cash',
    });

    await db.runAsync('DELETE FROM sync_outbox');

    // Edit bill down to ONLY 1 Sugar (50) — removes Tea and reduces total below previous paidAmount (150 -> 50)
    const edited = await editSale({
      businessId: business.id,
      saleId: created.sale.id,
      items: [
        {
          productId: prodA.id,
          productName: prodA.name,
          unit: prodA.unit,
          quantity: 1,
          unitPrice: 50,
          purchaseCost: 40,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      editReason: 'Customer returned Tea and reduced Sugar qty',
    });

    expect(edited.sale.total_amount).toBe(50);
    expect(edited.sale.paid_amount).toBe(50);
    expect(edited.sale.due_amount).toBe(0);
    expect(edited.sale.payment_status).toBe('paid');

    // Removed product B stock is fully restored (10), Sugar is at 9
    expect((await getProductById(prodB.id))?.current_stock).toBe(10);
    expect((await getProductById(prodA.id))?.current_stock).toBe(9);
    // Customer due reduced cleanly from 50 to 0
    expect((await getCustomerById(cust.id))?.current_balance).toBe(0);

    // Outbox must contain DELETE for removed sale_items, restored product B, inventory_movements, and customer_ledger
    const outbox = await db.getAllAsync<{
      table_name: string;
      record_id: string;
      operation: string;
    }>('SELECT table_name, record_id, operation FROM sync_outbox');

    const deletedSaleItemIds = outbox
      .filter((o) => o.table_name === 'sale_items' && o.operation === 'delete')
      .map((o) => o.record_id);
    expect(deletedSaleItemIds).toEqual(expect.arrayContaining(created.items.map((i: { id: string }) => i.id)));
    expect(outbox.some((o) => o.table_name === 'products' && o.record_id === prodB.id)).toBe(true);
    expect(outbox.some((o) => o.table_name === 'inventory_movements')).toBe(true);
    expect(outbox.some((o) => o.table_name === 'customer_ledger')).toBe(true);

    const refreshed = await getSaleDetails(created.sale.id);
    expect(refreshed?.sale.paid_amount).toBe(50);
  });

  it('AUD-C6: reconcilePendingUpiPayment and reverseSale preserve unrelated udhaar & avoid double/negative balance corruption', async () => {
    const db = createInMemoryTestDb();
    require('@/database/sqlite').__setTestDatabase(db);

    const { saveBusinessAndSettings } = require('@/database/repositories/businessRepo');
    const { saveProduct } = require('@/database/repositories/productRepo');
    const { saveCustomer, getCustomerById } = require('@/database/repositories/customerRepo');
    const { addCustomerKhataEntry } = require('@/database/repositories/khataRepo');
    const {
      createSale,
      reconcilePendingUpiPayment,
      reverseSale,
      getSaleDetails,
    } = require('@/database/repositories/salesRepo');

    const { business } = await saveBusinessAndSettings({
      id: 'biz-d-2',
      owner_id: 'owner-d-2',
      name: 'UPI Ledger Shop',
      owner_name: 'Anil',
      category: 'Kirana',
      phone: '9876543211',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'UL',
      gst_enabled: false,
      default_gst_rate: 0,
      allow_negative_stock: false,
      upi_id: 'anilshop@okaxis',
    });

    const prod = await saveProduct({
      business_id: business.id,
      category_name: 'General',
      name: 'Oil 1L',
      unit: 'ltr',
      purchase_price: 150,
      selling_price: 200,
      gst_rate: 0,
      opening_stock: 50,
      min_stock_level: 5,
    });
    const cust = await saveCustomer({
      business_id: business.id,
      name: 'Ramesh Udhaar',
      phone: '9988112233',
    });

    // Unrelated prior udhaar = 500
    await addCustomerKhataEntry({
      businessId: business.id,
      customerId: cust.id,
      entryType: 'baaki',
      amount: 500,
    });
    expect((await getCustomerById(cust.id))?.current_balance).toBe(500);

    // Split bill = 1000: Pending UPI 400 + Credit 600 -> genuineCreditDue = 600 -> balance = 1100
    const splitSale = await createSale({
      businessId: business.id,
      customerId: cust.id,
      customerName: cust.name,
      items: [
        {
          productId: prod.id,
          productName: prod.name,
          unit: prod.unit,
          quantity: 5,
          unitPrice: 200,
          purchaseCost: 150,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 400,
      paymentMethod: 'upi',
      payments: [
        {
          method: 'upi',
          amount: 400,
          verificationStatus: 'pending',
          upiVpa: 'anilshop@okaxis',
          upiTrRef: 'KXUL01',
        },
        { method: 'credit', amount: 600 },
      ],
    });
    expect((await getCustomerById(cust.id))?.current_balance).toBe(1100);

    // Confirm full 400 Pending UPI -> MUST NOT reduce the 500 unrelated udhaar or the 600 credit!
    await reconcilePendingUpiPayment({
      businessId: business.id,
      saleId: splitSale.sale.id,
      paymentId: splitSale.payments[0].id,
      action: 'manual_confirm',
      utrReference: 'UTR90001122',
    });
    expect((await getCustomerById(cust.id))?.current_balance).toBe(1100);
    expect((await getSaleDetails(splitSale.sale.id))?.sale.due_amount).toBe(600);

    // New split bill = 1000: Pending UPI 400 + Credit 600 -> balance = 1700; then reverseSale MUST reverse ONLY 600 (balance returns to 1100)
    const saleToReverse = await createSale({
      businessId: business.id,
      customerId: cust.id,
      customerName: cust.name,
      items: [
        {
          productId: prod.id,
          productName: prod.name,
          unit: prod.unit,
          quantity: 5,
          unitPrice: 200,
          purchaseCost: 150,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 400,
      paymentMethod: 'upi',
      payments: [
        {
          method: 'upi',
          amount: 400,
          verificationStatus: 'pending',
          upiVpa: 'anilshop@okaxis',
          upiTrRef: 'KXUL02',
        },
        { method: 'credit', amount: 600 },
      ],
    });
    expect((await getCustomerById(cust.id))?.current_balance).toBe(1700);

    await reverseSale({
      businessId: business.id,
      saleId: saleToReverse.sale.id,
      targetStatus: 'cancelled',
      reason: 'Customer cancelled before paying UPI',
    });
    expect((await getCustomerById(cust.id))?.current_balance).toBe(1100);
    const revDetails = await getSaleDetails(saleToReverse.sale.id);
    expect(revDetails?.payments[0].amount).toBe(0);

    // cancel_pending adds pending UPI amount to customer udhaar ONCE, and rejects duplicate cancel_pending calls
    const thirdPending = await createSale({
      businessId: business.id,
      customerId: cust.id,
      customerName: cust.name,
      items: [
        {
          productId: prod.id,
          productName: prod.name,
          unit: prod.unit,
          quantity: 1,
          unitPrice: 200,
          purchaseCost: 150,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 200,
      paymentMethod: 'upi',
      upiVpa: 'anilshop@okaxis',
      upiTrRef: 'KXUL03',
      paymentVerificationStatus: 'pending',
    });
    expect((await getCustomerById(cust.id))?.current_balance).toBe(1100);

    await reconcilePendingUpiPayment({
      businessId: business.id,
      saleId: thirdPending.sale.id,
      paymentId: thirdPending.payments[0].id,
      action: 'cancel_pending',
    });
    expect((await getCustomerById(cust.id))?.current_balance).toBe(1300);

    await expect(
      reconcilePendingUpiPayment({
        businessId: business.id,
        saleId: thirdPending.sale.id,
        paymentId: thirdPending.payments[0].id,
        action: 'cancel_pending',
      }),
    ).rejects.toThrow(/already been cancelled/i);
    expect((await getCustomerById(cust.id))?.current_balance).toBe(1300);
  });

  it('AUD-C7: returnPurchase and recordPurchasePayment enqueue inventory_movements, purchase_payments, and supplier_ledger to outbox', async () => {
    const db = createInMemoryTestDb();
    require('@/database/sqlite').__setTestDatabase(db);

    const { saveBusinessAndSettings } = require('@/database/repositories/businessRepo');
    const { saveProduct } = require('@/database/repositories/productRepo');
    const { saveSupplier } = require('@/database/repositories/supplierRepo');
    const {
      createPurchase,
      recordPurchasePayment,
      returnPurchase,
    } = require('@/database/repositories/purchaseRepo');

    const { business } = await saveBusinessAndSettings({
      id: 'biz-d-3',
      owner_id: 'owner-d-3',
      name: 'Purchase Sync Shop',
      owner_name: 'Karan',
      category: 'Kirana',
      phone: '9876543212',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'PS',
      gst_enabled: false,
      default_gst_rate: 0,
      allow_negative_stock: false,
    });

    const prod = await saveProduct({
      business_id: business.id,
      category_name: 'General',
      name: 'Soap',
      unit: 'pcs',
      purchase_price: 20,
      selling_price: 30,
      gst_rate: 0,
      opening_stock: 10,
      min_stock_level: 2,
    });
    const sup = await saveSupplier({
      business_id: business.id,
      name: 'Metro Distributors',
      phone: '9876500099',
    });

    const pur = await createPurchase({
      businessId: business.id,
      supplierId: sup.id,
      invoiceNumber: 'PUR-D-1',
      purchaseDate: new Date().toISOString(),
      items: [{ productId: prod.id, productName: prod.name, unit: 'pcs', quantity: 5, unitCost: 20 }],
      additionalCosts: 0,
      paidAmount: 40,
      paymentMethod: 'cash',
    });

    await db.runAsync('DELETE FROM sync_outbox');
    await recordPurchasePayment({
      businessId: business.id,
      purchaseId: pur.purchase.id,
      amount: 30,
      paymentMethod: 'bank',
    });

    const payOutbox = await db.getAllAsync<{ table_name: string }>(
      'SELECT table_name FROM sync_outbox',
    );
    expect(payOutbox.map((r) => r.table_name)).toEqual(
      expect.arrayContaining(['purchases', 'purchase_payments', 'suppliers', 'supplier_ledger']),
    );

    await db.runAsync('DELETE FROM sync_outbox');
    await returnPurchase({
      businessId: business.id,
      purchaseId: pur.purchase.id,
      reason: 'Damaged batch',
    });

    const retOutbox = await db.getAllAsync<{ table_name: string }>(
      'SELECT table_name FROM sync_outbox',
    );
    expect(retOutbox.map((r) => r.table_name)).toEqual(
      expect.arrayContaining([
        'purchases',
        'products',
        'inventory_movements',
        'suppliers',
        'supplier_ledger',
      ]),
    );
  });

  it('AUD-C8 & AUD-H1: syncEngine handles delete ops, +00:00 timestamps, >500-row pagination, pull error cursor retention, and support ticket retry', async () => {
    const db = createInMemoryTestDb();
    let failCustomersPullOnce = true;
    const deletedCloudIds: Array<[string, string]> = [];
    const insertedTickets: string[] = [];

    // Build 550 cloud products to verify pagination beyond 500
    const cloudProducts = Array.from({ length: 550 }, (_, idx) => ({
      id: `cloud-prod-${idx + 1}`,
      business_id: 'biz-d-4',
      category_id: null,
      category_name: 'Bulk',
      name: `Cloud Item ${idx + 1}`,
      sku: null,
      barcode: null,
      image_url: null,
      unit: 'pcs',
      purchase_price: 10,
      selling_price: 15,
      gst_rate: 0,
      opening_stock: 1,
      current_stock: 5,
      min_stock_level: 1,
      damaged_stock: 0,
      expiry_date: null,
      description: null,
      is_active: true,
      created_at: '2026-12-20T10:00:00+00:00',
      updated_at: `2026-12-20T10:${String(Math.floor(idx / 60)).padStart(2, '0')}:${String(idx % 60).padStart(2, '0')}+00:00`,
      deleted_at: null,
    }));

    let mockOnline = false;
    let ticketCollisionRemaining = 1;

    const mockSupabase = {
      auth: {
        getSession: async () => ({
          data: { session: { user: { id: 'owner-d-4' } } },
        }),
      },
      from: (table: string) => {
        const filters = new Map<string, unknown>();
        const builder = {
          select: () => builder,
          eq: (col: string, val: unknown) => {
            filters.set(col, val);
            return builder;
          },
          gt: (col: string, val: unknown) => {
            filters.set(`gt:${col}`, val);
            return builder;
          },
          order: () => builder,
          limit: async () => ({ data: [], error: null }),
          range: async (from: number, to: number) => {
            if (table === 'customers' && failCustomersPullOnce) {
              return { data: null, error: { message: 'Temporary customers pull timeout' } };
            }
            if (table === 'products') {
              return { data: cloudProducts.slice(from, to + 1), error: null };
            }
            return { data: [], error: null };
          },
          maybeSingle: async () => ({ data: null, error: null }),
          upsert: async () => ({ error: null }),
          insert: async (payload: Record<string, unknown>) => {
            if (table === 'support_tickets') {
              if (ticketCollisionRemaining > 0) {
                ticketCollisionRemaining -= 1;
                return {
                  error: {
                    code: '23505',
                    message: 'duplicate key value violates unique constraint "ticket_code"',
                  },
                };
              }
              insertedTickets.push(String(payload.ticket_code));
              return { error: null };
            }
            return { error: null };
          },
          delete: () => ({
            eq: (_col: string, idVal: string) => ({
              eq: async () => {
                deletedCloudIds.push([table, idVal]);
                return { error: null };
              },
            }),
          }),
        };
        return builder;
      },
    };

    let syncEngine!: typeof import('@/services/syncEngine');
    let businessRepo!: typeof import('@/database/repositories/businessRepo');
    let syncRepo!: typeof import('@/database/repositories/syncRepo');
    let adminRepo!: typeof import('@/database/repositories/adminRepo');

    jest.resetModules();
    await jest.isolateModulesAsync(async () => {
      require('@/database/sqlite').__setTestDatabase(db);
      jest.doMock('expo-network', () => ({
        getNetworkStateAsync: jest.fn(async () => ({
          isConnected: mockOnline,
          isInternetReachable: mockOnline,
        })),
      }));
      jest.doMock('@/services/supabase', () => ({
        SUPABASE_URL: 'https://mjpzmfzceobihpisaaym.supabase.co',
        SUPABASE_ANON_KEY: 'sb_publishable_staging_test_placeholder_key',
        isSupabaseConfigured: true,
        getSupabaseProjectRef: () => 'mjpzmfzceobihpisaaym',
        getSupabase: () => mockSupabase,
      }));
      syncEngine = require('@/services/syncEngine');
      businessRepo = require('@/database/repositories/businessRepo');
      syncRepo = require('@/database/repositories/syncRepo');
      adminRepo = require('@/database/repositories/adminRepo');
    });

    // Timestamp helper compares +00:00 vs Z by epoch ms properly
    expect(syncEngine.compareIsoTimestamps('2026-12-20T20:00:00+00:00', '2026-12-20T20:00:00.500Z')).toBe(-1);
    expect(syncEngine.compareIsoTimestamps('2026-12-20T20:00:01+00:00', '2026-12-20T20:00:00.500Z')).toBe(1);

    await businessRepo.saveBusinessAndSettings({
      id: 'biz-d-4',
      owner_id: 'owner-d-4',
      name: 'Cloud Sync Store',
      owner_name: 'Owner',
      category: 'Kirana',
      phone: '9876543214',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'CS',
      gst_enabled: true,
      default_gst_rate: 18,
      allow_negative_stock: false,
    });

    // Enqueue a delete outbox item & create an offline support ticket while offline
    await db.runAsync('DELETE FROM sync_outbox');
    await syncRepo.enqueueOutbox(db, {
      businessId: 'biz-d-4',
      tableName: 'sale_items',
      recordId: 'del-item-99',
      operation: 'delete',
      payload: { id: 'del-item-99', business_id: 'biz-d-4' },
    });

    const ticket = await adminRepo.createSupportTicket({
      shopId: 'shop-d-4',
      shopName: 'Cloud Sync Store',
      customerName: 'Owner',
      phone: '9876543214',
      category: 'Billing',
      message: 'Created offline ticket',
    });
    expect(ticket.ticket_code).toMatch(/^TKT-\d{4}-0001-[A-F0-9]{4}$/);

    // Go online -> first sync has partial pull failure on customers
    mockOnline = true;
    const firstSync = await syncEngine.syncNow('biz-d-4', true);
    expect(deletedCloudIds).toEqual([['sale_items', 'del-item-99']]);
    expect(firstSync.pulled).toBe(550);
    expect(firstSync.status).toBe('partial');
    expect(firstSync.error).toContain('customers');
    // Global last_synced must NOT advance when a table failed pull!
    expect(await syncRepo.getSyncMeta('last_synced_biz-d-4')).toBeNull();
    // Offline support ticket synced and recovered from 23505 collision!
    expect(insertedTickets).toHaveLength(1);

    const localProdCount = await db.getFirstAsync<{ cnt: number }>(
      'SELECT COUNT(*) as cnt FROM products WHERE business_id = ?',
      'biz-d-4',
    );
    expect(localProdCount?.cnt).toBe(550);

    // Retry once customers recovers -> global cursor advances cleanly
    failCustomersPullOnce = false;
    const secondSync = await syncEngine.syncNow('biz-d-4', true);
    expect(secondSync.status).toBe('synced');
    expect(await syncRepo.getSyncMeta('last_synced_biz-d-4')).not.toBeNull();
  }, 15000);

  it('AUD-H3 & AUD-H4: isolates concurrent SQLite transactions and restores full backups with outbox sync', async () => {
    const db = createInMemoryTestDb();
    require('@/database/sqlite').__setTestDatabase(db);

    const { withDbTransaction } = require('@/database/sqlite');
    const { saveBusinessAndSettings } = require('@/database/repositories/businessRepo');
    const { saveProduct, listProducts } = require('@/database/repositories/productRepo');
    const {
      exportBusinessBackup,
      restoreBusinessBackup,
    } = require('@/database/repositories/backupRepo');
    const {
      scanBusinessAlerts,
      listNotifications,
    } = require('@/database/repositories/notificationsRepo');
    const { saveCustomer } = require('@/database/repositories/customerRepo');
    const { addCustomerKhataEntry } = require('@/database/repositories/khataRepo');

    const { business } = await saveBusinessAndSettings({
      id: 'biz-d-5',
      owner_id: 'owner-d-5',
      name: 'Backup Store',
      owner_name: 'Owner',
      category: 'Kirana',
      phone: '9876543215',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'BS',
      gst_enabled: true,
      default_gst_rate: 18,
      allow_negative_stock: false,
    });

    const p1 = await saveProduct({
      business_id: business.id,
      category_name: 'Grocery',
      name: 'Backed Up Item',
      unit: 'pcs',
      purchase_price: 10,
      selling_price: 20,
      gst_rate: 0,
      opening_stock: 5,
      min_stock_level: 1,
    });

    // Trigger low stock / due notification included in backup
    const cust = await saveCustomer({ business_id: business.id, name: 'Due Cust', phone: '9811122233' });
    await addCustomerKhataEntry({ businessId: business.id, customerId: cust.id, entryType: 'baaki', amount: 500 });
    await scanBusinessAlerts(business.id);
    expect(await listNotifications(business.id)).toHaveLength(1);

    const backup = await exportBusinessBackup(business.id);
    expect(backup.tables.notifications).toHaveLength(1);

    // Add post-backup item that should be removed upon restore
    await saveProduct({
      business_id: business.id,
      category_name: 'Grocery',
      name: 'Post Backup Stale Item',
      unit: 'pcs',
      purchase_price: 30,
      selling_price: 40,
      gst_rate: 0,
      opening_stock: 2,
      min_stock_level: 1,
    });
    expect(await listProducts(business.id)).toHaveLength(2);

    // Concurrent independent transaction: Caller A fails and rolls back while Caller B commits cleanly
    const txA = withDbTransaction(async (txnA: typeof db) => {
      await txnA.runAsync('UPDATE products SET current_stock = 999 WHERE id = ?', p1.id);
      await new Promise((r) => setTimeout(r, 25));
      throw new Error('Caller A rolled back');
    });
    const txB = withDbTransaction(async (txnB: typeof db) => {
      await txnB.runAsync('UPDATE products SET selling_price = 25 WHERE id = ?', p1.id);
      return 'committed-B';
    });

    await expect(txA).rejects.toThrow('Caller A rolled back');
    await expect(txB).resolves.toBe('committed-B');

    const afterConcurrent = await db.getFirstAsync<{ current_stock: number; selling_price: number }>(
      'SELECT current_stock, selling_price FROM products WHERE id = ?',
      p1.id,
    );
    expect(afterConcurrent?.current_stock).toBe(5);
    expect(afterConcurrent?.selling_price).toBe(25);

    // Restore backup clears post-backup stale row, restores notifications, marks sync_status='pending', and enqueues sync_outbox
    await restoreBusinessBackup(backup, {
      targetBusinessId: business.id,
      expectedOwnerId: 'owner-d-5',
    });

    const restoredProducts = await listProducts(business.id);
    expect(restoredProducts).toHaveLength(1);
    expect(restoredProducts[0].selling_price).toBe(20);
    expect(restoredProducts[0].sync_status).toBe('pending');
    expect(await listNotifications(business.id)).toHaveLength(1);

    const outboxTables = await db.getAllAsync<{ table_name: string }>(
      'SELECT table_name FROM sync_outbox WHERE business_id = ?',
      business.id,
    );
    expect(outboxTables.map((r) => r.table_name)).toEqual(
      expect.arrayContaining(['products', 'notifications', 'customers', 'customer_ledger']),
    );
  });
});
