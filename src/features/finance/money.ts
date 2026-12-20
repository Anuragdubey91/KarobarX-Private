import { getCurrencySymbol } from '@/constants/categories';

/**
 * All monetary arithmetic in KarobarX converts numbers into integer minor units
 * (paise / cents, 1 unit = 100 minor units) before summing, subtracting, or allocating taxes,
 * preventing IEEE-754 floating-point drift such as 0.1 + 0.2 = 0.30000000000000004.
 */

export function toMinorUnits(amount: number): number {
  if (!Number.isFinite(amount)) return 0;
  return Math.round((amount + Number.EPSILON) * 100);
}

export function fromMinorUnits(minor: number): number {
  if (!Number.isFinite(minor)) return 0;
  return Math.round(minor) / 100;
}

export function roundMoney(amount: number): number {
  return fromMinorUnits(toMinorUnits(amount));
}

export function addMoney(...amounts: number[]): number {
  const totalMinor = amounts.reduce((sum, val) => sum + toMinorUnits(val), 0);
  return fromMinorUnits(totalMinor);
}

export function subtractMoney(a: number, b: number): number {
  return fromMinorUnits(toMinorUnits(a) - toMinorUnits(b));
}

export function multiplyMoney(amount: number, multiplier: number): number {
  if (!Number.isFinite(amount) || !Number.isFinite(multiplier)) return 0;
  const minor = Math.round(toMinorUnits(amount) * multiplier);
  return fromMinorUnits(minor);
}

export function percentageOf(amount: number, ratePercent: number): number {
  if (!Number.isFinite(amount) || !Number.isFinite(ratePercent) || ratePercent === 0) return 0;
  const minor = Math.round((toMinorUnits(amount) * ratePercent) / 100);
  return fromMinorUnits(minor);
}

export interface LineCalculationInput {
  quantity: number;
  unitPrice: number;
  discountAmount?: number;
  taxRatePercent?: number;
  gstEnabled: boolean;
}

export interface LineCalculationResult {
  grossAmount: number;
  discountAmount: number;
  taxableAmount: number;
  taxAmount: number;
  lineTotal: number;
}

export function calculateLineItem(input: LineCalculationInput): LineCalculationResult {
  const grossMinor = Math.round(toMinorUnits(input.unitPrice) * Math.max(0, input.quantity));
  const rawDiscountMinor = toMinorUnits(Math.max(0, input.discountAmount ?? 0));
  const discountMinor = Math.min(grossMinor, rawDiscountMinor);
  const taxableMinor = Math.max(0, grossMinor - discountMinor);
  const effectiveRate = input.gstEnabled ? Math.max(0, input.taxRatePercent ?? 0) : 0;
  const taxMinor = Math.round((taxableMinor * effectiveRate) / 100);
  const lineTotalMinor = taxableMinor + taxMinor;

  return {
    grossAmount: fromMinorUnits(grossMinor),
    discountAmount: fromMinorUnits(discountMinor),
    taxableAmount: fromMinorUnits(taxableMinor),
    taxAmount: fromMinorUnits(taxMinor),
    lineTotal: fromMinorUnits(lineTotalMinor),
  };
}

export interface GstSplit {
  cgst: number;
  sgst: number;
}

export function splitGst(taxAmount: number): GstSplit {
  const totalMinor = toMinorUnits(taxAmount);
  const cgstMinor = Math.floor(totalMinor / 2);
  const sgstMinor = totalMinor - cgstMinor;
  return {
    cgst: fromMinorUnits(cgstMinor),
    sgst: fromMinorUnits(sgstMinor),
  };
}

export function formatMoney(amount: number, currency = 'INR', includeSign = false): string {
  const symbol = getCurrencySymbol(currency);
  const rounded = roundMoney(amount);
  const abs = Math.abs(rounded);

  const formatted =
    currency === 'INR'
      ? abs.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  if (rounded < 0) return `-${symbol}${formatted}`;
  if (includeSign && rounded > 0) return `+${symbol}${formatted}`;
  return `${symbol}${formatted}`;
}

export function formatCompactMoney(amount: number, currency = 'INR'): string {
  const symbol = getCurrencySymbol(currency);
  const abs = Math.abs(amount);
  const sign = amount < 0 ? '-' : '';

  if (currency === 'INR') {
    if (abs >= 10000000) return `${sign}${symbol}${(abs / 10000000).toFixed(2)}Cr`;
    if (abs >= 100000) return `${sign}${symbol}${(abs / 100000).toFixed(2)}L`;
    if (abs >= 1000) return `${sign}${symbol}${(abs / 1000).toFixed(1)}k`;
    return `${sign}${symbol}${abs.toFixed(0)}`;
  }

  if (abs >= 1000000) return `${sign}${symbol}${(abs / 1000000).toFixed(2)}M`;
  if (abs >= 1000) return `${sign}${symbol}${(abs / 1000).toFixed(1)}k`;
  return `${sign}${symbol}${abs.toFixed(0)}`;
}
