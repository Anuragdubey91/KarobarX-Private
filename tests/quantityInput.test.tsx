import React, { useState } from 'react';
import { TextInput } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { NumericDraftInput } from '@/components/ui/NumericDraftInput';
import { calculateLineItem, multiplyMoney } from '@/features/finance/money';
import { calculatePosTotals } from '@/features/pos/calculator';
import { usePosStore } from '@/stores/posStore';
import type { Product } from '@/types/database';
import {
  commitNumericDraft,
  parseNumericDraft,
  roundQuantity,
  sanitizeDecimalInputText,
} from '@/utils/quantity';

jest.mock('@/hooks/useAppTheme', () => ({
  useAppTheme: () => ({
    isDark: false,
    colors: {
      textPrimary: '#0F172A',
      textMuted: '#64748B',
      borderStrong: '#CBD5E1',
      surface: '#FFFFFF',
    },
  }),
}));

describe('quantity sanitization and arithmetic helpers', () => {
  it('preserves empty string and intermediate decimal inputs while typing', () => {
    expect(sanitizeDecimalInputText('')).toBe('');
    expect(sanitizeDecimalInputText('0')).toBe('0');
    expect(sanitizeDecimalInputText('0.')).toBe('0.');
    expect(sanitizeDecimalInputText('0.5')).toBe('0.5');
    expect(sanitizeDecimalInputText('1.')).toBe('1.');
    expect(sanitizeDecimalInputText('1.25')).toBe('1.25');
    expect(sanitizeDecimalInputText('1,25')).toBe('1.25');
    expect(sanitizeDecimalInputText('1.2.5')).toBe('1.25');
    expect(sanitizeDecimalInputText('1.2567', 3)).toBe('1.256');
    expect(sanitizeDecimalInputText('abc')).toBe('');
  });

  it('parses valid integers and decimals without IEEE-754 drift', () => {
    expect(roundQuantity(0.1 + 0.2)).toBe(0.3);
    expect(roundQuantity(1.25 + 1)).toBe(2.25);

    expect(parseNumericDraft('')).toEqual({ valid: false, value: null });
    expect(parseNumericDraft('0.')).toEqual({ valid: false, value: null });
    expect(parseNumericDraft('0')).toEqual({ valid: false, value: null });
    expect(parseNumericDraft('2')).toEqual({ valid: true, value: 2 });
    expect(parseNumericDraft('3')).toEqual({ valid: true, value: 3 });
    expect(parseNumericDraft('25')).toEqual({ valid: true, value: 25 });
    expect(parseNumericDraft('100')).toEqual({ valid: true, value: 100 });
    expect(parseNumericDraft('0.5')).toEqual({ valid: true, value: 0.5 });
    expect(parseNumericDraft('1.25')).toEqual({ valid: true, value: 1.25 });
  });

  it('resolves safe fallback on blur when empty or invalid and normalizes valid input', () => {
    expect(commitNumericDraft('', { min: 0.001, fallback: 1 })).toEqual({
      value: 1,
      text: '1',
      usedFallback: true,
    });
    expect(commitNumericDraft('0', { min: 0.001, fallback: 1 })).toEqual({
      value: 1,
      text: '1',
      usedFallback: true,
    });
    expect(commitNumericDraft('05', { min: 0.001, fallback: 1 })).toEqual({
      value: 5,
      text: '5',
      usedFallback: false,
    });
    expect(commitNumericDraft('1.250', { min: 0.001, fallback: 1 })).toEqual({
      value: 1.25,
      text: '1.25',
      usedFallback: false,
    });
  });

  it('computes accurate line and bill totals across 2, 3, 25, 100, 0.5 and 1.25 quantities', () => {
    const unitPrice = 84.5;
    expect(multiplyMoney(unitPrice, 2)).toBe(169);
    expect(multiplyMoney(unitPrice, 3)).toBe(253.5);
    expect(multiplyMoney(unitPrice, 25)).toBe(2112.5);
    expect(multiplyMoney(unitPrice, 100)).toBe(8450);
    expect(multiplyMoney(unitPrice, 0.5)).toBe(42.25);
    expect(multiplyMoney(unitPrice, 1.25)).toBe(105.63);

    const line = calculateLineItem({
      quantity: 1.25,
      unitPrice: 120,
      taxRatePercent: 5,
      gstEnabled: true,
    });
    expect(line.grossAmount).toBe(150);
    expect(line.taxAmount).toBe(7.5);
    expect(line.lineTotal).toBe(157.5);

    const emptyTotals = calculatePosTotals({
      items: [
        {
          productId: 'p1',
          productName: 'Sugar',
          unit: 'kg',
          quantity: 0,
          unitPrice: 50,
          purchaseCost: 40,
          taxRate: 5,
        },
      ],
      gstEnabled: true,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 0,
    });
    expect(emptyTotals.totalAmount).toBe(0);
    expect(Number.isNaN(emptyTotals.totalAmount)).toBe(false);
  });
});

