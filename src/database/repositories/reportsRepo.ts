import { getDatabase } from '@/database/sqlite';
import { roundMoney, subtractMoney } from '@/features/finance/money';
import type { DashboardSummary } from '@/types/database';
import {
  daysAgoIso,
  endOfDayIso,
  formatDayLabel,
  startOfDayIso,
  startOfMonthIso,
  startOfYearIso,
} from '@/utils/date';

export async function getDashboardSummary(businessId: string): Promise<DashboardSummary> {
  const db = await getDatabase();
  const todayStart = startOfDayIso();
  const todayEnd = endOfDayIso();
  const monthStart = startOfMonthIso();

  // Today's sales revenue & COGS (only completed sales)
  const todaySalesRow = await db.getFirstAsync<{
    cnt: number;
    revenue: number;
    tax_total: number;
    credit_sales: number;
  }>(
    `SELECT
      COUNT(*) as cnt,
      COALESCE(SUM(total_amount), 0) as revenue,
      COALESCE(SUM(tax_amount), 0) as tax_total,
      COALESCE(SUM(due_amount), 0) as credit_sales
     FROM sales
     WHERE business_id = ? AND status = 'completed' AND deleted_at IS NULL
       AND sale_date >= ? AND sale_date <= ?`,
    businessId,
    todayStart,
    todayEnd,
  );

  const todayCollectionsRow = await db.getFirstAsync<{
    cash_amt: number;
    upi_amt: number;
    card_amt: number;
    bank_amt: number;
  }>(
    `SELECT
      COALESCE(SUM(CASE WHEN sp.payment_method = 'cash' THEN sp.amount ELSE 0 END), 0) as cash_amt,
      COALESCE(SUM(CASE WHEN sp.payment_method = 'upi' THEN sp.amount ELSE 0 END), 0) as upi_amt,
      COALESCE(SUM(CASE WHEN sp.payment_method = 'card' THEN sp.amount ELSE 0 END), 0) as card_amt,
      COALESCE(SUM(CASE WHEN sp.payment_method = 'bank' THEN sp.amount ELSE 0 END), 0) as bank_amt
     FROM sale_payments sp
     INNER JOIN sales s ON s.id = sp.sale_id
     WHERE sp.business_id = ? AND s.status = 'completed' AND s.deleted_at IS NULL
       AND COALESCE(sp.verification_status, 'verified') = 'verified'
       AND sp.payment_date >= ? AND sp.payment_date <= ?`,
    businessId,
    todayStart,
    todayEnd,
  );

  const todayCreditCollectedRow = await db.getFirstAsync<{ collected: number }>(
    `SELECT COALESCE(SUM(amount), 0) as collected
     FROM customer_ledger
     WHERE business_id = ? AND entry_type IN ('payment', 'jama') AND direction = 'credit'
       AND COALESCE(verification_status, 'verified') = 'verified'
       AND entry_date >= ? AND entry_date <= ?`,
    businessId,
    todayStart,
    todayEnd,
  );

  const todayCogsRow = await db.getFirstAsync<{ cogs: number }>(
    `SELECT COALESCE(SUM(si.quantity * si.purchase_cost), 0) as cogs
     FROM sale_items si
     INNER JOIN sales s ON s.id = si.sale_id
     WHERE s.business_id = ? AND s.status = 'completed' AND s.deleted_at IS NULL
       AND s.sale_date >= ? AND s.sale_date <= ?`,
    businessId,
    todayStart,
    todayEnd,
  );

  // Expenses (today, month, total)
  const expRow = await db.getFirstAsync<{
    today_exp: number;
    month_exp: number;
    total_exp: number;
  }>(
    `SELECT
      COALESCE(SUM(CASE WHEN expense_date >= ? AND expense_date <= ? THEN amount ELSE 0 END), 0) as today_exp,
      COALESCE(SUM(CASE WHEN expense_date >= ? THEN amount ELSE 0 END), 0) as month_exp,
      COALESCE(SUM(amount), 0) as total_exp
     FROM expenses
     WHERE business_id = ? AND deleted_at IS NULL`,
    todayStart,
    todayEnd,
    monthStart,
    businessId,
  );

  // Monthly sales & COGS
  const monthSalesRow = await db.getFirstAsync<{
    revenue: number;
    tax_total: number;
  }>(
    `SELECT
      COALESCE(SUM(total_amount), 0) as revenue,
      COALESCE(SUM(tax_amount), 0) as tax_total
     FROM sales
     WHERE business_id = ? AND status = 'completed' AND deleted_at IS NULL
       AND sale_date >= ?`,
    businessId,
    monthStart,
  );

  const monthCogsRow = await db.getFirstAsync<{ cogs: number }>(
    `SELECT COALESCE(SUM(si.quantity * si.purchase_cost), 0) as cogs
     FROM sale_items si
     INNER JOIN sales s ON s.id = si.sale_id
     WHERE s.business_id = ? AND s.status = 'completed' AND s.deleted_at IS NULL
       AND s.sale_date >= ?`,
    businessId,
    monthStart,
  );

  // Total purchases
  const purRow = await db.getFirstAsync<{ total_pur: number }>(
    `SELECT COALESCE(SUM(total_amount), 0) as total_pur
     FROM purchases
     WHERE business_id = ? AND status = 'completed' AND deleted_at IS NULL`,
    businessId,
  );

  // Pending customer receivables & supplier payables
  const custDueRow = await db.getFirstAsync<{ due: number }>(
    `SELECT COALESCE(SUM(CASE WHEN current_balance > 0 THEN current_balance ELSE 0 END), 0) as due
     FROM customers WHERE business_id = ? AND deleted_at IS NULL`,
    businessId,
  );
  const supDueRow = await db.getFirstAsync<{ due: number }>(
    `SELECT COALESCE(SUM(CASE WHEN current_balance > 0 THEN current_balance ELSE 0 END), 0) as due
     FROM suppliers WHERE business_id = ? AND deleted_at IS NULL`,
    businessId,
  );

  // Inventory counts
  const expiryCutoff = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const prodRow = await db.getFirstAsync<{
    total: number;
    low_stock: number;
    out_of_stock: number;
    expiring: number;
  }>(
    `SELECT
      COUNT(*) as total,
      COALESCE(SUM(CASE WHEN current_stock > 0 AND current_stock <= min_stock_level THEN 1 ELSE 0 END), 0) as low_stock,
      COALESCE(SUM(CASE WHEN current_stock <= 0 THEN 1 ELSE 0 END), 0) as out_of_stock,
      COALESCE(SUM(CASE WHEN expiry_date IS NOT NULL AND expiry_date != '' AND expiry_date <= ? AND current_stock > 0 THEN 1 ELSE 0 END), 0) as expiring
     FROM products WHERE business_id = ? AND deleted_at IS NULL`,
    expiryCutoff,
    businessId,
  );

  // 7-day sales chart series
  const salesSeries: { label: string; date: string; amount: number }[] = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const dayStart = startOfDayIso(d);
    const dayEnd = endOfDayIso(d);
    const row = await db.getFirstAsync<{ amt: number }>(
      `SELECT COALESCE(SUM(total_amount), 0) as amt
       FROM sales
       WHERE business_id = ? AND status = 'completed' AND deleted_at IS NULL
         AND sale_date >= ? AND sale_date <= ?`,
      businessId,
      dayStart,
      dayEnd,
    );
    salesSeries.push({
      label: formatDayLabel(dayStart),
      date: dayStart,
      amount: roundMoney(row?.amt ?? 0),
    });
  }

  // Recent transactions across sales, purchases, expenses
  const recentSales = await db.getAllAsync<{
    id: string;
    invoice_number: string;
    customer_name: string | null;
    total_amount: number;
    sale_date: string;
    payment_status: string;
  }>(
    `SELECT id, invoice_number, customer_name, total_amount, sale_date, payment_status
     FROM sales WHERE business_id = ? AND deleted_at IS NULL ORDER BY sale_date DESC LIMIT 5`,
    businessId,
  );
  const recentPurchases = await db.getAllAsync<{
    id: string;
    invoice_number: string;
    supplier_name: string | null;
    total_amount: number;
    purchase_date: string;
    payment_status: string;
  }>(
    `SELECT id, invoice_number, supplier_name, total_amount, purchase_date, payment_status
     FROM purchases WHERE business_id = ? AND deleted_at IS NULL ORDER BY purchase_date DESC LIMIT 3`,
    businessId,
  );
  const recentExpenses = await db.getAllAsync<{
    id: string;
    category_name: string;
    description: string;
    amount: number;
    expense_date: string;
  }>(
    `SELECT id, category_name, description, amount, expense_date
     FROM expenses WHERE business_id = ? AND deleted_at IS NULL ORDER BY expense_date DESC LIMIT 3`,
    businessId,
  );

  const recentTransactions = [
    ...recentSales.map((s) => ({
      id: s.id,
      kind: 'sale' as const,
      title: `${s.invoice_number}${s.customer_name ? ` • ${s.customer_name}` : ''}`,
      subtitle: 'Sale Invoice',
      amount: roundMoney(s.total_amount),
      date: s.sale_date,
      status: s.payment_status,
    })),
    ...recentPurchases.map((p) => ({
      id: p.id,
      kind: 'purchase' as const,
      title: `${p.invoice_number}${p.supplier_name ? ` • ${p.supplier_name}` : ''}`,
      subtitle: 'Stock Purchase',
      amount: roundMoney(p.total_amount),
      date: p.purchase_date,
      status: p.payment_status,
    })),
    ...recentExpenses.map((e) => ({
      id: e.id,
      kind: 'expense' as const,
      title: e.description,
      subtitle: e.category_name,
      amount: roundMoney(e.amount),
      date: e.expense_date,
      status: 'paid',
    })),
  ]
    .sort((a, b) => (a.date < b.date ? 1 : -1))
    .slice(0, 8);

  const todaySales = roundMoney(todaySalesRow?.revenue ?? 0);
  const todayNetSales = subtractMoney(todaySales, todaySalesRow?.tax_total ?? 0);
  const todayGrossProfit = subtractMoney(todayNetSales, todayCogsRow?.cogs ?? 0);
  const todayExpenses = roundMoney(expRow?.today_exp ?? 0);
  const todayProfit = subtractMoney(todayGrossProfit, todayExpenses);

  const monthlySales = roundMoney(monthSalesRow?.revenue ?? 0);
  const monthlyNetSales = subtractMoney(monthlySales, monthSalesRow?.tax_total ?? 0);
  const monthlyGrossProfit = subtractMoney(monthlyNetSales, monthCogsRow?.cogs ?? 0);
  const monthlyExpenses = roundMoney(expRow?.month_exp ?? 0);
  const monthlyProfit = subtractMoney(monthlyGrossProfit, monthlyExpenses);

  return {
    todaySales,
    todayInvoices: todaySalesRow?.cnt ?? 0,
    todayGrossProfit,
    todayProfit,
    todayExpenses,
    todayCashCollection: roundMoney(todayCollectionsRow?.cash_amt ?? 0),
    todayUpiCollection: roundMoney(todayCollectionsRow?.upi_amt ?? 0),
    todayCardCollection: roundMoney(todayCollectionsRow?.card_amt ?? 0),
    todayBankCollection: roundMoney(todayCollectionsRow?.bank_amt ?? 0),
    todayCreditSales: roundMoney(todaySalesRow?.credit_sales ?? 0),
    todayCreditCollected: roundMoney(todayCreditCollectedRow?.collected ?? 0),
    totalExpenses: roundMoney(expRow?.total_exp ?? 0),
    totalPurchases: roundMoney(purRow?.total_pur ?? 0),
    pendingCustomerPayments: roundMoney(custDueRow?.due ?? 0),
    pendingSupplierPayments: roundMoney(supDueRow?.due ?? 0),
    totalProducts: prodRow?.total ?? 0,
    lowStockProducts: prodRow?.low_stock ?? 0,
    outOfStockProducts: prodRow?.out_of_stock ?? 0,
    expiringProducts: prodRow?.expiring ?? 0,
    monthlySales,
    monthlyProfit,
    monthlyExpenses,
    salesSeries,
    recentTransactions,
  };
}

