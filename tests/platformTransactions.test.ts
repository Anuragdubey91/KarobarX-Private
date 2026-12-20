import * as SQLite from 'expo-sqlite';
import { Platform } from 'react-native';
import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import { adjustProductStock, getProductById, saveProduct } from '@/database/repositories/productRepo';
import { createPurchase } from '@/database/repositories/purchaseRepo';
import { createSale } from '@/database/repositories/salesRepo';
import { __setTestDatabase, getDatabase, withDbTransaction } from '@/database/sqlite';
import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';

describe('Platform-Specific SQLite Transactions (Web, Android, iOS)', () => {
  const originalOs = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOs, configurable: true });
    teardownTestDb();
    jest.restoreAllMocks();
  });

  it('uses withTransactionAsync (and NEVER withExclusiveTransactionAsync) on Web for migrations and CRUD', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });

    let exclusiveCalls = 0;
    let webTxnCalls = 0;

    const rawDb = createInMemoryTestDb({
      skipMigrations: true,
      onBeginExclusive: () => {
        exclusiveCalls += 1;
      },
      onBeginWeb: () => {
        webTxnCalls += 1;
      },
    });

    // Make openDatabaseAsync return our raw un-migrated in-memory SQLite instance
    (SQLite as unknown as { openDatabaseAsync?: jest.Mock }).openDatabaseAsync = jest.fn(
      async () => rawDb,
    );
    __setTestDatabase(null);

    const db = await getDatabase();
    expect(db).toBe(rawDb);
    expect(exclusiveCalls).toBe(0);
    expect(webTxnCalls).toBeGreaterThan(0);

    const { business } = await saveBusinessAndSettings({
      owner_id: 'web-user-1',
      name: 'Web Kirana',
      owner_name: 'Shopkeeper',
      category: 'Kirana & Grocery',
      phone: '9876543210',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'WK',
      gst_enabled: true,
      default_gst_rate: 5,
      allow_negative_stock: false,
    });

    // Product CRUD
    const product = await saveProduct({
      business_id: business.id,
      category_name: 'Groceries',
      name: 'Basmati Rice 5kg',
      unit: 'bag',
      purchase_price: 400,
      selling_price: 520,
      gst_rate: 5,
      opening_stock: 10,
      min_stock_level: 2,
    });
    expect(product.current_stock).toBe(10);

    // Purchase (+5 stock -> 15)
    await createPurchase({
      businessId: business.id,
      invoiceNumber: 'PUR-WEB-1',
      purchaseDate: new Date().toISOString(),
      items: [
        {
          productId: product.id,
          productName: product.name,
          unit: product.unit,
          quantity: 5,
          unitCost: 400,
        },
      ],
      additionalCosts: 0,
      paidAmount: 2000,
      paymentMethod: 'cash',
    });
    expect((await getProductById(product.id))?.current_stock).toBe(15);

    // Sale (-3 stock -> 12)
    await createSale({
      businessId: business.id,
      items: [
        {
          productId: product.id,
          productName: product.name,
          unit: product.unit,
          quantity: 3,
          unitPrice: 520,
          purchaseCost: 400,
          taxRate: 5,
        },
      ],
      gstEnabled: true,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 1638,
      paymentMethod: 'upi',
      referenceNo: 'UTR-WEB-01',
      paymentVerificationStatus: 'verified',
    });
    expect((await getProductById(product.id))?.current_stock).toBe(12);

    // Inventory adjustment (-2 stock -> 10)
    await adjustProductStock({
      businessId: business.id,
      productId: product.id,
      type: 'adjustment_out',
      quantity: 2,
      allowNegativeStock: false,
    });
    expect((await getProductById(product.id))?.current_stock).toBe(10);

    expect(exclusiveCalls).toBe(0);
    expect(webTxnCalls).toBeGreaterThanOrEqual(6);
  });

  it('preserves withExclusiveTransactionAsync on Android and iOS', async () => {
    for (const nativeOs of ['android', 'ios'] as const) {
      Object.defineProperty(Platform, 'OS', { value: nativeOs, configurable: true });

      let exclusiveCalls = 0;
      let webTxnCalls = 0;

      const rawDb = createInMemoryTestDb({
        skipMigrations: true,
        onBeginExclusive: () => {
          exclusiveCalls += 1;
        },
        onBeginWeb: () => {
          webTxnCalls += 1;
        },
      });

      (SQLite as unknown as { openDatabaseAsync?: jest.Mock }).openDatabaseAsync = jest.fn(
        async () => rawDb,
      );
      __setTestDatabase(null);

      await getDatabase();
      await saveBusinessAndSettings({
        owner_id: `${nativeOs}-user`,
        name: `${nativeOs} Mart`,
        owner_name: 'Owner',
        category: 'Retail',
        phone: '9876543210',
        currency: 'INR',
        financial_year: '2026-2027',
        invoice_prefix: 'NM',
        gst_enabled: true,
        default_gst_rate: 18,
        allow_negative_stock: false,
      });

      expect(exclusiveCalls).toBeGreaterThanOrEqual(2);
      expect(webTxnCalls).toBe(0);
      teardownTestDb();
    }
  });

  it('prevents duplicate/nested transactions and rolls back cleanly on failure on Web', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    createInMemoryTestDb();

    const { business } = await saveBusinessAndSettings({
      owner_id: 'web-user-2',
      name: 'Safe Web Shop',
      owner_name: 'Owner',
      category: 'Retail',
      phone: '9876543210',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'SW',
      gst_enabled: false,
      default_gst_rate: 0,
      allow_negative_stock: false,
    });

    const prod = await saveProduct({
      business_id: business.id,
      category_name: 'General',
      name: 'Notebook',
      unit: 'pcs',
      purchase_price: 30,
      selling_price: 50,
      gst_rate: 0,
      opening_stock: 5,
      min_stock_level: 1,
    });

    // Nested withDbTransaction reuses active transaction without throwing nested BEGIN
    const nestedResult = await withDbTransaction(async () => {
      return withDbTransaction(async (innerTxn) => {
        const row = await innerTxn.getFirstAsync<{ name: string }>(
          'SELECT name FROM products WHERE id = ?',
          prod.id,
        );
        return row?.name;
      });
    });
    expect(nestedResult).toBe('Notebook');

    // Concurrent calls with same dedupeKey execute only once
    let executions = 0;
    const [r1, r2] = await Promise.all([
      withDbTransaction(
        async () => {
          executions += 1;
          await new Promise((r) => setTimeout(r, 15));
          return 'ok';
        },
        { dedupeKey: 'submit-bill-123' },
      ),
      withDbTransaction(
        async () => {
          executions += 1;
          return 'ok';
        },
        { dedupeKey: 'submit-bill-123' },
      ),
    ]);
    expect(r1).toBe('ok');
    expect(r2).toBe('ok');
    expect(executions).toBe(1);

    // Failed transaction rolls back partial stock write
    await expect(
      withDbTransaction(async (txn) => {
        await txn.runAsync('UPDATE products SET current_stock = 999 WHERE id = ?', prod.id);
        throw new Error('Simulated payment failure');
      }),
    ).rejects.toThrow('Simulated payment failure');

    expect((await getProductById(prod.id))?.current_stock).toBe(5);
  });
});
