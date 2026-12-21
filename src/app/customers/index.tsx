import { useQuery } from '@tanstack/react-query';
import { router } from 'expo-router';
import { Plus, Users } from 'lucide-react-native';
import React, { useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { Screen } from '@/components/ui/Screen';
import { SearchBar } from '@/components/ui/SearchBar';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { ListSkeleton } from '@/components/ui/Skeleton';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { listCustomers } from '@/database/repositories/customerRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useDebounce } from '@/hooks/useDebounce';
import { useAuthStore } from '@/stores/authStore';

export default function CustomersListScreen() {
  const { colors } = useAppTheme();
  const business = useAuthStore((s) => s.business);
  const currency = business?.currency ?? 'INR';
  const [search, setSearch] = useState('');
  const debounced = useDebounce(search, 160);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'khata',
    title: 'Customers',
  });

  const {
    data: customers = [],
    isLoading,
    refetch,
    isRefetching,
  } = useQuery({
    queryKey: ['customers', business?.id, debounced],
    queryFn: () => listCustomers(business!.id, debounced),
    enabled: Boolean(business?.id && !routeGuard.blocked),
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  return (
    <Screen
      title="Customers"
      showBack
      rightAction={
        <Pressable
          onPress={() => router.push('/customers/form')}
          style={[styles.addBtn, { backgroundColor: colors.primary }]}
        >
          <Plus size={16} color="#FFFFFF" />
          <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600' }}>Add</Text>
        </Pressable>
      }
      keyboardSafe={false}
    >
      <View style={{ padding: Spacing.md, paddingBottom: 6 }}>
        <SearchBar value={search} onChangeText={setSearch} placeholder="Search name or phone..." />
      </View>

      {isLoading ? (
        <ListSkeleton />
      ) : (
        <FlatList
          data={customers}
          keyExtractor={(c) => c.id}
          refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => { void refetch(); }} />}
          contentContainerStyle={{ padding: Spacing.md, gap: 8, paddingBottom: 32 }}
          ListEmptyComponent={
            <EmptyState
              icon={<Users size={26} color={colors.textMuted} />}
              title="No customers added"
              description="Save customer contacts to track bills, purchase history, and udhaar balances."
              actionLabel="Add Customer"
              onAction={() => router.push('/customers/form')}
            />
          }
          renderItem={({ item }) => (
            <Card onPress={() => router.push(`/customers/${item.id}`)} style={{ padding: 13 }}>
              <View style={styles.rowBetween}>
                <View style={{ flex: 1 }}>
                  <Text style={[Typography.bodyMedium, { fontWeight: '600', color: colors.textPrimary }]}>
                    {item.name}
                  </Text>
                  <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 2 }}>
                    {item.phone || 'No phone'}{item.address ? ` • ${item.address}` : ''}
                  </Text>
                </View>
                <View style={{ alignItems: 'flex-end' }}>
                  <Text
                    style={{
                      fontSize: 15,
                      fontWeight: '700',
                      color: item.current_balance > 0 ? colors.success : colors.textMuted,
                    }}
                  >
                    {formatMoney(Math.abs(item.current_balance), currency)}
                  </Text>
                  <Text style={{ fontSize: 11, color: colors.textMuted }}>
                    {item.current_balance > 0 ? 'To receive' : item.current_balance < 0 ? 'Advance' : 'Settled'}
                  </Text>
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
