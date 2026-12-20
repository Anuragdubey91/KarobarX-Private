import { ChevronLeft, ChevronRight, Cloud, CloudOff } from 'lucide-react-native';
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Badge } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Radii, Spacing } from '@/constants/theme';
import { useAppTheme } from '@/hooks/useAppTheme';

export function AdminCloudStatusBar({
  source,
  warning,
  error,
}: {
  source: 'supabase' | 'sqlite_cache';
  warning?: string | null;
  error?: string | null;
}) {
  const { colors } = useAppTheme();

  if (!error && !warning && source !== 'supabase') {
    return null;
  }

  return (
    <View style={{ gap: 6 }}>
      <View style={styles.statusRow}>
        {source === 'supabase' ? (
          <View style={styles.sourcePill}>
            <Cloud size={13} color={colors.success} />
            <Badge label="SUPABASE CLOUD LIVE" tone="success" />
          </View>
        ) : (
          <View style={styles.sourcePill}>
            <CloudOff size={13} color={colors.warning} />
            <Badge label="OFFLINE CACHE (SQLITE)" tone="warning" />
          </View>
        )}
      </View>

      {warning ? (
        <View style={[styles.banner, { backgroundColor: colors.warningSoft, borderColor: colors.warning }]}>
          <Text style={{ fontSize: 12, color: colors.textPrimary }}>{warning}</Text>
        </View>
      ) : null}

      {error ? (
        <View style={[styles.banner, { backgroundColor: colors.dangerSoft, borderColor: colors.danger }]}>
          <Text style={{ fontSize: 12, color: colors.danger }}>{error}</Text>
        </View>
      ) : null}
    </View>
  );
}

export function AdminPaginationBar({
  page,
  pageSize,
  totalCount,
  hasMore,
  loading,
  onPageChange,
}: {
  page: number;
  pageSize: number;
  totalCount: number;
  hasMore: boolean;
  loading?: boolean;
  onPageChange: (nextPage: number) => void;
}) {
  const { colors } = useAppTheme();
  if (totalCount === 0 && page === 0) return null;

  const start = totalCount === 0 ? 0 : page * pageSize + 1;
  const end = Math.min(totalCount, (page + 1) * pageSize);

  return (
    <View style={[styles.pageBar, { borderColor: colors.border, backgroundColor: colors.surface }]}>
      <Text style={{ fontSize: 12, color: colors.textSecondary }}>
        Showing {start}–{end} of {totalCount}
      </Text>
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Button
          title="Prev"
          size="sm"
          variant="outline"
          icon={<ChevronLeft size={14} color={colors.textPrimary} />}
          disabled={page <= 0 || loading}
          onPress={() => onPageChange(Math.max(0, page - 1))}
        />
        <Button
          title="Next"
          size="sm"
          variant="outline"
          icon={<ChevronRight size={14} color={colors.textPrimary} />}
          disabled={!hasMore || loading}
          onPress={() => onPageChange(page + 1)}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sourcePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  banner: {
    paddingHorizontal: Spacing.sm,
    paddingVertical: 8,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  pageBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.md,
    paddingVertical: 10,
    borderRadius: Radii.lg,
    borderWidth: 1,
    gap: 10,
    flexWrap: 'wrap',
  },
});
