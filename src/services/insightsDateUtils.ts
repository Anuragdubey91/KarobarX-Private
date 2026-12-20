import { endOfDayIso, formatShortDate, startOfDayIso } from '@/utils/date';

export type InsightDatePreset =
  | 'today'
  | 'yesterday'
  | 'this_week'
  | 'this_month'
  | 'last_month'
  | 'custom';

export interface CustomDateRange {
  startDate?: string;
  endDate?: string;
}

export interface ResolvedDateRange {
  preset: InsightDatePreset;
  startIso: string;
  endIso: string;
  label: string;
  startYmd: string;
  endYmd: string;
}

const YMD_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function toYmd(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parseYmdLocal(ymd: string): Date {
  if (!YMD_REGEX.test(ymd)) {
    throw new Error('Use YYYY-MM-DD date format for custom date range.');
  }
  const [y, m, d] = ymd.split('-').map(Number);
  const parsed = new Date(y, m - 1, d, 0, 0, 0, 0);
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getFullYear() !== y ||
    parsed.getMonth() !== m - 1 ||
    parsed.getDate() !== d
  ) {
    throw new Error(`Invalid calendar date: ${ymd}`);
  }
  return parsed;
}

/**
 * Resolves business-timezone local boundaries for all supported Business Insights date filters.
 */
export function resolveInsightDateRange(
  preset: InsightDatePreset,
  custom?: CustomDateRange,
  now: Date = new Date(),
): ResolvedDateRange {
  switch (preset) {
    case 'today': {
      const startIso = startOfDayIso(now);
      const endIso = endOfDayIso(now);
      return {
        preset,
        startIso,
        endIso,
        label: `Today (${formatShortDate(startIso)})`,
        startYmd: toYmd(now),
        endYmd: toYmd(now),
      };
    }
    case 'yesterday': {
      const y = new Date(now);
      y.setDate(y.getDate() - 1);
      const startIso = startOfDayIso(y);
      const endIso = endOfDayIso(y);
      return {
        preset,
        startIso,
        endIso,
        label: `Yesterday (${formatShortDate(startIso)})`,
        startYmd: toYmd(y),
        endYmd: toYmd(y),
      };
    }
    case 'this_week': {
      // Monday-start business week through today
      const monday = new Date(now);
      const day = monday.getDay();
      const diffToMonday = day === 0 ? 6 : day - 1;
      monday.setDate(monday.getDate() - diffToMonday);
      const startIso = startOfDayIso(monday);
      const endIso = endOfDayIso(now);
      return {
        preset,
        startIso,
        endIso,
        label: `This Week (${formatShortDate(startIso)} - ${formatShortDate(endIso)})`,
        startYmd: toYmd(monday),
        endYmd: toYmd(now),
      };
    }
    case 'this_month': {
      const first = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
      const startIso = startOfDayIso(first);
      const endIso = endOfDayIso(now);
      return {
        preset,
        startIso,
        endIso,
        label: `This Month (${formatShortDate(startIso)} - ${formatShortDate(endIso)})`,
        startYmd: toYmd(first),
        endYmd: toYmd(now),
      };
    }
    case 'last_month': {
      const firstPrev = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
      const lastPrev = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
      const startIso = startOfDayIso(firstPrev);
      const endIso = endOfDayIso(lastPrev);
      return {
        preset,
        startIso,
        endIso,
        label: `Last Month (${formatShortDate(startIso)} - ${formatShortDate(endIso)})`,
        startYmd: toYmd(firstPrev),
        endYmd: toYmd(lastPrev),
      };
    }
    case 'custom': {
      const startStr = custom?.startDate?.trim() ?? toYmd(new Date(now.getFullYear(), now.getMonth(), 1));
      const endStr = custom?.endDate?.trim() ?? toYmd(now);
      const startDateObj = parseYmdLocal(startStr);
      const endDateObj = parseYmdLocal(endStr);
      if (startDateObj.getTime() > endDateObj.getTime()) {
        throw new Error('Custom start date cannot be after end date.');
      }
      const startIso = startOfDayIso(startDateObj);
      const endIso = endOfDayIso(endDateObj);
      return {
        preset,
        startIso,
        endIso,
        label: `${formatShortDate(startIso)} - ${formatShortDate(endIso)}`,
        startYmd: startStr,
        endYmd: endStr,
      };
    }
  }
}

export const INSIGHT_DATE_FILTER_OPTIONS: { key: InsightDatePreset; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'this_week', label: 'This Week' },
  { key: 'this_month', label: 'This Month' },
  { key: 'last_month', label: 'Last Month' },
  { key: 'custom', label: 'Custom' },
];
