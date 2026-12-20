import { getDatabase } from '@/database/sqlite';
import { addMoney, roundMoney, subtractMoney } from '@/features/finance/money';
import {
  INSIGHT_DATE_FILTER_OPTIONS,
  type CustomDateRange,
  type InsightDatePreset,
  type ResolvedDateRange,
  resolveInsightDateRange,
} from '@/services/insightsDateUtils';
import { DEFAULT_ROLE_PERMISSIONS, OWNER_PERMISSIONS, type ActiveStaffOperator } from '@/stores/authStore';
import type { StaffPermissions } from '@/types/database';
import { formatDateTime, formatShortDate } from '@/utils/date';

export { INSIGHT_DATE_FILTER_OPTIONS, resolveInsightDateRange };
export type { CustomDateRange, InsightDatePreset, ResolvedDateRange };

export type InsightCategoryId =
  | 'sales_profit'
  | 'bills_payments'
  | 'inventory_products'
  | 'customers_udhaar'
  | 'purchases_suppliers'
  | 'expenses'
  | 'business_reports';

export interface InsightCategoryMeta {
  id: InsightCategoryId;
  title: string;
  subtitle: string;
}

export const INSIGHT_CATEGORIES: InsightCategoryMeta[] = [
  { id: 'sales_profit', title: 'Sales & Profit', subtitle: 'Revenue, trends & estimated profit' },
  { id: 'bills_payments', title: 'Bills & Payments', subtitle: 'Invoices, Cash, UPI, Card & Udhaar' },
  { id: 'inventory_products', title: 'Inventory & Products', subtitle: 'Stock alerts, top sellers & valuation' },
  { id: 'customers_udhaar', title: 'Customers & Udhaar', subtitle: 'Receivables, recoveries & growth' },
  { id: 'purchases_suppliers', title: 'Purchases & Suppliers', subtitle: 'Stock inward & vendor dues' },
  { id: 'expenses', title: 'Expenses', subtitle: 'Operating spend & top categories' },
  { id: 'business_reports', title: 'Business Reports', subtitle: 'Comparisons, volume & returns' },
];

export interface InsightBreakdownItem {
  label: string;
  value: string;
  subtitle?: string;
  tone?: 'default' | 'success' | 'warning' | 'danger';
}

export interface InsightAnswer {
  questionId: string;
  title: string;
  category: InsightCategoryId;
  primaryLabel: string;
  primaryValue: string;
  subtitle?: string;
  note?: string;
  hasData: boolean;
  emptyMessage?: string;
  dateRange: ResolvedDateRange;
  generatedAt: string;
  breakdown: InsightBreakdownItem[];
  rows?: InsightBreakdownItem[];
  detailReportRoute: string;
}

export interface TodayOverviewCardItem {
  id: string;
  questionId: string;
  label: string;
  value: string;
  subtext: string;
  tone: 'primary' | 'success' | 'warning' | 'danger' | 'info';
  detailReportRoute: string;
}

export interface BusinessInsightCapabilities {
  totalProducts: number;
  totalSaleItems: number;
  productsWithCostCount: number;
  saleItemsWithCostCount: number;
  hasCostPrices: boolean;
  totalPurchases: number;
  totalExpenses: number;
  totalCustomers: number;
}

export interface InsightQuestionConfig {
  id: string;
  category: InsightCategoryId;
  title: string;
  requiredFields: string[];
  requiredModules: string[];
  requiredPermissions: (keyof StaffPermissions)[];
  supportedDateFilters: InsightDatePreset[];
  defaultDatePreset: InsightDatePreset;
  requiresCostPrice?: boolean;
  detailReportRoute: string;
}

interface QueryContext {
  businessId: string;
  currency: string;
  range: ResolvedDateRange;
  capabilities: BusinessInsightCapabilities;
  config: InsightQuestionConfig;
}

interface InsightQuestionDefinition extends InsightQuestionConfig {
  execute: (ctx: QueryContext) => Promise<InsightAnswer>;
}

const ALL_DATE_FILTERS: InsightDatePreset[] = [
  'today',
  'yesterday',
  'this_week',
  'this_month',
  'last_month',
  'custom',
];

const SNAPSHOT_ONLY: InsightDatePreset[] = ['today'];

