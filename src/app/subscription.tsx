import { router, type Href } from 'expo-router';
import { CheckCircle2, Clock, CloudOff, DownloadCloud, LifeBuoy, LogOut, RefreshCw, ShieldCheck } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import Svg, { Rect } from 'react-native-svg';
import { Badge, Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { Screen } from '@/components/ui/Screen';
import { ShopRouteGuard, StaffAccessDeniedScreen } from '@/components/ui/ShopRouteGuard';
import { Radii, Spacing, Typography } from '@/constants/theme';
import {
  confirmPaymentOrderPriceChange,
  createPaymentOrder,
  createSupportTicket,
  getCurrentActiveAppRelease,
  getPaymentOrderById,
  getShopFullDetail,
  listPricingPlans,
  listShopsWithLicenseStatus,
  listSupportTickets,
  refreshPricingPlansFromSupabase,
  submitPaymentOrderProof,
  submitShopRegistration,
  syncPendingPaymentOrders,
  syncPendingShopRegistrations,
  type PaymentOrderSyncResult,
} from '@/database/repositories/adminRepo';
import { pullShopkeeperCloudEntitlement, pullShopkeeperCloudEntitlementForAccount } from '@/services/adminCloudService';
import { logoutUser, refreshActiveShopEntitlement } from '@/services/authService';
import { isSupabaseConfigured } from '@/services/supabase';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import {
  applyCompatibleOtaUpdate,
  downloadAndInstallAndroidApk,
  evaluateReleaseAgainstInstalled,
  fetchPublishedReleaseManifest,
  getInstalledAppMetadata,
  type UpdateEvaluationResult,
} from '@/services/appUpdateService';
import { evaluateShopEntitlement, normalizeTrialPhone } from '@/services/licensingService';
import { buildUpiQrMatrix } from '@/services/upiService';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import type {
  PaymentOrderRecord,
  PricingPlanRecord,
  ShopRecord,
  SupportTicketRecord,
} from '@/types/database';

const PLATFORM_MERCHANT_UPI_FALLBACK = '9149155095@ibl';

export default function ShopSubscriptionAndUpdatesScreen() {
  const { colors } = useAppTheme();
  const showToast = useToastStore((s) => s.show);
  const business = useAuthStore((s) => s.business);
  const user = useAuthStore((s) => s.user);
  const activeStaff = useAuthStore((s) => s.activeStaff);
  const installedMeta = getInstalledAppMetadata();

  const [shop, setShop] = useState<ShopRecord | null>(null);
  const [plans, setPlans] = useState<PricingPlanRecord[]>([]);
  const [serverUpiVpa, setServerUpiVpa] = useState<string>(PLATFORM_MERCHANT_UPI_FALLBACK);
  const [orders, setOrders] = useState<PaymentOrderRecord[]>([]);
  const [tickets, setTickets] = useState<SupportTicketRecord[]>([]);
  const [latestLic, setLatestLic] = useState<Awaited<ReturnType<typeof listShopsWithLicenseStatus>>[number]['latestLicense']>(null);

  const [activeOrder, setActiveOrder] = useState<PaymentOrderRecord | null>(null);
  const [utrInput, setUtrInput] = useState('');
  const [amountInput, setAmountInput] = useState('');
  const [payerDetails, setPayerDetails] = useState('');
  const [submittingProof, setSubmittingProof] = useState(false);

  const [supportCategory, setSupportCategory] = useState('Billing / Payment');
  const [supportMsg, setSupportMsg] = useState('');
  const [sendingSupport, setSendingSupport] = useState(false);

  const [updateEval, setUpdateEval] = useState<UpdateEvaluationResult | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [syncingCloud, setSyncingCloud] = useState(false);
  const [cloudSyncNotice, setCloudSyncNotice] = useState<string | null>(null);

  const resolveShopAndLicense = useCallback(async () => {
    const matchesOwner = (s: { shop: ShopRecord }) =>
      !user || !s.shop.owner_user_id || s.shop.owner_user_id === user.id;

    let allShops = await listShopsWithLicenseStatus();
    let matched = allShops.find(
      (s) =>
        matchesOwner(s) &&
        ((business && s.shop.business_id === business.id) ||
          (user && s.shop.owner_user_id === user.id) ||
          (business && s.shop.phone === business.phone)),
    );
    if (!matched && user?.id) {
      await pullShopkeeperCloudEntitlementForAccount({
        ownerUserId: user.id,
        businessId: business?.id ?? null,
      }).catch(() => false);
      allShops = await listShopsWithLicenseStatus();
      matched = allShops.find(
        (s) =>
          matchesOwner(s) &&
          ((business && s.shop.business_id === business.id) ||
            s.shop.owner_user_id === user.id ||
            (business && s.shop.phone === business.phone)),
      );
    }
    if (matched) {
      return { shop: matched.shop, latestLicense: matched.latestLicense };
    }

    if (!business) return { shop: null, latestLicense: null };
    if (!normalizeTrialPhone(business.phone)) {
      return { shop: null, latestLicense: null };
    }
    const created = await submitShopRegistration({
      businessId: business.id,
      ownerUserId: user?.id ?? business.owner_id,
      shopName: business.name,
      ownerName: business.owner_name,
      phone: business.phone.trim(),
      email: business.email || user?.email || null,
      category: business.category,
      address: business.address,
      gstin: business.gstin,
      registeredById: user?.id ?? business.owner_id,
      registeredByRole: 'self',
      registeredByName: 'Self Registration',
    });
    return { shop: created.shop, latestLicense: null };
  }, [business, user]);

  const loadData = useCallback(async (): Promise<PaymentOrderSyncResult | null> => {
    const refreshRes = await refreshPricingPlansFromSupabase().catch(() => null);
    if (refreshRes?.serverVpa) {
      setServerUpiVpa(refreshRes.serverVpa);
    }
    const [planList, resolved] = await Promise.all([listPricingPlans(), resolveShopAndLicense()]);
    const syncRes = await syncPendingPaymentOrders().catch(
      (err): PaymentOrderSyncResult => ({
        status: 'partial',
        synced: 0,
        mismatched: 0,
        skipped: 0,
        mismatchedOrders: [],
        error: err instanceof Error ? err.message : 'Unable to sync payment orders to cloud.',
      }),
    );

    setPlans(planList);
    setShop(resolved.shop);
    setLatestLic(resolved.latestLicense);

    if (resolved.shop) {
      await pullShopkeeperCloudEntitlement(resolved.shop.id).catch(() => undefined);
      const [detail, tList, refreshedShopList] = await Promise.all([
        getShopFullDetail(resolved.shop.id),
        listSupportTickets(resolved.shop.id),
        listShopsWithLicenseStatus(),
      ]);
      const refreshedMatch = refreshedShopList.find((s) => s.shop.id === resolved.shop?.id);
      if (refreshedMatch) {
        setShop(refreshedMatch.shop);
        setLatestLic(refreshedMatch.latestLicense);
      }
      const nextOrders = detail?.orders ?? [];
      setOrders(nextOrders);
      setTickets(tList);
      setActiveOrder((prev) =>
        prev ? nextOrders.find((o) => o.id === prev.id) ?? prev : null,
      );

      const unsyncedCount = nextOrders.filter(
        (o) =>
          o.payment_status !== 'verified' &&
          o.payment_status !== 'rejected' &&
          o.sync_status !== 'synced',
      ).length;
      if (unsyncedCount > 0 || refreshedMatch?.shop.sync_status === 'failed') {
        setCloudSyncNotice(
          syncRes.error ||
            refreshedMatch?.shop.sync_error ||
            `${unsyncedCount} payment request(s) saved locally and awaiting cloud upload.`,
        );
      } else {
        setCloudSyncNotice(null);
      }
    } else if (user?.id) {
      await pullShopkeeperCloudEntitlementForAccount({
        ownerUserId: user.id,
        businessId: business?.id ?? null,
      }).catch(() => undefined);
    }
    await refreshActiveShopEntitlement({
      pullCloud: false,
      userId: user?.id ?? null,
      business,
    }).catch(() => undefined);
    return syncRes;
  }, [business, resolveShopAndLicense, user]);

  useEffect(() => {
    let active = true;
    (async () => {
      if (!active) return;
      await loadData();
    })();
    return () => {
      active = false;
    };
  }, [loadData]);

  const entitlement = useMemo(
    () =>
      evaluateShopEntitlement(shop, latestLic, undefined, {
        allowOfflineWorkspaceFallback: !isSupabaseConfigured,
      }),
    [latestLic, shop],
  );

  const upiUri = useMemo(() => {
    if (
      !activeOrder ||
      activeOrder.sync_validation_status === 'awaiting_server_validation' ||
      activeOrder.sync_validation_status === 'price_mismatch_confirmation_required'
    ) {
      return '';
    }
    return `upi://pay?pa=${encodeURIComponent(activeOrder.merchant_upi_id)}&pn=${encodeURIComponent('KarobarX Official')}&am=${activeOrder.expected_amount.toFixed(2)}&cu=INR&tn=${encodeURIComponent(activeOrder.order_id)}`;
  }, [activeOrder]);

  const qrMatrix = useMemo(() => (upiUri ? buildUpiQrMatrix(upiUri) : null), [upiUri]);

  const handleSelectPlan = async (plan: PricingPlanRecord) => {
    if (!shop) {
      showToast('error', 'Complete shop setup first.');
      return;
    }
    try {
      const ord = await createPaymentOrder({
        shopId: shop.id,
        planId: plan.id,
        merchantUpiId: serverUpiVpa || PLATFORM_MERCHANT_UPI_FALLBACK,
        isRenewal: Boolean(latestLic),
      });
      setActiveOrder(ord);
      setAmountInput(String(ord.expected_amount));
      setUtrInput('');
      setPayerDetails('');
      const syncRes = await loadData();
      const latest = await getPaymentOrderById(ord.id);
      if (
        latest?.sync_validation_status === 'awaiting_server_validation' ||
        ord.sync_validation_status === 'awaiting_server_validation'
      ) {
        showToast(
          'warning',
          `Order ${ord.order_id} created offline (awaiting server pricing check). Reconnect before submitting payment.`,
        );
      } else if (latest?.sync_validation_status === 'price_mismatch_confirmation_required') {
        showToast(
          'warning',
          latest.price_change_note || 'Server price updated. Confirm new amount before paying.',
        );
      } else if (latest?.sync_status === 'failed') {
        showToast(
          'warning',
          latest.price_change_note || syncRes?.error || `Order ${ord.order_id} saved locally; cloud sync pending.`,
        );
      } else {
        showToast('info', `Order ${ord.order_id} created. Pay ₹${ord.expected_amount} and submit UTR.`);
      }
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Unable to create order');
    }
  };

  const handleConfirmPriceChange = async (order: PaymentOrderRecord) => {
    const newPrice = Number(order.server_expected_amount ?? order.expected_amount);
    try {
      const updated = await confirmPaymentOrderPriceChange({
        paymentOrderId: order.id,
        confirmedAmount: newPrice,
      });
      await syncPendingPaymentOrders().catch(() => undefined);
      setActiveOrder(updated);
      if (!updated.utr_number) {
        setAmountInput(String(updated.expected_amount));
      }
      await loadData();
      showToast('success', `Confirmed updated amount ${formatMoney(updated.expected_amount, 'INR')}.`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Unable to confirm price change');
    }
  };

  const handleSubmitUtr = async () => {
    if (!activeOrder) return;
    const now = new Date();
    setSubmittingProof(true);
    try {
      const submitted = await submitPaymentOrderProof({
        paymentOrderId: activeOrder.id,
        utrNumber: utrInput,
        submittedAmount: Number(amountInput),
        paymentDate: now.toISOString().slice(0, 10),
        paymentTime: now.toISOString().slice(11, 16),
        payerDetails,
      });
      const syncRes = await syncPendingPaymentOrders().catch(
        (err): PaymentOrderSyncResult => ({
          status: 'partial',
          synced: 0,
          mismatched: 0,
          skipped: 1,
          mismatchedOrders: [],
          error: err instanceof Error ? err.message : 'Cloud sync failed.',
        }),
      );
      await loadData();
      const latestOrder = await getPaymentOrderById(submitted.id);

      if (
        latestOrder?.sync_validation_status === 'price_mismatch_confirmation_required' ||
        syncRes.status === 'mismatch_confirmation_required'
      ) {
        setActiveOrder(latestOrder ?? submitted);
        showToast(
          'warning',
          latestOrder?.price_change_note ||
            syncRes.error ||
            'Plan price changed on server. Confirm the updated price before re-submitting.',
        );
      } else if (latestOrder?.sync_status === 'synced') {
        setActiveOrder(null);
        showToast(
          'success',
          'UTR submitted & sent to KarobarX Super Admin! Status stays Pending Verification until verified.',
        );
      } else if (syncRes.status === 'offline' || syncRes.status === 'unconfigured') {
        setActiveOrder(null);
        showToast(
          'warning',
          syncRes.error ||
            'UTR saved locally on device, but not sent to cloud yet (offline). Connect & tap Retry Cloud Sync.',
        );
      } else {
        setActiveOrder(null);
        showToast(
          'error',
          latestOrder?.price_change_note ||
            syncRes.error ||
            'UTR saved locally, but cloud upload failed. Tap Retry Cloud Sync.',
        );
      }
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Submission failed');
    } finally {
      setSubmittingProof(false);
    }
  };

  const handleRetryCloudSync = async () => {
    setSyncingCloud(true);
    try {
      await syncPendingShopRegistrations().catch(() => undefined);
      const syncRes = await loadData();
      const latestOrders = shop
        ? (await getShopFullDetail(shop.id))?.orders ?? []
        : [];
      const stillUnsynced = latestOrders.filter(
        (o) =>
          o.payment_status !== 'verified' &&
          o.payment_status !== 'rejected' &&
          o.sync_status !== 'synced',
      );
      if (stillUnsynced.length === 0 && !syncRes?.error) {
        showToast('success', 'All payment requests synced to KarobarX Cloud.');
      } else {
        showToast(
          syncRes?.status === 'offline' || syncRes?.status === 'unconfigured' ? 'warning' : 'error',
          syncRes?.error ||
            stillUnsynced[0]?.price_change_note ||
            'Some payment requests are still pending cloud upload.',
        );
      }
    } finally {
      setSyncingCloud(false);
    }
  };

  const handleCheckUpdates = async () => {
    setCheckingUpdate(true);
    try {
      const rel = await fetchPublishedReleaseManifest(getCurrentActiveAppRelease);
      const res = evaluateReleaseAgainstInstalled(rel);
      setUpdateEval(res);
      if (res.status === 'up_to_date') {
        showToast('success', `KarobarX v${res.installedVersion} is up to date.`);
      }
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Update check failed');
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleSendSupport = async () => {
    if (!shop) return;
    setSendingSupport(true);
    try {
      await createSupportTicket({
        shopId: shop.id,
        shopName: shop.shop_name,
        customerName: shop.owner_name,
        phone: shop.phone,
        category: supportCategory,
        message: supportMsg,
      });
      setSupportMsg('');
      await loadData();
      showToast('success', 'Support request submitted.');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Could not send request');
    } finally {
      setSendingSupport(false);
    }
  };

  const isAccountSuspended =
    shop?.account_status === 'suspended' ||
    shop?.login_status === 'locked' ||
    entitlement.effectiveStatus === 'suspended';

  if (activeStaff && activeStaff.role !== 'owner') {
    return (
      <ShopRouteGuard allowWithoutBusiness allowWhenSuspended title="Plan & Billing">
        <StaffAccessDeniedScreen requiredPermission="owner_only" title="Plan & Billing" />
      </ShopRouteGuard>
    );
  }

  return (
    <ShopRouteGuard allowWithoutBusiness allowWhenSuspended title="Plan, License & Updates">
      <Screen title="Plan, License & Updates" showBack={!isAccountSuspended}>
      <KeyboardAwareScrollView contentContainerStyle={styles.scroll}>
        {/* Current License & Trial Status */}
        <Card style={{ marginBottom: Spacing.md }}>
          <View style={styles.rowBetween}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <ShieldCheck size={20} color={colors.primary} />
              <Text style={[Typography.h3, { color: colors.textPrimary }]}>
                {shop?.shop_name || business?.name || 'Your Shop'}
              </Text>
            </View>
            <Badge
              label={entitlement.effectiveStatus.toUpperCase()}
              tone={
                entitlement.effectiveStatus === 'active' || entitlement.effectiveStatus === 'trial'
                  ? 'success'
                  : entitlement.effectiveStatus === 'expiring_soon'
                    ? 'warning'
                    : 'danger'
              }
            />
          </View>
          <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 6 }}>
            Shop ID: {shop?.shop_code ?? 'Syncing'} • Remaining Validity: {entitlement.remainingDays} day(s)
          </Text>
          <Text style={{ fontSize: 12, color: colors.textPrimary, marginTop: 4 }}>
            {entitlement.statusMessage}
          </Text>
          <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 4 }}>
            Your billing, inventory, and khata records are always preserved locally and in cloud backups.
          </Text>
          <View style={{ flexDirection: 'row', gap: 8, marginTop: 12 }}>
            <Button
              title="Export Backup"
              variant="outline"
              size="sm"
              onPress={() => router.push('/settings/backup-export' as Href)}
              style={{ flex: 1 }}
            />
            {isAccountSuspended ? (
              <Button
                title="Sign Out"
                variant="ghost"
                size="sm"
                icon={<LogOut size={14} color={colors.danger} />}
                onPress={async () => {
                  await logoutUser();
                  router.replace('/(auth)/login');
                }}
                style={{ flex: 1 }}
              />
            ) : null}
          </View>
        </Card>

        {/* Official Private Version Plans */}
        <Card style={{ marginBottom: Spacing.md }}>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 4 }]}>
            KarobarX Plans (Private Version)
          </Text>
          <Text style={{ fontSize: 12, color: colors.textMuted, marginBottom: 12 }}>
            Renewing early adds the full plan duration after your current expiry date. Manual UPI verification applies.
          </Text>

          <View style={styles.planGrid}>
            {plans.map((plan) => (
              <View
                key={plan.id}
                style={[styles.planCard, { backgroundColor: colors.surfaceMuted, borderColor: colors.border }]}
              >
                <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary }}>{plan.name}</Text>
                <Text style={[Typography.h2, { color: colors.primary, marginTop: 4 }]}>
                  {formatMoney(plan.price_inr, 'INR')}
                </Text>
                <Text style={{ fontSize: 11, color: colors.textMuted, marginBottom: 8 }}>
                  {plan.duration_days} Days Validity
                </Text>
                <Button title="Select Plan" size="sm" onPress={() => handleSelectPlan(plan)} fullWidth />
              </View>
            ))}
          </View>
        </Card>

        {/* Active Order UPI Payment & UTR Submission */}
        {activeOrder ? (
          <Card style={{ marginBottom: Spacing.md, borderColor: colors.primary }}>
            <Text style={[Typography.h3, { color: colors.textPrimary }]}>
              Order {activeOrder.order_id}
            </Text>

            {activeOrder.sync_validation_status === 'awaiting_server_validation' ? (
              <View
                style={{
                  marginTop: 8,
                  marginBottom: 8,
                  padding: 10,
                  borderRadius: Radii.sm,
                  backgroundColor: colors.surfaceMuted,
                  borderWidth: 1,
                  borderColor: colors.warning,
                  gap: 8,
                }}
              >
                <Text style={{ fontSize: 12, fontWeight: '700', color: colors.warning }}>
                  Created Offline — Awaiting Server Pricing Validation
                </Text>
                <Text style={{ fontSize: 11, color: colors.textSecondary }}>
                  Plan: {activeOrder.plan_name} (Cached estimate {formatMoney(activeOrder.expected_amount, 'INR')}). Connect to the internet and validate live server pricing before paying or displaying the UPI QR.
                </Text>
                <Button title="Validate Price Online" size="sm" onPress={loadData} />
              </View>
            ) : activeOrder.sync_validation_status === 'price_mismatch_confirmation_required' ? (
              <View
                style={{
                  marginTop: 8,
                  marginBottom: 8,
                  padding: 10,
                  borderRadius: Radii.sm,
                  backgroundColor: colors.surfaceMuted,
                  borderWidth: 1,
                  borderColor: colors.danger,
                  gap: 8,
                }}
              >
                <Text style={{ fontSize: 12, fontWeight: '700', color: colors.danger }}>
                  Plan Price Changed — Confirmation Required
                </Text>
                <Text style={{ fontSize: 11, color: colors.textSecondary }}>
                  {activeOrder.price_change_note ||
                    `Server price changed from ${formatMoney(activeOrder.expected_amount, 'INR')} to ${formatMoney(Number(activeOrder.server_expected_amount ?? activeOrder.expected_amount), 'INR')}. Confirm the new amount before paying.`}
                </Text>
                <Button
                  title={`Confirm Updated Price (${formatMoney(Number(activeOrder.server_expected_amount ?? activeOrder.expected_amount), 'INR')})`}
                  size="sm"
                  onPress={() => handleConfirmPriceChange(activeOrder)}
                />
              </View>
            ) : (
              <>
                <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 4 }}>
                  Plan: {activeOrder.plan_name} • Exact Amount: {formatMoney(activeOrder.expected_amount, 'INR')} • UPI: {activeOrder.merchant_upi_id}
                </Text>
                {qrMatrix ? (
                  <View style={[styles.qrWrap, { backgroundColor: '#FFFFFF', borderColor: colors.border }]}>
                    <Svg width={150} height={150} viewBox={`0 0 ${qrMatrix.size} ${qrMatrix.size}`}>
                      {qrMatrix.modules.map((dark, idx) =>
                        dark ? (
                          <Rect
                            key={idx}
                            x={idx % qrMatrix.size}
                            y={Math.floor(idx / qrMatrix.size)}
                            width={1}
                            height={1}
                            fill="#0F172A"
                          />
                        ) : null,
                      )}
                    </Svg>
                  </View>
                ) : null}
              </>
            )}

            <Input
              label="Submitted Amount (INR) *"
              value={amountInput}
              onChangeText={setAmountInput}
              keyboardType="numeric"
            />
            <Input
              label="UPI UTR / Transaction Ref No. *"
              placeholder="e.g. 635412890123"
              value={utrInput}
              onChangeText={setUtrInput}
              autoCapitalize="characters"
            />
            <Input
              label="Payer Name / UPI Handle (Optional)"
              placeholder="e.g. Ramesh Kumar / ramesh@okaxis"
              value={payerDetails}
              onChangeText={setPayerDetails}
            />
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Button title="Cancel" variant="outline" onPress={() => setActiveOrder(null)} style={{ flex: 1 }} />
              <Button
                title="Submit UTR for Review"
                icon={<CheckCircle2 size={15} color="#FFFFFF" />}
                onPress={handleSubmitUtr}
                loading={submittingProof}
                disabled={
                  activeOrder.sync_validation_status === 'awaiting_server_validation' ||
                  activeOrder.sync_validation_status === 'price_mismatch_confirmation_required'
                }
                style={{ flex: 1 }}
              />
            </View>
          </Card>
        ) : null}

        {/* Recent Payment Orders */}
        {orders.length > 0 ? (
          <Card style={{ marginBottom: Spacing.md }}>
            <View style={[styles.rowBetween, { marginBottom: 8 }]}>
              <Text style={[Typography.h3, { color: colors.textPrimary }]}>
                Payment Orders & Status
              </Text>
              {orders.some(
                (o) =>
                  o.payment_status !== 'verified' &&
                  o.payment_status !== 'rejected' &&
                  o.sync_status !== 'synced',
              ) ? (
                <Button
                  title="Retry Cloud Sync"
                  size="sm"
                  variant="outline"
                  icon={<RefreshCw size={13} color={colors.textPrimary} />}
                  onPress={handleRetryCloudSync}
                  loading={syncingCloud}
                />
              ) : null}
            </View>
            {cloudSyncNotice ? (
              <View
                style={{
                  padding: 10,
                  borderRadius: Radii.sm,
                  backgroundColor: colors.warningSoft,
                  borderWidth: 1,
                  borderColor: colors.warning,
                  marginBottom: 8,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 8,
                }}
              >
                <CloudOff size={15} color={colors.warning} />
                <Text style={{ flex: 1, fontSize: 11, color: colors.textPrimary }}>
                  {cloudSyncNotice}
                </Text>
              </View>
            ) : null}
            {orders.map((ord) => (
              <View key={ord.id} style={[styles.listRow, { borderBottomColor: colors.border }]}>
                <View style={{ flex: 1 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <Text style={{ fontSize: 12, fontWeight: '700', color: colors.textPrimary }}>
                      {ord.order_id} • {ord.plan_name} ({formatMoney(ord.expected_amount, 'INR')})
                    </Text>
                    <Badge
                      label={
                        ord.sync_status === 'synced'
                          ? 'SENT TO ADMIN'
                          : ord.sync_status === 'failed'
                            ? 'SYNC FAILED'
                            : 'LOCAL PENDING'
                      }
                      tone={
                        ord.sync_status === 'synced'
                          ? 'success'
                          : ord.sync_status === 'failed'
                            ? 'danger'
                            : 'warning'
                      }
                    />
                  </View>
                  <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 2 }}>
                    UTR: {ord.utr_number ?? 'Not submitted'} • Status: {ord.payment_status.toUpperCase()}
                    {ord.sync_validation_status === 'awaiting_server_validation'
                      ? ' • Awaiting Server Validation'
                      : ord.sync_validation_status === 'price_mismatch_confirmation_required'
                        ? ' • Price Changed (Confirm Required)'
                        : ''}
                  </Text>
                  {ord.price_change_note ? (
                    <Text style={{ fontSize: 11, color: colors.danger, marginTop: 2 }}>{ord.price_change_note}</Text>
                  ) : null}
                  {ord.payment_status === 'info_requested' && ord.info_request_note ? (
                    <Text style={{ fontSize: 11, color: colors.warning, marginTop: 2 }}>Admin Note: {ord.info_request_note}</Text>
                  ) : null}
                  {ord.rejection_reason ? (
                    <Text style={{ fontSize: 11, color: colors.danger, marginTop: 2 }}>Reason: {ord.rejection_reason}</Text>
                  ) : null}
                </View>
                {ord.payment_status === 'pending' || ord.payment_status === 'info_requested' ? (
                  <Button
                    title="Submit UTR"
                    size="sm"
                    variant="outline"
                    onPress={() => {
                      setActiveOrder(ord);
                      setAmountInput(String(ord.expected_amount));
                      setUtrInput(ord.utr_number ?? '');
                      setPayerDetails(ord.payer_details ?? '');
                    }}
                  />
                ) : ord.sync_status !== 'synced' ? (
                  <Button
                    title="Retry Sync"
                    size="sm"
                    variant="outline"
                    onPress={handleRetryCloudSync}
                    loading={syncingCloud}
                  />
                ) : (
                  <Clock size={16} color={colors.textMuted} />
                )}
              </View>
            ))}
          </Card>
        ) : null}

        {/* Centralized App Update Check */}
        <Card style={{ marginBottom: Spacing.md }}>
          <View style={styles.rowBetween}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <DownloadCloud size={18} color={colors.primary} />
              <Text style={[Typography.h3, { color: colors.textPrimary }]}>App Update Check</Text>
            </View>
            <Button
              title="Check Now"
              size="sm"
              variant="outline"
              icon={<RefreshCw size={14} color={colors.textPrimary} />}
              onPress={handleCheckUpdates}
              loading={checkingUpdate}
            />
          </View>
          <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 6 }}>
            Installed Version: v{installedMeta.version} (Runtime: {installedMeta.runtimeVersion})
          </Text>
          {updateEval?.release && updateEval.status !== 'up_to_date' ? (
            <View style={{ marginTop: 10, gap: 8 }}>
              <Text style={{ fontSize: 12, fontWeight: '700', color: colors.primary }}>
                New Release Available: v{updateEval.release.version} ({updateEval.status.toUpperCase()})
              </Text>
              <Text style={{ fontSize: 12, color: colors.textSecondary }}>{updateEval.release.release_notes}</Text>
              <Button
                title={updateEval.canApplyOta ? 'Apply Compatible OTA Update' : 'Download & Install APK'}
                onPress={async () => {
                  try {
                    if (!updateEval.release) return;
                    if (updateEval.canApplyOta) {
                      const out = await applyCompatibleOtaUpdate(updateEval.release);
                      showToast(out.applied ? 'success' : 'info', out.message);
                    } else {
                      const out = await downloadAndInstallAndroidApk(updateEval.release);
                      showToast('success', out.message);
                    }
                  } catch (err) {
                    showToast('error', err instanceof Error ? err.message : 'Update failed');
                  }
                }}
              />
            </View>
          ) : null}
        </Card>

        {/* Customer Support Request */}
        <Card style={{ marginBottom: Spacing.xl }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <LifeBuoy size={18} color={colors.primary} />
            <Text style={[Typography.h3, { color: colors.textPrimary }]}>Contact KarobarX Support</Text>
          </View>
          <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
            {['Billing / Payment', 'License Activation', 'App Update', 'Technical Issue'].map((cat) => {
              const active = supportCategory === cat;
              return (
                <Pressable
                  key={cat}
                  onPress={() => setSupportCategory(cat)}
                  style={[
                    styles.catChip,
                    {
                      backgroundColor: active ? colors.primarySoft : colors.surfaceMuted,
                      borderColor: active ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 11, fontWeight: '600', color: active ? colors.primary : colors.textSecondary }}>
                    {cat}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Input
            label="Describe Your Request"
            placeholder="Include Order ID / UTR or issue details..."
            value={supportMsg}
            onChangeText={setSupportMsg}
            multiline
          />
          <Button title="Send Support Request" onPress={handleSendSupport} loading={sendingSupport} fullWidth />

          {tickets.map((t) => (
            <View key={t.id} style={[styles.listRow, { borderBottomColor: colors.border, marginTop: 10 }]}>
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 12, fontWeight: '700', color: colors.textPrimary }}>
                  {t.ticket_code} • {t.status.toUpperCase()}
                </Text>
                <Text style={{ fontSize: 12, color: colors.textSecondary }}>{t.message}</Text>
                {t.admin_reply ? (
                  <Text style={{ fontSize: 11, color: colors.primary, marginTop: 2 }}>Reply: {t.admin_reply}</Text>
                ) : null}
              </View>
            </View>
          ))}
        </Card>

        <Button
          title="Back to Settings"
          variant="ghost"
          onPress={() => router.back()}
        />
        <ScrollView />
      </KeyboardAwareScrollView>
      </Screen>
    </ShopRouteGuard>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: Spacing.md, paddingBottom: 36 },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  planGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  planCard: {
    flexGrow: 1,
    flexBasis: 150,
    padding: 12,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  qrWrap: {
    alignSelf: 'center',
    padding: 10,
    borderRadius: Radii.md,
    borderWidth: 1,
    marginVertical: 12,
  },
  listRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 8,
    borderBottomWidth: 1,
    gap: 8,
  },
  catChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
});
