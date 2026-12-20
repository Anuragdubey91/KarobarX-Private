import {
  addMoney,
  calculateLineItem,
  formatMoney,
  percentageOf,
  splitGst,
  subtractMoney,
} from '@/features/finance/money';
import { calculatePosTotals } from '@/features/pos/calculator';

describe('Financial precision & GST billing calculations', () => {
  it('avoids floating point errors on 0.1 + 0.2 and currency subtraction', () => {
    expect(addMoney(0.1, 0.2)).toBe(0.3);
    expect(subtractMoney(100.1, 99.9)).toBe(0.2);
    expect(percentageOf(199.99, 18)).toBe(36);
  });

  it('splits GST evenly into CGST and SGST without losing paise', () => {
    expect(splitGst(10.01)).toEqual({ cgst: 5, sgst: 5.01 });
    expect(splitGst(18)).toEqual({ cgst: 9, sgst: 9 });
  });

  it('calculates GST vs non-GST line items accurately', () => {
    const gstLine = calculateLineItem({
      quantity: 2,
      unitPrice: 100,
      discountAmount: 20,
      taxRatePercent: 18,
      gstEnabled: true,
    });
    expect(gstLine.grossAmount).toBe(200);
    expect(gstLine.taxableAmount).toBe(180);
    expect(gstLine.taxAmount).toBe(32.4);
    expect(gstLine.lineTotal).toBe(212.4);

    const nonGstLine = calculateLineItem({
      quantity: 2,
      unitPrice: 100,
      discountAmount: 20,
      taxRatePercent: 18,
      gstEnabled: false,
    });
    expect(nonGstLine.taxAmount).toBe(0);
    expect(nonGstLine.lineTotal).toBe(180);
  });

  it('calculates POS totals with flat/percent discounts and partial payments', () => {
    const res = calculatePosTotals({
      items: [
        {
          productId: 'p1',
          productName: 'Rice 5kg',
          unit: 'bag',
          quantity: 2,
          unitPrice: 300,
          purchaseCost: 240,
          taxRate: 5,
        },
        {
          productId: 'p2',
          productName: 'Cooking Oil 1L',
          unit: 'ltr',
          quantity: 1,
          unitPrice: 200,
          purchaseCost: 160,
          taxRate: 18,
        },
      ],
      gstEnabled: true,
      billDiscountType: 'percent',
      billDiscountValue: 10,
      paidAmount: 500,
    });

    expect(res.subtotal).toBe(800);
    expect(res.billDiscountAmount).toBe(80);
    // Original line tax = 30 (5% of 600) + 36 (18% of 200) = 66; scaled by 0.9 = 59.40
    expect(res.taxAmount).toBe(59.4);
    expect(res.totalAmount).toBe(779.4);
    expect(res.paidAmount).toBe(500);
    expect(res.dueAmount).toBe(279.4);
    expect(res.paymentStatus).toBe('partial');
    // Profit = net taxable (720) - COGS (2*240 + 160 = 640) = 80
    expect(res.estimatedProfit).toBe(80);
  });

  it('formats INR currency properly', () => {
    expect(formatMoney(1234.5, 'INR')).toContain('1,234.50');
  });
});