function fmtMoney(amount: number, currency: string): string {
  const safe = roundMoney(amount);
  if (currency === 'INR') {
    const sign = safe < 0 ? '-' : '';
    return `${sign}₹${Math.abs(safe).toLocaleString('en-IN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  }
  return `${currency} ${safe.toFixed(2)}`;
}

function fmtQty(qty: number, unit?: string): string {
  const rounded = Number(qty.toFixed(3));
  return unit ? `${rounded} ${unit}` : String(rounded);
}

async function verifyInsightAuthorization(
  businessId: string,
  activeStaff: ActiveStaffOperator | null | undefined,
  requiredPermissions: (keyof StaffPermissions)[],
): Promise<{ currency: string; permissions: StaffPermissions }> {
  const db = await getDatabase();
  const biz = await db.getFirstAsync<{ id: string; currency: string }>(
    'SELECT id, currency FROM businesses WHERE id = ? AND deleted_at IS NULL',
    businessId,
  );
  if (!biz) {
    throw new Error('Unauthorized or missing business account.');
  }

  let effectivePermissions: StaffPermissions = OWNER_PERMISSIONS;
  if (activeStaff) {
    if (activeStaff.id) {
      const staffRow = await db.getFirstAsync<{
        role: 'manager' | 'cashier';
        permissions_json: string;
        is_active: number;
      }>(
        'SELECT role, permissions_json, is_active FROM staff_members WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
        activeStaff.id,
        businessId,
      );
      if (!staffRow || staffRow.is_active !== 1) {
        throw new Error('Staff operator is inactive or unauthorized for this business.');
      }
      try {
        effectivePermissions = {
          ...DEFAULT_ROLE_PERMISSIONS[staffRow.role],
          ...(JSON.parse(staffRow.permissions_json) as Partial<StaffPermissions>),
        };
      } catch {
        effectivePermissions = DEFAULT_ROLE_PERMISSIONS[staffRow.role];
      }
    } else if (activeStaff.role !== 'owner') {
      effectivePermissions = activeStaff.permissions;
    }
  }

  for (const perm of requiredPermissions) {
    if (!effectivePermissions[perm]) {
      throw new Error(`Permission "${perm}" is required to view this business insight.`);
    }
  }

  return { currency: biz.currency || 'INR', permissions: effectivePermissions };
}

export async function getBusinessInsightCapabilities(
  businessId: string,
): Promise<BusinessInsightCapabilities> {
  const db = await getDatabase();
  const [prodRow, itemRow, purRow, expRow, custRow] = await Promise.all([
    db.getFirstAsync<{ total: number; with_cost: number }>(
      `SELECT
        COUNT(*) as total,
        COALESCE(SUM(CASE WHEN purchase_price > 0 THEN 1 ELSE 0 END), 0) as with_cost
       FROM products WHERE business_id = ? AND deleted_at IS NULL`,
      businessId,
    ),
    db.getFirstAsync<{ total: number; with_cost: number }>(
      `SELECT
        COUNT(*) as total,
        COALESCE(SUM(CASE WHEN purchase_cost > 0 THEN 1 ELSE 0 END), 0) as with_cost
       FROM sale_items WHERE business_id = ?`,
      businessId,
    ),
    db.getFirstAsync<{ total: number }>(
      'SELECT COUNT(*) as total FROM purchases WHERE business_id = ? AND deleted_at IS NULL',
      businessId,
    ),
    db.getFirstAsync<{ total: number }>(
      'SELECT COUNT(*) as total FROM expenses WHERE business_id = ? AND deleted_at IS NULL',
      businessId,
    ),
    db.getFirstAsync<{ total: number }>(
      'SELECT COUNT(*) as total FROM customers WHERE business_id = ? AND deleted_at IS NULL',
      businessId,
    ),
  ]);

  const totalProducts = prodRow?.total ?? 0;
  const totalSaleItems = itemRow?.total ?? 0;
  const productsWithCostCount = prodRow?.with_cost ?? 0;
  const saleItemsWithCostCount = itemRow?.with_cost ?? 0;

  // Hide profit questions if products/sales exist but no cost price is recorded anywhere.
  const hasCostPrices =
    (totalProducts === 0 && totalSaleItems === 0) ||
    productsWithCostCount > 0 ||
    saleItemsWithCostCount > 0;

  return {
    totalProducts,
    totalSaleItems,
    productsWithCostCount,
    saleItemsWithCostCount,
    hasCostPrices,
    totalPurchases: purRow?.total ?? 0,
    totalExpenses: expRow?.total ?? 0,
    totalCustomers: custRow?.total ?? 0,
  };
}

async function querySalesSummary(businessId: string, range: ResolvedDateRange) {
  const db = await getDatabase();
  const [salesRow, returnsRow, payRow] = await Promise.all([
    db.getFirstAsync<{
      completed_count: number;
      gross_sales: number;
      discounts: number;
      tax_total: number;
      due_total: number;
    }>(
      `SELECT
        COUNT(*) as completed_count,
        COALESCE(SUM(total_amount), 0) as gross_sales,
        COALESCE(SUM(discount_amount), 0) as discounts,
        COALESCE(SUM(tax_amount), 0) as tax_total,
        COALESCE(SUM(due_amount), 0) as due_total
       FROM sales
       WHERE business_id = ? AND status = 'completed' AND deleted_at IS NULL
         AND sale_date >= ? AND sale_date <= ?`,
      businessId,
      range.startIso,
      range.endIso,
    ),
    db.getFirstAsync<{ return_count: number; return_total: number }>(
      `SELECT COUNT(*) as return_count, COALESCE(SUM(total_amount), 0) as return_total
       FROM sales
       WHERE business_id = ? AND status = 'returned' AND deleted_at IS NULL
         AND sale_date >= ? AND sale_date <= ?`,
      businessId,
      range.startIso,
      range.endIso,
    ),
    db.getFirstAsync<{
      cash_amt: number;
      upi_amt: number;
      card_amt: number;
      bank_amt: number;
      pending_upi_amt: number;
    }>(
      `SELECT
        COALESCE(SUM(CASE WHEN sp.payment_method = 'cash' AND COALESCE(sp.verification_status, 'verified') = 'verified' THEN sp.amount ELSE 0 END), 0) as cash_amt,
        COALESCE(SUM(CASE WHEN sp.payment_method = 'upi' AND COALESCE(sp.verification_status, 'verified') = 'verified' THEN sp.amount ELSE 0 END), 0) as upi_amt,
        COALESCE(SUM(CASE WHEN sp.payment_method = 'card' AND COALESCE(sp.verification_status, 'verified') = 'verified' THEN sp.amount ELSE 0 END), 0) as card_amt,
        COALESCE(SUM(CASE WHEN sp.payment_method = 'bank' AND COALESCE(sp.verification_status, 'verified') = 'verified' THEN sp.amount ELSE 0 END), 0) as bank_amt,
        COALESCE(SUM(CASE WHEN sp.payment_method = 'upi' AND sp.verification_status = 'pending' THEN sp.amount ELSE 0 END), 0) as pending_upi_amt
       FROM sale_payments sp
       INNER JOIN sales s ON s.id = sp.sale_id
       WHERE sp.business_id = ? AND s.status = 'completed' AND s.deleted_at IS NULL
         AND sp.payment_date >= ? AND sp.payment_date <= ?`,
      businessId,
      range.startIso,
      range.endIso,
    ),
  ]);

  const grossSales = roundMoney(salesRow?.gross_sales ?? 0);
  const completedCount = salesRow?.completed_count ?? 0;
  const discounts = roundMoney(salesRow?.discounts ?? 0);
  const taxTotal = roundMoney(salesRow?.tax_total ?? 0);
  const returnCount = returnsRow?.return_count ?? 0;
  const returnTotal = roundMoney(returnsRow?.return_total ?? 0);
  const netSalesBeforeTax = subtractMoney(grossSales, taxTotal);
  const netAfterReturns = subtractMoney(grossSales, returnTotal);

  return {
    completedCount,
    grossSales,
    discounts,
    taxTotal,
    netSalesBeforeTax,
    returnCount,
    returnTotal,
    netAfterReturns,
    dueTotal: roundMoney(salesRow?.due_total ?? 0),
    cashAmt: roundMoney(payRow?.cash_amt ?? 0),
    upiAmt: roundMoney(payRow?.upi_amt ?? 0),
    cardAmt: roundMoney(payRow?.card_amt ?? 0),
    bankAmt: roundMoney(payRow?.bank_amt ?? 0),
    pendingUpiAmt: roundMoney(payRow?.pending_upi_amt ?? 0),
  };
}

async function buildSalesPeriodAnswer(ctx: QueryContext): Promise<InsightAnswer> {
  const s = await querySalesSummary(ctx.businessId, ctx.range);
  const hasData = s.completedCount > 0 || s.returnCount > 0;
  return {
    questionId: ctx.config.id,
    title: ctx.config.title,
    category: ctx.config.category,
    primaryLabel: 'Total Sales (Completed Bills)',
    primaryValue: fmtMoney(s.grossSales, ctx.currency),
    subtitle: `${s.completedCount} completed bill${s.completedCount === 1 ? '' : 's'}`,
    hasData,
    emptyMessage: 'No sales recorded for the selected date range.',
    dateRange: ctx.range,
    generatedAt: new Date().toISOString(),
    detailReportRoute: ctx.config.detailReportRoute,
    breakdown: [
      { label: 'Completed Bills', value: String(s.completedCount) },
      { label: 'Total Discounts', value: fmtMoney(s.discounts, ctx.currency) },
      { label: 'GST / Tax Included', value: fmtMoney(s.taxTotal, ctx.currency) },
      { label: 'Returns', value: `${s.returnCount} (${fmtMoney(s.returnTotal, ctx.currency)})`, tone: s.returnCount > 0 ? 'warning' : 'default' },
      { label: 'Net Sales (Excl. Tax)', value: fmtMoney(s.netSalesBeforeTax, ctx.currency), tone: 'success' },
      { label: 'Cash Collected', value: fmtMoney(s.cashAmt, ctx.currency) },
      { label: 'UPI Collected (Verified)', value: fmtMoney(s.upiAmt, ctx.currency) },
      { label: 'Card / Bank', value: fmtMoney(addMoney(s.cardAmt, s.bankAmt), ctx.currency) },
      { label: 'Udhaar / Balance Due', value: fmtMoney(s.dueTotal, ctx.currency), tone: s.dueTotal > 0 ? 'warning' : 'default' },
      ...(s.pendingUpiAmt > 0
        ? [{ label: 'Pending UPI (Unverified)', value: fmtMoney(s.pendingUpiAmt, ctx.currency), tone: 'warning' as const }]
        : []),
    ],
  };
}

async function buildProfitAnswer(ctx: QueryContext): Promise<InsightAnswer> {
  if (!ctx.capabilities.hasCostPrices) {
    throw new Error('Cost prices are not configured on products, so profit cannot be calculated.');
  }
  const db = await getDatabase();
  const [salesSummary, cogsRow, expRow] = await Promise.all([
    querySalesSummary(ctx.businessId, ctx.range),
    db.getFirstAsync<{ cogs: number; item_count: number; missing_cost_count: number }>(
      `SELECT
        COALESCE(SUM(si.quantity * si.purchase_cost), 0) as cogs,
        COUNT(*) as item_count,
        COALESCE(SUM(CASE WHEN si.purchase_cost <= 0 THEN 1 ELSE 0 END), 0) as missing_cost_count
       FROM sale_items si
       INNER JOIN sales s ON s.id = si.sale_id
       WHERE s.business_id = ? AND s.status = 'completed' AND s.deleted_at IS NULL
         AND s.sale_date >= ? AND s.sale_date <= ?`,
      ctx.businessId,
      ctx.range.startIso,
      ctx.range.endIso,
    ),
    db.getFirstAsync<{ total_exp: number }>(
      `SELECT COALESCE(SUM(amount), 0) as total_exp
       FROM expenses
       WHERE business_id = ? AND deleted_at IS NULL
         AND expense_date >= ? AND expense_date <= ?`,
      ctx.businessId,
      ctx.range.startIso,
      ctx.range.endIso,
    ),
  ]);

  const cogs = roundMoney(cogsRow?.cogs ?? 0);
  const grossProfit = subtractMoney(salesSummary.netSalesBeforeTax, cogs);
  const expensesTotal = roundMoney(expRow?.total_exp ?? 0);
  const estimatedNetProfit = subtractMoney(grossProfit, expensesTotal);
  const itemCount = cogsRow?.item_count ?? 0;
  const missingCostCount = cogsRow?.missing_cost_count ?? 0;

  return {
    questionId: ctx.config.id,
    title: ctx.config.title,
    category: ctx.config.category,
    primaryLabel: 'Estimated Net Profit',
    primaryValue: fmtMoney(estimatedNetProfit, ctx.currency),
    subtitle: `Gross profit ${fmtMoney(grossProfit, ctx.currency)} before expenses`,
    note:
      missingCostCount > 0
        ? `Estimated Profit: ${missingCostCount} of ${itemCount} sold line items had ₹0 purchase cost.`
        : 'Estimated Profit = Net Sales (excl. GST) - Cost of Goods Sold - Operating Expenses.',
    hasData: salesSummary.completedCount > 0 || expensesTotal > 0,
    emptyMessage: 'No completed sales or expenses recorded for this period.',
    dateRange: ctx.range,
    generatedAt: new Date().toISOString(),
    detailReportRoute: ctx.config.detailReportRoute,
    breakdown: [
      { label: 'Completed Sales (Incl. GST)', value: fmtMoney(salesSummary.grossSales, ctx.currency) },
      { label: 'Net Revenue (Excl. GST)', value: fmtMoney(salesSummary.netSalesBeforeTax, ctx.currency) },
      { label: 'Cost of Goods Sold (COGS)', value: fmtMoney(cogs, ctx.currency) },
      { label: 'Estimated Gross Profit', value: fmtMoney(grossProfit, ctx.currency), tone: grossProfit >= 0 ? 'success' : 'danger' },
      { label: 'Operating Expenses', value: fmtMoney(expensesTotal, ctx.currency), tone: expensesTotal > 0 ? 'warning' : 'default' },
      { label: 'Estimated Net Profit', value: fmtMoney(estimatedNetProfit, ctx.currency), tone: estimatedNetProfit >= 0 ? 'success' : 'danger' },
    ],
  };
}

async function queryPaymentMethodCollection(
  businessId: string,
  range: ResolvedDateRange,
  method: 'cash' | 'upi' | 'card',
) {
  const db = await getDatabase();
  const [invRow, khataRow, pendingRow] = await Promise.all([
    db.getFirstAsync<{ total: number; cnt: number }>(
      `SELECT COALESCE(SUM(sp.amount), 0) as total, COUNT(*) as cnt
       FROM sale_payments sp
       INNER JOIN sales s ON s.id = sp.sale_id
       WHERE sp.business_id = ? AND s.status = 'completed' AND s.deleted_at IS NULL
         AND sp.payment_method = ?
         AND COALESCE(sp.verification_status, 'verified') = 'verified'
         AND sp.payment_date >= ? AND sp.payment_date <= ?`,
      businessId,
      method,
      range.startIso,
      range.endIso,
    ),
    db.getFirstAsync<{ total: number; cnt: number }>(
      `SELECT COALESCE(SUM(amount), 0) as total, COUNT(*) as cnt
       FROM customer_ledger
       WHERE business_id = ? AND entry_type = 'jama' AND direction = 'credit'
         AND COALESCE(verification_status, 'verified') = 'verified'
         AND LOWER(COALESCE(payment_method, '')) = ?
         AND entry_date >= ? AND entry_date <= ?`,
      businessId,
      method,
      range.startIso,
      range.endIso,
    ),
    method === 'upi'
      ? db.getFirstAsync<{ total: number; cnt: number }>(
          `SELECT COALESCE(SUM(sp.amount), 0) as total, COUNT(*) as cnt
           FROM sale_payments sp
           INNER JOIN sales s ON s.id = sp.sale_id
           WHERE sp.business_id = ? AND s.status = 'completed' AND s.deleted_at IS NULL
             AND sp.payment_method = 'upi' AND sp.verification_status = 'pending'
             AND sp.payment_date >= ? AND sp.payment_date <= ?`,
          businessId,
          range.startIso,
          range.endIso,
        )
      : Promise.resolve({ total: 0, cnt: 0 }),
  ]);

  const invoiceAmt = roundMoney(invRow?.total ?? 0);
  const khataAmt = roundMoney(khataRow?.total ?? 0);
  const totalReceived = addMoney(invoiceAmt, khataAmt);
  return {
    totalReceived,
    invoiceAmt,
    invoiceCount: invRow?.cnt ?? 0,
    khataAmt,
    khataCount: khataRow?.cnt ?? 0,
    pendingUpiAmt: roundMoney(pendingRow?.total ?? 0),
    pendingUpiCount: pendingRow?.cnt ?? 0,
  };
}

const QUESTION_DEFINITIONS: InsightQuestionDefinition[] = [
  // ---------------- A. Sales & Profit ----------------
  {
    id: 'sales_today',
    category: 'sales_profit',
    title: 'Aaj kitni sale hui?',
    requiredFields: ['sales.total_amount', 'sales.discount_amount', 'sales.status', 'sale_payments.amount'],
    requiredModules: ['pos', 'sales'],
    requiredPermissions: ['pos'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'today',
    detailReportRoute: '/sales',
    execute: buildSalesPeriodAnswer,
  },
  {
    id: 'sales_yesterday',
    category: 'sales_profit',
    title: 'Kal kitni sale hui?',
    requiredFields: ['sales.total_amount', 'sales.discount_amount', 'sales.status', 'sale_payments.amount'],
    requiredModules: ['pos', 'sales'],
    requiredPermissions: ['reports'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'yesterday',
    detailReportRoute: '/sales',
    execute: buildSalesPeriodAnswer,
  },
  {
    id: 'sales_week',
    category: 'sales_profit',
    title: 'Is hafte kitni sale hui?',
    requiredFields: ['sales.total_amount', 'sales.discount_amount', 'sales.status'],
    requiredModules: ['sales', 'reports'],
    requiredPermissions: ['reports'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'this_week',
    detailReportRoute: '/reports',
    execute: buildSalesPeriodAnswer,
  },
  {
    id: 'sales_month',
    category: 'sales_profit',
    title: 'Is mahine kitni sale hui?',
    requiredFields: ['sales.total_amount', 'sales.discount_amount', 'sales.status'],
    requiredModules: ['sales', 'reports'],
    requiredPermissions: ['reports'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'this_month',
    detailReportRoute: '/reports',
    execute: buildSalesPeriodAnswer,
  },
  {
    id: 'profit_today',
    category: 'sales_profit',
    title: 'Aaj ka estimated profit kitna hai?',
    requiredFields: ['sale_items.purchase_cost', 'sales.total_amount', 'sales.tax_amount', 'expenses.amount'],
    requiredModules: ['sales', 'products', 'expenses'],
    requiredPermissions: ['reports'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'today',
    requiresCostPrice: true,
    detailReportRoute: '/reports',
    execute: buildProfitAnswer,
  },
  {
    id: 'profit_month',
    category: 'sales_profit',
    title: 'Is mahine ka estimated profit kitna hai?',
    requiredFields: ['sale_items.purchase_cost', 'sales.total_amount', 'sales.tax_amount', 'expenses.amount'],
    requiredModules: ['sales', 'products', 'expenses'],
    requiredPermissions: ['reports'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'this_month',
    requiresCostPrice: true,
    detailReportRoute: '/reports',
    execute: buildProfitAnswer,
  },
  {
    id: 'sales_best_day',
    category: 'sales_profit',
    title: 'Sabse zyada sale kis din hui?',
    requiredFields: ['sales.sale_date', 'sales.total_amount', 'sales.status'],
    requiredModules: ['sales', 'reports'],
    requiredPermissions: ['reports'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'this_month',
    detailReportRoute: '/reports',
    execute: async (ctx) => {
      const db = await getDatabase();
      const rows = await db.getAllAsync<{ day: string; bill_count: number; total: number }>(
        `SELECT substr(sale_date, 1, 10) as day, COUNT(*) as bill_count, COALESCE(SUM(total_amount), 0) as total
         FROM sales
         WHERE business_id = ? AND status = 'completed' AND deleted_at IS NULL
           AND sale_date >= ? AND sale_date <= ?
         GROUP BY substr(sale_date, 1, 10)
         ORDER BY total DESC
         LIMIT 7`,
        ctx.businessId,
        ctx.range.startIso,
        ctx.range.endIso,
      );
      const top = rows[0];
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: top ? `Top Day: ${formatShortDate(`${top.day}T00:00:00`)}` : 'Peak Sales Day',
        primaryValue: top ? fmtMoney(top.total, ctx.currency) : fmtMoney(0, ctx.currency),
        subtitle: top ? `${top.bill_count} completed bills on peak day` : undefined,
        hasData: rows.length > 0,
        emptyMessage: 'No completed sales found in this period.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: ctx.config.detailReportRoute,
        breakdown: rows.map((r, idx) => ({
          label: `${idx + 1}. ${formatShortDate(`${r.day}T00:00:00`)}`,
          value: fmtMoney(r.total, ctx.currency),
          subtitle: `${r.bill_count} bills`,
        })),
      };
    },
  },

  // ---------------- B. Bills & Payments ----------------
  {
    id: 'bills_today_count',
    category: 'bills_payments',
    title: 'Aaj kitne bills bane?',
    requiredFields: ['sales.id', 'sales.status', 'sales.total_amount'],
    requiredModules: ['pos', 'sales'],
    requiredPermissions: ['pos'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'today',
    detailReportRoute: '/sales',
    execute: async (ctx) => {
      const db = await getDatabase();
      const row = await db.getFirstAsync<{
        completed_cnt: number;
        returned_cnt: number;
        cancelled_cnt: number;
        completed_total: number;
      }>(
        `SELECT
          COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) as completed_cnt,
          COALESCE(SUM(CASE WHEN status = 'returned' THEN 1 ELSE 0 END), 0) as returned_cnt,
          COALESCE(SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END), 0) as cancelled_cnt,
          COALESCE(SUM(CASE WHEN status = 'completed' THEN total_amount ELSE 0 END), 0) as completed_total
         FROM sales
         WHERE business_id = ? AND deleted_at IS NULL AND sale_date >= ? AND sale_date <= ?`,
        ctx.businessId,
        ctx.range.startIso,
        ctx.range.endIso,
      );
      const completed = row?.completed_cnt ?? 0;
      const returned = row?.returned_cnt ?? 0;
      const cancelled = row?.cancelled_cnt ?? 0;
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Completed Bills',
        primaryValue: String(completed),
        subtitle: `Total billed ${fmtMoney(row?.completed_total ?? 0, ctx.currency)}`,
        hasData: completed + returned + cancelled > 0,
        emptyMessage: 'No bills created in this period.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/sales',
        breakdown: [
          { label: 'Completed Bills', value: String(completed), tone: 'success' },
          { label: 'Returned Bills', value: String(returned), tone: returned > 0 ? 'warning' : 'default' },
          { label: 'Cancelled Bills (Excluded from sales)', value: String(cancelled), tone: cancelled > 0 ? 'danger' : 'default' },
          { label: 'Completed Sales Value', value: fmtMoney(row?.completed_total ?? 0, ctx.currency) },
        ],
      };
    },
  },
  {
    id: 'bills_today_pending',
    category: 'bills_payments',
    title: 'Aaj kitne bills pending hain?',
    requiredFields: ['sales.payment_status', 'sales.due_amount', 'sale_payments.verification_status'],
    requiredModules: ['sales', 'payments'],
    requiredPermissions: ['pos'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'today',
    detailReportRoute: '/sales',
    execute: async (ctx) => {
      const db = await getDatabase();
      const rows = await db.getAllAsync<{
        invoice_number: string;
        customer_name: string | null;
        total_amount: number;
        due_amount: number;
        pending_upi_amt: number;
      }>(
        `SELECT
          s.invoice_number,
          s.customer_name,
          s.total_amount,
          s.due_amount,
          COALESCE((
            SELECT SUM(sp.amount) FROM sale_payments sp
            WHERE sp.sale_id = s.id AND sp.payment_method = 'upi' AND sp.verification_status = 'pending'
          ), 0) as pending_upi_amt
         FROM sales s
         WHERE s.business_id = ? AND s.status = 'completed' AND s.deleted_at IS NULL
           AND s.sale_date >= ? AND s.sale_date <= ?
           AND (
             s.due_amount > 0.01
             OR s.payment_status IN ('unpaid', 'partial')
             OR EXISTS (
               SELECT 1 FROM sale_payments sp2
               WHERE sp2.sale_id = s.id AND sp2.payment_method = 'upi' AND sp2.verification_status = 'pending'
             )
           )
         ORDER BY s.sale_date DESC
         LIMIT 25`,
        ctx.businessId,
        ctx.range.startIso,
        ctx.range.endIso,
      );
      const totalPendingAmt = rows.reduce(
        (sum, r) => addMoney(sum, addMoney(r.due_amount, r.pending_upi_amt)),
        0,
      );
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Pending Bills',
        primaryValue: String(rows.length),
        subtitle: `Total pending amount: ${fmtMoney(totalPendingAmt, ctx.currency)}`,
        hasData: rows.length > 0,
        emptyMessage: 'All bills in this period are fully paid & verified.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/sales',
        breakdown: rows.slice(0, 12).map((r) => ({
          label: `${r.invoice_number} • ${r.customer_name || 'Walk-in'}`,
          value: fmtMoney(addMoney(r.due_amount, r.pending_upi_amt), ctx.currency),
          subtitle:
            r.pending_upi_amt > 0
              ? `Includes ${fmtMoney(r.pending_upi_amt, ctx.currency)} unverified UPI`
              : `Bill Total: ${fmtMoney(r.total_amount, ctx.currency)}`,
          tone: 'warning',
        })),
      };
    },
  },
  {
    id: 'payments_cash',
    category: 'bills_payments',
    title: 'Cash se kitni payment mili?',
    requiredFields: ['sale_payments.payment_method', 'sale_payments.amount', 'customer_ledger.entry_type'],
    requiredModules: ['payments', 'khata'],
    requiredPermissions: ['pos'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'today',
    detailReportRoute: '/reports',
    execute: async (ctx) => {
      const res = await queryPaymentMethodCollection(ctx.businessId, ctx.range, 'cash');
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Total Cash Collected',
        primaryValue: fmtMoney(res.totalReceived, ctx.currency),
        subtitle: `${res.invoiceCount + res.khataCount} cash receipts`,
        hasData: res.totalReceived > 0,
        emptyMessage: 'No cash payments recorded in this period.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/reports',
        breakdown: [
          { label: `Bill Cash Receipts (${res.invoiceCount})`, value: fmtMoney(res.invoiceAmt, ctx.currency) },
          { label: `Direct Khata Cash Jama (${res.khataCount})`, value: fmtMoney(res.khataAmt, ctx.currency) },
          { label: 'Total Cash Collected', value: fmtMoney(res.totalReceived, ctx.currency), tone: 'success' },
        ],
      };
    },
  },
  {
    id: 'payments_upi',
    category: 'bills_payments',
    title: 'UPI se kitni payment mili?',
    requiredFields: ['sale_payments.payment_method', 'sale_payments.verification_status', 'sale_payments.amount'],
    requiredModules: ['payments', 'upi'],
    requiredPermissions: ['pos'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'today',
    detailReportRoute: '/reports',
    execute: async (ctx) => {
      const res = await queryPaymentMethodCollection(ctx.businessId, ctx.range, 'upi');
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Verified UPI Collected',
        primaryValue: fmtMoney(res.totalReceived, ctx.currency),
        subtitle:
          res.pendingUpiAmt > 0
            ? `${fmtMoney(res.pendingUpiAmt, ctx.currency)} pending manual verification (excluded)`
            : `${res.invoiceCount + res.khataCount} verified UPI receipts`,
        note: 'Pending / unverified UPI QR entries are never counted as received payments.',
        hasData: res.totalReceived > 0 || res.pendingUpiAmt > 0,
        emptyMessage: 'No UPI payments recorded in this period.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/reports',
        breakdown: [
          { label: `Verified Bill UPI (${res.invoiceCount})`, value: fmtMoney(res.invoiceAmt, ctx.currency), tone: 'success' },
          { label: `Direct Khata UPI Jama (${res.khataCount})`, value: fmtMoney(res.khataAmt, ctx.currency) },
          {
            label: `Pending UPI Verification (${res.pendingUpiCount})`,
            value: fmtMoney(res.pendingUpiAmt, ctx.currency),
            tone: res.pendingUpiAmt > 0 ? 'warning' : 'default',
          },
        ],
      };
    },
  },
  {
    id: 'payments_card',
    category: 'bills_payments',
    title: 'Card se kitni payment mili?',
    requiredFields: ['sale_payments.payment_method', 'sale_payments.amount'],
    requiredModules: ['payments'],
    requiredPermissions: ['pos'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'today',
    detailReportRoute: '/reports',
    execute: async (ctx) => {
      const res = await queryPaymentMethodCollection(ctx.businessId, ctx.range, 'card');
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Card Payments Collected',
        primaryValue: fmtMoney(res.totalReceived, ctx.currency),
        subtitle: `${res.invoiceCount + res.khataCount} card transactions`,
        hasData: res.totalReceived > 0,
        emptyMessage: 'No card payments recorded in this period.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/reports',
        breakdown: [
          { label: `Bill Card Payments (${res.invoiceCount})`, value: fmtMoney(res.invoiceAmt, ctx.currency) },
          { label: `Direct Khata Card Jama (${res.khataCount})`, value: fmtMoney(res.khataAmt, ctx.currency) },
        ],
      };
    },
  },
  {
    id: 'payments_udhaar_given',
    category: 'bills_payments',
    title: 'Kitna udhaar diya gaya?',
    requiredFields: ['sales.due_amount', 'customer_ledger.entry_type', 'customer_ledger.amount'],
    requiredModules: ['sales', 'khata'],
    requiredPermissions: ['khata'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'this_month',
    detailReportRoute: '/(tabs)/khata',
    execute: async (ctx) => {
      const db = await getDatabase();
      const [billCreditRow, manualBaakiRow] = await Promise.all([
        db.getFirstAsync<{ total: number; cnt: number }>(
          `SELECT COALESCE(SUM(due_amount), 0) as total, COUNT(*) as cnt
           FROM sales
           WHERE business_id = ? AND status = 'completed' AND deleted_at IS NULL
             AND due_amount > 0.01 AND sale_date >= ? AND sale_date <= ?`,
          ctx.businessId,
          ctx.range.startIso,
          ctx.range.endIso,
        ),
        db.getFirstAsync<{ total: number; cnt: number }>(
          `SELECT COALESCE(SUM(amount), 0) as total, COUNT(*) as cnt
           FROM customer_ledger
           WHERE business_id = ? AND entry_type = 'baaki' AND direction = 'debit'
             AND entry_date >= ? AND entry_date <= ?`,
          ctx.businessId,
          ctx.range.startIso,
          ctx.range.endIso,
        ),
      ]);
      const billCredit = roundMoney(billCreditRow?.total ?? 0);
      const manualBaaki = roundMoney(manualBaakiRow?.total ?? 0);
      const totalGiven = addMoney(billCredit, manualBaaki);
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Total Credit / Udhaar Given',
        primaryValue: fmtMoney(totalGiven, ctx.currency),
        hasData: totalGiven > 0,
        emptyMessage: 'No udhaar / credit was issued in this period.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/(tabs)/khata',
        breakdown: [
          { label: `Credit / Unpaid Bills (${billCreditRow?.cnt ?? 0})`, value: fmtMoney(billCredit, ctx.currency), tone: billCredit > 0 ? 'warning' : 'default' },
          { label: `Manual Khata Baaki (${manualBaakiRow?.cnt ?? 0})`, value: fmtMoney(manualBaaki, ctx.currency) },
        ],
      };
    },
  },
  {
    id: 'payments_pending_total',
    category: 'bills_payments',
    title: 'Kitna payment abhi pending hai?',
    requiredFields: ['customers.current_balance', 'sale_payments.verification_status', 'sales.due_amount'],
    requiredModules: ['khata', 'sales'],
    requiredPermissions: ['khata'],
    supportedDateFilters: SNAPSHOT_ONLY,
    defaultDatePreset: 'today',
    detailReportRoute: '/(tabs)/khata',
    execute: async (ctx) => {
      const db = await getDatabase();
      const [custRow, pendingUpiRow, walkinRow] = await Promise.all([
        db.getFirstAsync<{ total: number; cnt: number }>(
          `SELECT COALESCE(SUM(current_balance), 0) as total, COUNT(*) as cnt
           FROM customers
           WHERE business_id = ? AND deleted_at IS NULL AND current_balance > 0.01`,
          ctx.businessId,
        ),
        db.getFirstAsync<{ total: number; cnt: number }>(
          `SELECT COALESCE(SUM(sp.amount), 0) as total, COUNT(*) as cnt
           FROM sale_payments sp
           INNER JOIN sales s ON s.id = sp.sale_id
           WHERE sp.business_id = ? AND s.status = 'completed' AND s.deleted_at IS NULL
             AND sp.payment_method = 'upi' AND sp.verification_status = 'pending'`,
          ctx.businessId,
        ),
        db.getFirstAsync<{ total: number; cnt: number }>(
          `SELECT COALESCE(SUM(due_amount), 0) as total, COUNT(*) as cnt
           FROM sales
           WHERE business_id = ? AND status = 'completed' AND deleted_at IS NULL
             AND customer_id IS NULL AND due_amount > 0.01`,
          ctx.businessId,
        ),
      ]);
      const custDue = roundMoney(custRow?.total ?? 0);
      const pendingUpi = roundMoney(pendingUpiRow?.total ?? 0);
      const walkinDue = roundMoney(walkinRow?.total ?? 0);
      const total = addMoney(custDue, addMoney(pendingUpi, walkinDue));
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Total Pending Receivables',
        primaryValue: fmtMoney(total, ctx.currency),
        subtitle: `${custRow?.cnt ?? 0} customers with due balance`,
        hasData: total > 0,
        emptyMessage: 'No pending customer payments.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/(tabs)/khata',
        breakdown: [
          { label: `Customer Khata Due (${custRow?.cnt ?? 0})`, value: fmtMoney(custDue, ctx.currency), tone: custDue > 0 ? 'warning' : 'default' },
          { label: `Unverified Pending UPI (${pendingUpiRow?.cnt ?? 0})`, value: fmtMoney(pendingUpi, ctx.currency), tone: pendingUpi > 0 ? 'warning' : 'default' },
          { label: `Walk-in Bill Due (${walkinRow?.cnt ?? 0})`, value: fmtMoney(walkinDue, ctx.currency) },
        ],
      };
    },
  },

  // ---------------- C. Inventory & Products ----------------
  {
    id: 'inventory_low_stock',
    category: 'inventory_products',
    title: 'Kaun se products low stock mein hain?',
    requiredFields: ['products.current_stock', 'products.min_stock_level'],
    requiredModules: ['inventory'],
    requiredPermissions: ['inventory'],
    supportedDateFilters: SNAPSHOT_ONLY,
    defaultDatePreset: 'today',
    detailReportRoute: '/(tabs)/inventory',
    execute: async (ctx) => {
      const db = await getDatabase();
      const rows = await db.getAllAsync<{
        name: string;
        current_stock: number;
        min_stock_level: number;
        unit: string;
      }>(
        `SELECT name, current_stock, min_stock_level, unit
         FROM products
         WHERE business_id = ? AND deleted_at IS NULL AND is_active = 1
           AND current_stock > 0 AND min_stock_level > 0 AND current_stock <= min_stock_level
         ORDER BY (current_stock / min_stock_level) ASC, current_stock ASC
         LIMIT 30`,
        ctx.businessId,
      );
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Low-Stock Products',
        primaryValue: String(rows.length),
        hasData: rows.length > 0,
        emptyMessage: 'All products are above minimum stock levels.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/(tabs)/inventory',
        breakdown: rows.map((p) => ({
          label: p.name,
          value: fmtQty(p.current_stock, p.unit),
          subtitle: `Minimum level: ${fmtQty(p.min_stock_level, p.unit)}`,
          tone: 'warning',
        })),
      };
    },
  },
  {
    id: 'inventory_out_of_stock',
    category: 'inventory_products',
    title: 'Kaun se products out of stock hain?',
    requiredFields: ['products.current_stock'],
    requiredModules: ['inventory'],
    requiredPermissions: ['inventory'],
    supportedDateFilters: SNAPSHOT_ONLY,
    defaultDatePreset: 'today',
    detailReportRoute: '/(tabs)/inventory',
    execute: async (ctx) => {
      const db = await getDatabase();
      const rows = await db.getAllAsync<{
        name: string;
        current_stock: number;
        unit: string;
        selling_price: number;
      }>(
        `SELECT name, current_stock, unit, selling_price
         FROM products
         WHERE business_id = ? AND deleted_at IS NULL AND is_active = 1 AND current_stock <= 0
         ORDER BY name COLLATE NOCASE ASC
         LIMIT 30`,
        ctx.businessId,
      );
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Out-of-Stock Products',
        primaryValue: String(rows.length),
        hasData: rows.length > 0,
        emptyMessage: 'No products are out of stock.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/(tabs)/inventory',
        breakdown: rows.map((p) => ({
          label: p.name,
          value: fmtQty(p.current_stock, p.unit),
          subtitle: `Selling price: ${fmtMoney(p.selling_price, ctx.currency)}`,
          tone: 'danger',
        })),
      };
    },
  },
  {
    id: 'inventory_best_selling',
    category: 'inventory_products',
    title: 'Sabse zyada bikne wala product kaun sa hai?',
    requiredFields: ['sale_items.quantity', 'sale_items.line_total', 'sales.status'],
    requiredModules: ['inventory', 'sales'],
    requiredPermissions: ['inventory'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'this_month',
    detailReportRoute: '/reports',
    execute: async (ctx) => {
      const db = await getDatabase();
      const rows = await db.getAllAsync<{
        name: string;
        unit: string;
        qty_sold: number;
        revenue: number;
      }>(
        `SELECT
          si.product_name as name,
          si.unit as unit,
          COALESCE(SUM(si.quantity), 0) as qty_sold,
          COALESCE(SUM(si.line_total), 0) as revenue
         FROM sale_items si
         INNER JOIN sales s ON s.id = si.sale_id
         WHERE s.business_id = ? AND s.status = 'completed' AND s.deleted_at IS NULL
           AND s.sale_date >= ? AND s.sale_date <= ?
         GROUP BY COALESCE(si.product_id, si.product_name), si.product_name, si.unit
         ORDER BY qty_sold DESC
         LIMIT 10`,
        ctx.businessId,
        ctx.range.startIso,
        ctx.range.endIso,
      );
      const top = rows[0];
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: top ? top.name : 'Best-Selling Product',
        primaryValue: top ? fmtQty(top.qty_sold, top.unit) : '0',
        subtitle: top ? `Revenue: ${fmtMoney(top.revenue, ctx.currency)}` : undefined,
        hasData: rows.length > 0,
        emptyMessage: 'No product sales recorded in this period.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/reports',
        breakdown: rows.map((p, idx) => ({
          label: `${idx + 1}. ${p.name}`,
          value: fmtQty(p.qty_sold, p.unit),
          subtitle: `Revenue: ${fmtMoney(p.revenue, ctx.currency)}`,
          tone: idx === 0 ? 'success' : 'default',
        })),
      };
    },
  },
  {
    id: 'inventory_slow_moving',
    category: 'inventory_products',
    title: 'Sabse kam bikne wala product kaun sa hai?',
    requiredFields: ['products.id', 'products.current_stock', 'sale_items.quantity'],
    requiredModules: ['inventory', 'sales'],
    requiredPermissions: ['inventory'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'this_month',
    detailReportRoute: '/reports',
    execute: async (ctx) => {
      const db = await getDatabase();
      const rows = await db.getAllAsync<{
        name: string;
        unit: string;
        current_stock: number;
        qty_sold: number;
      }>(
        `SELECT
          p.name,
          p.unit,
          p.current_stock,
          COALESCE(SUM(CASE WHEN s.id IS NOT NULL THEN si.quantity ELSE 0 END), 0) as qty_sold
         FROM products p
         LEFT JOIN sale_items si ON si.product_id = p.id
         LEFT JOIN sales s ON s.id = si.sale_id
           AND s.business_id = p.business_id AND s.status = 'completed' AND s.deleted_at IS NULL
           AND s.sale_date >= ? AND s.sale_date <= ?
         WHERE p.business_id = ? AND p.deleted_at IS NULL AND p.is_active = 1
         GROUP BY p.id
         ORDER BY qty_sold ASC, p.current_stock DESC
         LIMIT 10`,
        ctx.range.startIso,
        ctx.range.endIso,
        ctx.businessId,
      );
      const bottom = rows[0];
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: bottom ? bottom.name : 'Slowest-Moving Product',
        primaryValue: bottom ? `${fmtQty(bottom.qty_sold, bottom.unit)} sold` : '0',
        subtitle: bottom ? `Current stock: ${fmtQty(bottom.current_stock, bottom.unit)}` : undefined,
        hasData: rows.length > 0,
        emptyMessage: 'No active products found in inventory.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/reports',
        breakdown: rows.map((p, idx) => ({
          label: `${idx + 1}. ${p.name}`,
          value: `${fmtQty(p.qty_sold, p.unit)} sold`,
          subtitle: `In stock: ${fmtQty(p.current_stock, p.unit)}`,
          tone: p.qty_sold === 0 ? 'warning' : 'default',
        })),
      };
    },
  },
  {
    id: 'inventory_highest_stock',
    category: 'inventory_products',
    title: 'Kis product ka stock sabse zyada hai?',
    requiredFields: ['products.current_stock', 'products.purchase_price'],
    requiredModules: ['inventory'],
    requiredPermissions: ['inventory'],
    supportedDateFilters: SNAPSHOT_ONLY,
    defaultDatePreset: 'today',
    detailReportRoute: '/(tabs)/inventory',
    execute: async (ctx) => {
      const db = await getDatabase();
      const rows = await db.getAllAsync<{
        name: string;
        unit: string;
        current_stock: number;
        purchase_price: number;
      }>(
        `SELECT name, unit, current_stock, purchase_price
         FROM products
         WHERE business_id = ? AND deleted_at IS NULL AND is_active = 1
         ORDER BY current_stock DESC
         LIMIT 10`,
        ctx.businessId,
      );
      const top = rows[0];
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: top ? top.name : 'Highest Stock Product',
        primaryValue: top ? fmtQty(top.current_stock, top.unit) : '0',
        subtitle: top
          ? `Cost value: ${fmtMoney(roundMoney(Math.max(top.current_stock, 0) * top.purchase_price), ctx.currency)}`
          : undefined,
        hasData: rows.length > 0 && (top?.current_stock ?? 0) > 0,
        emptyMessage: 'No products with positive stock found.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/(tabs)/inventory',
        breakdown: rows.map((p, idx) => ({
          label: `${idx + 1}. ${p.name}`,
          value: fmtQty(p.current_stock, p.unit),
          subtitle: `Stock Cost: ${fmtMoney(roundMoney(Math.max(p.current_stock, 0) * p.purchase_price), ctx.currency)}`,
        })),
      };
    },
  },
  {
    id: 'inventory_total_value',
    category: 'inventory_products',
    title: 'Total inventory ki estimated value kitni hai?',
    requiredFields: ['products.current_stock', 'products.purchase_price', 'products.selling_price', 'inventory_movements.id'],
    requiredModules: ['inventory'],
    requiredPermissions: ['inventory'],
    supportedDateFilters: SNAPSHOT_ONLY,
    defaultDatePreset: 'today',
    detailReportRoute: '/(tabs)/inventory',
    execute: async (ctx) => {
      const db = await getDatabase();
      const [valRow, movRow] = await Promise.all([
        db.getFirstAsync<{
          total_products: number;
          total_units: number;
          cost_val: number;
          retail_val: number;
          damaged_units: number;
        }>(
          `SELECT
            COUNT(*) as total_products,
            COALESCE(SUM(CASE WHEN current_stock > 0 THEN current_stock ELSE 0 END), 0) as total_units,
            COALESCE(SUM(CASE WHEN current_stock > 0 THEN current_stock * purchase_price ELSE 0 END), 0) as cost_val,
            COALESCE(SUM(CASE WHEN current_stock > 0 THEN current_stock * selling_price ELSE 0 END), 0) as retail_val,
            COALESCE(SUM(damaged_stock), 0) as damaged_units
           FROM products
           WHERE business_id = ? AND deleted_at IS NULL AND is_active = 1`,
          ctx.businessId,
        ),
        db.getFirstAsync<{ cnt: number }>(
          'SELECT COUNT(*) as cnt FROM inventory_movements WHERE business_id = ?',
          ctx.businessId,
        ),
      ]);
      const costVal = roundMoney(valRow?.cost_val ?? 0);
      const retailVal = roundMoney(valRow?.retail_val ?? 0);
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Inventory Cost Valuation',
        primaryValue: fmtMoney(costVal, ctx.currency),
        subtitle: `Retail Value: ${fmtMoney(retailVal, ctx.currency)}`,
        note: `Calculated from current stock after ${movRow?.cnt ?? 0} stock movements (sales, purchases, returns & adjustments).`,
        hasData: (valRow?.total_products ?? 0) > 0,
        emptyMessage: 'No active products in inventory yet.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/(tabs)/inventory',
        breakdown: [
          { label: 'Active Products', value: String(valRow?.total_products ?? 0) },
          { label: 'Total Stock Units', value: fmtQty(valRow?.total_units ?? 0) },
          { label: 'Estimated Cost Value', value: fmtMoney(costVal, ctx.currency), tone: 'success' },
          { label: 'Estimated Retail Value', value: fmtMoney(retailVal, ctx.currency) },
          { label: 'Potential Margin', value: fmtMoney(subtractMoney(retailVal, costVal), ctx.currency) },
          { label: 'Damaged Units Tracked', value: fmtQty(valRow?.damaged_units ?? 0), tone: (valRow?.damaged_units ?? 0) > 0 ? 'warning' : 'default' },
        ],
      };
    },
  },

  // ---------------- D. Customers & Udhaar ----------------
  {
    id: 'customers_total',
    category: 'customers_udhaar',
    title: 'Total customers kitne hain?',
    requiredFields: ['customers.id', 'customers.current_balance'],
    requiredModules: ['customers', 'khata'],
    requiredPermissions: ['khata'],
    supportedDateFilters: SNAPSHOT_ONLY,
    defaultDatePreset: 'today',
    detailReportRoute: '/customers',
    execute: async (ctx) => {
      const db = await getDatabase();
      const row = await db.getFirstAsync<{
        total: number;
        with_due: number;
        total_due: number;
      }>(
        `SELECT
          COUNT(*) as total,
          COALESCE(SUM(CASE WHEN current_balance > 0.01 THEN 1 ELSE 0 END), 0) as with_due,
          COALESCE(SUM(CASE WHEN current_balance > 0.01 THEN current_balance ELSE 0 END), 0) as total_due
         FROM customers
         WHERE business_id = ? AND deleted_at IS NULL`,
        ctx.businessId,
      );
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Registered Customers',
        primaryValue: String(row?.total ?? 0),
        subtitle: `${row?.with_due ?? 0} customers with pending udhaar`,
        hasData: (row?.total ?? 0) > 0,
        emptyMessage: 'No customers registered yet.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/customers',
        breakdown: [
          { label: 'Total Registered Customers', value: String(row?.total ?? 0) },
          { label: 'Customers Owing Udhaar', value: String(row?.with_due ?? 0) },
          { label: 'Total Customer Receivable', value: fmtMoney(row?.total_due ?? 0, ctx.currency), tone: (row?.total_due ?? 0) > 0 ? 'warning' : 'default' },
        ],
      };
    },
  },
  {
    id: 'customers_pending_list',
    category: 'customers_udhaar',
    title: 'Kis customer ka kitna udhaar pending hai?',
    requiredFields: ['customers.name', 'customers.phone', 'customers.current_balance'],
    requiredModules: ['customers', 'khata'],
    requiredPermissions: ['khata'],
    supportedDateFilters: SNAPSHOT_ONLY,
    defaultDatePreset: 'today',
    detailReportRoute: '/(tabs)/khata',
    execute: async (ctx) => {
      const db = await getDatabase();
      const rows = await db.getAllAsync<{ name: string; phone: string | null; current_balance: number }>(
        `SELECT name, phone, current_balance
         FROM customers
         WHERE business_id = ? AND deleted_at IS NULL AND current_balance > 0.01
         ORDER BY current_balance DESC
         LIMIT 25`,
        ctx.businessId,
      );
      const total = rows.reduce((s, r) => addMoney(s, r.current_balance), 0);
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Customers with Pending Udhaar',
        primaryValue: fmtMoney(total, ctx.currency),
        subtitle: `${rows.length} customer${rows.length === 1 ? '' : 's'} shown`,
        hasData: rows.length > 0,
        emptyMessage: 'No customers have pending udhaar balance.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/(tabs)/khata',
        breakdown: rows.map((c) => ({
          label: c.name,
          value: fmtMoney(c.current_balance, ctx.currency),
          subtitle: c.phone || 'No mobile number',
          tone: 'warning',
        })),
      };
    },
  },
  {
    id: 'customers_highest_due',
    category: 'customers_udhaar',
    title: 'Sabse zyada udhaar kis customer ka hai?',
    requiredFields: ['customers.name', 'customers.current_balance'],
    requiredModules: ['customers', 'khata'],
    requiredPermissions: ['khata'],
    supportedDateFilters: SNAPSHOT_ONLY,
    defaultDatePreset: 'today',
    detailReportRoute: '/(tabs)/khata',
    execute: async (ctx) => {
      const db = await getDatabase();
      const [top, totalRow] = await Promise.all([
        db.getFirstAsync<{ name: string; phone: string | null; current_balance: number }>(
          `SELECT name, phone, current_balance
           FROM customers
           WHERE business_id = ? AND deleted_at IS NULL AND current_balance > 0.01
           ORDER BY current_balance DESC
           LIMIT 1`,
          ctx.businessId,
        ),
        db.getFirstAsync<{ total: number }>(
          `SELECT COALESCE(SUM(current_balance), 0) as total
           FROM customers WHERE business_id = ? AND deleted_at IS NULL AND current_balance > 0.01`,
          ctx.businessId,
        ),
      ]);
      const totalDue = roundMoney(totalRow?.total ?? 0);
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: top ? top.name : 'Highest Udhaar Customer',
        primaryValue: top ? fmtMoney(top.current_balance, ctx.currency) : fmtMoney(0, ctx.currency),
        subtitle: top?.phone || undefined,
        hasData: Boolean(top),
        emptyMessage: 'No customer currently owes udhaar.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/(tabs)/khata',
        breakdown: top
          ? [
              { label: 'Customer', value: top.name },
              { label: 'Mobile', value: top.phone || 'Not provided' },
              { label: 'Pending Balance', value: fmtMoney(top.current_balance, ctx.currency), tone: 'danger' },
              { label: 'Total Business Receivables', value: fmtMoney(totalDue, ctx.currency) },
            ]
          : [],
      };
    },
  },
  {
    id: 'customers_new_today',
    category: 'customers_udhaar',
    title: 'Aaj kitne naye customers add hue?',
    requiredFields: ['customers.created_at', 'customers.name'],
    requiredModules: ['customers'],
    requiredPermissions: ['khata'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'today',
    detailReportRoute: '/customers',
    execute: async (ctx) => {
      const db = await getDatabase();
      const rows = await db.getAllAsync<{ name: string; phone: string | null; created_at: string }>(
        `SELECT name, phone, created_at
         FROM customers
         WHERE business_id = ? AND deleted_at IS NULL AND created_at >= ? AND created_at <= ?
         ORDER BY created_at DESC
         LIMIT 20`,
        ctx.businessId,
        ctx.range.startIso,
        ctx.range.endIso,
      );
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'New Customers Added',
        primaryValue: String(rows.length),
        hasData: rows.length > 0,
        emptyMessage: 'No new customers added in this date range.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/customers',
        breakdown: rows.map((c) => ({
          label: c.name,
          value: formatDateTime(c.created_at),
          subtitle: c.phone || 'No mobile number',
        })),
      };
    },
  },
  {
    id: 'customers_udhaar_recovered_month',
    category: 'customers_udhaar',
    title: 'Is mahine kitna udhaar recover hua?',
    requiredFields: ['customer_ledger.entry_type', 'customer_ledger.direction', 'customer_ledger.amount'],
    requiredModules: ['khata'],
    requiredPermissions: ['khata'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'this_month',
    detailReportRoute: '/(tabs)/khata',
    execute: async (ctx) => {
      const db = await getDatabase();
      const row = await db.getFirstAsync<{
        total: number;
        cnt: number;
        due_coll: number;
        jama_coll: number;
      }>(
        `SELECT
          COALESCE(SUM(amount), 0) as total,
          COUNT(*) as cnt,
          COALESCE(SUM(CASE WHEN entry_type = 'payment' THEN amount ELSE 0 END), 0) as due_coll,
          COALESCE(SUM(CASE WHEN entry_type = 'jama' THEN amount ELSE 0 END), 0) as jama_coll
         FROM customer_ledger
         WHERE business_id = ? AND entry_type IN ('payment', 'jama') AND direction = 'credit'
           AND COALESCE(verification_status, 'verified') = 'verified'
           AND entry_date >= ? AND entry_date <= ?`,
        ctx.businessId,
        ctx.range.startIso,
        ctx.range.endIso,
      );
      const total = roundMoney(row?.total ?? 0);
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Udhaar Recovered',
        primaryValue: fmtMoney(total, ctx.currency),
        subtitle: `${row?.cnt ?? 0} recovery entries`,
        hasData: total > 0,
        emptyMessage: 'No udhaar recoveries recorded in this period.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/(tabs)/khata',
        breakdown: [
          { label: 'Invoice Due Collections', value: fmtMoney(row?.due_coll ?? 0, ctx.currency), tone: 'success' },
          { label: 'Direct Khata Jama Entries', value: fmtMoney(row?.jama_coll ?? 0, ctx.currency), tone: 'success' },
          { label: 'Total Recovered', value: fmtMoney(total, ctx.currency), tone: 'success' },
        ],
      };
    },
  },

  // ---------------- E. Purchases & Suppliers ----------------
  {
    id: 'purchases_month',
    category: 'purchases_suppliers',
    title: 'Is mahine kitni purchase hui?',
    requiredFields: ['purchases.total_amount', 'purchases.paid_amount', 'purchases.due_amount', 'purchases.status'],
    requiredModules: ['purchases'],
    requiredPermissions: ['purchases'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'this_month',
    detailReportRoute: '/purchases',
    execute: async (ctx) => {
      const db = await getDatabase();
      const row = await db.getFirstAsync<{
        cnt: number;
        total: number;
        paid: number;
        due: number;
      }>(
        `SELECT
          COUNT(*) as cnt,
          COALESCE(SUM(total_amount), 0) as total,
          COALESCE(SUM(paid_amount), 0) as paid,
          COALESCE(SUM(due_amount), 0) as due
         FROM purchases
         WHERE business_id = ? AND status = 'completed' AND deleted_at IS NULL
           AND purchase_date >= ? AND purchase_date <= ?`,
        ctx.businessId,
        ctx.range.startIso,
        ctx.range.endIso,
      );
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Total Purchases',
        primaryValue: fmtMoney(row?.total ?? 0, ctx.currency),
        subtitle: `${row?.cnt ?? 0} purchase bills`,
        hasData: (row?.cnt ?? 0) > 0,
        emptyMessage: 'No purchases recorded in this period.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/purchases',
        breakdown: [
          { label: 'Purchase Bills', value: String(row?.cnt ?? 0) },
          { label: 'Total Purchase Value', value: fmtMoney(row?.total ?? 0, ctx.currency) },
          { label: 'Paid to Suppliers', value: fmtMoney(row?.paid ?? 0, ctx.currency), tone: 'success' },
          { label: 'Remaining Payable on Bills', value: fmtMoney(row?.due ?? 0, ctx.currency), tone: (row?.due ?? 0) > 0 ? 'warning' : 'default' },
        ],
      };
    },
  },
  {
    id: 'purchases_today',
    category: 'purchases_suppliers',
    title: 'Aaj kitni purchase hui?',
    requiredFields: ['purchases.total_amount', 'purchases.status'],
    requiredModules: ['purchases'],
    requiredPermissions: ['purchases'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'today',
    detailReportRoute: '/purchases',
    execute: async (ctx) => {
      const db = await getDatabase();
      const row = await db.getFirstAsync<{
        cnt: number;
        total: number;
        paid: number;
        due: number;
      }>(
        `SELECT
          COUNT(*) as cnt,
          COALESCE(SUM(total_amount), 0) as total,
          COALESCE(SUM(paid_amount), 0) as paid,
          COALESCE(SUM(due_amount), 0) as due
         FROM purchases
         WHERE business_id = ? AND status = 'completed' AND deleted_at IS NULL
           AND purchase_date >= ? AND purchase_date <= ?`,
        ctx.businessId,
        ctx.range.startIso,
        ctx.range.endIso,
      );
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: "Today's Purchases",
        primaryValue: fmtMoney(row?.total ?? 0, ctx.currency),
        subtitle: `${row?.cnt ?? 0} purchase bills`,
        hasData: (row?.cnt ?? 0) > 0,
        emptyMessage: 'No purchases recorded for today.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/purchases',
        breakdown: [
          { label: 'Purchase Bills', value: String(row?.cnt ?? 0) },
          { label: 'Paid', value: fmtMoney(row?.paid ?? 0, ctx.currency) },
          { label: 'Pending Payable', value: fmtMoney(row?.due ?? 0, ctx.currency), tone: (row?.due ?? 0) > 0 ? 'warning' : 'default' },
        ],
      };
    },
  },
  {
    id: 'suppliers_pending_list',
    category: 'purchases_suppliers',
    title: 'Kis supplier ka payment pending hai?',
    requiredFields: ['suppliers.name', 'suppliers.phone', 'suppliers.current_balance'],
    requiredModules: ['purchases', 'suppliers'],
    requiredPermissions: ['purchases'],
    supportedDateFilters: SNAPSHOT_ONLY,
    defaultDatePreset: 'today',
    detailReportRoute: '/suppliers',
    execute: async (ctx) => {
      const db = await getDatabase();
      const rows = await db.getAllAsync<{ name: string; phone: string | null; current_balance: number }>(
        `SELECT name, phone, current_balance
         FROM suppliers
         WHERE business_id = ? AND deleted_at IS NULL AND current_balance > 0.01
         ORDER BY current_balance DESC
         LIMIT 25`,
        ctx.businessId,
      );
      const total = rows.reduce((s, r) => addMoney(s, r.current_balance), 0);
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Suppliers with Pending Payment',
        primaryValue: fmtMoney(total, ctx.currency),
        subtitle: `${rows.length} supplier${rows.length === 1 ? '' : 's'}`,
        hasData: rows.length > 0,
        emptyMessage: 'No supplier payments are pending.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/suppliers',
        breakdown: rows.map((s) => ({
          label: s.name,
          value: fmtMoney(s.current_balance, ctx.currency),
          subtitle: s.phone || 'No mobile number',
          tone: 'warning',
        })),
      };
    },
  },
  {
    id: 'suppliers_payable_total',
    category: 'purchases_suppliers',
    title: 'Total supplier payable kitna hai?',
    requiredFields: ['suppliers.current_balance', 'purchases.due_amount'],
    requiredModules: ['purchases', 'suppliers'],
    requiredPermissions: ['purchases'],
    supportedDateFilters: SNAPSHOT_ONLY,
    defaultDatePreset: 'today',
    detailReportRoute: '/suppliers',
    execute: async (ctx) => {
      const db = await getDatabase();
      const [supRow, purDueRow] = await Promise.all([
        db.getFirstAsync<{ total: number; cnt: number }>(
          `SELECT COALESCE(SUM(current_balance), 0) as total, COUNT(*) as cnt
           FROM suppliers
           WHERE business_id = ? AND deleted_at IS NULL AND current_balance > 0.01`,
          ctx.businessId,
        ),
        db.getFirstAsync<{ cnt: number }>(
          `SELECT COUNT(*) as cnt
           FROM purchases
           WHERE business_id = ? AND status = 'completed' AND deleted_at IS NULL AND due_amount > 0.01`,
          ctx.businessId,
        ),
      ]);
      const total = roundMoney(supRow?.total ?? 0);
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Total Supplier Payable',
        primaryValue: fmtMoney(total, ctx.currency),
        subtitle: `${supRow?.cnt ?? 0} suppliers • ${purDueRow?.cnt ?? 0} unpaid bills`,
        hasData: total > 0,
        emptyMessage: 'All supplier balances are settled.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/suppliers',
        breakdown: [
          { label: 'Total Payable Balance', value: fmtMoney(total, ctx.currency), tone: total > 0 ? 'warning' : 'success' },
          { label: 'Suppliers Owing', value: String(supRow?.cnt ?? 0) },
          { label: 'Unpaid / Partial Purchase Bills', value: String(purDueRow?.cnt ?? 0) },
        ],
      };
    },
  },
  {
    id: 'purchases_recent',
    category: 'purchases_suppliers',
    title: 'Recent purchases kaun si hain?',
    requiredFields: ['purchases.invoice_number', 'purchases.supplier_name', 'purchases.total_amount'],
    requiredModules: ['purchases'],
    requiredPermissions: ['purchases'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'this_month',
    detailReportRoute: '/purchases',
    execute: async (ctx) => {
      const db = await getDatabase();
      const rows = await db.getAllAsync<{
        invoice_number: string;
        supplier_name: string | null;
        total_amount: number;
        purchase_date: string;
        payment_status: string;
      }>(
        `SELECT invoice_number, supplier_name, total_amount, purchase_date, payment_status
         FROM purchases
         WHERE business_id = ? AND deleted_at IS NULL AND status = 'completed'
           AND purchase_date >= ? AND purchase_date <= ?
         ORDER BY purchase_date DESC
         LIMIT 10`,
        ctx.businessId,
        ctx.range.startIso,
        ctx.range.endIso,
      );
      const total = rows.reduce((s, r) => addMoney(s, r.total_amount), 0);
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Recent Purchases',
        primaryValue: `${rows.length} bill${rows.length === 1 ? '' : 's'}`,
        subtitle: rows.length > 0 ? `Shown total: ${fmtMoney(total, ctx.currency)}` : undefined,
        hasData: rows.length > 0,
        emptyMessage: 'No purchases recorded in this period.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/purchases',
        breakdown: rows.map((p) => ({
          label: `${p.invoice_number} • ${p.supplier_name || 'Supplier'}`,
          value: fmtMoney(p.total_amount, ctx.currency),
          subtitle: `${formatShortDate(p.purchase_date)} • ${p.payment_status.toUpperCase()}`,
        })),
      };
    },
  },

  // ---------------- F. Expenses ----------------
  {
    id: 'expenses_today',
    category: 'expenses',
    title: 'Aaj kitna expense hua?',
    requiredFields: ['expenses.amount', 'expenses.category_name', 'expenses.expense_date'],
    requiredModules: ['expenses'],
    requiredPermissions: ['reports'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'today',
    detailReportRoute: '/expenses',
    execute: async (ctx) => {
      const db = await getDatabase();
      const rows = await db.getAllAsync<{ description: string; category_name: string; amount: number }>(
        `SELECT description, category_name, amount
         FROM expenses
         WHERE business_id = ? AND deleted_at IS NULL AND expense_date >= ? AND expense_date <= ?
         ORDER BY expense_date DESC
         LIMIT 20`,
        ctx.businessId,
        ctx.range.startIso,
        ctx.range.endIso,
      );
      const total = rows.reduce((s, r) => addMoney(s, r.amount), 0);
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Expenses Total',
        primaryValue: fmtMoney(total, ctx.currency),
        subtitle: `${rows.length} expense entries`,
        hasData: rows.length > 0,
        emptyMessage: 'No expenses recorded for this period.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/expenses',
        breakdown: rows.map((e) => ({
          label: `${e.category_name}: ${e.description}`,
          value: fmtMoney(e.amount, ctx.currency),
        })),
      };
    },
  },
  {
    id: 'expenses_month',
    category: 'expenses',
    title: 'Is mahine kitna expense hua?',
    requiredFields: ['expenses.amount', 'expenses.category_name', 'expenses.expense_date'],
    requiredModules: ['expenses'],
    requiredPermissions: ['reports'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'this_month',
    detailReportRoute: '/expenses',
    execute: async (ctx) => {
      const db = await getDatabase();
      const rows = await db.getAllAsync<{ category_name: string; cnt: number; total: number }>(
        `SELECT category_name, COUNT(*) as cnt, COALESCE(SUM(amount), 0) as total
         FROM expenses
         WHERE business_id = ? AND deleted_at IS NULL AND expense_date >= ? AND expense_date <= ?
         GROUP BY category_name
         ORDER BY total DESC`,
        ctx.businessId,
        ctx.range.startIso,
        ctx.range.endIso,
      );
      const total = rows.reduce((s, r) => addMoney(s, r.total), 0);
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Monthly Expenses Total',
        primaryValue: fmtMoney(total, ctx.currency),
        hasData: rows.length > 0,
        emptyMessage: 'No expenses recorded in this period.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/expenses',
        breakdown: rows.map((r) => ({
          label: r.category_name,
          value: fmtMoney(r.total, ctx.currency),
          subtitle: `${r.cnt} entries`,
        })),
      };
    },
  },
  {
    id: 'expenses_top_category',
    category: 'expenses',
    title: 'Sabse zyada kharcha kis category mein hua?',
    requiredFields: ['expenses.category_name', 'expenses.amount'],
    requiredModules: ['expenses'],
    requiredPermissions: ['reports'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'this_month',
    detailReportRoute: '/expenses',
    execute: async (ctx) => {
      const db = await getDatabase();
      const rows = await db.getAllAsync<{ category_name: string; cnt: number; total: number }>(
        `SELECT category_name, COUNT(*) as cnt, COALESCE(SUM(amount), 0) as total
         FROM expenses
         WHERE business_id = ? AND deleted_at IS NULL AND expense_date >= ? AND expense_date <= ?
         GROUP BY category_name
         ORDER BY total DESC`,
        ctx.businessId,
        ctx.range.startIso,
        ctx.range.endIso,
      );
      const totalAll = rows.reduce((s, r) => addMoney(s, r.total), 0);
      const top = rows[0];
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: top ? top.category_name : 'Top Expense Category',
        primaryValue: top ? fmtMoney(top.total, ctx.currency) : fmtMoney(0, ctx.currency),
        subtitle:
          top && totalAll > 0
            ? `${((top.total / totalAll) * 100).toFixed(1)}% of total expenses`
            : undefined,
        hasData: rows.length > 0,
        emptyMessage: 'No expenses recorded in this period.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/expenses',
        breakdown: rows.map((r, idx) => ({
          label: `${idx + 1}. ${r.category_name}`,
          value: fmtMoney(r.total, ctx.currency),
          subtitle: `${r.cnt} entries`,
          tone: idx === 0 ? 'warning' : 'default',
        })),
      };
    },
  },

  // ---------------- G. Business Reports ----------------
  {
    id: 'report_revenue_month',
    category: 'business_reports',
    title: 'Is mahine total revenue kitna hai?',
    requiredFields: ['sales.total_amount', 'sales.tax_amount', 'sales.discount_amount', 'sale_payments.amount'],
    requiredModules: ['reports', 'sales'],
    requiredPermissions: ['reports'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'this_month',
    detailReportRoute: '/reports',
    execute: buildSalesPeriodAnswer,
  },
  {
    id: 'report_sales_comparison',
    category: 'business_reports',
    title: 'Pichhle mahine ke comparison mein sales kitni badhi ya ghati?',
    requiredFields: ['sales.total_amount', 'sales.sale_date', 'sales.status'],
    requiredModules: ['reports', 'sales'],
    requiredPermissions: ['reports'],
    supportedDateFilters: ['this_month'],
    defaultDatePreset: 'this_month',
    detailReportRoute: '/reports',
    execute: async (ctx) => {
      const thisMonthRange = resolveInsightDateRange('this_month');
      const lastMonthRange = resolveInsightDateRange('last_month');
      const [curr, prev] = await Promise.all([
        querySalesSummary(ctx.businessId, thisMonthRange),
        querySalesSummary(ctx.businessId, lastMonthRange),
      ]);
      const diff = subtractMoney(curr.grossSales, prev.grossSales);
      const pctChange =
        prev.grossSales > 0 ? ((diff / prev.grossSales) * 100).toFixed(1) : null;
      const trendLabel =
        diff > 0
          ? `+${fmtMoney(diff, ctx.currency)} (${pctChange ? `+${pctChange}%` : 'New growth'})`
          : diff < 0
            ? `${fmtMoney(diff, ctx.currency)} (${pctChange}%)`
            : fmtMoney(0, ctx.currency);

      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Month-over-Month Change',
        primaryValue: trendLabel,
        subtitle: `This Month: ${fmtMoney(curr.grossSales, ctx.currency)} vs Last Month: ${fmtMoney(prev.grossSales, ctx.currency)}`,
        hasData: curr.completedCount > 0 || prev.completedCount > 0,
        emptyMessage: 'No sales recorded in either this month or last month.',
        dateRange: thisMonthRange,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/reports',
        breakdown: [
          { label: 'This Month Sales', value: fmtMoney(curr.grossSales, ctx.currency), subtitle: `${curr.completedCount} bills` },
          { label: 'Last Month Sales', value: fmtMoney(prev.grossSales, ctx.currency), subtitle: `${prev.completedCount} bills` },
          {
            label: 'Difference',
            value: fmtMoney(diff, ctx.currency),
            tone: diff > 0 ? 'success' : diff < 0 ? 'danger' : 'default',
          },
          ...(pctChange !== null
            ? [{ label: 'Growth / Change %', value: `${Number(pctChange) > 0 ? '+' : ''}${pctChange}%` }]
            : []),
        ],
      };
    },
  },
  {
    id: 'report_products_sold_month',
    category: 'business_reports',
    title: 'Is mahine kitne products bike?',
    requiredFields: ['sale_items.quantity', 'sale_items.product_name', 'sales.status'],
    requiredModules: ['reports', 'inventory'],
    requiredPermissions: ['reports'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'this_month',
    detailReportRoute: '/reports',
    execute: async (ctx) => {
      const db = await getDatabase();
      const [agg, topItems] = await Promise.all([
        db.getFirstAsync<{ total_units: number; distinct_items: number; line_count: number }>(
          `SELECT
            COALESCE(SUM(si.quantity), 0) as total_units,
            COUNT(DISTINCT COALESCE(si.product_id, si.product_name)) as distinct_items,
            COUNT(*) as line_count
           FROM sale_items si
           INNER JOIN sales s ON s.id = si.sale_id
           WHERE s.business_id = ? AND s.status = 'completed' AND s.deleted_at IS NULL
             AND s.sale_date >= ? AND s.sale_date <= ?`,
          ctx.businessId,
          ctx.range.startIso,
          ctx.range.endIso,
        ),
        db.getAllAsync<{ name: string; unit: string; qty: number }>(
          `SELECT si.product_name as name, si.unit as unit, COALESCE(SUM(si.quantity), 0) as qty
           FROM sale_items si
           INNER JOIN sales s ON s.id = si.sale_id
           WHERE s.business_id = ? AND s.status = 'completed' AND s.deleted_at IS NULL
             AND s.sale_date >= ? AND s.sale_date <= ?
           GROUP BY COALESCE(si.product_id, si.product_name), si.product_name, si.unit
           ORDER BY qty DESC
           LIMIT 8`,
          ctx.businessId,
          ctx.range.startIso,
          ctx.range.endIso,
        ),
      ]);
      const units = roundMoney(agg?.total_units ?? 0);
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Total Product Quantity Sold',
        primaryValue: fmtQty(units),
        subtitle: `${agg?.distinct_items ?? 0} distinct products across ${agg?.line_count ?? 0} line items`,
        hasData: units > 0,
        emptyMessage: 'No products sold in this period.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/reports',
        breakdown: topItems.map((i, idx) => ({
          label: `${idx + 1}. ${i.name}`,
          value: fmtQty(i.qty, i.unit),
        })),
      };
    },
  },
  {
    id: 'report_returns_month',
    category: 'business_reports',
    title: 'Is mahine total returns kitne hue?',
    requiredFields: ['sales.status', 'sales.total_amount', 'inventory_movements.movement_type'],
    requiredModules: ['reports', 'sales'],
    requiredPermissions: ['reports'],
    supportedDateFilters: ALL_DATE_FILTERS,
    defaultDatePreset: 'this_month',
    detailReportRoute: '/sales',
    execute: async (ctx) => {
      const db = await getDatabase();
      const [rows, movRow] = await Promise.all([
        db.getAllAsync<{
          invoice_number: string;
          customer_name: string | null;
          total_amount: number;
          sale_date: string;
        }>(
          `SELECT invoice_number, customer_name, total_amount, sale_date
           FROM sales
           WHERE business_id = ? AND status = 'returned' AND deleted_at IS NULL
             AND sale_date >= ? AND sale_date <= ?
           ORDER BY sale_date DESC
           LIMIT 20`,
          ctx.businessId,
          ctx.range.startIso,
          ctx.range.endIso,
        ),
        db.getFirstAsync<{ units_restored: number }>(
          `SELECT COALESCE(SUM(quantity_delta), 0) as units_restored
           FROM inventory_movements
           WHERE business_id = ? AND movement_type = 'sale_return'
             AND created_at >= ? AND created_at <= ?`,
          ctx.businessId,
          ctx.range.startIso,
          ctx.range.endIso,
        ),
      ]);
      const totalAmt = rows.reduce((s, r) => addMoney(s, r.total_amount), 0);
      return {
        questionId: ctx.config.id,
        title: ctx.config.title,
        category: ctx.config.category,
        primaryLabel: 'Returned Bills',
        primaryValue: String(rows.length),
        subtitle: `Total returned value: ${fmtMoney(totalAmt, ctx.currency)} • Stock restored: ${fmtQty(movRow?.units_restored ?? 0)} units`,
        hasData: rows.length > 0,
        emptyMessage: 'No sales returns recorded in this period.',
        dateRange: ctx.range,
        generatedAt: new Date().toISOString(),
        detailReportRoute: '/sales',
        breakdown: rows.map((r) => ({
          label: `${r.invoice_number} • ${r.customer_name || 'Walk-in'}`,
          value: fmtMoney(r.total_amount, ctx.currency),
          subtitle: formatShortDate(r.sale_date),
          tone: 'warning',
        })),
      };
    },
  },
];

export const INSIGHT_QUESTIONS: InsightQuestionConfig[] = QUESTION_DEFINITIONS.map(
  ({ execute: _ignored, ...cfg }) => cfg,
);

export function getQuestionConfig(questionId: string): InsightQuestionConfig | undefined {
  return INSIGHT_QUESTIONS.find((q) => q.id === questionId);
}

/**
 * Filters predefined questions based on staff role permissions and business data capabilities
 * (for example, hiding profit questions when cost price is unavailable on products/items).
 */
export function getVisibleInsightQuestions(
  capabilities: BusinessInsightCapabilities,
  permissions: StaffPermissions,
): InsightQuestionConfig[] {
  return INSIGHT_QUESTIONS.filter((q) => {
    for (const perm of q.requiredPermissions) {
      if (!permissions[perm]) return false;
    }
    if (q.requiresCostPrice && !capabilities.hasCostPrices) {
      return false;
    }
    return true;
  });
}

export async function getTodayInsightsOverview(params: {
  businessId: string;
  activeStaff?: ActiveStaffOperator | null;
}): Promise<TodayOverviewCardItem[]> {
  const { currency, permissions } = await verifyInsightAuthorization(
    params.businessId,
    params.activeStaff,
    [],
  );
  const capabilities = await getBusinessInsightCapabilities(params.businessId);
  const todayRange = resolveInsightDateRange('today');
  const db = await getDatabase();

  const [salesSummary, pendingDueRow, cashCol, upiCol] = await Promise.all([
    querySalesSummary(params.businessId, todayRange),
    db.getFirstAsync<{ due: number }>(
      `SELECT COALESCE(SUM(current_balance), 0) as due
       FROM customers WHERE business_id = ? AND deleted_at IS NULL AND current_balance > 0.01`,
      params.businessId,
    ),
    queryPaymentMethodCollection(params.businessId, todayRange, 'cash'),
    queryPaymentMethodCollection(params.businessId, todayRange, 'upi'),
  ]);

  const cards: TodayOverviewCardItem[] = [];

  if (permissions.pos || permissions.reports) {
    cards.push({
      id: 'ov_sales',
      questionId: 'sales_today',
      label: "Today's Total Sales",
      value: fmtMoney(salesSummary.grossSales, currency),
      subtext: `${salesSummary.completedCount} completed bills`,
      tone: 'primary',
      detailReportRoute: '/sales',
    });
  }

  if (permissions.reports && capabilities.hasCostPrices) {
    const cogsRow = await db.getFirstAsync<{ cogs: number }>(
      `SELECT COALESCE(SUM(si.quantity * si.purchase_cost), 0) as cogs
       FROM sale_items si
       INNER JOIN sales s ON s.id = si.sale_id
       WHERE s.business_id = ? AND s.status = 'completed' AND s.deleted_at IS NULL
         AND s.sale_date >= ? AND s.sale_date <= ?`,
      params.businessId,
      todayRange.startIso,
      todayRange.endIso,
    );
    const expRow = await db.getFirstAsync<{ exp: number }>(
      `SELECT COALESCE(SUM(amount), 0) as exp
       FROM expenses WHERE business_id = ? AND deleted_at IS NULL AND expense_date >= ? AND expense_date <= ?`,
      params.businessId,
      todayRange.startIso,
      todayRange.endIso,
    );
    const grossProfit = subtractMoney(salesSummary.netSalesBeforeTax, roundMoney(cogsRow?.cogs ?? 0));
    const estProfit = subtractMoney(grossProfit, roundMoney(expRow?.exp ?? 0));

    cards.push({
      id: 'ov_profit',
      questionId: 'profit_today',
      label: "Today's Estimated Profit",
      value: fmtMoney(estProfit, currency),
      subtext: 'Net of COGS & expenses',
      tone: estProfit >= 0 ? 'success' : 'danger',
      detailReportRoute: '/reports',
    });
  }

  if (permissions.pos || permissions.reports) {
    cards.push(
      {
        id: 'ov_bills',
        questionId: 'bills_today_count',
        label: 'Total Bills Today',
        value: String(salesSummary.completedCount),
        subtext:
          salesSummary.returnCount > 0 ? `${salesSummary.returnCount} returns` : 'Tap for breakdown',
        tone: 'info',
        detailReportRoute: '/sales',
      },
      {
        id: 'ov_cash',
        questionId: 'payments_cash',
        label: 'Cash Collected Today',
        value: fmtMoney(cashCol.totalReceived, currency),
        subtext: `${cashCol.invoiceCount + cashCol.khataCount} cash receipts`,
        tone: 'success',
        detailReportRoute: '/reports',
      },
      {
        id: 'ov_upi',
        questionId: 'payments_upi',
        label: 'UPI Payments Today',
        value: fmtMoney(upiCol.totalReceived, currency),
        subtext:
          upiCol.pendingUpiAmt > 0
            ? `${fmtMoney(upiCol.pendingUpiAmt, currency)} pending verify`
            : 'Verified UPI receipts',
        tone: upiCol.pendingUpiAmt > 0 ? 'warning' : 'primary',
        detailReportRoute: '/reports',
      },
    );
  }

  if (permissions.pos || permissions.khata) {
    const pendingTodayPlusDue = addMoney(salesSummary.dueTotal, salesSummary.pendingUpiAmt);
    cards.push({
      id: 'ov_pending',
      questionId: 'bills_today_pending',
      label: 'Pending Payments Today',
      value: fmtMoney(pendingTodayPlusDue, currency),
      subtext: `Total Khata due: ${fmtMoney(pendingDueRow?.due ?? 0, currency)}`,
      tone: pendingTodayPlusDue > 0 ? 'warning' : 'info',
      detailReportRoute: '/(tabs)/khata',
    });
  }

  return cards;
}

export async function runBusinessInsightQuery(params: {
  businessId: string;
  questionId: string;
  datePreset?: InsightDatePreset;
  customRange?: CustomDateRange;
  activeStaff?: ActiveStaffOperator | null;
}): Promise<InsightAnswer> {
  const def = QUESTION_DEFINITIONS.find((q) => q.id === params.questionId);
  if (!def) {
    throw new Error(`Unknown Business Insight question: ${params.questionId}`);
  }

  const { currency } = await verifyInsightAuthorization(
    params.businessId,
    params.activeStaff,
    def.requiredPermissions,
  );
  const capabilities = await getBusinessInsightCapabilities(params.businessId);
  if (def.requiresCostPrice && !capabilities.hasCostPrices) {
    throw new Error('Cost prices are unavailable; estimated profit insight is hidden for this shop.');
  }

  const chosenPreset =
    params.datePreset && def.supportedDateFilters.includes(params.datePreset)
      ? params.datePreset
      : def.defaultDatePreset;
  const range = resolveInsightDateRange(chosenPreset, params.customRange);

  return def.execute({
    businessId: params.businessId,
    currency,
    range,
    capabilities,
    config: def,
  });
}
