const DECIMAL_UNITS = new Set([
  'kg',
  'gm',
  'g',
  'ltr',
  'l',
  'ml',
  'mtr',
  'm',
  'dozen',
  'quintal',
  'ton',
  'ft',
]);

/**
 * Checks whether a product unit commonly accepts fractional quantities (e.g. kg, ltr).
 */
export function unitAllowsDecimals(unit?: string | null): boolean {
  if (!unit) return true;
  return DECIMAL_UNITS.has(unit.trim().toLowerCase());
}

/**
 * Rounds quantities to at most 3 decimal places without IEEE-754 float drift
 * (e.g. 0.5 + 1.25 -> 1.75, 0.1 + 0.2 -> 0.3).
 */
export function roundQuantity(value: number, maxDecimals = 3): number {
  if (!Number.isFinite(value)) return 0;
  const factor = Math.pow(10, Math.max(0, Math.min(6, Math.trunc(maxDecimals))));
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function formatNumericValue(value: number, maxDecimals = 3): string {
  const rounded = roundQuantity(value, maxDecimals);
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

/**
 * Sanitizes text as the user types a decimal or integer quantity:
 * - Preserves empty string `""` so deleting the initial `1` never snaps back to `1`
 * - Preserves intermediate decimal states like `"0."`, `".5"`, `"1."`
 * - Normalizes commas to dots and limits fractional digits to `maxDecimals`
 */
export function sanitizeDecimalInputText(rawText: string, maxDecimals = 3): string {
  if (!rawText) return '';
  const cleaned = rawText.replace(/,/g, '.').replace(/[^0-9.]/g, '');
  if (!cleaned) return '';

  const firstDot = cleaned.indexOf('.');
  if (firstDot === -1) {
    return cleaned;
  }

  if (maxDecimals <= 0) {
    return cleaned.slice(0, firstDot);
  }

  const intPart = cleaned.slice(0, firstDot);
  const decPart = cleaned
    .slice(firstDot + 1)
    .replace(/\./g, '')
    .slice(0, maxDecimals);
  return `${intPart}.${decPart}`;
}

export interface ParsedDraftResult {
  valid: boolean;
  value: number | null;
}

/**
 * Parses an edited numeric string without coercing empty strings into 1 or 0.
 * Trailing decimal strings like "1." are rejected as incomplete if strict, or parsed cleanly when valid.
 */
export function parseNumericDraft(
  rawText: string,
  options: { min?: number; maxDecimals?: number; allowTrailingDot?: boolean } = {},
): ParsedDraftResult {
  const min = options.min ?? 0.001;
  const maxDecimals = options.maxDecimals ?? 3;
  const allowTrailingDot = options.allowTrailingDot ?? false;
  const trimmed = rawText.trim();

  if (!trimmed || trimmed === '.') {
    return { valid: false, value: null };
  }
  if (!allowTrailingDot && trimmed.endsWith('.')) {
    return { valid: false, value: null };
  }

  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    return { valid: false, value: null };
  }

  const rounded = roundQuantity(num, maxDecimals);
  if (rounded < min) {
    return { valid: false, value: null };
  }
  return { valid: true, value: rounded };
}

/**
 * Resolves final numeric value on blur/commit. Falls back safely only after editing ends.
 */
export function commitNumericDraft(
  rawText: string,
  options: {
    min?: number;
    max?: number;
    fallback?: number;
    maxDecimals?: number;
  } = {},
): { value: number; text: string; usedFallback: boolean } {
  const min = options.min ?? 0.001;
  const maxDecimals = options.maxDecimals ?? 3;
  const fallback = roundQuantity(options.fallback ?? Math.max(min, 1), maxDecimals);

  const parsed = parseNumericDraft(rawText, {
    min,
    maxDecimals,
    allowTrailingDot: true,
  });

  if (!parsed.valid || parsed.value === null) {
    return {
      value: fallback,
      text: formatNumericValue(fallback, maxDecimals),
      usedFallback: true,
    };
  }

  let next = parsed.value;
  if (typeof options.max === 'number' && Number.isFinite(options.max)) {
    next = Math.min(roundQuantity(options.max, maxDecimals), next);
  }
  next = roundQuantity(Math.max(min, next), maxDecimals);

  return {
    value: next,
    text: formatNumericValue(next, maxDecimals),
    usedFallback: false,
  };
}
