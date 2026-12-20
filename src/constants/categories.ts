export const BUSINESS_CATEGORIES = [
  'Kirana & Grocery',
  'Garments & Apparel',
  'Mobile & Electronics',
  'Pharmacy & Medical',
  'Hardware & Electrical',
  'Footwear & Bags',
  'Wholesale & Distribution',
  'Bakery & Dairy',
  'Stationery & Books',
  'Cosmetics & General Store',
  'Other Retail',
] as const;

export const PRODUCT_UNITS = [
  'pcs',
  'kg',
  'gm',
  'ltr',
  'ml',
  'box',
  'pack',
  'dozen',
  'mtr',
  'pair',
  'bottle',
  'bag',
] as const;

export const DEFAULT_PRODUCT_CATEGORIES = [
  'General',
  'Groceries',
  'Beverages',
  'Electronics',
  'Apparel',
  'Personal Care',
  'Household',
  'Accessories',
] as const;

export const DEFAULT_EXPENSE_CATEGORIES = [
  'Rent',
  'Electricity & Utilities',
  'Transport & Freight',
  'Packaging & Supplies',
  'Shop Maintenance',
  'Internet & Phone',
  'Marketing & Ads',
  'Taxes & Fees',
  'Tea & Hospitality',
  'Other',
] as const;

export const GST_RATES = [0, 5, 12, 18, 28] as const;

export const CURRENCIES = [
  { code: 'INR', symbol: '₹', label: 'Indian Rupee (INR)' },
  { code: 'USD', symbol: '$', label: 'US Dollar (USD)' },
  { code: 'AED', symbol: 'AED', label: 'UAE Dirham (AED)' },
  { code: 'GBP', symbol: '£', label: 'British Pound (GBP)' },
] as const;

export const FINANCIAL_YEARS = [
  '2025-2026',
  '2026-2027',
  '2027-2028',
] as const;

export function getCurrencySymbol(code: string): string {
  const found = CURRENCIES.find((c) => c.code === code);
  return found ? found.symbol : code;
}