describe('NumericDraftInput interactive editing behavior', () => {
  it('starts at 1, allows deleting to empty without resetting to 1, and commits 2, 3, 25, 100, 0.5, 1.25', () => {
    let latestQty = 1;
    let latestInvalid = false;

    function Harness() {
      const [qty, setQty] = useState(1);
      return (
        <NumericDraftInput
          value={qty}
          min={0.001}
          fallbackValue={1}
          maxDecimals={3}
          onValueChange={(nextVal, { isEmptyOrInvalid }) => {
            latestQty = nextVal;
            latestInvalid = isEmptyOrInvalid;
            setQty(nextVal);
          }}
        />
      );
    }

    let renderer: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(<Harness />);
    });

    const getInput = () => renderer!.root.findByType(TextInput);

    // 1. Default starts as "1"
    expect(getInput().props.value).toBe('1');

    // 2. Focus and delete "1" -> stays empty "", MUST NOT reset to "1" or "0.001"
    act(() => {
      getInput().props.onFocus({});
      getInput().props.onChangeText('');
    });
    expect(getInput().props.value).toBe('');
    expect(latestQty).toBe(0);
    expect(latestInvalid).toBe(true);

    // 3. Enter 2, 3, 25, 100
    for (const target of ['2', '3', '25', '100']) {
      act(() => {
        getInput().props.onChangeText('');
      });
      expect(getInput().props.value).toBe('');
      act(() => {
        getInput().props.onChangeText(target);
      });
      expect(getInput().props.value).toBe(target);
      expect(latestQty).toBe(Number(target));
      expect(latestInvalid).toBe(false);
    }

    // 4. Enter 0.5 character by character ("0" -> "0." -> "0.5")
    act(() => {
      getInput().props.onChangeText('');
      getInput().props.onChangeText('0');
    });
    expect(getInput().props.value).toBe('0');
    expect(latestInvalid).toBe(true);

    act(() => {
      getInput().props.onChangeText('0.');
    });
    expect(getInput().props.value).toBe('0.');

    act(() => {
      getInput().props.onChangeText('0.5');
    });
    expect(getInput().props.value).toBe('0.5');
    expect(latestQty).toBe(0.5);
    expect(latestInvalid).toBe(false);

    // 5. Enter 1.25 ("1" -> "1." -> "1.2" -> "1.25")
    act(() => {
      getInput().props.onChangeText('1');
    });
    expect(getInput().props.value).toBe('1');
    act(() => {
      getInput().props.onChangeText('1.');
    });
    expect(getInput().props.value).toBe('1.');
    act(() => {
      getInput().props.onChangeText('1.2');
    });
    act(() => {
      getInput().props.onChangeText('1.25');
    });
    expect(getInput().props.value).toBe('1.25');
    expect(latestQty).toBe(1.25);

    // 6. Clearing while focused and then blurring safely restores fallback (1)
    act(() => {
      getInput().props.onChangeText('');
    });
    expect(getInput().props.value).toBe('');
    act(() => {
      getInput().props.onBlur({});
    });
    expect(getInput().props.value).toBe('1');
    expect(latestQty).toBe(1);
    expect(latestInvalid).toBe(false);
  });

  it('clamps above max stock limit and calls onExceedMax', () => {
    const onExceedMax = jest.fn();
    let latestQty = 1;

    function StockHarness() {
      const [qty, setQty] = useState(1);
      return (
        <NumericDraftInput
          value={qty}
          min={0.001}
          max={10}
          fallbackValue={1}
          onExceedMax={onExceedMax}
          onValueChange={(next) => {
            latestQty = next;
            setQty(next);
          }}
        />
      );
    }

    let renderer: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(<StockHarness />);
    });

    const input = renderer!.root.findByType(TextInput);
    act(() => {
      input.props.onFocus({});
      input.props.onChangeText('25');
    });

    expect(onExceedMax).toHaveBeenCalledWith(10);
    expect(latestQty).toBe(10);
    expect(renderer!.root.findByType(TextInput).props.value).toBe('10');
  });

  it('keeps cart line alive in usePosStore while editing temporary empty quantity', () => {
    usePosStore.getState().resetCart(true);
    const product: Product = {
      id: 'prod-rice',
      business_id: 'biz-1',
      name: 'Basmati Rice',
      sku: null,
      barcode: null,
      image_url: null,
      category_id: null,
      category_name: 'Groceries',
      unit: 'kg',
      purchase_price: 80,
      selling_price: 100,
      gst_rate: 5,
      opening_stock: 50,
      current_stock: 50,
      min_stock_level: 5,
      damaged_stock: 0,
      expiry_date: null,
      description: null,
      is_active: true,
      sync_status: 'synced',
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
    };

    usePosStore.getState().addProduct(product);
    expect(usePosStore.getState().items[0].quantity).toBe(1);

    // Clearing text passes 0 to setLineQuantity without removing item from cart
    usePosStore.getState().setLineQuantity('prod-rice', 0);
    expect(usePosStore.getState().items).toHaveLength(1);
    expect(usePosStore.getState().items[0].quantity).toBe(0);

    usePosStore.getState().setLineQuantity('prod-rice', 1.25);
    expect(usePosStore.getState().items[0].quantity).toBe(1.25);

    // Explicit decrement/delete via updateQuantity(id, 0) still removes the item
    usePosStore.getState().updateQuantity('prod-rice', 0);
    expect(usePosStore.getState().items).toHaveLength(0);
  });
});
