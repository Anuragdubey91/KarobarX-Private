import { RefreshCw, ShieldCheck } from 'lucide-react-native';
import React, { useCallback, useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { AdminCloudStatusBar, AdminPaginationBar } from '@/components/admin/AdminListControls';
import { AdminShell } from '@/components/admin/AdminShell';
import { Badge, Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { Input } from '@/components/ui/Input';
import { KeyboardSafeModal } from '@/components/ui/KeyboardSafeModal';
import { SearchBar } from '@/components/ui/SearchBar';
import { Radii, Spacing, Typography } from '@/constants/theme';
import {
  getPlatformPaymentSettings,
  getRenewalDashboardSummary,
  listLicensesWithShopPage,
  listPricingPlans,
  manuallyExtendLicense,
  setLicenseSuspension,
  updatePlatformPaymentSettings,
  updatePricingPlanPrice,
  type RenewalDashboardSummary,
} from '@/database/repositories/adminRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useAdminStore } from '@/stores/adminStore';
import { useToastStore } from '@/stores/toastStore';
import type { PricingPlanRecord } from '@/types/database';

export default function AdminLicensesScreen() {
  const { colors } = useAppTheme();
  const session = useAdminStore((s) => s.session);
  const showToast = useToastStore((s) => s.show);

  const [plans, setPlans] = useState<PricingPlanRecord[]>([]);
  const [licenses, setLicenses] = useState<Awaited<ReturnType<typeof listLicensesWithShopPage>>['items']>([]);
  const [renewalSummary, setRenewalSummary] = useState<RenewalDashboardSummary | null>(null);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [dataSource, setDataSource] = useState<'supabase' | 'sqlite_cache'>('sqlite_cache');
  const [cloudWarning, setCloudWarning] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const PAGE_SIZE = 20;

  const [editingPlan, setEditingPlan] = useState<PricingPlanRecord | null>(null);
  const [newPriceText, setNewPriceText] = useState('');
  const [savingPrice, setSavingPrice] = useState(false);

  const [merchantUpiInput, setMerchantUpiInput] = useState('9149155095@ibl');
  const [merchantNameInput, setMerchantNameInput] = useState('KarobarX Official');
  const [savingUpi, setSavingUpi] = useState(false);

  const [extendTarget, setExtendTarget] = useState<(typeof licenses)[number] | null>(null);
  const [extendDays, setExtendDays] = useState('30');
  const [extendReason, setExtendReason] = useState('');

  const [suspendTarget, setSuspendTarget] = useState<{
    lic: (typeof licenses)[number];
    suspend: boolean;
  } | null>(null);
  const [suspendReason, setSuspendReason] = useState('');
  const [busyAction, setBusyAction] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [p, l, r, upiCfg] = await Promise.all([
        listPricingPlans(),
        listLicensesWithShopPage({ page, pageSize: PAGE_SIZE, search }),
        getRenewalDashboardSummary(),
        getPlatformPaymentSettings().catch(() => null),
      ]);
      setPlans(p);
      setLicenses(l.items);
      setTotalCount(l.totalCount);
      setHasMore(l.hasMore);
      setDataSource(l.source);
      setCloudWarning(l.warning ?? null);
      setRenewalSummary(r);
      if (upiCfg) {
        setMerchantUpiInput(upiCfg.merchant_upi_id);
        setMerchantNameInput(upiCfg.merchant_name);
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load licenses');
    } finally {
      setLoading(false);
    }
  }, [page, search]);

  useEffect(() => {
    if (session?.role !== 'super_admin') return;
    let active = true;
    Promise.all([
      listPricingPlans(),
      listLicensesWithShopPage({ page, pageSize: PAGE_SIZE, search }),
      getRenewalDashboardSummary(),
      getPlatformPaymentSettings().catch(() => null),
    ])
      .then(([p, l, r, upiCfg]) => {
        if (!active) return;
        setLoadError(null);
        setPlans(p);
        setLicenses(l.items);
        setTotalCount(l.totalCount);
        setHasMore(l.hasMore);
        setDataSource(l.source);
        setCloudWarning(l.warning ?? null);
        setRenewalSummary(r);
        if (upiCfg) {
          setMerchantUpiInput(upiCfg.merchant_upi_id);
          setMerchantNameInput(upiCfg.merchant_name);
        }
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setLoadError(err instanceof Error ? err.message : 'Unable to load licenses');
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [page, search, session?.role]);

  const handleSaveMerchantUpi = async () => {
    if (!session) return;
    setSavingUpi(true);
    try {
      const updated = await updatePlatformPaymentSettings({
        actor: { id: session.userId, label: session.fullName, role: session.role },
        merchantUpiId: merchantUpiInput,
        merchantName: merchantNameInput,
      });
      setMerchantUpiInput(updated.merchant_upi_id);
      setMerchantNameInput(updated.merchant_name);
      showToast('success', `Subscription UPI saved: ${updated.merchant_upi_id}`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Unable to save subscription UPI ID');
    } finally {
      setSavingUpi(false);
    }
  };

  const handleSavePlanPrice = async () => {
    if (!editingPlan || !session) return;
    const price = Number(newPriceText);
    if (!Number.isFinite(price) || price <= 0) {
      showToast('error', 'Enter a valid positive amount');
      return;
    }
    setSavingPrice(true);
    try {
      await updatePricingPlanPrice({
        actor: { id: session.userId, label: session.fullName, role: session.role },
        planId: editingPlan.id,
        newPriceInr: price,
      });
      setEditingPlan(null);
      await loadAll();
      showToast('success', 'Plan price updated (existing orders unchanged)');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Update failed');
    } finally {
      setSavingPrice(false);
    }
  };

  const handleExtend = async () => {
    if (!extendTarget || !session) return;
    const days = Number.parseInt(extendDays, 10);
    if (!Number.isFinite(days) || days <= 0 || !extendReason.trim()) {
      showToast('error', 'Enter valid extension days (1-365) and audit reason');
      return;
    }
    setBusyAction(true);
    try {
      await manuallyExtendLicense({
        actor: { id: session.userId, label: session.fullName, role: session.role },
        licenseId: extendTarget.id,
        extraDays: days,
        reason: extendReason,
      });
      setExtendTarget(null);
      setExtendReason('');
      await loadAll();
      showToast('success', `Extended ${extendTarget.license_code} by ${days} days`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Extension failed');
    } finally {
      setBusyAction(false);
    }
  };

  const handleConfirmSuspend = async () => {
    if (!suspendTarget || !session) return;
    if (!suspendReason.trim()) {
      showToast('error', 'Audit reason is required');
      return;
    }
    setBusyAction(true);
    try {
      await setLicenseSuspension({
        actor: { id: session.userId, label: session.fullName, role: session.role },
        licenseId: suspendTarget.lic.id,
        suspend: suspendTarget.suspend,
        reason: suspendReason,
      });
      setSuspendTarget(null);
      setSuspendReason('');
      await loadAll();
      showToast('success', suspendTarget.suspend ? 'License suspended' : 'License reactivated');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Action failed');
    } finally {
      setBusyAction(false);
    }
  };

  return (
    <AdminShell
      title="Pricing, Licenses & Renewals"
      subtitle="Official Private Version plans (no lifetime/Play Store billing), license validity & stacked renewals"
      headerAction={
        <Button
          title="Refresh"
          variant="outline"
          size="sm"
          icon={<RefreshCw size={14} color={colors.textPrimary} />}
          onPress={loadAll}
          loading={loading}
        />
      }
    >
      <View style={{ gap: Spacing.md }}>
        <AdminCloudStatusBar source={dataSource} warning={cloudWarning} error={loadError} />

        {/* Official Private Version Plans */}
        <Card>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 4 }]}>
            Official KarobarX Pricing (Private Version)
          </Text>
          <Text style={{ fontSize: 12, color: colors.textMuted, marginBottom: 12 }}>
            Changing price applies only to new payment orders; existing pending/purchased orders keep their locked price.
          </Text>
          <View style={styles.planGrid}>
            {plans.map((p) => (
              <View
                key={p.id}
                style={[styles.planBox, { backgroundColor: colors.surfaceMuted, borderColor: colors.border }]}
              >
                <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary }}>{p.name}</Text>
                <Text style={[Typography.h2, { color: colors.primary, marginTop: 4 }]}>{formatMoney(p.price_inr, 'INR')}</Text>
                <Text style={{ fontSize: 11, color: colors.textMuted, marginBottom: 8 }}>{p.duration_days} Days</Text>
                <Button
                  title="Edit Price"
                  size="sm"
                  variant="outline"
                  onPress={() => {
                    setEditingPlan(p);
                    setNewPriceText(String(p.price_inr));
                  }}
                />
              </View>
            ))}
          </View>
        </Card>

        {/* Subscription Receiving UPI Settings */}
        <Card>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 4 }]}>
            Subscription Receiving UPI Setting
          </Text>
          <Text style={{ fontSize: 12, color: colors.textMuted, marginBottom: 10 }}>
            Verified merchant VPA displayed in Shopkeeper Subscription QR & checked during payment approval.
          </Text>
          <Input
            label="Platform Merchant UPI ID *"
            value={merchantUpiInput}
            onChangeText={setMerchantUpiInput}
            placeholder="9149155095@ibl"
            autoCapitalize="none"
          />
          <Input
            label="Payee Display Name"
            value={merchantNameInput}
            onChangeText={setMerchantNameInput}
            placeholder="KarobarX Official"
          />
          <Button
            title="Save Subscription UPI ID"
            onPress={handleSaveMerchantUpi}
            loading={savingUpi}
          />
        </Card>

        {/* Renewal Dashboard Summary */}
        <Card>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 10 }]}>
            Renewal Dashboard
          </Text>
          <View style={styles.renewalGrid}>
            <StatChip label="Renewals Pending" val={renewalSummary?.renewalsPending ?? 0} />
            <StatChip label="Renewals Approved" val={renewalSummary?.renewalsApproved ?? 0} />
            <StatChip label="Renewals Rejected" val={renewalSummary?.renewalsRejected ?? 0} />
            <StatChip label="Expiring in 7d" val={renewalSummary?.expiringIn7Days ?? 0} />
            <StatChip label="Expiring in 15d" val={renewalSummary?.expiringIn15Days ?? 0} />
            <StatChip label="Expiring in 30d" val={renewalSummary?.expiringIn30Days ?? 0} />
            <StatChip label="Recently Expired (30d)" val={renewalSummary?.recentlyExpired ?? 0} />
          </View>
        </Card>

        {/* Active & Historical Licenses */}
        <Card>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 10 }]}>
            Shop Licenses ({totalCount})
          </Text>
          <View style={{ marginBottom: 10 }}>
            <SearchBar
              value={search}
              onChangeText={(txt) => {
                setPage(0);
                setSearch(txt);
              }}
              placeholder="Search license code, plan, or UTR..."
            />
          </View>
          {licenses.length === 0 ? (
            <EmptyState
              icon={<ShieldCheck size={24} color={colors.textMuted} />}
              title="No licenses issued yet"
              description="Approve a shop registration for a 7-day trial or verify a UPI payment order to issue a license."
            />
          ) : (
            licenses.map((lic) => (
              <View key={lic.id} style={[styles.licRow, { borderBottomColor: colors.border }]}>
                <View style={{ flex: 1 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary }}>
                      {lic.shop_name} ({lic.license_code})
                    </Text>
                    <Badge label={lic.plan_name} tone="primary" />
                    <Badge
                      label={lic.effective_status.toUpperCase()}
                      tone={
                        lic.effective_status === 'active' || lic.effective_status === 'trial'
                          ? 'success'
                          : lic.effective_status === 'suspended' || lic.effective_status === 'expired'
                            ? 'danger'
                            : 'warning'
                      }
                    />
                  </View>
                  <Text style={{ fontSize: 11, color: colors.textSecondary, marginTop: 3 }}>
                    Start: {lic.start_date.slice(0, 10)} → Expiry: {lic.expiry_date.slice(0, 10)} ({lic.remaining_days}d left) • Paid: {formatMoney(lic.amount_paid, 'INR')} • Ref: {lic.payment_reference ?? '-'}
                  </Text>
                </View>

                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <Button
                    title="Extend"
                    size="sm"
                    variant="outline"
                    onPress={() => {
                      setExtendTarget(lic);
                      setExtendDays('30');
                      setExtendReason('');
                    }}
                  />
                  <Button
                    title={lic.status === 'suspended' ? 'Reactivate' : 'Suspend'}
                    size="sm"
                    variant={lic.status === 'suspended' ? 'primary' : 'danger'}
                    onPress={() => {
                      setSuspendReason('');
                      setSuspendTarget({ lic, suspend: lic.status !== 'suspended' });
                    }}
                  />
                </View>
              </View>
            ))
          )}
        </Card>

        <AdminPaginationBar
          page={page}
          pageSize={PAGE_SIZE}
          totalCount={totalCount}
          hasMore={hasMore}
          loading={loading}
          onPageChange={setPage}
        />

        {/* Renewal History */}
        <Card>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
            Renewal & Activation History ({renewalSummary?.renewals.length ?? 0})
          </Text>
          {!renewalSummary || renewalSummary.renewals.length === 0 ? (
            <Text style={{ fontSize: 12, color: colors.textMuted }}>No renewal records yet.</Text>
          ) : (
            renewalSummary.renewals.map((r) => (
              <View key={r.id} style={[styles.licRow, { borderBottomColor: colors.border }]}>
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 12, fontWeight: '700', color: colors.textPrimary }}>
                    {r.shop_name} • {r.plan_name} ({r.renewal_mode.replace('_', ' ').toUpperCase()})
                  </Text>
                  <Text style={{ fontSize: 11, color: colors.textMuted }}>
                    New Window: {r.new_start_date.slice(0, 10)} → {r.new_expiry_date.slice(0, 10)} • Paid: {formatMoney(r.amount_paid, 'INR')} {r.reason ? `• ${r.reason}` : ''}
                  </Text>
                </View>
              </View>
            ))
          )}
        </Card>

        <AdminPaginationBar
          page={page}
          pageSize={PAGE_SIZE}
          totalCount={totalCount}
          hasMore={hasMore}
          loading={loading}
          onPageChange={setPage}
        />
      </View>

      {/* Edit Price Modal */}
      <KeyboardSafeModal
        visible={Boolean(editingPlan)}
        variant="center"
        animationType="fade"
        onRequestClose={() => setEditingPlan(null)}
      >
        {editingPlan ? (
          <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
              Edit Price: {editingPlan.name} ({editingPlan.duration_days} Days)
            </Text>
            <Input
              label="New Plan Price (INR) *"
              value={newPriceText}
              onChangeText={setNewPriceText}
              keyboardType="numeric"
            />
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Button title="Cancel" variant="outline" onPress={() => setEditingPlan(null)} style={{ flex: 1 }} />
              <Button title="Save Price" onPress={handleSavePlanPrice} loading={savingPrice} style={{ flex: 1 }} />
            </View>
          </View>
        ) : null}
      </KeyboardSafeModal>

      {/* Manual Extend Modal */}
      <KeyboardSafeModal
        visible={Boolean(extendTarget)}
        variant="center"
        animationType="fade"
        onRequestClose={() => setExtendTarget(null)}
      >
        {extendTarget ? (
          <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 6 }]}>
              Extend Validity: {extendTarget.license_code}
            </Text>
            <Text style={{ fontSize: 12, color: colors.textMuted, marginBottom: 10 }}>
              Current Expiry: {extendTarget.expiry_date.slice(0, 10)}
            </Text>
            <Input label="Extra Days *" value={extendDays} onChangeText={setExtendDays} keyboardType="numeric" />
            <Input label="Audit Reason *" value={extendReason} onChangeText={setExtendReason} placeholder="e.g. Goodwill extension for onboarding delay" multiline />
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Button title="Cancel" variant="outline" onPress={() => setExtendTarget(null)} style={{ flex: 1 }} />
              <Button title="Apply Extension" onPress={handleExtend} loading={busyAction} style={{ flex: 1 }} />
            </View>
          </View>
        ) : null}
      </KeyboardSafeModal>

      {/* Suspend / Reactivate Modal */}
      <KeyboardSafeModal
        visible={Boolean(suspendTarget)}
        variant="center"
        animationType="fade"
        onRequestClose={() => setSuspendTarget(null)}
      >
        {suspendTarget ? (
          <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
              {suspendTarget.suspend ? 'Suspend License' : 'Reactivate License'} ({suspendTarget.lic.license_code})
            </Text>
            <Input label="Reason *" value={suspendReason} onChangeText={setSuspendReason} placeholder="Enter audit reason..." multiline />
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Button title="Cancel" variant="outline" onPress={() => setSuspendTarget(null)} style={{ flex: 1 }} />
              <Button
                title="Confirm"
                variant={suspendTarget.suspend ? 'danger' : 'primary'}
                onPress={handleConfirmSuspend}
                loading={busyAction}
                style={{ flex: 1 }}
              />
            </View>
          </View>
        ) : null}
      </KeyboardSafeModal>
    </AdminShell>
  );
}

function StatChip({ label, val }: { label: string; val: number }) {
  const { colors } = useAppTheme();
  return (
    <View style={[styles.statChip, { backgroundColor: colors.surfaceMuted, borderColor: colors.border }]}>
      <Text style={{ fontSize: 11, color: colors.textMuted }}>{label}</Text>
      <Text style={[Typography.h3, { color: colors.textPrimary, marginTop: 2 }]}>{val}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  planGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  planBox: {
    flexGrow: 1,
    flexBasis: 170,
    padding: 12,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  renewalGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  statChip: {
    flexGrow: 1,
    flexBasis: 140,
    padding: 10,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  licRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 10,
    borderBottomWidth: 1,
    gap: 10,
    flexWrap: 'wrap',
  },
  modalCard: {
    width: '100%',
    maxWidth: 440,
    alignSelf: 'center',
    borderRadius: Radii.xl,
    borderWidth: 1,
    padding: Spacing.lg,
  },
});
