import {
  addMoney,
  calculateLineItem,
  fromMinorUnits,
  percentageOf,
  roundMoney,
  subtractMoney,
  toMinorUnits,
} from '@/features/finance/money';
import type {
  PaymentMethod,
  PaymentStatus,
  UpiVerificationMethod,
  UpiVerificationSource,
} from '@/types/database';

export interface PosCartItemInput {
  productId: string;
  productName: string;
  unit: string;
  quantity: number;
  unitPrice: number;
  purchaseCost: number;
  discountAmount?: number;
  taxRate: number;
}

export interface PosCalculatedLine extends PosCartItemInput {
  grossAmount: number;
  discountAmount: number;
  taxableAmount: number;
  taxAmount: number;
  lineTotal: number;
}

export interface PosTotalsInput {
  items: PosCartItemInput[];
  gstEnabled: boolean;
  billDiscountType: 'flat' | 'percent';
  billDiscountValue: number;
  paidAmount: number;
}

export interface PosTotalsResult {
  lines: PosCalculatedLine[];
  subtotal: number;
  itemDiscountTotal: number;
  billDiscountAmount: number;
  totalDiscount: number;
  taxAmount: number;
  totalAmount: number;
  paidAmount: number;
  dueAmount: number;
  paymentStatus: PaymentStatus;
  estimatedProfit: number;
}

export interface PaymentAllocation {
  method: PaymentMethod;
  amount: number;
  referenceNo?: string | null;
  verificationStatus?: 'verified' | 'pending';
  verifiedAt?: string | null;
  upiVpa?: string | null;
  upiTrRef?: string | null;
  verifiedBy?: UpiVerificationSource | null;
  verificationMethod?: UpiVerificationMethod | null;
  verifiedByStaffId?: string | null;
}

export interface SplitPaymentSummary {
  paidAmount: number;
  creditAmount: number;
  dueAmount: number;
  paymentStatus: PaymentStatus;
  paidLegs: PaymentAllocation[];
}

export const CASH_DENOMINATIONS = [500, 200, 100, 50, 20, 10] as const;
export type CashDenominationValue = (typeof CASH_DENOMINATIONS)[number];
export type CashDenominationCounts = Partial<Record<CashDenominationValue, number>>;

export interface CashChangeResult {
  cashPayable: number;
  cashReceived: number;
  changeToReturn: number;
  shortAmount: number;
}

/**
 * Computes total physical cash tendered from temporary note counts (₹500..₹10).
 * Never persisted to invoices, items, or printed receipts.
 */
export function calculateDenominationTotal(counts: CashDenominationCounts): number {
  let totalMinor = 0;
  for (const denom of CASH_DENOMINATIONS) {
    const rawCount = Number(counts[denom] ?? 0);
    const count = Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
    totalMinor += toMinorUnits(denom) * count;
  }
  return fromMinorUnits(totalMinor);
}

export function calculateCashChange(cashPayable: number, cashReceived: number): CashChangeResult {
  const payable = Math.max(0, roundMoney(cashPayable));
  const received = Math.max(0, roundMoney(cashReceived));
  const diffMinor = toMinorUnits(received) - toMinorUnits(payable);
  return {
    cashPayable: payable,
    cashReceived: received,
    changeToReturn: diffMinor > 0 ? fromMinorUnits(diffMinor) : 0,
    shortAmount: diffMinor < 0 ? fromMinorUnits(Math.abs(diffMinor)) : 0,
  };
}

export function calculateSplitPayments(
  totalAmount: number,
  allocations: PaymentAllocation[],
): SplitPaymentSummary {
  const totalMinor = Math.max(0, toMinorUnits(totalAmount));
  let paidMinor = 0;
  let explicitCreditMinor = 0;
  const paidLegs: PaymentAllocation[] = [];

  for (const leg of allocations) {
    const legMinor = Math.max(0, toMinorUnits(leg.amount));
    if (legMinor === 0) continue;

    if (leg.method === 'credit') {
      explicitCreditMinor += legMinor;
    } else {
      paidMinor += legMinor;
      paidLegs.push({
        ...leg,
        amount: fromMinorUnits(legMinor),
      });
    }
  }

  if (paidMinor > totalMinor) {
    throw new Error(
      `Split payments (${fromMinorUnits(paidMinor).toFixed(2)}) exceed total bill (${fromMinorUnits(totalMinor).toFixed(2)}).`,
    );
  }

  const dueMinor = Math.max(0, totalMinor - paidMinor);
  const creditAmount = fromMinorUnits(Math.max(dueMinor, Math.min(totalMinor, explicitCreditMinor)));
  const paidAmount = fromMinorUnits(paidMinor);
  const dueAmount = fromMinorUnits(dueMinor);

  const paymentStatus: PaymentStatus =
    totalMinor === 0 || dueMinor === 0 ? 'paid' : paidMinor > 0 ? 'partial' : 'unpaid';

  return {
    paidAmount,
    creditAmount,
    dueAmount,
    paymentStatus,
    paidLegs,
  };
}

