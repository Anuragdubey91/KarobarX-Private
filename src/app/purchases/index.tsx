import { useQuery } from '@tanstack/react-query';
import { router } from 'expo-router';
import { Plus, ShoppingBag } from 'lucide-react-native';
import React, { useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { Badge, Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { Screen } from '@/components/ui/Screen';
import { SearchBar } from '@/components/ui/SearchBar';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { ListSkeleton } from '@/components/ui/Skeleton';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { listPurchases } from '@/database/repositories/purchaseRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useDebounce } from '@/hooks/useDebounce';
import { useAuthStore } from '@/stores/authStore';
import { formatShortDate } from '@/utils/date';

export default function PurchasesListScreen() {
  const { colors } = useAppTheme();
  const business = useAuthStore((s) => s.business);
  const currency = business?.currency ?? 'INR';
  const [search, setSearch] = useState('');
  const debounced = useDebounce(search, 160);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'purchases',
    title: 'Purchases',
  });

  const {
    data: purchases = [],
    isLoading,
    refetch,
    isRefetching,
  } = useQuery({
    queryKey: ['purchases', business?.id, debounced],
    queryFn: () => listPurchases(business!.id, debounced),
    enabled: Boolean(business?.id && !routeGuard.blocked),
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  return (
    <Screen
      title="Purchases"
      showBack
      rightAction={
        <Pressable
          onPress={() => router.push('/purchases/create')}
          style={[styles.addBtn, { backgroundColor: colors.primary }]}
        >
          <Plus size={16} color="#FFFFFF" />
          <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600' }}>New</Text>
        </Pressable>
      }
      keyboardSafe={false}
    >
      <View style={{ padding: Spacing.md, paddingBottom: 6 }}>
        <SearchBar
          value={search}
          onChangeText={setSearch}
          placeholder="Search invoice # or supplier..."
        />
      </View>

      {isLoading ? (
        <ListSkeleton />
      ) : (
        <FlatList
          data={purchases}
          keyExtractor={(p) => p.id}
          refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => { void refetch(); }} />}
          contentContainerStyle={{ padding: Spacing.md, gap: 8, paddingBottom: 32 }}
          ListEmptyComponent={
            <EmptyState
              icon={<ShoppingBag size={26} color={colors.textMuted} />}
              title="No purchases recorded"
              description="Record supplier stock purchases to update product inventory and supplier payables automatically."
              actionLabel="Record Purchase"
              onAction={() => router.push('/purchases/create')}
            />
          }
          renderItem={({ item }) => (
            <Card onPress={() => router.push(`/purchases/${item.id}`)} style={{ padding: 13 }}>
              <View style={styles.rowBetween}>
                <View style={{ flex: 1 }}>
                  <Text style={[Typography.bodyMedium, { fontWeight: '700', color: colors.textPrimary }]}>
                    {item.invoice_number}
                    {item.supplier_name ? ` • ${item.supplier_name}` : ''}
                  </Text>
                  <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 2 }}>
                    {formatShortDate(item.purchase_date)}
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
  addBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: Radii.md,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
});
