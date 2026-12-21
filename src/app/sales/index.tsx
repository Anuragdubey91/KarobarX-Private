import { useQuery } from '@tanstack/react-query';
import { router } from 'expo-router';
import { ReceiptText } from 'lucide-react-native';
import React, { useState } from 'react';
import { FlatList, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Badge, Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { Screen } from '@/components/ui/Screen';
import { SearchBar } from '@/components/ui/SearchBar';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { ListSkeleton } from '@/components/ui/Skeleton';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { listSales } from '@/database/repositories/salesRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useDebounce } from '@/hooks/useDebounce';
import { useAuthStore } from '@/stores/authStore';
import { formatDateTime } from '@/utils/date';

const STATUS_TABS = ['all', 'completed', 'returned', 'cancelled'] as const;

export default function SalesHistoryScreen() {
  const { colors } = useAppTheme();
  const business = useAuthStore((s) => s.business);
  const currency = business?.currency ?? 'INR';

  const [status, setStatus] = useState<(typeof STATUS_TABS)[number]>('all');
  const [search, setSearch] = useState('');
  const debounced = useDebounce(search, 160);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'pos',
    title: 'Sales & Invoices',
  });

  const {
    data: sales = [],
    isLoading,
    refetch,
    isRefetching,
  } = useQuery({
    queryKey: ['sales', business?.id, status, debounced],
    queryFn: () => listSales(business!.id, { status, search: debounced }),
    enabled: Boolean(business?.id && !routeGuard.blocked),
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  return (
    <Screen title="Sales & Invoices" showBack keyboardSafe={false}>
      <View style={styles.controls}>
        <SearchBar
          value={search}
          onChangeText={setSearch}
          placeholder="Search invoice # or customer..."
        />
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginTop: 10 }}>
          <View style={styles.chipRow}>
            {STATUS_TABS.map((s) => {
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
          data={sales}
          keyExtractor={(s) => s.id}
          refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => { void refetch(); }} />}
          contentContainerStyle={{ padding: Spacing.md, gap: 8, paddingBottom: 32 }}
          ListEmptyComponent={
            <EmptyState
              icon={<ReceiptText size={26} color={colors.textMuted} />}
              title="No bills found"
              description="Sales invoices created from POS will appear here."
              actionLabel="Open POS Billing"
              onAction={() => router.push('/(tabs)/pos')}
            />
          }
          renderItem={({ item }) => (
            <Card onPress={() => router.push(`/sales/${item.id}`)} style={{ padding: 13 }}>
              <View style={styles.rowBetween}>
                <View style={{ flex: 1 }}>
                  <Text style={[Typography.bodyMedium, { fontWeight: '700', color: colors.textPrimary }]}>
                    {item.invoice_number}
                    {item.customer_name ? ` • ${item.customer_name}` : ' • Walk-in'}
                  </Text>
                  <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 2 }}>
                    {formatDateTime(item.sale_date)}
                  </Text>
                </View>
                <View style={{ alignItems: 'flex-end', gap: 4 }}>
                  <Text style={{ fontSize: 15, fontWeight: '700', color: colors.textPrimary }}>
                    {formatMoney(item.total_amount, currency)}
                  </Text>
                  <Badge
                    label={
                      item.status !== 'completed'
                        ? item.status.toUpperCase()
                        : item.payment_status.toUpperCase()
                    }
                    tone={
                      item.status !== 'completed'
                        ? 'neutral'
                        : item.payment_status === 'paid'
                          ? 'success'
                          : item.payment_status === 'partial'
                            ? 'warning'
                            : 'danger'
                    }
                  />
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
  controls: {
    paddingHorizontal: Spacing.md,
    paddingTop: Spacing.sm,
    paddingBottom: 6,
  },
  chipRow: {
    flexDirection: 'row',
    gap: 8,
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
    gap: 10,
  },
});
