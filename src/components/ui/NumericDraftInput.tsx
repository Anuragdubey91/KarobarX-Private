import React, { type ComponentRef, useEffect, useRef, useState } from 'react';
import { TextInput, type TextInputProps, type View } from 'react-native';
import { useKeyboardCoordinator } from '@/components/ui/KeyboardAwareScrollView';
import { useAppTheme } from '@/hooks/useAppTheme';
import {
  commitNumericDraft,
  formatNumericValue,
  parseNumericDraft,
  roundQuantity,
  sanitizeDecimalInputText,
} from '@/utils/quantity';

export interface NumericDraftInputProps
  extends Omit<TextInputProps, 'value' | 'onChangeText'> {
  value: number;
  min?: number;
  max?: number;
  fallbackValue?: number;
  maxDecimals?: number;
  emptyWhenZero?: boolean;
  onValueChange: (
    nextValue: number,
    meta: { isEmptyOrInvalid: boolean; rawText: string },
  ) => void;
  onExceedMax?: (maxValue: number) => void;
}

function formatPropNumeric(num: number, maxDecimals: number, emptyWhenZero: boolean): string {
  const rounded = roundQuantity(num, maxDecimals);
  if (emptyWhenZero && rounded === 0) return '';
  return formatNumericValue(rounded, maxDecimals);
}

/**
 * Shared inline numeric input that preserves temporary string state (including `""` and `"0."`)
 * while the user types, prevents snap-back to `1`, and validates cleanly on blur/commit.
 */
export function NumericDraftInput({
  value,
  min = 0.001,
  max,
  fallbackValue,
  maxDecimals = 3,
  emptyWhenZero = false,
  onValueChange,
  onExceedMax,
  onFocus,
  onBlur,
  style,
  placeholder,
  placeholderTextColor,
  keyboardType,
  ...rest
}: NumericDraftInputProps) {
  const { colors } = useAppTheme();
  const coordinator = useKeyboardCoordinator();
  const inputRef = useRef<ComponentRef<typeof TextInput> | null>(null);
  const isFocusedRef = useRef(false);

  const [draft, setDraft] = useState<string>(() =>
    formatPropNumeric(value, maxDecimals, emptyWhenZero),
  );

  useEffect(() => {
    if (isFocusedRef.current) return;
    setDraft(formatPropNumeric(value, maxDecimals, emptyWhenZero));
  }, [value, emptyWhenZero, maxDecimals]);

  const resolvedFallback =
    typeof fallbackValue === 'number'
      ? fallbackValue
      : value >= min
        ? value
        : Math.max(min, 1);

  const handleChangeText = (raw: string) => {
    const sanitized = sanitizeDecimalInputText(raw, maxDecimals);
    if (sanitized === '') {
      setDraft('');
      onValueChange(0, { isEmptyOrInvalid: !emptyWhenZero, rawText: '' });
      return;
    }

    const parsed = parseNumericDraft(sanitized, {
      min,
      maxDecimals,
      allowTrailingDot: true,
    });

    if (parsed.valid && parsed.value !== null) {
      let next = parsed.value;
      if (typeof max === 'number' && Number.isFinite(max) && next > max) {
        onExceedMax?.(max);
        next = roundQuantity(max, maxDecimals);
        const clampedText = formatNumericValue(next, maxDecimals);
        setDraft(clampedText);
        onValueChange(next, { isEmptyOrInvalid: false, rawText: clampedText });
        return;
      }
      setDraft(sanitized);
      onValueChange(next, { isEmptyOrInvalid: false, rawText: sanitized });
      return;
    }

    setDraft(sanitized);
    onValueChange(0, {
      isEmptyOrInvalid: true,
      rawText: sanitized,
    });
  };

  return (
    <TextInput
      ref={inputRef}
      value={draft}
      onChangeText={handleChangeText}
      keyboardType={keyboardType ?? (maxDecimals > 0 ? 'decimal-pad' : 'number-pad')}
      placeholder={placeholder ?? (emptyWhenZero ? '0' : '1')}
      placeholderTextColor={placeholderTextColor ?? colors.textMuted}
      selectTextOnFocus
      onFocus={(e) => {
        isFocusedRef.current = true;
        coordinator?.notifyInputFocus(
          inputRef as unknown as React.RefObject<ComponentRef<typeof View> | null>,
          false,
        );
        onFocus?.(e);
      }}
      onBlur={(e) => {
        isFocusedRef.current = false;
        const committed = commitNumericDraft(draft, {
          min,
          max,
          fallback: resolvedFallback,
          maxDecimals,
        });
        const nextText = emptyWhenZero && committed.value === 0 ? '' : committed.text;
        setDraft(nextText);
        onValueChange(committed.value, { isEmptyOrInvalid: false, rawText: nextText });
        coordinator?.notifyInputBlur(
          inputRef as unknown as React.RefObject<ComponentRef<typeof View> | null>,
        );
        onBlur?.(e);
      }}
      style={style}
      {...rest}
    />
  );
}
