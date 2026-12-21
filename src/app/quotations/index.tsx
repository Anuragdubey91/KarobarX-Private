import { useQuery } from '@tanstack/react-query';
import { router } from 'expo-router';
import { FileSpreadsheet, Plus } from 'lucide-react-native';
import React, { useState } from 'react';
import { FlatList, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Badge, Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { ListSkeleton } from '@/components/ui/Skeleton';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { listQuotations } from '@/database/repositories/quotationRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useAuthStore } from '@/stores/authStore';
import type { QuotationStatus } from '@/types/database';
import { formatShortDate } from '@/utils/date';

const STATUS_FILTERS: (QuotationStatus | 'all')[] = [
  'all',
  'draft',
  'sent',
  'approved',
  'converted',
  'rejected',
];

function toneForStatus(status: QuotationStatus) {
  if (status === 'approved' || status === 'converted') return 'success' as const;
  if (status === 'sent') return 'primary' as const;
  if (status === 'rejected' || status === 'expired') return 'danger' as const;
  return 'neutral' as const;
}

export default function QuotationsListScreen() {
  const { colors } = useAppTheme();
  const business = useAuthStore((s) => s.business);
  const currency = business?.currency ?? 'INR';
  const [status, setStatus] = useState<QuotationStatus | 'all'>('all');
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'quotations',
    title: 'Quotations',
  });

  const {
    data: quotations = [],
    isLoading,
    refetch,
    isRefetching,
  } = useQuery({
    queryKey: ['quotations', business?.id, status],
    queryFn: () => listQuotations(business!.id, status),
    enabled: Boolean(business?.id && !routeGuard.blocked),
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  return (
    <Screen
      title="Quotations"
      subtitle="Estimates & proforma proposals"
      showBack
      keyboardSafe={false}
      rightAction={
        <Pressable
          onPress={() => router.push('/quotations/create')}
          style={[styles.addBtn, { backgroundColor: colors.primary }]}
        >
          <Plus size={15} color="#FFFFFF" />
          <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600' }}>New</Text>
        </Pressable>
      }
    >
      <View style={{ paddingHorizontal: Spacing.md, paddingTop: Spacing.sm }}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View style={styles.chipRow}>
            {STATUS_FILTERS.map((s) => {
              const active = status === s;
              return (
                <Pressable
                  key={s}
                  onPress={() => setStatus(s)}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: active ? colors.primary : colors.surface,
                      borderColor: active ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: '600',
                      color: active ? '#FFFFFF' : colors.textSecondary,
                      textTransform: 'capitalize',
                    }}
                  >
                    {s}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </ScrollView>
      </View>

      {isLoading ? (
        <ListSkeleton />
      ) : (
        <FlatList
          data={quotations}
          keyExtractor={(q) => q.id}
          refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => { void refetch(); }} />}
          contentContainerStyle={{ padding: Spacing.md, gap: 8, paddingBottom: 32 }}
          ListEmptyComponent={
            <EmptyState
              icon={<FileSpreadsheet size={26} color={colors.textMuted} />}
              title="No quotations yet"
              description="Create estimates without affecting inventory and convert approved quotes to GST/non-GST bills."
              actionLabel="Create Quotation"
              onAction={() => router.push('/quotations/create')}
            />
          }
          renderItem={({ item }) => (
            <Card onPress={() => router.push(`/quotations/${item.id}`)} style={{ padding: 13 }}>
              <View style={styles.rowBetween}>
                <View style={{ flex: 1 }}>
                  <Text style={[Typography.h3, { color: colors.textPrimary }]}>
                    {item.quotation_number}
                  </Text>
                  <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 2 }}>
                    {item.customer_name || 'Walk-in Customer'} • {formatShortDate(item.quotation_date)}
                    {item.valid_until ? ` • Valid ${item.valid_until}` : ''}
                  </Text>
                </View>
                <View style={{ alignItems: 'flex-end', gap: 4 }}>
                  <Text style={{ fontSize: 15, fontWeight: '700', color: colors.textPrimary }}>
                    {formatMoney(item.total_amount, currency)}
                  </Text>
                  <Badge label={item.status.toUpperCase()} tone={toneForStatus(item.status)} />
                </View>
              </View>
            </Card>
          )}
        />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  addBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: Radii.md,
  },
  chipRow: {
    flexDirection: 'row',
    gap: 8,
    paddingBottom: 6,
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: Radii.pill,
    borderWidth: 1,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
});
