import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import { saveCustomer } from '@/database/repositories/customerRepo';
import {
  DuplicateProductError,
  findDuplicateProduct,
  getProductById,
  listInventoryMovements,
  listProducts,
  saveProduct,
} from '@/database/repositories/productRepo';
import { createSale } from '@/database/repositories/salesRepo';
import {
  getDueOutboxItems,
  getPendingOutboxCount,
  markOutboxItemSynced,
} from '@/database/repositories/syncRepo';
import { __setTestDatabase, getDatabase } from '@/database/sqlite';
import { calculatePosTotals } from '@/features/pos/calculator';
import { productSchema } from '@/features/validation/schemas';
import { usePosStore } from '@/stores/posStore';
import { createInMemoryTestDb } from './helpers/sqliteTestDb';

describe('Quick Add Product directly from POS Billing', () => {
  const ownerId = 'owner-2222-4222-8222-222222222222';
  let businessId = '';

  beforeEach(async () => {
    createInMemoryTestDb();
    usePosStore.getState().resetCart(true);

    const { business } = await saveBusinessAndSettings({
      owner_id: ownerId,
      name: 'Mahavir General Store',
      owner_name: 'Suresh Jain',
      category: 'Grocery',
      phone: '9876512345',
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

  it('quick-adds a product offline, preserves existing cart/customer/discounts, edits qty/price/disc, and deducts stock once', async () => {
    const existingProduct = await saveProduct({
      business_id: businessId,
      name: 'Mustard Oil 1L',
      category_name: 'Groceries',
      unit: 'ltr',
      purchase_price: 120,
      selling_price: 150,
      gst_rate: 5,
      opening_stock: 20,
      min_stock_level: 3,
    });

    const customer = await saveCustomer({
      business_id: businessId,
      name: 'Mohan Lal',
      phone: '9988776655',
    });

    // Existing active bill state before quick-adding new product
    const store = usePosStore.getState();
    store.addProduct(existingProduct);
    store.updateQuantity(existingProduct.id, 2);
    store.setSelectedCustomer(customer);
    store.setGstEnabled(true);
    store.setBillDiscount('flat', 10);
    store.setNotes('Counter 1 urgent');

    // Validate & create new product via existing schema + saveProduct
    const parsed = productSchema.safeParse({
      name: 'Basmati Rice 1kg',
      category_name: 'Groceries',
      unit: 'kg',
      purchase_price: 80,
      selling_price: 100,
      gst_rate: 5,
      opening_stock: 10,
      min_stock_level: 2,
      barcode: '8901234567890',
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    const newProduct = await saveProduct({
      business_id: businessId,
      ...parsed.data,
    });
    expect(newProduct.current_stock).toBe(10);

    // Add newly created product to active bill -> defaults to qty = 1 while keeping everything else intact
    usePosStore.getState().addProduct(newProduct);

    let activeState = usePosStore.getState();
    expect(activeState.items).toHaveLength(2);
    expect(activeState.items[0].quantity).toBe(2); // existing item qty preserved
    expect(activeState.items[1].productId).toBe(newProduct.id);
    expect(activeState.items[1].quantity).toBe(1); // default qty 1
    expect(activeState.selectedCustomer?.id).toBe(customer.id);
    expect(activeState.billDiscountValue).toBe(10);
    expect(activeState.gstEnabled).toBe(true);
    expect(activeState.notes).toBe('Counter 1 urgent');

    // Edit quantity (1.5 kg), price (110), and item discount (5) on quick-added product
    activeState.setLineQuantity(newProduct.id, 1.5);
    activeState.setItemPrice(newProduct.id, 110);
    activeState.setItemDiscount(newProduct.id, 5);

    activeState = usePosStore.getState();
    const totals = calculatePosTotals({
      items: activeState.items,
      gstEnabled: activeState.gstEnabled,
      billDiscountType: activeState.billDiscountType,
      billDiscountValue: activeState.billDiscountValue,
      paidAmount: 0,
    });

    // Item 1: 2 * 150 = 300; Item 2: 1.5 * 110 = 165 - 5 = 160 -> subtotal 465, itemDisc 5, billDisc 10 -> taxable 450
    // 5% GST on 450 = 22.5 -> totalAmount = 472.5
    expect(totals.subtotal).toBe(465);
    expect(totals.totalDiscount).toBe(15);
    expect(totals.taxAmount).toBe(22.5);
    expect(totals.totalAmount).toBe(472.5);

    const saleDetails = await createSale({
      businessId,
      customerId: customer.id,
      customerName: customer.name,
      items: activeState.items,
      gstEnabled: activeState.gstEnabled,
      billDiscountType: activeState.billDiscountType,
      billDiscountValue: activeState.billDiscountValue,
      paidAmount: totals.totalAmount,
      paymentMethod: 'cash',
      payments: [{ method: 'cash', amount: totals.totalAmount }],
      notes: activeState.notes,
    });

    expect(saleDetails.sale.total_amount).toBe(472.5);

    // Stock deducted once: 10 - 1.5 = 8.5 kg; existing product 20 - 2 = 18 ltr
    const reloadedNew = await getProductById(newProduct.id);
    const reloadedExisting = await getProductById(existingProduct.id);
    expect(reloadedNew?.current_stock).toBe(8.5);
    expect(reloadedExisting?.current_stock).toBe(18);

    const movements = await listInventoryMovements(businessId, newProduct.id);
    expect(movements.map((m) => m.movement_type).sort()).toEqual(['opening', 'sale']);

    // Outbox queues product, opening movement, sale, items & payment for background sync
    const pendingCount = await getPendingOutboxCount(businessId);
    expect(pendingCount).toBeGreaterThanOrEqual(5);
    const due = await getDueOutboxItems(businessId);
    expect(due.some((o) => o.table_name === 'products' && o.record_id === newProduct.id)).toBe(true);
    for (const row of due) {
      await markOutboxItemSynced(row);
    }
    expect(await getPendingOutboxCount(businessId)).toBe(0);
  });

  it('prevents duplicate products by barcode or case-insensitive name within the same business but allows across businesses', async () => {
    const first = await saveProduct({
      business_id: businessId,
      name: 'Amul Butter 100g',
      category_name: 'Groceries',
      unit: 'pack',
      purchase_price: 48,
      selling_price: 56,
      gst_rate: 12,
      opening_stock: 10,
      min_stock_level: 2,
      barcode: '8901262010016',
    });

    await expect(
      saveProduct({
        business_id: businessId,
        name: '  amul butter 100g ',
        category_name: 'Groceries',
        unit: 'pack',
        purchase_price: 48,
        selling_price: 58,
        gst_rate: 12,
        opening_stock: 5,
        min_stock_level: 2,
      }),
    ).rejects.toThrow(DuplicateProductError);

    await expect(
      saveProduct({
        business_id: businessId,
        name: 'Butter Pack Different Name',
        category_name: 'Groceries',
        unit: 'pack',
        purchase_price: 48,
        selling_price: 58,
        gst_rate: 12,
        opening_stock: 5,
        min_stock_level: 2,
        barcode: '8901262010016',
      }),
    ).rejects.toThrow(DuplicateProductError);

    const match = await findDuplicateProduct({
      businessId,
      name: 'AMUL BUTTER 100G',
    });
    expect(match?.product.id).toBe(first.id);
    expect(match?.field).toBe('name');

    // Separate business isolation: same product name & barcode is allowed in another business
    const { business: biz2 } = await saveBusinessAndSettings({
      owner_id: 'owner-other',
      name: 'Second Shop',
      owner_name: 'Other Owner',
      category: 'Grocery',
      phone: '9000000001',
      currency: 'INR',
      financial_year: '2026-27',
      invoice_prefix: 'SS',
      gst_enabled: true,
      default_gst_rate: 5,
      allow_negative_stock: false,
    });
    const inBiz2 = await saveProduct({
      business_id: biz2.id,
      name: 'Amul Butter 100g',
      category_name: 'Groceries',
      unit: 'pack',
      purchase_price: 48,
      selling_price: 56,
      gst_rate: 12,
      opening_stock: 4,
      min_stock_level: 1,
      barcode: '8901262010016',
    });
    expect(inBiz2.business_id).toBe(biz2.id);
    expect((await listProducts(businessId)).length).toBe(1);
    expect((await listProducts(biz2.id)).length).toBe(1);
  });

  it('respects negative stock rules when opening stock is zero', async () => {
    const zeroStockProd = await saveProduct({
      business_id: businessId,
      name: 'Zero Stock Soap',
      category_name: 'Personal Care',
      unit: 'pcs',
      purchase_price: 20,
      selling_price: 30,
      gst_rate: 18,
      opening_stock: 0,
      min_stock_level: 5,
    });

    expect(zeroStockProd.current_stock).toBe(0);

    // Negative stock disabled -> sale fails cleanly
    await expect(
      createSale({
        businessId,
        items: [
          {
            productId: zeroStockProd.id,
            productName: zeroStockProd.name,
            unit: zeroStockProd.unit,
            quantity: 1,
            unitPrice: 30,
            purchaseCost: 20,
            taxRate: 18,
          },
        ],
        gstEnabled: true,
        billDiscountType: 'flat',
        billDiscountValue: 0,
        paidAmount: 35.4,
        paymentMethod: 'cash',
        payments: [{ method: 'cash', amount: 35.4 }],
      }),
    ).rejects.toThrow(/Insufficient stock/i);

    // Negative stock explicitly enabled in business_settings -> sale succeeds and stock becomes -1
    const db = await getDatabase();
    await db.runAsync('UPDATE business_settings SET allow_negative_stock = 1 WHERE business_id = ?', businessId);

    const sale = await createSale({
      businessId,
      items: [
        {
          productId: zeroStockProd.id,
          productName: zeroStockProd.name,
          unit: zeroStockProd.unit,
          quantity: 1,
          unitPrice: 30,
          purchaseCost: 20,
          taxRate: 18,
        },
      ],
      gstEnabled: true,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 35.4,
      paymentMethod: 'cash',
      payments: [{ method: 'cash', amount: 35.4 }],
    });
    expect(sale.sale.total_amount).toBe(35.4);
    expect((await getProductById(zeroStockProd.id))?.current_stock).toBe(-1);
  });

  it('bills 20 different products with direct quantities (15, 20, 100, 0.5, 1.25, etc.) and updates totals & stock accurately', async () => {
    const qtyPlan = [
      { qty: 15, unit: 'pcs', price: 10, stock: 50 },
      { qty: 20, unit: 'pcs', price: 12, stock: 60 },
      { qty: 100, unit: 'pcs', price: 5, stock: 200 },
      { qty: 0.5, unit: 'kg', price: 120, stock: 20 },
      { qty: 1.25, unit: 'ltr', price: 80, stock: 15 },
      { qty: 2, unit: 'pack', price: 25, stock: 30 },
      { qty: 5, unit: 'box', price: 40, stock: 20 },
      { qty: 10, unit: 'pcs', price: 15, stock: 40 },
      { qty: 50, unit: 'pcs', price: 2, stock: 100 },
      { qty: 0.25, unit: 'kg', price: 200, stock: 10 },
      { qty: 3, unit: 'dozen', price: 60, stock: 10 },
      { qty: 7, unit: 'pcs', price: 11, stock: 25 },
      { qty: 12, unit: 'pack', price: 18, stock: 30 },
      { qty: 25, unit: 'pcs', price: 9, stock: 80 },
      { qty: 1.5, unit: 'kg', price: 90, stock: 12 },
      { qty: 2.75, unit: 'ltr', price: 40, stock: 25 },
      { qty: 8, unit: 'pcs', price: 30, stock: 50 },
      { qty: 30, unit: 'pcs', price: 4, stock: 100 },
      { qty: 18, unit: 'pcs', price: 6, stock: 50 },
      { qty: 0.75, unit: 'kg', price: 160, stock: 10 },
    ];

    const createdProducts = [];
    for (let i = 0; i < qtyPlan.length; i += 1) {
      const p = await saveProduct({
        business_id: businessId,
        name: `Bulk Item ${i + 1}`,
        category_name: 'Groceries',
        unit: qtyPlan[i].unit,
        purchase_price: qtyPlan[i].price * 0.8,
        selling_price: qtyPlan[i].price,
        gst_rate: 5,
        opening_stock: qtyPlan[i].stock,
        min_stock_level: 2,
      });
      createdProducts.push(p);
      // Newly added product defaults to quantity = 1
      usePosStore.getState().addProduct(p);
      expect(usePosStore.getState().items[i].quantity).toBe(1);
      // Directly set entered quantity via store setter (preserving row while typing)
      usePosStore.getState().setLineQuantity(p.id, 0);
      expect(usePosStore.getState().items).toHaveLength(i + 1);
      usePosStore.getState().setLineQuantity(p.id, qtyPlan[i].qty);
    }

    const cartItems = usePosStore.getState().items;
    expect(cartItems).toHaveLength(20);

    const totals = calculatePosTotals({
      items: cartItems,
      gstEnabled: true,
      billDiscountType: 'flat',
      billDiscountValue: 50,
      paidAmount: 0,
    });

    const expectedSubtotal = qtyPlan.reduce(
      (sum, entry) => Number((sum + entry.qty * entry.price).toFixed(2)),
      0,
    );
    expect(totals.subtotal).toBe(expectedSubtotal);
    expect(totals.totalDiscount).toBe(50);

    const saleDetails = await createSale({
      businessId,
      items: cartItems,
      gstEnabled: true,
      billDiscountType: 'flat',
      billDiscountValue: 50,
      paidAmount: totals.totalAmount,
      paymentMethod: 'cash',
      payments: [{ method: 'cash', amount: totals.totalAmount }],
    });

    expect(saleDetails.items).toHaveLength(20);
    expect(saleDetails.sale.total_amount).toBe(totals.totalAmount);

    for (let i = 0; i < createdProducts.length; i += 1) {
      const reloaded = await getProductById(createdProducts[i].id);
      const expectedStock = Number((qtyPlan[i].stock - qtyPlan[i].qty).toFixed(3));
      expect(reloaded?.current_stock).toBe(expectedStock);
    }

    // Zero quantity is rejected at repository level if ever bypassed
    await expect(
      createSale({
        businessId,
        items: [{ ...cartItems[0], quantity: 0 }],
        gstEnabled: true,
        billDiscountType: 'flat',
        billDiscountValue: 0,
        paidAmount: 0,
        paymentMethod: 'cash',
        payments: [],
      }),
    ).rejects.toThrow();
  });
});
