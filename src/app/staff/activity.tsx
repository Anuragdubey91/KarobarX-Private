import { useQuery } from '@tanstack/react-query';
import { Activity } from 'lucide-react-native';
import React from 'react';
import { FlatList, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { Badge, Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { PaidModuleGate, useShopEntitlementGuard } from '@/components/ui/PaidModuleGate';
import { Screen } from '@/components/ui/Screen';
import { ShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { ListSkeleton } from '@/components/ui/Skeleton';
import { Spacing, Typography } from '@/constants/theme';
import {
  getStaffSalesSummary,
  listStaffActivityLogs,
} from '@/database/repositories/staffRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useAuthStore } from '@/stores/authStore';
import { formatDateTime } from '@/utils/date';

export default function StaffActivityScreen() {
  const { colors } = useAppTheme();
  const { isLocked, isSuspended, canUsePaidModules } = useShopEntitlementGuard();
  const business = useAuthStore((s) => s.business);
  const currency = business?.currency ?? 'INR';

  const {
    data: logs = [],
    isLoading,
    refetch,
    isRefetching,
  } = useQuery({
    queryKey: ['staff-activity', business?.id],
    queryFn: () => listStaffActivityLogs(business!.id),
    enabled: Boolean(business?.id),
  });

  const { data: salesSummary = [] } = useQuery({
    queryKey: ['staff-sales-summary', business?.id],
    queryFn: () => getStaffSalesSummary(business!.id),
    enabled: Boolean(business?.id),
  });

  if (isLocked || isSuspended || !canUsePaidModules) {
    return (
      <ShopRouteGuard requiredPermission="owner_only" title="Staff Activity">
        <PaidModuleGate moduleTitle="Staff Activity">{null}</PaidModuleGate>
      </ShopRouteGuard>
    );
  }

  return (
    <ShopRouteGuard requiredPermission="owner_only" title="Staff Activity">
      <Screen title="Staff Activity & Sales" showBack keyboardSafe={false}>
      {isLoading ? (
        <ListSkeleton />
      ) : (
        <FlatList
          data={logs}
          keyExtractor={(item) => item.id}
          refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => { void refetch(); }} />}
          contentContainerStyle={{ padding: Spacing.md, gap: 8, paddingBottom: 32 }}
          ListHeaderComponent={
            salesSummary.length > 0 ? (
              <Card style={{ marginBottom: 8 }}>
                <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
                  Staff-Wise Billing Summary
                </Text>
                {salesSummary.map((row, idx) => (
                  <View
                    key={row.staffName}
                    style={[
                      styles.sumRow,
                      idx < salesSummary.length - 1
                        ? { borderBottomWidth: 1, borderBottomColor: colors.border }
                        : undefined,
                    ]}
                  >
                    <View>
                      <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary }}>
                        {row.staffName}
                      </Text>
                      <Text style={{ fontSize: 11, color: colors.textMuted }}>
                        {row.billCount} bills • {row.cancelledCount} cancelled
                      </Text>
                    </View>
                    <Text style={{ fontSize: 14, fontWeight: '700', color: colors.success }}>
                      {formatMoney(row.totalSales, currency)}
                    </Text>
                  </View>
                ))}
              </Card>
            ) : undefined
          }
          ListEmptyComponent={
            <EmptyState
              icon={<Activity size={26} color={colors.textMuted} />}
              title="No activity recorded yet"
              description="Staff logins, bill creations, edits, and cancellations appear here."
            />
          }
          renderItem={({ item }) => (
            <Card style={{ padding: 12 }}>
              <View style={styles.rowBetween}>
                <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary }}>
                  {item.staff_name}
                </Text>
                <Badge label={item.action.replace(/_/g, ' ').toUpperCase()} tone="neutral" />
              </View>
              <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 4 }}>
                {item.description}
              </Text>
              <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 2 }}>
                {formatDateTime(item.created_at)}
              </Text>
            </Card>
          )}
        />
      )}
      </Screen>
    </ShopRouteGuard>
  );
}

const styles = StyleSheet.create({
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sumRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 8,
  },
});
