import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  Bell,
  Box,
  IndianRupee,
  Mic,
  PackagePlus,
  PlusCircle,
  ReceiptText,
  ShoppingBag,
  Sparkles,
  TrendingUp,
  Wallet,
} from 'lucide-react-native';
import React, { useEffect, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SalesChart } from '@/components/charts/SalesChart';
import { Badge, Card } from '@/components/ui/Card';
import { SubscriptionStatusBanner } from '@/components/ui/PaidModuleGate';
import { Screen } from '@/components/ui/Screen';
import { Skeleton } from '@/components/ui/Skeleton';
import { SyncStatusPill } from '@/components/ui/SyncStatusPill';
import { VoiceModal } from '@/components/ui/VoiceModal';
import { Radii, Spacing, Typography } from '@/constants/theme';
import {
  getUnreadNotificationCount,
  scanBusinessAlerts,
} from '@/database/repositories/notificationsRepo';
import { getDashboardSummary } from '@/database/repositories/reportsRepo';
import { formatCompactMoney, formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useTranslation } from '@/localization/i18n';
import { refreshSyncCounters } from '@/services/syncEngine';
import {
  checkStaffPermission,
  getRequiredPermissionForRoute,
} from '@/services/staffPermissionGuard';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import type { StaffPermissions } from '@/types/database';
import { formatShortDate } from '@/utils/date';