export type ReportPeriod = 'daily' | 'weekly' | 'monthly' | 'yearly' | 'custom';

export interface BusinessReportData {
  period: ReportPeriod;
  startIso: string;
  endIso: string;
  salesCount: number;
  salesTotal: number;
  taxCollected: number;
  discountsGiven: number;
  cogs: number;
  grossProfit: number;
  cashCollection: number;
  upiCollection: number;
  cardCollection: number;
  bankCollection: number;
  creditSales: number;
  creditCollected: number;
  purchasesCount: number;
  purchasesTotal: number;
  expensesTotal: number;
  netProfit: number;
  customerReceivable: number;
  supplierPayable: number;
  inventoryCostValue: number;
  inventoryRetailValue: number;
  staffSales: {
    staffName: string;
    billCount: number;
    salesTotal: number;
  }[];
  bestSellingProducts: {
    productId: string;
    name: string;
    unit: string;
    qtySold: number;
    revenue: number;
    profit: number;
  }[];
  slowMovingProducts: {
    productId: string;
    name: string;
    unit: string;
    currentStock: number;
    qtySold: number;
    stockValue: number;
  }[];
  topCustomers: {
    customerId: string;
    name: string;
    phone: string | null;
    salesTotal: number;
    dueBalance: number;
  }[];
  topSuppliers: {
    supplierId: string;
    name: string;
    phone: string | null;
    purchasesTotal: number;
    payableBalance: number;
  }[];
  expenseBreakdown: {
    category: string;
    amount: number;
  }[];
}