export function calculatePosTotals(input: PosTotalsInput): PosTotalsResult {
  const lines: PosCalculatedLine[] = [];
  let subtotalMinor = 0;
  let itemDiscountMinor = 0;
  let lineTaxMinor = 0;
  let totalCostMinor = 0;

  for (const item of input.items) {
    const calc = calculateLineItem({
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      discountAmount: item.discountAmount ?? 0,
      taxRatePercent: item.taxRate,
      gstEnabled: input.gstEnabled,
    });

    subtotalMinor += toMinorUnits(calc.grossAmount);
    itemDiscountMinor += toMinorUnits(calc.discountAmount);
    lineTaxMinor += toMinorUnits(calc.taxAmount);
    totalCostMinor += Math.round(toMinorUnits(item.purchaseCost) * Math.max(0, item.quantity));

    lines.push({
      ...item,
      grossAmount: calc.grossAmount,
      discountAmount: calc.discountAmount,
      taxableAmount: calc.taxableAmount,
      taxAmount: calc.taxAmount,
      lineTotal: calc.lineTotal,
    });
  }

  const afterItemDiscount = fromMinorUnits(Math.max(0, subtotalMinor - itemDiscountMinor));
  const rawBillDiscount =
    input.billDiscountType === 'percent'
      ? percentageOf(afterItemDiscount, Math.min(100, Math.max(0, input.billDiscountValue)))
      : Math.max(0, input.billDiscountValue);

  const billDiscountAmount = Math.min(afterItemDiscount, roundMoney(rawBillDiscount));
  const totalDiscount = addMoney(fromMinorUnits(itemDiscountMinor), billDiscountAmount);

  // Proportionally reduce tax if a bill-level discount was applied
  let taxAmount = fromMinorUnits(lineTaxMinor);
  if (billDiscountAmount > 0 && afterItemDiscount > 0 && taxAmount > 0) {
    const ratio = subtractMoney(afterItemDiscount, billDiscountAmount) / afterItemDiscount;
    taxAmount = fromMinorUnits(Math.round(lineTaxMinor * ratio));
  }

  const netTaxable = subtractMoney(afterItemDiscount, billDiscountAmount);
  const totalAmount = addMoney(netTaxable, taxAmount);
  const clampedPaid = Math.min(totalAmount, Math.max(0, roundMoney(input.paidAmount)));
  const dueAmount = subtractMoney(totalAmount, clampedPaid);

  const paymentStatus: PaymentStatus =
    totalAmount === 0 || dueAmount === 0
      ? 'paid'
      : clampedPaid > 0
        ? 'partial'
        : 'unpaid';

  const estimatedProfit = subtractMoney(netTaxable, fromMinorUnits(totalCostMinor));

  return {
    lines,
    subtotal: fromMinorUnits(subtotalMinor),
    itemDiscountTotal: fromMinorUnits(itemDiscountMinor),
    billDiscountAmount,
    totalDiscount,
    taxAmount,
    totalAmount,
    paidAmount: clampedPaid,
    dueAmount,
    paymentStatus,
    estimatedProfit,
  };
}

/**
 * Computes a deterministic signature of all checkout terms that invalidate prior
 * UPI/card payment confirmations when changed (prevents stale confirmation reuse).
 */
export function buildPaymentVerificationSignature(params: {
  payMode: string;
  totalAmount: number;
  paidAmount: number;
  splitCash: string;
  splitUpi: string;
  splitCard: string;
  splitBank: string;
  upiVpa: string;
}): string {
  return JSON.stringify({
    payMode: params.payMode,
    totalAmount: roundMoney(params.totalAmount),
    paidAmount: roundMoney(params.paidAmount),
    splitCash: params.splitCash.trim(),
    splitUpi: params.splitUpi.trim(),
    splitCard: params.splitCard.trim(),
    splitBank: params.splitBank.trim(),
    upiVpa: params.upiVpa.trim().toLowerCase(),
  });
}

/**
 * Computes a deterministic snapshot key inputs signature so repeated checkout taps on the
 * unchanged bill reuse the same idempotency key while any cart/payment edit rotates it.
 */
export function buildCheckoutSnapshotSignature(params: {
  businessId: string;
  customerId: string | null;
  items: Pick<PosCartItemInput, 'productId' | 'quantity' | 'unitPrice' | 'discountAmount' | 'taxRate'>[];
  gstEnabled: boolean;
  billDiscountType: 'flat' | 'percent';
  billDiscountValue: number;
  payMode: string;
  paidAmount: number;
  splitCash: string;
  splitUpi: string;
  splitCard: string;
  splitBank: string;
}): string {
  return JSON.stringify({
    businessId: params.businessId,
    customerId: params.customerId,
    items: params.items.map((i) => ({
      productId: i.productId,
      quantity: i.quantity,
      unitPrice: roundMoney(i.unitPrice),
      discountAmount: roundMoney(i.discountAmount ?? 0),
      taxRate: i.taxRate,
    })),
    gstEnabled: params.gstEnabled,
    billDiscountType: params.billDiscountType,
    billDiscountValue: params.billDiscountValue,
    payMode: params.payMode,
    paidAmount: roundMoney(params.paidAmount),
    splitCash: params.splitCash.trim(),
    splitUpi: params.splitUpi.trim(),
    splitCard: params.splitCard.trim(),
    splitBank: params.splitBank.trim(),
  });
}