export default function DashboardScreen() {
  const { colors } = useAppTheme();
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const activeStaff = useAuthStore((s) => s.activeStaff);
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const showToast = useToastStore((s) => s.show);
  const canViewProfit = hasPermission('reports');
  const currency = business?.currency ?? 'INR';
  const [voiceNavOpen, setVoiceNavOpen] = useState(false);

  const navigateWithPermission = (route: string, perm?: keyof StaffPermissions) => {
    if (perm && !hasPermission(perm)) {
      showToast('error', `Access restricted for ${activeStaff?.role ?? 'staff'} role`);
      return;
    }
    router.push(route as never);
  };

  const {
    data: summary,
    isLoading,
    refetch,
    isRefetching,
  } = useQuery({
    queryKey: ['dashboard', business?.id],
    queryFn: () => getDashboardSummary(business!.id),
    enabled: Boolean(business?.id),
  });

  const { data: unreadCount = 0 } = useQuery({
    queryKey: ['notifications-unread', business?.id],
    queryFn: () => getUnreadNotificationCount(business!.id),
    enabled: Boolean(business?.id),
  });

  useEffect(() => {
    if (!business?.id) return;
    let cancelled = false;
    scanBusinessAlerts(business.id)
      .then((created) => {
        if (!cancelled && created.length > 0) {
          queryClient.invalidateQueries({ queryKey: ['notifications-unread', business.id] });
          queryClient.invalidateQueries({ queryKey: ['notifications', business.id] });
          refreshSyncCounters(business.id).catch(() => undefined);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [business?.id, queryClient]);

  return (
    <Screen edges={['top', 'left', 'right']} keyboardSafe={false}>
      <View
        style={[
          styles.topBar,
          { backgroundColor: colors.surface, borderBottomColor: colors.border },
        ]}
      >
        <View style={{ flex: 1 }}>
          <Text numberOfLines={1} style={[styles.shopTitle, { color: colors.textPrimary }]}>
            {business?.name || 'KarobarX'}
          </Text>
          <Text style={[styles.shopSub, { color: colors.textMuted }]}>
            {business?.category} • FY {business?.financial_year}
          </Text>
        </View>
        <View style={styles.topRight}>
          <SyncStatusPill />
          <Pressable
            onPress={() => setVoiceNavOpen(true)}
            style={[styles.bellBtn, { borderColor: colors.border, backgroundColor: colors.surface }]}
          >
            <Mic size={17} color={colors.primary} />
          </Pressable>
          <Pressable
            onPress={() => router.push('/notifications')}
            style={[styles.bellBtn, { borderColor: colors.border, backgroundColor: colors.surface }]}
          >
            <Bell size={18} color={colors.textPrimary} />
            {unreadCount > 0 ? (
              <View style={[styles.badgeDot, { backgroundColor: colors.danger }]}>
                <Text style={styles.badgeDotText}>
                  {unreadCount > 9 ? '9+' : unreadCount}
                </Text>
              </View>
            ) : null}
          </Pressable>
        </View>
      </View>

      <ScrollView
        contentContainerStyle={styles.scroll}
        refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => { void refetch(); }} />}
      >
        <SubscriptionStatusBanner />
        {/* Quick Actions */}
        <View style={styles.quickRow}>
          <QuickAction
            label={t('newBill')}
            icon={<ReceiptText size={18} color={colors.primary} />}
            bg={colors.primarySoft}
            onPress={() => navigateWithPermission('/(tabs)/pos', 'pos')}
          />
          <QuickAction
            label={t('addProduct')}
            icon={<PackagePlus size={18} color={colors.success} />}
            bg={colors.successSoft}
            onPress={() => navigateWithPermission('/products/form', 'inventory')}
          />
          <QuickAction
            label={t('newPurchase')}
            icon={<ShoppingBag size={18} color={colors.info} />}
            bg={colors.infoSoft}
            onPress={() => navigateWithPermission('/purchases/create', 'purchases')}
          />
          <QuickAction
            label={t('addExpense')}
            icon={<PlusCircle size={18} color={colors.warning} />}
            bg={colors.warningSoft}
            onPress={() => navigateWithPermission('/expenses/form', 'reports')}
          />
        </View>

        {isLoading || !summary ? (
          <View style={{ gap: 12 }}>
            <Skeleton height={110} borderRadius={Radii.lg} />
            <Skeleton height={170} borderRadius={Radii.lg} />
            <Skeleton height={180} borderRadius={Radii.lg} />
          </View>
        ) : (
          <>
            {/* Hero Sales & Profit */}
            <View style={styles.heroRow}>
              <Card style={[styles.heroCard, { borderColor: colors.border }]}>
                <View style={styles.kpiHeader}>
                  <Text style={[styles.kpiLabel, { color: colors.textMuted }]}>
                    {t('todaySales')}
                  </Text>
                  <IndianRupee size={15} color={colors.primary} />
                </View>
                <Text style={[styles.heroValue, { color: colors.textPrimary }]}>
                  {formatMoney(summary.todaySales, currency)}
                </Text>
                <Text style={[styles.kpiFoot, { color: colors.textMuted }]}>
                  {summary.todayInvoices} bills • Month: {formatCompactMoney(summary.monthlySales, currency)}
                </Text>
              </Card>

              <Card style={[styles.heroCard, { borderColor: colors.border }]}>
                <View style={styles.kpiHeader}>
                  <Text style={[styles.kpiLabel, { color: colors.textMuted }]}>
                    {t('todayProfit')}
                  </Text>
                  <TrendingUp size={15} color={summary.todayProfit >= 0 ? colors.success : colors.danger} />
                </View>
                <Text
                  style={[
                    styles.heroValue,
                    { color: canViewProfit && summary.todayProfit >= 0 ? colors.success : canViewProfit ? colors.danger : colors.textMuted },
                  ]}
                >
                  {canViewProfit ? formatMoney(summary.todayProfit, currency) : 'Restricted'}
                </Text>
                <Text style={[styles.kpiFoot, { color: colors.textMuted }]}>
                  {canViewProfit
                    ? `Gross ${formatCompactMoney(summary.todayGrossProfit, currency)} • Net Month ${formatCompactMoney(summary.monthlyProfit, currency)}`
                    : 'Manager/Owner permission required'}
                </Text>
              </Card>
            </View>

            {/* Today's Payment Collections & Credit Flow */}
            <Card style={styles.sectionCard}>
              <View style={styles.sectionHead}>
                <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>
                  Today&apos;s Collections &amp; Credit
                </Text>
                <Text style={{ fontSize: 11, color: colors.textMuted }}>Cash flow</Text>
              </View>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                <View style={{ width: '48%' }}>
                  <Text style={{ fontSize: 11, color: colors.textMuted }}>Cash Collection</Text>
                  <Text style={{ fontSize: 14, fontWeight: '700', color: colors.success }}>
                    {formatMoney(summary.todayCashCollection, currency)}
                  </Text>
                </View>
                <View style={{ width: '48%' }}>
                  <Text style={{ fontSize: 11, color: colors.textMuted }}>UPI Collection</Text>
                  <Text style={{ fontSize: 14, fontWeight: '700', color: colors.primary }}>
                    {formatMoney(summary.todayUpiCollection, currency)}
                  </Text>
                </View>
                <View style={{ width: '48%' }}>
                  <Text style={{ fontSize: 11, color: colors.textMuted }}>Card / Bank</Text>
                  <Text style={{ fontSize: 14, fontWeight: '700', color: colors.textPrimary }}>
                    {formatMoney(summary.todayCardCollection + summary.todayBankCollection, currency)}
                  </Text>
                </View>
                <View style={{ width: '48%' }}>
                  <Text style={{ fontSize: 11, color: colors.textMuted }}>Credit Sales / Recd</Text>
                  <Text style={{ fontSize: 13, fontWeight: '700', color: colors.warning }}>
                    {formatCompactMoney(summary.todayCreditSales, currency)} / {formatCompactMoney(summary.todayCreditCollected, currency)}
                  </Text>
                </View>
              </View>
            </Card>

            {/* Operational Metrics Grid */}
            <View style={styles.grid}>
              <MetricTile
                label={t('customerReceivable')}
                value={formatMoney(summary.pendingCustomerPayments, currency)}
                icon={<ArrowDownLeft size={15} color={colors.success} />}
                onPress={() => navigateWithPermission('/(tabs)/khata', 'khata')}
              />
              <MetricTile
                label={t('supplierPayable')}
                value={
                  hasPermission('purchases')
                    ? formatMoney(summary.pendingSupplierPayments, currency)
                    : 'Restricted'
                }
                icon={<ArrowUpRight size={15} color={colors.danger} />}
                onPress={() => navigateWithPermission('/(tabs)/khata', 'purchases')}
              />
              <MetricTile
                label={t('totalExpenses')}
                value={
                  canViewProfit
                    ? formatMoney(summary.totalExpenses, currency)
                    : 'Restricted'
                }
                icon={<Wallet size={15} color={colors.warning} />}
                onPress={() => navigateWithPermission('/expenses', 'reports')}
              />
              <MetricTile
                label={t('totalPurchases')}
                value={
                  hasPermission('purchases')
                    ? formatMoney(summary.totalPurchases, currency)
                    : 'Restricted'
                }
                icon={<ShoppingBag size={15} color={colors.info} />}
                onPress={() => navigateWithPermission('/purchases', 'purchases')}
              />
              <MetricTile
                label={t('totalProducts')}
                value={String(summary.totalProducts)}
                icon={<Box size={15} color={colors.primary} />}
                onPress={() => router.push('/(tabs)/inventory')}
              />
              <MetricTile
                label={t('lowStock')}
                value={`${summary.lowStockProducts} / ${summary.outOfStockProducts} out`}
                valueColor={
                  summary.lowStockProducts + summary.outOfStockProducts > 0
                    ? colors.danger
                    : colors.textPrimary
                }
                icon={<AlertTriangle size={15} color={colors.warning} />}
                onPress={() => router.push('/(tabs)/inventory')}
              />
            </View>

            {/* 7-day Sales Chart */}
            <Card style={styles.sectionCard}>
              <View style={styles.sectionHead}>
                <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>
                  {t('salesTrend')}
                </Text>
                <Pressable onPress={() => navigateWithPermission('/reports', 'reports')}>
                  <Text style={{ fontSize: 12, fontWeight: '600', color: colors.primary }}>
                    Full Report
                  </Text>
                </Pressable>
              </View>
              <SalesChart data={summary.salesSeries} currency={currency} />
            </Card>

            {/* Monthly Performance */}
            <Card style={styles.sectionCard}>
              <View style={styles.sectionHead}>
                <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>
                  {t('monthlyPerformance')}
                </Text>
                <Pressable
                  onPress={() => router.push('/business-insights')}
                  style={[styles.aiPill, { backgroundColor: colors.primarySoft }]}
                >
                  <Sparkles size={13} color={colors.primary} />
                  <Text style={{ fontSize: 11, fontWeight: '600', color: colors.primary }}>
                    {t('businessInsights')}
                  </Text>
                </Pressable>
              </View>
              <View style={styles.monthRow}>
                <View style={styles.monthCol}>
                  <Text style={[styles.monthLabel, { color: colors.textMuted }]}>Sales</Text>
                  <Text style={[styles.monthVal, { color: colors.textPrimary }]}>
                    {formatMoney(summary.monthlySales, currency)}
                  </Text>
                </View>
                <View style={[styles.dividerV, { backgroundColor: colors.border }]} />
                <View style={styles.monthCol}>
                  <Text style={[styles.monthLabel, { color: colors.textMuted }]}>Expenses</Text>
                  <Text style={[styles.monthVal, { color: canViewProfit ? colors.warning : colors.textMuted }]}>
                    {canViewProfit ? formatMoney(summary.monthlyExpenses, currency) : 'Restricted'}
                  </Text>
                </View>
                <View style={[styles.dividerV, { backgroundColor: colors.border }]} />
                <View style={styles.monthCol}>
                  <Text style={[styles.monthLabel, { color: colors.textMuted }]}>Net Profit</Text>
                  <Text
                    style={[
                      styles.monthVal,
                      {
                        color: !canViewProfit
                          ? colors.textMuted
                          : summary.monthlyProfit >= 0
                            ? colors.success
                            : colors.danger,
                      },
                    ]}
                  >
                    {canViewProfit ? formatMoney(summary.monthlyProfit, currency) : 'Restricted'}
                  </Text>
                </View>
              </View>
            </Card>

            {/* Recent Transactions */}
            <Card style={styles.sectionCard}>
              <View style={styles.sectionHead}>
                <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>
                  {t('recentTransactions')}
                </Text>
                <Pressable onPress={() => router.push('/sales')}>
                  <Text style={{ fontSize: 12, fontWeight: '600', color: colors.primary }}>
                    View All
                  </Text>
                </Pressable>
              </View>

              {summary.recentTransactions.length === 0 ? (
                <Text style={{ color: colors.textMuted, fontSize: 13, paddingVertical: 12 }}>
                  No transactions yet. Create your first bill from POS or record a purchase.
                </Text>
              ) : (
                summary.recentTransactions.map((tx, idx) => (
                  <Pressable
                    key={`${tx.kind}-${tx.id}`}
                    onPress={() => {
                      if (tx.kind === 'sale') navigateWithPermission(`/sales/${tx.id}`, 'pos');
                      else if (tx.kind === 'purchase') navigateWithPermission(`/purchases/${tx.id}`, 'purchases');
                      else navigateWithPermission('/expenses', 'reports');
                    }}
                    style={[
                      styles.txRow,
                      idx < summary.recentTransactions.length - 1
                        ? { borderBottomWidth: 1, borderBottomColor: colors.border }
                        : undefined,
                    ]}
                  >
                    <View style={{ flex: 1 }}>
                      <Text numberOfLines={1} style={[styles.txTitle, { color: colors.textPrimary }]}>
                        {tx.title}
                      </Text>
                      <Text style={[styles.txSub, { color: colors.textMuted }]}>
                        {tx.subtitle} • {formatShortDate(tx.date)}
                      </Text>
                    </View>
                    <View style={{ alignItems: 'flex-end', gap: 3 }}>
                      <Text
                        style={[
                          styles.txAmount,
                          {
                            color:
                              tx.kind === 'sale'
                                ? colors.success
                                : tx.kind === 'expense'
                                  ? colors.danger
                                  : colors.textPrimary,
                          },
                        ]}
                      >
                        {tx.kind === 'sale' ? '+' : '-'}
                        {formatMoney(tx.amount, currency)}
                      </Text>
                      <Badge
                        label={tx.status.toUpperCase()}
                        tone={
                          tx.status === 'paid'
                            ? 'success'
                            : tx.status === 'partial'
                              ? 'warning'
                              : 'danger'
                        }
                      />
                    </View>
                  </Pressable>
                ))
              )}
            </Card>
          </>
        )}
      </ScrollView>

      <VoiceModal
        visible={voiceNavOpen}
        mode="navigation"
        title="Voice Navigation"
        onClose={() => setVoiceNavOpen(false)}
        onConfirm={({ navTarget }) => {
          if (!navTarget) return;
          const reqPerm = getRequiredPermissionForRoute(navTarget.route);
          if (reqPerm && !checkStaffPermission(reqPerm)) {
            showToast('error', `Access restricted for ${activeStaff?.role ?? 'staff'} role`);
            return;
          }
          router.push(navTarget.route);
        }}
      />
    </Screen>
  );
}

function QuickAction({
  label,
  icon,
  bg,
  onPress,
}: {
  label: string;
  icon: React.ReactNode;
  bg: string;
  onPress: () => void;
}) {
  const { colors } = useAppTheme();
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.quickItem,
        {
          backgroundColor: colors.surface,
          borderColor: colors.border,
          opacity: pressed ? 0.8 : 1,
        },
      ]}
    >
      <View style={[styles.quickIcon, { backgroundColor: bg }]}>{icon}</View>
      <Text numberOfLines={1} style={[styles.quickLabel, { color: colors.textPrimary }]}>
        {label}
      </Text>
    </Pressable>
  );
}

