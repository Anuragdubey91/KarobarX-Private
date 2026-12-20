import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';
import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import { saveCustomer } from '@/database/repositories/customerRepo';
import { saveExpense } from '@/database/repositories/expenseRepo';
import { addCustomerKhataEntry } from '@/database/repositories/khataRepo';
import { recordProductLoss, saveProduct } from '@/database/repositories/productRepo';
import { createPurchase } from '@/database/repositories/purchaseRepo';
import {
  createSale,
  recordSalePayment,
  reverseSale,
} from '@/database/repositories/salesRepo';
import { saveStaffMember } from '@/database/repositories/staffRepo';
import { saveSupplier } from '@/database/repositories/supplierRepo';
import {
  getBusinessInsightCapabilities,
  getTodayInsightsOverview,
  getVisibleInsightQuestions,
  INSIGHT_QUESTIONS,
  resolveInsightDateRange,
  runBusinessInsightQuery,
} from '@/services/insightsEngine';
import { DEFAULT_ROLE_PERMISSIONS, OWNER_PERMISSIONS } from '@/stores/authStore';

describe('KarobarX Business Insights Engine', () => {
  const ownerId = 'owner-ins-1111-4111-8111-111111111111';
  let businessId = '';

  beforeEach(async () => {
    createInMemoryTestDb();
    const res = await saveBusinessAndSettings({
      owner_id: ownerId,
      name: 'Insight Mart',
      owner_name: 'Rakesh Owner',
      category: 'Grocery',
      phone: '9876500011',
      currency: 'INR',
      financial_year: '2026-27',
      invoice_prefix: 'IM',
      gst_enabled: true,
      default_gst_rate: 5,
      allow_negative_stock: false,
    });
    businessId = res.business.id;
  });

  afterEach(() => {
    teardownTestDb();
  });

  it('handles an empty database gracefully across all 37 predefined questions', async () => {
    expect(INSIGHT_QUESTIONS).toHaveLength(37);

    const caps = await getBusinessInsightCapabilities(businessId);
    const visible = getVisibleInsightQuestions(caps, OWNER_PERMISSIONS);
    expect(visible).toHaveLength(37);

    const overview = await getTodayInsightsOverview({ businessId });
    expect(overview).toHaveLength(6);

    for (const q of INSIGHT_QUESTIONS) {
      const ans = await runBusinessInsightQuery({
        businessId,
        questionId: q.id,
      });
      expect(ans.questionId).toBe(q.id);
      expect(ans.hasData).toBe(false);
      expect(ans.emptyMessage).toBeTruthy();
      expect(ans.generatedAt).toBeTruthy();
    }
  });

  it('computes accurate sales, profit, split/pending UPI payments, returns, stock, udhaar, purchases, and expenses', async () => {
    const prodA = await saveProduct({
      business_id: businessId,
      name: 'Tata Salt 1kg',
      category_name: 'Staples',
      unit: 'pcs',
      purchase_price: 20,
      selling_price: 30,
      gst_rate: 0,
      opening_stock: 10,
      min_stock_level: 5,
    });
    const prodB = await saveProduct({
      business_id: businessId,
      name: 'Cooking Oil 1L',
      category_name: 'Oils',
      unit: 'btl',
      purchase_price: 100,
      selling_price: 150,
      gst_rate: 0,
      opening_stock: 2,
      min_stock_level: 3, // low stock!
    });
    const prodOut = await saveProduct({
      business_id: businessId,
      name: 'Out Stock Item',
      category_name: 'Misc',
      unit: 'pcs',
      purchase_price: 10,
      selling_price: 20,
      gst_rate: 0,
      opening_stock: 0,
      min_stock_level: 2,
    });
    expect(prodOut.current_stock).toBe(0);

    const supplier = await saveSupplier({
      business_id: businessId,
      name: 'Metro Wholesale',
      phone: '9988001122',
    });
    await createPurchase({
      businessId,
      supplierId: supplier.id,
      supplierName: supplier.name,
      invoiceNumber: 'PUR-101',
      purchaseDate: new Date().toISOString(),
      items: [
        {
          productId: prodA.id,
          productName: prodA.name,
          unit: prodA.unit,
          quantity: 10,
          unitCost: 20,
          taxAmount: 0,
        },
      ],
      additionalCosts: 0,
      paidAmount: 100,
      paymentMethod: 'cash',
    });
    // prodA stock is now 20, supplier payable is 100

    const cust1 = await saveCustomer({
      business_id: businessId,
      name: 'Suresh Verma',
      phone: '9876543210',
    });

    // Bill 1 (Today): 5 * 30 = 150 (COGS 100). Split: 50 Cash + 50 Pending UPI (unverified!) + 50 Udhaar
    const sale1 = await createSale({
      businessId,
      customerId: cust1.id,
      customerName: cust1.name,
      items: [
        {
          productId: prodA.id,
          productName: prodA.name,
          unit: prodA.unit,
          quantity: 5,
          unitPrice: 30,
          purchaseCost: 20,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 50,
      paymentMethod: 'cash',
      payments: [
        { method: 'cash', amount: 50, verificationStatus: 'verified' },
        { method: 'upi', amount: 50, verificationStatus: 'pending', upiVpa: 'shop@upi' },
      ],
    });
    expect(sale1.sale.total_amount).toBe(150);
    // Due includes pending UPI (50) + unpaid credit (50) = 100 until UPI is verified
    expect(sale1.sale.due_amount).toBe(100);

    // Bill 2 (Today): 1 * 150 = 150 (COGS 100). Paid 150 via Card
    const sale2 = await createSale({
      businessId,
      customerId: cust1.id,
      customerName: cust1.name,
      items: [
        {
          productId: prodB.id,
          productName: prodB.name,
          unit: prodB.unit,
          quantity: 1,
          unitPrice: 150,
          purchaseCost: 100,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 150,
      paymentMethod: 'card',
      payments: [{ method: 'card', amount: 150, verificationStatus: 'verified', referenceNo: 'CARD-99' }],
    });
    expect(sale2.sale.total_amount).toBe(150);

    // Bill 3 (Cancelled today - MUST be excluded from sales & profit)
    const sale3 = await createSale({
      businessId,
      items: [
        {
          productId: prodA.id,
          productName: prodA.name,
          unit: prodA.unit,
          quantity: 2,
          unitPrice: 30,
          purchaseCost: 20,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 60,
      paymentMethod: 'cash',
    });
    await reverseSale({ businessId, saleId: sale3.sale.id, targetStatus: 'cancelled' });

    // Bill 4 (Returned today - counted in returns, excluded from completed sales)
    const sale4 = await createSale({
      businessId,
      items: [
        {
          productId: prodA.id,
          productName: prodA.name,
          unit: prodA.unit,
          quantity: 1,
          unitPrice: 30,
          purchaseCost: 20,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 30,
      paymentMethod: 'cash',
    });
    await reverseSale({ businessId, saleId: sale4.sale.id, targetStatus: 'returned' });

    // Collect ₹40 due on sale1 via verified UPI -> now Cash=50, Verified UPI=40, Pending UPI=50, Card=150
    await recordSalePayment({
      businessId,
      saleId: sale1.sale.id,
      amount: 40,
      paymentMethod: 'upi',
      referenceNo: 'UTR-4001',
      verificationStatus: 'verified',
      verifiedBy: 'manual_cashier',
    });

    // Direct Khata Jama ₹10 Cash + Expense ₹35 Electricity
    await addCustomerKhataEntry({
      businessId,
      customerId: cust1.id,
      entryType: 'jama',
      amount: 10,
      paymentMethod: 'cash',
      notes: 'Counter settlement',
    });

    await saveExpense({
      business_id: businessId,
      category_name: 'Electricity',
      description: 'Shop electricity bill',
      amount: 35,
      payment_method: 'cash',
      expense_date: new Date().toISOString(),
    });

    // Also add Yesterday and Last Month sales for period & comparison checks
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    await createSale({
      businessId,
      items: [
        {
          productId: prodA.id,
          productName: prodA.name,
          unit: prodA.unit,
          quantity: 2,
          unitPrice: 30,
          purchaseCost: 20,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 60,
      paymentMethod: 'cash',
      saleDate: yesterday.toISOString(),
    });

    const lastMonthDate = new Date();
    lastMonthDate.setMonth(lastMonthDate.getMonth() - 1);
    await createSale({
      businessId,
      items: [
        {
          productId: prodA.id,
          productName: prodA.name,
          unit: prodA.unit,
          quantity: 4,
          unitPrice: 30,
          purchaseCost: 20,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 120,
      paymentMethod: 'cash',
      saleDate: lastMonthDate.toISOString(),
    });

    // Run & verify key questions
    const salesToday = await runBusinessInsightQuery({ businessId, questionId: 'sales_today' });
    // Today completed sales = 150 + 150 = 300 (cancelled 60 & returned 30 excluded)
    expect(salesToday.primaryValue).toContain('300.00');
    expect(salesToday.breakdown.find((b) => b.label === 'Completed Bills')?.value).toBe('2');

    // Today profit: Net Sales 300 - COGS (100 + 100 = 200) - Expenses 35 = 65
    const profitToday = await runBusinessInsightQuery({ businessId, questionId: 'profit_today' });
    expect(profitToday.primaryValue).toContain('65.00');

    // Payments verification: Cash = 50 (bill) + 10 (khata) = 60; Verified UPI = 40 (50 pending excluded); Card = 150
    const cashAns = await runBusinessInsightQuery({ businessId, questionId: 'payments_cash', datePreset: 'today' });
    expect(cashAns.primaryValue).toContain('60.00');

    const upiAns = await runBusinessInsightQuery({ businessId, questionId: 'payments_upi', datePreset: 'today' });
    expect(upiAns.primaryValue).toContain('40.00');
    expect(upiAns.breakdown.find((b) => b.label.includes('Pending UPI'))?.value).toContain('50.00');

    const cardAns = await runBusinessInsightQuery({ businessId, questionId: 'payments_card', datePreset: 'today' });
    expect(cardAns.primaryValue).toContain('150.00');

    // Inventory checks: prodB stock was 2 - 1 sold = 1 (low stock <= 3); prodOut = 0 (out of stock)
    const lowStockAns = await runBusinessInsightQuery({ businessId, questionId: 'inventory_low_stock' });
    expect(lowStockAns.primaryValue).toBe('1');
    expect(lowStockAns.breakdown[0].label).toBe('Cooking Oil 1L');

    const outStockAns = await runBusinessInsightQuery({ businessId, questionId: 'inventory_out_of_stock' });
    expect(outStockAns.primaryValue).toBe('1');
    expect(outStockAns.breakdown[0].label).toBe('Out Stock Item');

    await recordProductLoss({
      businessId,
      productId: prodA.id,
      type: 'damaged',
      quantity: 1,
      notes: 'Torn packet',
      allowNegativeStock: false,
    });
    const valAns = await runBusinessInsightQuery({ businessId, questionId: 'inventory_total_value' });
    expect(valAns.hasData).toBe(true);
    expect(valAns.breakdown.find((b) => b.label === 'Damaged Units Tracked')?.value).toBe('1');

    // Purchases & suppliers
    const supPayable = await runBusinessInsightQuery({ businessId, questionId: 'suppliers_payable_total' });
    expect(supPayable.primaryValue).toContain('100.00');

    // Expenses
    const expCat = await runBusinessInsightQuery({ businessId, questionId: 'expenses_top_category' });
    expect(expCat.primaryLabel).toBe('Electricity');
    expect(expCat.primaryValue).toContain('35.00');

    // Month-over-month & returns
    const cmp = await runBusinessInsightQuery({ businessId, questionId: 'report_sales_comparison' });
    expect(cmp.hasData).toBe(true);
    const returnsAns = await runBusinessInsightQuery({ businessId, questionId: 'report_returns_month' });
    expect(returnsAns.primaryValue).toBe('1');

    // Every remaining question executes cleanly
    for (const q of INSIGHT_QUESTIONS) {
      const res = await runBusinessInsightQuery({ businessId, questionId: q.id });
      expect(res.questionId).toBe(q.id);
    }
  });

  it('hides and blocks profit insights when product cost prices are missing', async () => {
    const noCostProd = await saveProduct({
      business_id: businessId,
      name: 'Zero Cost Service',
      category_name: 'General',
      unit: 'pcs',
      purchase_price: 0,
      selling_price: 100,
      gst_rate: 0,
      opening_stock: 10,
      min_stock_level: 1,
    });
    await createSale({
      businessId,
      items: [
        {
          productId: noCostProd.id,
          productName: noCostProd.name,
          unit: noCostProd.unit,
          quantity: 1,
          unitPrice: 100,
          purchaseCost: 0,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 100,
      paymentMethod: 'cash',
    });

    const caps = await getBusinessInsightCapabilities(businessId);
    expect(caps.hasCostPrices).toBe(false);

    const visible = getVisibleInsightQuestions(caps, OWNER_PERMISSIONS);
    expect(visible.some((q) => q.id === 'profit_today')).toBe(false);
    expect(visible.some((q) => q.id === 'profit_month')).toBe(false);

    const overview = await getTodayInsightsOverview({ businessId });
    expect(overview.some((c) => c.questionId === 'profit_today')).toBe(false);

    await expect(
      runBusinessInsightQuery({ businessId, questionId: 'profit_today' }),
    ).rejects.toThrow('Cost prices are unavailable');
  });

  it('enforces staff permissions and isolates businesses at the database authorization layer', async () => {
    const cashier = await saveStaffMember({
      businessId,
      name: 'Raju Cashier',
      role: 'cashier',
      pin: '1234',
      permissions: DEFAULT_ROLE_PERMISSIONS.cashier,
    });
    const activeCashier = {
      id: cashier.id,
      name: cashier.name,
      role: 'cashier' as const,
      permissions: DEFAULT_ROLE_PERMISSIONS.cashier,
    };

    const caps = await getBusinessInsightCapabilities(businessId);
    const visibleForCashier = getVisibleInsightQuestions(caps, DEFAULT_ROLE_PERMISSIONS.cashier);
    expect(visibleForCashier.some((q) => q.id === 'sales_today')).toBe(true);
    expect(visibleForCashier.some((q) => q.id === 'profit_month')).toBe(false);
    expect(visibleForCashier.some((q) => q.id === 'purchases_month')).toBe(false);
    expect(visibleForCashier.some((q) => q.id === 'inventory_low_stock')).toBe(false);

    // Direct engine execution blocks restricted questions even if UI is bypassed
    await expect(
      runBusinessInsightQuery({
        businessId,
        questionId: 'profit_month',
        activeStaff: activeCashier,
      }),
    ).rejects.toThrow('Permission "reports" is required');

    await expect(
      runBusinessInsightQuery({
        businessId,
        questionId: 'purchases_month',
        activeStaff: activeCashier,
      }),
    ).rejects.toThrow('Permission "purchases" is required');

    // Cross-business query rejection when staff belongs to businessId but queries another business
    const { business: otherBiz } = await saveBusinessAndSettings({
      owner_id: 'owner-2222-4222-8222-222222222222',
      name: 'Other Shop',
      owner_name: 'Other',
      category: 'Retail',
      phone: '9000000000',
      currency: 'INR',
      financial_year: '2026-27',
      invoice_prefix: 'OS',
      gst_enabled: true,
      default_gst_rate: 5,
      allow_negative_stock: false,
    });

    await expect(
      runBusinessInsightQuery({
        businessId: otherBiz.id,
        questionId: 'sales_today',
        activeStaff: activeCashier,
      }),
    ).rejects.toThrow('unauthorized');
  });

  it('validates custom date ranges and resolves all date presets accurately', () => {
    const refDate = new Date(2026, 11, 18, 14, 0, 0); // Dec 18, 2026
    const todayRange = resolveInsightDateRange('today', undefined, refDate);
    expect(todayRange.startYmd).toBe('2026-12-18');
    expect(todayRange.endYmd).toBe('2026-12-18');

    const yestRange = resolveInsightDateRange('yesterday', undefined, refDate);
    expect(yestRange.startYmd).toBe('2026-12-17');

    const weekRange = resolveInsightDateRange('this_week', undefined, refDate);
    expect(weekRange.startYmd).toBe('2026-12-14'); // Monday

    const lastMonth = resolveInsightDateRange('last_month', undefined, refDate);
    expect(lastMonth.startYmd).toBe('2026-11-01');
    expect(lastMonth.endYmd).toBe('2026-11-30');

    expect(() =>
      resolveInsightDateRange('custom', { startDate: '2026-12-20', endDate: '2026-12-10' }),
    ).toThrow('cannot be after end date');
  });
});
