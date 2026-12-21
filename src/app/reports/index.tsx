import { useQuery } from '@tanstack/react-query';
import { Download, FileText, Lock } from 'lucide-react-native';
import React, { useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { Input } from '@/components/ui/Input';
import { PaidModuleGate, useShopEntitlementGuard } from '@/components/ui/PaidModuleGate';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { Skeleton } from '@/components/ui/Skeleton';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { getBusinessReport, type ReportPeriod } from '@/database/repositories/reportsRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import { exportReportCsv, exportReportPdf } from '@/services/pdfService';
import { getShareOutcomeToast } from '@/services/shareService';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';

const PERIODS: { key: ReportPeriod; label: string }[] = [
  { key: 'daily', label: 'Daily' },
  { key: 'weekly', label: 'Weekly' },
  { key: 'monthly', label: 'Monthly' },
  { key: 'yearly', label: 'Yearly' },
  { key: 'custom', label: 'Custom' },
];

export default function ReportsScreen() {
  const { colors } = useAppTheme();
  const { isLocked, isSuspended, canUsePaidModules } = useShopEntitlementGuard();
  const business = useAuthStore((s) => s.business);
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const canViewReports = hasPermission('reports');
  const showToast = useToastStore((s) => s.show);
  const currency = business?.currency ?? 'INR';
  const [period, setPeriod] = useState<ReportPeriod>('monthly');
  const [exportBusy, setExportBusy] = useState<'pdf' | 'csv' | null>(null);
  const [startDate, setStartDate] = useState(new Date().toISOString().slice(0, 8) + '01');
  const [endDate, setEndDate] = useState(new Date().toISOString().slice(0, 10));
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'reports',
    title: 'Reports & Analytics',
  });

  const {
    data: report,
    isLoading,
    refetch,
    isRefetching,
  } = useQuery({
    queryKey: ['reports', business?.id, period, period === 'custom' ? startDate : '', period === 'custom' ? endDate : ''],
    queryFn: () =>
      getBusinessReport(business!.id, period, period === 'custom' ? { startDate, endDate } : undefined),
    enabled: Boolean(business?.id && canViewReports && !routeGuard.blocked),
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  if (isLocked || isSuspended || !canUsePaidModules) {
    return <PaidModuleGate moduleTitle="Reports & Analytics" requiredPermission="reports">{null}</PaidModuleGate>;
  }

  if (!canViewReports) {
    return (
      <Screen title="Reports & Analytics" showBack keyboardSafe={false}>
        <EmptyState
          icon={<Lock size={26} color={colors.danger} />}
          title="Restricted Access"
          description="Only Owner or authorized Manager staff can view profit and financial reports."
        />
      </Screen>
    );
  }

  return (
    <Screen title="Reports & Analytics" showBack keyboardSafe={false}>
      <View style={[styles.tabStrip, { backgroundColor: colors.surface, borderBottomColor: colors.border }]}>
        {PERIODS.map((p) => {
          const active = period === p.key;
          return (
            <Pressable
              key={p.key}
              onPress={() => setPeriod(p.key)}
              style={[
                styles.tabBtn,
                {
                  backgroundColor: active ? colors.primary : colors.surfaceMuted,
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
                {p.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <ScrollView
        contentContainerStyle={styles.scroll}
        refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => { void refetch(); }} />}
      >
        {period === 'custom' ? (
          <Card style={{ marginBottom: 12 }}>
            <Text style={{ fontSize: 12, fontWeight: '700', color: colors.textSecondary, marginBottom: 8 }}>
              Custom Date Range (YYYY-MM-DD)
            </Text>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <Input
                label="From"
                value={startDate}
                onChangeText={setStartDate}
                placeholder="2026-12-01"
                containerStyle={{ flex: 1, marginBottom: 0 }}
              />
              <Input
                label="To"
                value={endDate}
                onChangeText={setEndDate}
                placeholder="2026-12-31"
                containerStyle={{ flex: 1, marginBottom: 0 }}
              />
            </View>
          </Card>
        ) : null}
        {isLoading || !report ? (
          <View style={{ gap: 12 }}>
            <Skeleton height={160} />
            <Skeleton height={160} />
          </View>
        ) : (
          <>
            <View style={{ flexDirection: 'row', gap: 8, marginBottom: 12 }}>
              <Button
                title="Export PDF"
                variant="outline"
                size="sm"
                icon={<FileText size={14} color={colors.primary} />}
                loading={exportBusy === 'pdf'}
                disabled={exportBusy !== null && exportBusy !== 'pdf'}
                onPress={() => {
                  if (!business || exportBusy) return;
                  setExportBusy('pdf');
                  exportReportPdf(business, report)
                    .then((outcome) => {
                      const toast = getShareOutcomeToast(outcome, 'Report PDF ready to share');
                      if (toast) showToast(toast.type, toast.text);
                    })
                    .catch((err) =>
                      showToast('error', err instanceof Error ? err.message : 'PDF export failed'),
                    )
                    .finally(() => setExportBusy(null));
                }}
                style={{ flex: 1 }}
              />
              <Button
                title="Export Excel / CSV"
                variant="secondary"
                size="sm"
                icon={<Download size={14} color={colors.primary} />}
                loading={exportBusy === 'csv'}
                disabled={exportBusy !== null && exportBusy !== 'csv'}
                onPress={() => {
                  if (!business || exportBusy) return;
                  setExportBusy('csv');
                  exportReportCsv(business, report)
                    .then((outcome) => {
                      const toast = getShareOutcomeToast(outcome, 'CSV report ready to share');
                      if (toast) showToast(toast.type, toast.text);
                    })
                    .catch((err) =>
                      showToast('error', err instanceof Error ? err.message : 'CSV export failed'),
                    )
                    .finally(() => setExportBusy(null));
                }}
                style={{ flex: 1 }}
              />
            </View>

            {/* Profit & Loss Statement */}
            <Card style={{ marginBottom: 12 }}>
              <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 10 }]}>
                Profit & Loss Summary
              </Text>
              <ReportRow label={`Sales Revenue (${report.salesCount} bills)`} value={formatMoney(report.salesTotal, currency)} />
              <ReportRow label="GST Collected" value={formatMoney(report.taxCollected, currency)} />
              <ReportRow label="Discounts Given" value={formatMoney(report.discountsGiven, currency)} />
              <ReportRow label="Cost of Goods Sold (COGS)" value={formatMoney(report.cogs, currency)} />
              <ReportRow
                label="Gross Profit"
                value={formatMoney(report.grossProfit, currency)}
                color={report.grossProfit >= 0 ? colors.success : colors.danger}
                bold
              />
              <ReportRow label="Operating Expenses" value={formatMoney(report.expensesTotal, currency)} color={colors.warning} />
              <View style={[styles.divider, { backgroundColor: colors.border }]} />
              <ReportRow
                label="Net Profit"
                value={formatMoney(report.netProfit, currency)}
                color={report.netProfit >= 0 ? colors.success : colors.danger}
                bold
              />
            </Card>

            {/* Purchases, Udhaar & Valuation */}
            <Card style={{ marginBottom: 12 }}>
              <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 10 }]}>
                Purchases, Udhaar & Valuation
              </Text>
              <ReportRow label={`Purchases (${report.purchasesCount})`} value={formatMoney(report.purchasesTotal, currency)} />
              <ReportRow label="Customer Receivable (Udhaar)" value={formatMoney(report.customerReceivable, currency)} color={colors.success} />
              <ReportRow label="Supplier Payable" value={formatMoney(report.supplierPayable, currency)} color={colors.danger} />
              <ReportRow label="Inventory Valuation (Cost)" value={formatMoney(report.inventoryCostValue, currency)} />
              <ReportRow label="Inventory Valuation (Retail)" value={formatMoney(report.inventoryRetailValue, currency)} />
            </Card>

            {/* Collections & Credit Cash Flow */}
            <Card style={{ marginBottom: 12 }}>
              <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 10 }]}>
                Payment Collections &amp; Credit Flow
              </Text>
              <ReportRow label="Cash Collection" value={formatMoney(report.cashCollection, currency)} color={colors.success} />
              <ReportRow label="UPI Collection" value={formatMoney(report.upiCollection, currency)} color={colors.primary} />
              <ReportRow label="Card Collection" value={formatMoney(report.cardCollection, currency)} />
              <ReportRow label="Bank Transfer Collection" value={formatMoney(report.bankCollection, currency)} />
              <View style={[styles.divider, { backgroundColor: colors.border }]} />
              <ReportRow label="Credit Sales (Billed on Udhaar)" value={formatMoney(report.creditSales, currency)} color={colors.warning} />
              <ReportRow label="Credit Collected (Udhaar Jama)" value={formatMoney(report.creditCollected, currency)} color={colors.success} />
            </Card>

            {/* Staff-wise Sales */}
            {report.staffSales.length > 0 ? (
              <Card style={{ marginBottom: 12 }}>
                <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
                  Staff-Wise Sales
                </Text>
                {report.staffSales.map((s) => (
                  <ReportRow
                    key={s.staffName}
                    label={`${s.staffName} (${s.billCount} bills)`}
                    value={formatMoney(s.salesTotal, currency)}
                  />
                ))}
              </Card>
            ) : null}

            {/* Best-Selling Products */}
            <Card style={{ marginBottom: 12 }}>
              <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
                Best-Selling Products
              </Text>
              {report.bestSellingProducts.length === 0 ? (
                <Text style={{ fontSize: 13, color: colors.textMuted }}>No sales in this period.</Text>
              ) : (
                report.bestSellingProducts.map((p, idx) => (
                  <View
                    key={`${p.productId}-${idx}`}
                    style={[
                      styles.listRow,
                      idx < report.bestSellingProducts.length - 1
                        ? { borderBottomWidth: 1, borderBottomColor: colors.border }
                        : undefined,
                    ]}
                  >
                    <View style={{ flex: 1 }}>
                      <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>{p.name}</Text>
                      <Text style={{ fontSize: 11, color: colors.textMuted }}>
                        Sold: {p.qtySold} {p.unit} • Profit: {formatMoney(p.profit, currency)}
                      </Text>
                    </View>
                    <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary }}>
                      {formatMoney(p.revenue, currency)}
                    </Text>
                  </View>
                ))
              )}
            </Card>

            {/* Slow-Moving Products */}
            <Card style={{ marginBottom: 12 }}>
              <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
                Slow-Moving Stock
              </Text>
              {report.slowMovingProducts.length === 0 ? (
                <Text style={{ fontSize: 13, color: colors.textMuted }}>No slow-moving stock in inventory.</Text>
              ) : (
                report.slowMovingProducts.map((p, idx) => (
                  <View
                    key={p.productId}
                    style={[
                      styles.listRow,
                      idx < report.slowMovingProducts.length - 1
                        ? { borderBottomWidth: 1, borderBottomColor: colors.border }
                        : undefined,
                    ]}
                  >
                    <View style={{ flex: 1 }}>
                      <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>{p.name}</Text>
                      <Text style={{ fontSize: 11, color: colors.textMuted }}>
                        In stock: {p.currentStock} {p.unit} • Sold: {p.qtySold}
                      </Text>
                    </View>
                    <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textSecondary }}>
                      {formatMoney(p.stockValue, currency)}
                    </Text>
                  </View>
                ))
              )}
            </Card>

            {/* Top Customers & Suppliers */}
            <Card style={{ marginBottom: 12 }}>
              <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
                Top Customers
              </Text>
              {report.topCustomers.length === 0 ? (
                <Text style={{ fontSize: 13, color: colors.textMuted }}>No customer records.</Text>
              ) : (
                report.topCustomers.map((c) => (
                  <View key={c.customerId} style={styles.listRow}>
                    <View style={{ flex: 1 }}>
                      <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>{c.name}</Text>
                      <Text style={{ fontSize: 11, color: colors.textMuted }}>
                        Due: {formatMoney(c.dueBalance, currency)}
                      </Text>
                    </View>
                    <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary }}>
                      {formatMoney(c.salesTotal, currency)}
                    </Text>
                  </View>
                ))
              )}
            </Card>

            <Card>
              <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
                Expense Breakdown
              </Text>
              {report.expenseBreakdown.length === 0 ? (
                <Text style={{ fontSize: 13, color: colors.textMuted }}>No expenses in this period.</Text>
              ) : (
                report.expenseBreakdown.map((e) => (
                  <ReportRow key={e.category} label={e.category} value={formatMoney(e.amount, currency)} />
                ))
              )}
            </Card>
          </>
        )}
      </ScrollView>
    </Screen>
  );
}

function ReportRow({
  label,
  value,
  color,
  bold,
}: {
  label: string;
  value: string;
  color?: string;
  bold?: boolean;
}) {
  const { colors } = useAppTheme();
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 5 }}>
      <Text style={{ fontSize: 13, fontWeight: bold ? '700' : '500', color: bold ? colors.textPrimary : colors.textSecondary }}>
        {label}
      </Text>
      <Text style={{ fontSize: bold ? 14 : 13, fontWeight: bold ? '700' : '600', color: color ?? colors.textPrimary }}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  tabStrip: {
    flexDirection: 'row',
    paddingHorizontal: Spacing.md,
    paddingVertical: 10,
    gap: 8,
    borderBottomWidth: 1,
  },
  tabBtn: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 7,
    borderRadius: Radii.md,
  },
  scroll: {
    padding: Spacing.md,
    paddingBottom: 36,
  },
  divider: {
    height: 1,
    marginVertical: 6,
  },
  listRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 8,
  },
});