export function getRangeForPeriod(
  period: ReportPeriod,
  customRange?: { startDate?: string; endDate?: string },
): { startIso: string; endIso: string } {
  const endIso = endOfDayIso();
  switch (period) {
    case 'daily':
      return { startIso: startOfDayIso(), endIso };
    case 'weekly':
      return { startIso: daysAgoIso(6), endIso };
    case 'monthly':
      return { startIso: startOfMonthIso(), endIso };
    case 'yearly':
      return { startIso: startOfYearIso(), endIso };
    case 'custom': {
      const s = customRange?.startDate?.trim();
      const e = customRange?.endDate?.trim();
      const parsedStart = s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? startOfDayIso(new Date(`${s}T00:00:00`)) : startOfMonthIso();
      const parsedEnd = e && /^\d{4}-\d{2}-\d{2}$/.test(e) ? endOfDayIso(new Date(`${e}T00:00:00`)) : endIso;
      return { startIso: parsedStart, endIso: parsedEnd };
    }
  }
}

export async function getBusinessReport(
  businessId: string,
  period: ReportPeriod,
  customRange?: { startDate?: string; endDate?: string },
): Promise<BusinessReportData> {
  const db = await getDatabase();
  const { startIso, endIso } = getRangeForPeriod(period, customRange);

  const salesAgg = await db.getFirstAsync<{
    cnt: number;
    total: number;
    tax: number;
    discount: number;
    credit_sales: number;
  }>(
    `SELECT
      COUNT(*) as cnt,
      COALESCE(SUM(total_amount), 0) as total,
      COALESCE(SUM(tax_amount), 0) as tax,
      COALESCE(SUM(discount_amount), 0) as discount,
      COALESCE(SUM(due_amount), 0) as credit_sales
     FROM sales
     WHERE business_id = ? AND status = 'completed' AND deleted_at IS NULL
       AND sale_date >= ? AND sale_date <= ?`,
    businessId,
    startIso,
    endIso,
  );

  const payAgg = await db.getFirstAsync<{
    cash_amt: number;
    upi_amt: number;
    card_amt: number;
    bank_amt: number;
  }>(
    `SELECT
      COALESCE(SUM(CASE WHEN sp.payment_method = 'cash' THEN sp.amount ELSE 0 END), 0) as cash_amt,
      COALESCE(SUM(CASE WHEN sp.payment_method = 'upi' THEN sp.amount ELSE 0 END), 0) as upi_amt,
      COALESCE(SUM(CASE WHEN sp.payment_method = 'card' THEN sp.amount ELSE 0 END), 0) as card_amt,
      COALESCE(SUM(CASE WHEN sp.payment_method = 'bank' THEN sp.amount ELSE 0 END), 0) as bank_amt
     FROM sale_payments sp
     INNER JOIN sales s ON s.id = sp.sale_id
     WHERE sp.business_id = ? AND s.status = 'completed' AND s.deleted_at IS NULL
       AND COALESCE(sp.verification_status, 'verified') = 'verified'
       AND sp.payment_date >= ? AND sp.payment_date <= ?`,
    businessId,
    startIso,
    endIso,
  );

  const creditCollAgg = await db.getFirstAsync<{ collected: number }>(
    `SELECT COALESCE(SUM(amount), 0) as collected
     FROM customer_ledger
     WHERE business_id = ? AND entry_type IN ('payment', 'jama') AND direction = 'credit'
       AND COALESCE(verification_status, 'verified') = 'verified'
       AND entry_date >= ? AND entry_date <= ?`,
    businessId,
    startIso,
    endIso,
  );

  const staffSalesRows = await db.getAllAsync<{
    staff_name: string;
    bill_count: number;
    sales_total: number;
  }>(
    `SELECT
      COALESCE(NULLIF(staff_name, ''), 'Owner') as staff_name,
      COUNT(*) as bill_count,
      COALESCE(SUM(total_amount), 0) as sales_total
     FROM sales
     WHERE business_id = ? AND status = 'completed' AND deleted_at IS NULL
       AND sale_date >= ? AND sale_date <= ?
     GROUP BY COALESCE(NULLIF(staff_name, ''), 'Owner')
     ORDER BY sales_total DESC`,
    businessId,
    startIso,
    endIso,
  );

  const cogsAgg = await db.getFirstAsync<{ cogs: number }>(
    `SELECT COALESCE(SUM(si.quantity * si.purchase_cost), 0) as cogs
     FROM sale_items si
     INNER JOIN sales s ON s.id = si.sale_id
     WHERE s.business_id = ? AND s.status = 'completed' AND s.deleted_at IS NULL
       AND s.sale_date >= ? AND s.sale_date <= ?`,
    businessId,
    startIso,
    endIso,
  );

  const purAgg = await db.getFirstAsync<{ cnt: number; total: number }>(
    `SELECT COUNT(*) as cnt, COALESCE(SUM(total_amount), 0) as total
     FROM purchases
     WHERE business_id = ? AND status = 'completed' AND deleted_at IS NULL
       AND purchase_date >= ? AND purchase_date <= ?`,
    businessId,
    startIso,
    endIso,
  );

  const expAgg = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(amount), 0) as total
     FROM expenses
     WHERE business_id = ? AND deleted_at IS NULL
       AND expense_date >= ? AND expense_date <= ?`,
    businessId,
    startIso,
    endIso,
  );

  const custDue = await db.getFirstAsync<{ due: number }>(
    `SELECT COALESCE(SUM(CASE WHEN current_balance > 0 THEN current_balance ELSE 0 END), 0) as due
     FROM customers WHERE business_id = ? AND deleted_at IS NULL`,
    businessId,
  );
  const supDue = await db.getFirstAsync<{ due: number }>(
    `SELECT COALESCE(SUM(CASE WHEN current_balance > 0 THEN current_balance ELSE 0 END), 0) as due
     FROM suppliers WHERE business_id = ? AND deleted_at IS NULL`,
    businessId,
  );

  const invVal = await db.getFirstAsync<{ cost_val: number; retail_val: number }>(
    `SELECT
      COALESCE(SUM(CASE WHEN current_stock > 0 THEN ROUND(current_stock * purchase_price, 2) ELSE 0 END), 0) as cost_val,
      COALESCE(SUM(CASE WHEN current_stock > 0 THEN ROUND(current_stock * selling_price, 2) ELSE 0 END), 0) as retail_val
     FROM products WHERE business_id = ? AND deleted_at IS NULL`,
    businessId,
  );

  const bestSelling = await db.getAllAsync<{
    product_id: string;
    name: string;
    unit: string;
    qty: number;
    rev: number;
    cost: number;
  }>(
    `SELECT
      si.product_id as product_id,
      si.product_name as name,
      si.unit as unit,
      COALESCE(SUM(si.quantity), 0) as qty,
      COALESCE(SUM(si.line_total - si.tax_amount), 0) as rev,
      COALESCE(SUM(si.quantity * si.purchase_cost), 0) as cost
     FROM sale_items si
     INNER JOIN sales s ON s.id = si.sale_id
     WHERE s.business_id = ? AND s.status = 'completed' AND s.deleted_at IS NULL
       AND s.sale_date >= ? AND s.sale_date <= ?
     GROUP BY si.product_id, si.product_name, si.unit
     ORDER BY qty DESC LIMIT 10`,
    businessId,
    startIso,
    endIso,
  );

  const slowMoving = await db.getAllAsync<{
    id: string;
    name: string;
    unit: string;
    current_stock: number;
    purchase_price: number;
    qty_sold: number;
  }>(
    `SELECT
      p.id,
      p.name,
      p.unit,
      p.current_stock,
      p.purchase_price,
      COALESCE((
        SELECT SUM(si.quantity)
        FROM sale_items si
        INNER JOIN sales s ON s.id = si.sale_id
        WHERE si.product_id = p.id AND s.status = 'completed' AND s.deleted_at IS NULL
          AND s.sale_date >= ? AND s.sale_date <= ?
      ), 0) as qty_sold
     FROM products p
     WHERE p.business_id = ? AND p.deleted_at IS NULL AND p.current_stock > 0
     ORDER BY qty_sold ASC, (p.current_stock * p.purchase_price) DESC
     LIMIT 10`,
    startIso,
    endIso,
    businessId,
  );

  const topCustomers = await db.getAllAsync<{
    id: string;
    name: string;
    phone: string | null;
    current_balance: number;
    sales_total: number;
  }>(
    `SELECT
      c.id, c.name, c.phone, c.current_balance,
      COALESCE((
        SELECT SUM(s.total_amount) FROM sales s
        WHERE s.customer_id = c.id AND s.status = 'completed' AND s.deleted_at IS NULL
          AND s.sale_date >= ? AND s.sale_date <= ?
      ), 0) as sales_total
     FROM customers c
     WHERE c.business_id = ? AND c.deleted_at IS NULL
     ORDER BY sales_total DESC, c.current_balance DESC
     LIMIT 10`,
    startIso,
    endIso,
    businessId,
  );

  const topSuppliers = await db.getAllAsync<{
    id: string;
    name: string;
    phone: string | null;
    current_balance: number;
    pur_total: number;
  }>(
    `SELECT
      sup.id, sup.name, sup.phone, sup.current_balance,
      COALESCE((
        SELECT SUM(p.total_amount) FROM purchases p
        WHERE p.supplier_id = sup.id AND p.status = 'completed' AND p.deleted_at IS NULL
          AND p.purchase_date >= ? AND p.purchase_date <= ?
      ), 0) as pur_total
     FROM suppliers sup
     WHERE sup.business_id = ? AND sup.deleted_at IS NULL
     ORDER BY pur_total DESC, sup.current_balance DESC
     LIMIT 10`,
    startIso,
    endIso,
    businessId,
  );

  const expenseBreakdown = await db.getAllAsync<{ category: string; amount: number }>(
    `SELECT category_name as category, COALESCE(SUM(amount), 0) as amount
     FROM expenses
     WHERE business_id = ? AND deleted_at IS NULL AND expense_date >= ? AND expense_date <= ?
     GROUP BY category_name
     ORDER BY amount DESC`,
    businessId,
    startIso,
    endIso,
  );

  const salesTotal = roundMoney(salesAgg?.total ?? 0);
  const taxCollected = roundMoney(salesAgg?.tax ?? 0);
  const netSalesRevenue = subtractMoney(salesTotal, taxCollected);
  const cogs = roundMoney(cogsAgg?.cogs ?? 0);
  const grossProfit = subtractMoney(netSalesRevenue, cogs);
  const expensesTotal = roundMoney(expAgg?.total ?? 0);
  const netProfit = subtractMoney(grossProfit, expensesTotal);

  return {
    period,
    startIso,
    endIso,
    salesCount: salesAgg?.cnt ?? 0,
    salesTotal,
    taxCollected,
    discountsGiven: roundMoney(salesAgg?.discount ?? 0),
    cogs,
    grossProfit,
    cashCollection: roundMoney(payAgg?.cash_amt ?? 0),
    upiCollection: roundMoney(payAgg?.upi_amt ?? 0),
    cardCollection: roundMoney(payAgg?.card_amt ?? 0),
    bankCollection: roundMoney(payAgg?.bank_amt ?? 0),
    creditSales: roundMoney(salesAgg?.credit_sales ?? 0),
    creditCollected: roundMoney(creditCollAgg?.collected ?? 0),
    purchasesCount: purAgg?.cnt ?? 0,
    purchasesTotal: roundMoney(purAgg?.total ?? 0),
    expensesTotal,
    netProfit,
    customerReceivable: roundMoney(custDue?.due ?? 0),
    supplierPayable: roundMoney(supDue?.due ?? 0),
    inventoryCostValue: roundMoney(invVal?.cost_val ?? 0),
    inventoryRetailValue: roundMoney(invVal?.retail_val ?? 0),
    staffSales: staffSalesRows.map((r) => ({
      staffName: r.staff_name,
      billCount: r.bill_count,
      salesTotal: roundMoney(r.sales_total),
    })),
    bestSellingProducts: bestSelling.map((b) => ({
      productId: b.product_id,
      name: b.name,
      unit: b.unit,
      qtySold: Number(b.qty.toFixed(2)),
      revenue: roundMoney(b.rev),
      profit: subtractMoney(roundMoney(b.rev), roundMoney(b.cost)),
    })),
    slowMovingProducts: slowMoving.map((s) => ({
      productId: s.id,
      name: s.name,
      unit: s.unit,
      currentStock: s.current_stock,
      qtySold: Number(s.qty_sold.toFixed(2)),
      stockValue: roundMoney(s.current_stock * s.purchase_price),
    })),
    topCustomers: topCustomers.map((c) => ({
      customerId: c.id,
      name: c.name,
      phone: c.phone,
      salesTotal: roundMoney(c.sales_total),
      dueBalance: roundMoney(c.current_balance),
    })),
    topSuppliers: topSuppliers.map((s) => ({
      supplierId: s.id,
      name: s.name,
      phone: s.phone,
      purchasesTotal: roundMoney(s.pur_total),
      payableBalance: roundMoney(s.current_balance),
    })),
    expenseBreakdown: expenseBreakdown.map((e) => ({
      category: e.category,
      amount: roundMoney(e.amount),
    })),
  };
}
