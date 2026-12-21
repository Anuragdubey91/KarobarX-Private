import { useQuery } from '@tanstack/react-query';
import { router } from 'expo-router';
import { Package, Plus } from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import { FlatList, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Badge, Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { SubscriptionStatusBanner, useShopEntitlementGuard } from '@/components/ui/PaidModuleGate';
import { Screen } from '@/components/ui/Screen';
import { SearchBar } from '@/components/ui/SearchBar';
import { ListSkeleton } from '@/components/ui/Skeleton';
import { VoiceModal } from '@/components/ui/VoiceModal';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { getInventoryValuation, listProducts } from '@/database/repositories/productRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useDebounce } from '@/hooks/useDebounce';
import { useTranslation } from '@/localization/i18n';
import { useAuthStore } from '@/stores/authStore';

export default function InventoryScreen() {
  const { colors } = useAppTheme();
  const { t } = useTranslation();
  const { canUsePaidModules } = useShopEntitlementGuard();
  const business = useAuthStore((s) => s.business);
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const canEditInventory = hasPermission('inventory');
  const currency = business?.currency ?? 'INR';

  const [search, setSearch] = useState('');
  const debouncedSearch = useDebounce(search, 160);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [stockFilter, setStockFilter] = useState<'all' | 'low' | 'out' | 'expiring' | 'damaged'>('all');
  const [category, setCategory] = useState('All');

  const {
    data: products = [],
    isLoading,
    refetch,
    isRefetching,
  } = useQuery({
    queryKey: ['products', business?.id, debouncedSearch, category, stockFilter],
    queryFn: () =>
      listProducts(business!.id, {
        search: debouncedSearch,
        category,
        stockFilter,
      }),
    enabled: Boolean(business?.id),
  });

  const { data: valuation } = useQuery({
    queryKey: ['inventory-valuation', business?.id],
    queryFn: () => getInventoryValuation(business!.id),
    enabled: Boolean(business?.id),
  });

  const categories = useMemo(() => {
    const set = new Set<string>(['All']);
    products.forEach((p) => set.add(p.category_name));
    return Array.from(set);
  }, [products]);

  return (
    <Screen
      title={t('inventoryTitle')}
      rightAction={
        canEditInventory && canUsePaidModules ? (
          <Pressable
            onPress={() => router.push('/products/form')}
            style={[styles.addBtn, { backgroundColor: colors.primary }]}
          >
            <Plus size={16} color="#FFFFFF" />
            <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600' }}>Add</Text>
          </Pressable>
        ) : undefined
      }
      keyboardSafe={false}
    >
      <View style={{ paddingHorizontal: Spacing.md, paddingTop: Spacing.sm }}>
        <SubscriptionStatusBanner />
      </View>
      {/* Valuation Strip */}
      {valuation ? (
        <View style={[styles.valStrip, { backgroundColor: colors.surface, borderBottomColor: colors.border }]}>
          <View style={styles.valCol}>
            <Text style={[styles.valLabel, { color: colors.textMuted }]}>{t('stockValuation')}</Text>
            <Text style={[styles.valAmt, { color: colors.textPrimary }]}>
              {formatMoney(valuation.costValue, currency)}
            </Text>
          </View>
          <View style={[styles.valDiv, { backgroundColor: colors.border }]} />
          <View style={styles.valCol}>
            <Text style={[styles.valLabel, { color: colors.textMuted }]}>{t('retailValuation')}</Text>
            <Text style={[styles.valAmt, { color: colors.success }]}>
              {formatMoney(valuation.retailValue, currency)}
            </Text>
          </View>
          <View style={[styles.valDiv, { backgroundColor: colors.border }]} />
          <View style={styles.valCol}>
            <Text style={[styles.valLabel, { color: colors.textMuted }]}>Alerts</Text>
            <Text
              style={[
                styles.valAmt,
                {
                  color:
                    valuation.lowStockCount + valuation.outOfStockCount > 0
                      ? colors.danger
                      : colors.textPrimary,
                },
              ]}
            >
              {valuation.lowStockCount + valuation.outOfStockCount}
            </Text>
          </View>
        </View>
      ) : null}

      <View style={styles.controls}>
        <SearchBar
          value={search}
          onChangeText={setSearch}
          placeholder="Search product, SKU, barcode..."
          onVoicePress={() => setVoiceOpen(true)}
          onScanPress={() => router.push({ pathname: '/products/scanner', params: { mode: 'lookup' } })}
        />

        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginTop: 10 }}>
          <View style={styles.chipRow}>
            {(
              [
                { key: 'all', label: 'All Stock' },
                { key: 'low', label: t('lowStock') },
                { key: 'out', label: t('outOfStock') },
                { key: 'expiring', label: `Expiring (${valuation?.expiringCount ?? 0})` },
                { key: 'damaged', label: 'Damaged' },
              ] as const
            ).map((f) => {
              const active = stockFilter === f.key;
              return (
                <Pressable
                  key={f.key}
                  onPress={() => setStockFilter(f.key)}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: active ? colors.primarySoft : colors.surface,
                      borderColor: active ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: '600',
                      color: active ? colors.primary : colors.textSecondary,
                    }}
                  >
                    {f.label}
                  </Text>
                </Pressable>
              );
            })}

            {categories.slice(1).map((cat) => {
              const active = category === cat;
              return (
                <Pressable
                  key={cat}
                  onPress={() => setCategory(active ? 'All' : cat)}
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
                    }}
                  >
                    {cat}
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
          data={products}
          keyExtractor={(p) => p.id}
          refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => { void refetch(); }} />}
          contentContainerStyle={{ padding: Spacing.md, gap: 8, paddingBottom: 30 }}
          ListEmptyComponent={
            <EmptyState
              icon={<Package size={26} color={colors.textMuted} />}
              title="No products added yet"
              description="Add your shop items with SKU, barcode, purchase & selling price to start billing and tracking stock."
              actionLabel="Add First Product"
              onAction={() => router.push('/products/form')}
            />
          }
          renderItem={({ item }) => {
            const isOut = item.current_stock <= 0;
            const isLow = !isOut && item.current_stock <= item.min_stock_level;
            return (
              <Card
                onPress={() => router.push(`/products/${item.id}`)}
                style={{ padding: 13 }}
              >
                <View style={styles.row}>
                  <View style={{ flex: 1 }}>
                    <Text numberOfLines={1} style={[styles.name, { color: colors.textPrimary }]}>
                      {item.name}
                    </Text>
                    <Text style={[styles.sub, { color: colors.textMuted }]}>
                      {item.category_name}
                      {item.sku ? ` • ${item.sku}` : ''}
                      {item.barcode ? ` • #${item.barcode}` : ''}
                      {item.expiry_date ? ` • Exp: ${item.expiry_date}` : ''}
                      {item.damaged_stock > 0 ? ` • Dmg: ${item.damaged_stock}` : ''}
                    </Text>
                    <Text style={[styles.prices, { color: colors.textSecondary }]}>
                      Buy {formatMoney(item.purchase_price, currency)} • Sell{' '}
                      {formatMoney(item.selling_price, currency)}
                    </Text>
                  </View>

                  <View style={{ alignItems: 'flex-end', gap: 5 }}>
                    <Text style={[styles.stockNum, { color: colors.textPrimary }]}>
                      {item.current_stock} {item.unit}
                    </Text>
                    <Badge
                      label={isOut ? 'Out of Stock' : isLow ? 'Low Stock' : 'In Stock'}
                      tone={isOut ? 'danger' : isLow ? 'warning' : 'success'}
                    />
                  </View>
                </View>
              </Card>
            );
          }}
        />
      )}

      <VoiceModal
        visible={voiceOpen}
        mode="search"
        title="Voice Product Search"
        onClose={() => setVoiceOpen(false)}
        onConfirm={({ searchText }) => {
          if (searchText) setSearch(searchText);
        }}
      />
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
  valStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    paddingHorizontal: Spacing.md,
    borderBottomWidth: 1,
  },
  valCol: {
    flex: 1,
    alignItems: 'center',
  },
  valDiv: {
    width: 1,
    height: 28,
  },
  valLabel: {
    fontSize: 11,
    fontWeight: '600',
  },
  valAmt: {
    fontSize: 14,
    fontWeight: '700',
    marginTop: 2,
  },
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
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: Radii.pill,
    borderWidth: 1,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  name: {
    ...Typography.bodyMedium,
    fontWeight: '600',
  },
  sub: {
    fontSize: 12,
    marginTop: 2,
  },
  prices: {
    fontSize: 12,
    marginTop: 4,
    fontWeight: '500',
  },
  stockNum: {
    fontSize: 14,
    fontWeight: '700',
  },
});