function MetricTile({
  label,
  value,
  icon,
  valueColor,
  onPress,
}: {
  label: string;
  value: string;
  icon: React.ReactNode;
  valueColor?: string;
  onPress: () => void;
}) {
  const { colors } = useAppTheme();
  return (
    <Card onPress={onPress} style={styles.metricTile}>
      <View style={styles.kpiHeader}>
        <Text numberOfLines={1} style={[styles.metricLabel, { color: colors.textMuted }]}>
          {label}
        </Text>
        {icon}
      </View>
      <Text
        numberOfLines={1}
        style={[styles.metricValue, { color: valueColor ?? colors.textPrimary }]}
      >
        {value}
      </Text>
    </Card>
  );
}

const styles = StyleSheet.create({
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.md,
    paddingVertical: 12,
    borderBottomWidth: 1,
    gap: 8,
  },
  shopTitle: {
    ...Typography.h2,
  },
  shopSub: {
    fontSize: 12,
    marginTop: 1,
  },
  topRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  bellBtn: {
    width: 36,
    height: 36,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeDot: {
    position: 'absolute',
    top: -4,
    right: -4,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 3,
  },
  badgeDotText: {
    color: '#FFFFFF',
    fontSize: 9,
    fontWeight: '700',
  },
  scroll: {
    padding: Spacing.md,
    paddingBottom: 28,
  },
  quickRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: Spacing.md,
  },
  quickItem: {
    flex: 1,
    borderWidth: 1,
    borderRadius: Radii.lg,
    paddingVertical: 10,
    paddingHorizontal: 6,
    alignItems: 'center',
    gap: 6,
  },
  quickIcon: {
    width: 34,
    height: 34,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickLabel: {
    fontSize: 11,
    fontWeight: '600',
    textAlign: 'center',
  },
  heroRow: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 10,
  },
  heroCard: {
    flex: 1,
    padding: 14,
  },
  kpiHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 4,
  },
  kpiLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  heroValue: {
    fontSize: 19,
    fontWeight: '700',
    marginTop: 6,
    letterSpacing: -0.3,
  },
  kpiFoot: {
    fontSize: 11,
    marginTop: 4,
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    marginBottom: Spacing.md,
  },
  metricTile: {
    width: '48.3%',
    padding: 12,
  },
  metricLabel: {
    fontSize: 11,
    fontWeight: '600',
    flex: 1,
  },
  metricValue: {
    fontSize: 15,
    fontWeight: '700',
    marginTop: 6,
  },
  sectionCard: {
    marginBottom: Spacing.md,
  },
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  sectionTitle: {
    ...Typography.h3,
  },
  aiPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: Radii.pill,
  },
  monthRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  monthCol: {
    flex: 1,
    alignItems: 'center',
  },
  monthLabel: {
    fontSize: 11,
    fontWeight: '600',
  },
  monthVal: {
    fontSize: 14,
    fontWeight: '700',
    marginTop: 4,
  },
  dividerV: {
    width: 1,
    height: 30,
  },
  txRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    gap: 10,
  },
  txTitle: {
    ...Typography.bodyMedium,
  },
  txSub: {
    fontSize: 12,
    marginTop: 2,
  },
  txAmount: {
    fontSize: 14,
    fontWeight: '700',
  },
});
