import { type Href, router, useFocusEffect } from 'expo-router';
import {
  AlertCircle,
  BadgeIndianRupee,
  Building2,
  ClipboardCheck,
  Clock,
  DownloadCloud,
  RefreshCw,
  ShieldCheck,
  TrendingUp,
} from 'lucide-react-native';
import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { AdminCloudStatusBar } from '@/components/admin/AdminListControls';
import { AdminShell } from '@/components/admin/AdminShell';
import { Badge, Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { Input } from '@/components/ui/Input';
import { Radii, Spacing, Typography } from '@/constants/theme';
import {
  getAdminDashboardData,
  listRegistrationsBySalesman,
  type AdminDashboardMetrics,
  type AdminDatePreset,
} from '@/database/repositories/adminRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useAdminStore } from '@/stores/adminStore';
import type { AppReleaseRecord, ShopRegistrationRecord } from '@/types/database';

const DATE_PRESETS: { id: AdminDatePreset; label: string }[] = [
  { id: 'today', label: 'Today' },
  { id: '7d', label: 'Last 7 Days' },
  { id: 'this_month', label: 'This Month' },
  { id: 'last_month', label: 'Last Month' },
  { id: 'custom', label: 'Custom' },
];

export default function AdminDashboardScreen() {
  const { colors } = useAppTheme();
  const session = useAdminStore((s) => s.session);

  const [preset, setPreset] = useState<AdminDatePreset>('this_month');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [metrics, setMetrics] = useState<AdminDashboardMetrics | null>(null);
  const [activeRelease, setActiveRelease] = useState<AppReleaseRecord | null>(null);
  const [salesmanRegs, setSalesmanRegs] = useState<ShopRegistrationRecord[]>([]);
  const [dataSource, setDataSource] = useState<'supabase' | 'sqlite_cache'>('sqlite_cache');
  const [cloudWarning, setCloudWarning] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const fetchDashboardSnapshot = useCallback(async () => {
    if (!session) return null;
    if (session.role === 'salesman') {
      const rows = await listRegistrationsBySalesman(session.userId);
      return { kind: 'salesman' as const, rows };
    }
    const fromIso =
      preset === 'custom' && /^\d{4}-\d{2}-\d{2}$/.test(customFrom.trim())
        ? `${customFrom.trim()}T00:00:00.000Z`
        : undefined;
    const toIso =
      preset === 'custom' && /^\d{4}-\d{2}-\d{2}$/.test(customTo.trim())
        ? `${customTo.trim()}T23:59:59.999Z`
        : undefined;

    const dash = await getAdminDashboardData({ preset, fromIso, toIso });
    return {
      kind: 'admin' as const,
      metrics: dash.metrics,
      release: dash.activeRelease,
      source: dash.source,
      warning: dash.warning ?? null,
    };
  }, [customFrom, customTo, preset, session]);

  const loadData = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetchDashboardSnapshot();
      if (!res) return;
      if (res.kind === 'salesman') {
        setSalesmanRegs(res.rows);
      } else {
        setMetrics(res.metrics);
        setActiveRelease(res.release);
        setDataSource(res.source);
        setCloudWarning(res.warning);
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load cloud dashboard');
    } finally {
      setLoading(false);
    }
  }, [fetchDashboardSnapshot]);

  useEffect(() => {
    if (!session) return;
    let active = true;
    fetchDashboardSnapshot()
      .then((res) => {
        if (!active || !res) return;
        setLoadError(null);
        if (res.kind === 'salesman') {
          setSalesmanRegs(res.rows);
        } else {
          setMetrics(res.metrics);
          setActiveRelease(res.release);
          setDataSource(res.source);
          setCloudWarning(res.warning);
        }
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setLoadError(err instanceof Error ? err.message : 'Unable to load cloud dashboard');
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [fetchDashboardSnapshot, session]);

  useFocusEffect(
    useCallback(() => {
      if (!session) return;
      void loadData();
    }, [loadData, session]),
  );

  return (
    <AdminShell
      title={session?.role === 'salesman' ? 'Salesman Onboarding Portal' : 'Super Admin Dashboard'}
      subtitle={
        session?.role === 'salesman'
          ? 'Submit shop registrations & track your approval status'
          : 'Live metrics computed directly from database records'
      }
      requireSuperAdmin={false}
      headerAction={
        <Button
          title="Refresh"
          variant="outline"
          size="sm"
          icon={<RefreshCw size={14} color={colors.textPrimary} />}
          onPress={loadData}
          loading={loading}
        />
      }
    >
      {session?.role === 'salesman' ? (
        <View style={{ gap: Spacing.md }}>
          <Card>
            <Text style={[Typography.h3, { color: colors.textPrimary }]}>Permitted Salesman Scope</Text>
            <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 4, lineHeight: 18 }}>
              You can submit new shop registrations and track your submitted onboarding requests. Payment verification, license activation, pricing changes, and shop suspension require Super Admin privileges.
            </Text>
            <View style={{ marginTop: 12 }}>
              <Button
                title="Submit New Shop Registration"
                onPress={() => router.push('/admin/registrations' as Href)}
              />
            </View>
          </Card>

          <Card>
            <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 10 }]}>
              Your Submitted Registrations ({salesmanRegs.length})
            </Text>
            {salesmanRegs.length === 0 ? (
              <EmptyState
                icon={<ClipboardCheck size={24} color={colors.textMuted} />}
                title="No registrations submitted yet"
                description="Registrations submitted under your Salesman ID appear here."
              />
            ) : (
              salesmanRegs.map((r) => (
                <View key={r.id} style={[styles.rowItem, { borderBottomColor: colors.border }]}>
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary }}>
                      {r.shop_name} ({r.registration_code})
                    </Text>
                    <Text style={{ fontSize: 12, color: colors.textMuted }}>
                      {r.owner_name} • {r.phone}
                    </Text>
                  </View>
                  <Badge
                    label={r.status.toUpperCase()}
                    tone={
                      r.status === 'approved'
                        ? 'success'
                        : r.status === 'rejected'
                          ? 'danger'
                          : 'warning'
                    }
                  />
                </View>
              ))
            )}
          </Card>
        </View>
      ) : (
        <View style={{ gap: Spacing.md }}>
          <AdminCloudStatusBar source={dataSource} warning={cloudWarning} error={loadError} />

          {/* Date Filter Bar */}
          <Card>
            <Text style={[Typography.micro, { color: colors.textMuted, marginBottom: 8 }]}>
              DATE RANGE FILTER
            </Text>
            <View style={styles.chipWrap}>
              {DATE_PRESETS.map((item) => {
                const active = preset === item.id;
                return (
                  <Pressable
                    key={item.id}
                    onPress={() => setPreset(item.id)}
                    style={[
                      styles.filterChip,
                      {
                        backgroundColor: active ? colors.primarySoft : colors.surfaceMuted,
                        borderColor: active ? colors.primary : colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: active ? '700' : '600',
                        color: active ? colors.primary : colors.textSecondary,
                      }}
                    >
                      {item.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            {preset === 'custom' ? (
              <View style={{ flexDirection: 'row', gap: 10, marginTop: 10, flexWrap: 'wrap' }}>
                <View style={{ flex: 1, minWidth: 150 }}>
                  <Input
                    label="From (YYYY-MM-DD)"
                    placeholder="2026-12-01"
                    value={customFrom}
                    onChangeText={setCustomFrom}
                    containerStyle={{ marginBottom: 0 }}
                  />
                </View>
                <View style={{ flex: 1, minWidth: 150 }}>
                  <Input
                    label="To (YYYY-MM-DD)"
                    placeholder="2026-12-31"
                    value={customTo}
                    onChangeText={setCustomTo}
                    containerStyle={{ marginBottom: 0 }}
                  />
                </View>
              </View>
            ) : null}
          </Card>

          {/* Metrics Grid */}
          <View style={styles.grid}>
            <MetricTile
              label="Total Registered Shops"
              value={String(metrics?.totalShops ?? 0)}
              sub={`${metrics?.newRegistrations ?? 0} new in period`}
              icon={<Building2 size={17} color={colors.primary} />}
              onPress={() => router.push('/admin/shops' as Href)}
            />
            <MetricTile
              label="Active / Trial / Expired"
              value={`${metrics?.activeShops ?? 0} / ${metrics?.trialShops ?? 0} / ${metrics?.expiredShops ?? 0}`}
              sub={`${metrics?.suspendedShops ?? 0} suspended`}
              icon={<ShieldCheck size={17} color={colors.success} />}
              onPress={() => router.push('/admin/licenses' as Href)}
            />
            <MetricTile
              label="Pending Registrations"
              value={String(metrics?.pendingRegistrations ?? 0)}
              sub="Requires duplicate review"
              icon={<ClipboardCheck size={17} color={colors.warning} />}
              onPress={() => router.push('/admin/registrations' as Href)}
            />
            <MetricTile
              label="Pending Payments"
              value={String(metrics?.pendingPayments ?? 0)}
              sub={`${metrics?.approvedPayments ?? 0} approved • ${metrics?.rejectedPayments ?? 0} rejected`}
              icon={<BadgeIndianRupee size={17} color={colors.warning} />}
              onPress={() => router.push('/admin/payments' as Href)}
            />
            <MetricTile
              label="Active / Expiring Licenses"
              value={`${metrics?.activeLicenses ?? 0} / ${metrics?.expiringSoonLicenses ?? 0}`}
              sub="Expiring within 7 days"
              icon={<Clock size={17} color={colors.primary} />}
              onPress={() => router.push('/admin/licenses' as Href)}
            />
            <MetricTile
              label="Total / Monthly Revenue"
              value={formatMoney(metrics?.totalRevenue ?? 0, 'INR')}
              sub={`This month: ${formatMoney(metrics?.monthlyRevenue ?? 0, 'INR')} • Period: ${formatMoney(metrics?.periodRevenue ?? 0, 'INR')}`}
              icon={<TrendingUp size={17} color={colors.success} />}
              onPress={() => router.push('/admin/payments' as Href)}
            />
          </View>

          {/* Centralized App Release Summary */}
          <Card>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1 }}>
                <DownloadCloud size={20} color={colors.primary} />
                <View style={{ flex: 1 }}>
                  <Text style={[Typography.h3, { color: colors.textPrimary }]}>
                    Centralized App Release Status
                  </Text>
                  <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 2 }}>
                    {activeRelease
                      ? `Published v${activeRelease.version} (${activeRelease.update_type.toUpperCase()} • ${activeRelease.release_channel.toUpperCase()}) • Min Supported v${activeRelease.min_supported_version}`
                      : 'No active update published yet in database.'}
                  </Text>
                </View>
              </View>
              <Button
                title="Manage Updates"
                size="sm"
                variant="outline"
                onPress={() => router.push('/admin/updates' as Href)}
              />
            </View>
          </Card>

          {/* Open Support Banner */}
          <Card onPress={() => router.push('/admin/support' as Href)}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
              <AlertCircle size={18} color={colors.info} />
              <Text style={{ flex: 1, fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>
                Open Support Requests: {metrics?.openSupportTickets ?? 0}
              </Text>
              <Badge label="Open Support & Logs" tone="primary" />
            </View>
          </Card>
        </View>
      )}
    </AdminShell>
  );
}

function MetricTile({
  label,
  value,
  sub,
  icon,
  onPress,
}: {
  label: string;
  value: string;
  sub: string;
  icon: React.ReactNode;
  onPress: () => void;
}) {
  const { colors } = useAppTheme();
  return (
    <Card onPress={onPress} style={styles.metricCard}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
        <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textMuted }}>{label}</Text>
        {icon}
      </View>
      <Text style={[Typography.h2, { color: colors.textPrimary, marginTop: 8 }]}>{value}</Text>
      <Text style={{ fontSize: 11, color: colors.textSecondary, marginTop: 4 }}>{sub}</Text>
    </Card>
  );
}

const styles = StyleSheet.create({
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  filterChip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
  },
  metricCard: {
    flexGrow: 1,
    flexBasis: 240,
    minWidth: 210,
  },
  rowItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 10,
    borderBottomWidth: 1,
    gap: 8,
  },
});
