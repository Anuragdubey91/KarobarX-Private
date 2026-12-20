import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import { getCustomerById, saveCustomer } from '@/database/repositories/customerRepo';
import { getExpenseSummary, saveExpense } from '@/database/repositories/expenseRepo';
import {
  addCustomerKhataEntry,
  addSupplierKhataEntry,
  getKhataTotals,
} from '@/database/repositories/khataRepo';
import { getProductById, saveProduct } from '@/database/repositories/productRepo';
import { createPurchase, returnPurchase } from '@/database/repositories/purchaseRepo';
import { getBusinessReport, getDashboardSummary } from '@/database/repositories/reportsRepo';
import { createSale } from '@/database/repositories/salesRepo';
import { getSupplierById, saveSupplier } from '@/database/repositories/supplierRepo';
import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';

describe('Purchases, Expenses, Khata Ledgers & Profit Reports', () => {
  let businessId = '';

  beforeEach(async () => {
    createInMemoryTestDb();
    const res = await saveBusinessAndSettings({
      owner_id: 'user-1',
      name: 'Mega Wholesale',
      owner_name: 'Owner',
      category: 'Wholesale',
      phone: '9876543210',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'MW',
      gst_enabled: true,
      default_gst_rate: 18,
      allow_negative_stock: false,
    });
    businessId = res.business.id;
  });

  afterEach(() => {
    teardownTestDb();
  });

  it('computes accurate purchases, expenses, khata balances, and P&L profit from DB records', async () => {
    const supplier = await saveSupplier({ business_id: businessId, name: 'Metro Distributors' });
    const customer = await saveCustomer({ business_id: businessId, name: 'Kiran Store' });

    const product = await saveProduct({
      business_id: businessId,
      category_name: 'Beverages',
      name: 'Green Tea Box',
      unit: 'box',
      purchase_price: 80,
      selling_price: 150,
      gst_rate: 10,
      opening_stock: 0,
      min_stock_level: 3,
    });

    // Purchase 20 boxes @ 80 = 1600 + 50 freight = 1650; pay 1000, due 650
    const pur = await createPurchase({
      businessId,
      supplierId: supplier.id,
      supplierName: supplier.name,
      invoiceNumber: 'SUP-101',
      purchaseDate: new Date().toISOString(),
      items: [
        {
          productId: product.id,
          productName: product.name,
          unit: 'box',
          quantity: 20,
          unitCost: 80,
        },
      ],
      additionalCosts: 50,
      paidAmount: 1000,
      paymentMethod: 'upi',
    });

    expect(pur.purchase.total_amount).toBe(1650);
    expect((await getProductById(product.id))?.current_stock).toBe(20);
    expect((await getSupplierById(supplier.id))?.current_balance).toBe(650);

    // Sell 10 boxes @ 150 (GST disabled for clean check: revenue = 1500, COGS = 10 * 80 = 800, gross = 700)
    await createSale({
      businessId,
      customerId: customer.id,
      customerName: customer.name,
      items: [
        {
          productId: product.id,
          productName: product.name,
          unit: 'box',
          quantity: 10,
          unitPrice: 150,
          purchaseCost: 80,
          taxRate: 10,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 1000,
      paymentMethod: 'cash',
    });

    expect((await getProductById(product.id))?.current_stock).toBe(10);
    expect((await getCustomerById(customer.id))?.current_balance).toBe(500);

    // Record khata entries: customer pays 200 jama -> 300 due; supplier paid 150 jama -> 500 payable
    await addCustomerKhataEntry({
      businessId,
      customerId: customer.id,
      entryType: 'jama',
      amount: 200,
    });
    await addSupplierKhataEntry({
      businessId,
      supplierId: supplier.id,
      entryType: 'jama',
      amount: 150,
    });

    const khataTotals = await getKhataTotals(businessId);
    expect(khataTotals.totalCustomerReceivable).toBe(300);
    expect(khataTotals.totalSupplierPayable).toBe(500);

    // Record Expense: 250 electricity
    await saveExpense({
      business_id: businessId,
      category_name: 'Electricity & Utilities',
      description: 'Shop Light Bill',
      amount: 250,
      payment_method: 'upi',
      expense_date: new Date().toISOString(),
    });

    const expSum = await getExpenseSummary(businessId);
    expect(expSum.todayTotal).toBe(250);

    // Report check: Gross Profit = 1500 - 800 = 700; Net Profit = 700 - 250 = 450
    const report = await getBusinessReport(businessId, 'monthly');
    expect(report.salesTotal).toBe(1500);
    expect(report.cogs).toBe(800);
    expect(report.grossProfit).toBe(700);
    expect(report.expensesTotal).toBe(250);
    expect(report.netProfit).toBe(450);
    expect(report.inventoryCostValue).toBe(800); // 10 remaining * 80

    const dash = await getDashboardSummary(businessId);
    expect(dash.todaySales).toBe(1500);
    expect(dash.todayProfit).toBe(450);
    expect(dash.pendingCustomerPayments).toBe(300);
    expect(dash.pendingSupplierPayments).toBe(500);

    // Purchase return check on a fresh purchase
    const pur2 = await createPurchase({
      businessId,
      supplierId: supplier.id,
      supplierName: supplier.name,
      invoiceNumber: 'SUP-102',
      purchaseDate: new Date().toISOString(),
      items: [
        {
          productId: product.id,
          productName: product.name,
          unit: 'box',
          quantity: 5,
          unitCost: 80,
        },
      ],
      additionalCosts: 0,
      paidAmount: 0,
      paymentMethod: 'credit',
    });
    expect((await getProductById(product.id))?.current_stock).toBe(15);
    await returnPurchase({ businessId, purchaseId: pur2.purchase.id });
    expect((await getProductById(product.id))?.current_stock).toBe(10);
  });
});
