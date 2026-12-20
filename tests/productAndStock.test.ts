import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import {
  adjustProductStock,
  getInventoryValuation,
  getProductByBarcode,
  listInventoryMovements,
  listProducts,
  saveProduct,
  softDeleteProduct,
} from '@/database/repositories/productRepo';
import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';

describe('Product CRUD, Stock Calculation & Negative Stock Rules', () => {
  let businessId = '';

  beforeEach(async () => {
    createInMemoryTestDb();
    const res = await saveBusinessAndSettings({
      owner_id: 'user-1',
      name: 'Test Kirana',
      owner_name: 'Owner',
      category: 'Kirana & Grocery',
      phone: '9876543210',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'KX',
      gst_enabled: true,
      default_gst_rate: 5,
      allow_negative_stock: false,
    });
    businessId = res.business.id;
  });

  afterEach(() => {
    teardownTestDb();
  });

  it('creates, searches, updates, adjusts stock, and soft-deletes products', async () => {
    const prod = await saveProduct({
      business_id: businessId,
      category_name: 'Groceries',
      name: 'Tata Salt 1kg',
      sku: 'SALT-1',
      barcode: '8901058000100',
      unit: 'pack',
      purchase_price: 20,
      selling_price: 28,
      gst_rate: 0,
      opening_stock: 15,
      min_stock_level: 5,
    });

    expect(prod.current_stock).toBe(15);

    const foundByBarcode = await getProductByBarcode(businessId, '8901058000100');
    expect(foundByBarcode?.id).toBe(prod.id);

    // Stock In (+10)
    const afterIn = await adjustProductStock({
      businessId,
      productId: prod.id,
      type: 'adjustment_in',
      quantity: 10,
      notes: 'Restock',
      allowNegativeStock: false,
    });
    expect(afterIn.current_stock).toBe(25);

    // Stock Out (-5)
    const afterOut = await adjustProductStock({
      businessId,
      productId: prod.id,
      type: 'adjustment_out',
      quantity: 5,
      notes: 'Damaged',
      allowNegativeStock: false,
    });
    expect(afterOut.current_stock).toBe(20);

    // Prevents negative stock when allowNegativeStock = false
    await expect(
      adjustProductStock({
        businessId,
        productId: prod.id,
        type: 'adjustment_out',
        quantity: 25,
        allowNegativeStock: false,
      }),
    ).rejects.toThrow(/Insufficient stock/);

    // Valuation check
    const val = await getInventoryValuation(businessId);
    expect(val.totalItems).toBe(1);
    expect(val.costValue).toBe(400); // 20 * 20
    expect(val.retailValue).toBe(560); // 20 * 28

    const movements = await listInventoryMovements(businessId, prod.id);
    expect(movements).toHaveLength(3); // opening + in + out

    await softDeleteProduct(businessId, prod.id);
    const listAfterDelete = await listProducts(businessId);
    expect(listAfterDelete).toHaveLength(0);
  });
});
