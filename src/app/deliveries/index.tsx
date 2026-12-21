import { useQuery } from '@tanstack/react-query';
import { router } from 'expo-router';
import { Plus, Truck } from 'lucide-react-native';
import React, { useState } from 'react';
import { FlatList, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Badge, Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { ListSkeleton } from '@/components/ui/Skeleton';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { listDeliveryOrders } from '@/database/repositories/deliveryRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useAuthStore } from '@/stores/authStore';
import type { DeliveryOrderStatus } from '@/types/database';
import { formatShortDate } from '@/utils/date';

const ORDER_FILTERS: (DeliveryOrderStatus | 'all')[] = [
  'all',
  'pending',
  'confirmed',
  'processing',
  'ready',
  'dispatched',
  'delivered',
  'cancelled',
];

function toneForDelivery(status: DeliveryOrderStatus) {
  if (status === 'delivered') return 'success' as const;
  if (status === 'dispatched' || status === 'ready' || status === 'confirmed') return 'primary' as const;
  if (status === 'processing' || status === 'pending') return 'warning' as const;
  return 'danger' as const;
}

export default function DeliveryOrdersListScreen() {
  const { colors } = useAppTheme();
  const business = useAuthStore((s) => s.business);
  const currency = business?.currency ?? 'INR';
  const [status, setStatus] = useState<DeliveryOrderStatus | 'all'>('all');
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'deliveries',
    title: 'Home Deliveries',
  });

  const {
    data: orders = [],
    isLoading,
    refetch,
    isRefetching,
  } = useQuery({
    queryKey: ['delivery-orders', business?.id, status],
    queryFn: () => listDeliveryOrders(business!.id, status),
    enabled: Boolean(business?.id && !routeGuard.blocked),
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  return (
    <Screen
      title="Home Deliveries"
      subtitle="Orders, dispatch & billing"
      showBack
      keyboardSafe={false}
      rightAction={
        <Pressable
          onPress={() => router.push('/deliveries/create')}
          style={[styles.addBtn, { backgroundColor: colors.primary }]}
        >
          <Plus size={15} color="#FFFFFF" />
          <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600' }}>New Order</Text>
        </Pressable>
      }
    >
      <View style={{ paddingHorizontal: Spacing.md, paddingTop: Spacing.sm }}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View style={styles.chipRow}>
            {ORDER_FILTERS.map((s) => {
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
          data={orders}
          keyExtractor={(o) => o.id}
          refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => { void refetch(); }} />}
          contentContainerStyle={{ padding: Spacing.md, gap: 8, paddingBottom: 32 }}
          ListEmptyComponent={
            <EmptyState
              icon={<Truck size={26} color={colors.textMuted} />}
              title="No delivery orders"
              description="Track home delivery addresses, delivery fees, dispatch stages, and convert orders into invoices."
              actionLabel="Create Delivery Order"
              onAction={() => router.push('/deliveries/create')}
            />
          }
          renderItem={({ item }) => (
            <Card onPress={() => router.push(`/deliveries/${item.id}`)} style={{ padding: 13 }}>
              <View style={styles.rowBetween}>
                <View style={{ flex: 1, paddingRight: 8 }}>
                  <Text style={[Typography.h3, { color: colors.textPrimary }]}>
                    {item.order_number} • {item.customer_name}
                  </Text>
                  <Text numberOfLines={1} style={{ fontSize: 12, color: colors.textMuted, marginTop: 2 }}>
                    {item.customer_phone} • {item.delivery_address}
                  </Text>
                  <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 2 }}>
                    {formatShortDate(item.order_date)}
                    {item.converted_sale_id ? ' • Billed' : ''}
                  </Text>
                </View>
                <View style={{ alignItems: 'flex-end', gap: 4 }}>
                  <Text style={{ fontSize: 15, fontWeight: '700', color: colors.textPrimary }}>
                    {formatMoney(item.total_amount, currency)}
                  </Text>
                  <Badge label={item.status.toUpperCase()} tone={toneForDelivery(item.status)} />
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
  chipRow: { flexDirection: 'row', gap: 8, paddingBottom: 6 },
  chip: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: Radii.pill, borderWidth: 1 },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
});
