import { Building2, RefreshCw } from 'lucide-react-native';
import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { AdminCloudStatusBar, AdminPaginationBar } from '@/components/admin/AdminListControls';
import { AdminShell } from '@/components/admin/AdminShell';
import { Badge, Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { EmptyState } from '@/components/ui/EmptyState';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { KeyboardSafeModal } from '@/components/ui/KeyboardSafeModal';
import { SearchBar } from '@/components/ui/SearchBar';
import { Radii, Spacing, Typography } from '@/constants/theme';
import {
  getShopFullDetail,
  listShopsWithLicenseStatusPage,
  setShopAccountStatus,
  updatePermittedShopInfo,
  type ShopWithLicenseSummary,
} from '@/database/repositories/adminRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useAdminStore } from '@/stores/adminStore';
import { useToastStore } from '@/stores/toastStore';

const STATUS_FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'trial', label: 'Trial' },
  { id: 'expiring_soon', label: 'Expiring Soon' },
  { id: 'expired', label: 'Expired' },
  { id: 'suspended', label: 'Suspended' },
] as const;

export default function AdminShopsScreen() {
  const { colors } = useAppTheme();
  const session = useAdminStore((s) => s.session);
  const showToast = useToastStore((s) => s.show);

  const [rows, setRows] = useState<ShopWithLicenseSummary[]>([]);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [page, setPage] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [dataSource, setDataSource] = useState<'supabase' | 'sqlite_cache'>('sqlite_cache');
  const [cloudWarning, setCloudWarning] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedDetail, setSelectedDetail] = useState<Awaited<ReturnType<typeof getShopFullDetail>>>(null);

  const [editShopName, setEditShopName] = useState('');
  const [editOwnerName, setEditOwnerName] = useState('');
  const [editCategory, setEditCategory] = useState('');
  const [editAddress, setEditAddress] = useState('');
  const [editEmail, setEditEmail] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  const [statusTarget, setStatusTarget] = useState<{
    shopId: string;
    shopName: string;
    nextStatus: 'active' | 'suspended';
  } | null>(null);
  const [statusReason, setStatusReason] = useState('');
  const [busyStatus, setBusyStatus] = useState(false);

  const PAGE_SIZE = 20;

  const loadShops = useCallback(async (targetPage = page) => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await listShopsWithLicenseStatusPage({
        page: targetPage,
        pageSize: PAGE_SIZE,
        search,
        statusFilter,
      });
      setRows(res.items);
      setTotalCount(res.totalCount);
      setHasMore(res.hasMore);
      setDataSource(res.source);
      setCloudWarning(res.warning ?? null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load shops');
    } finally {
      setLoading(false);
    }
  }, [page, search, statusFilter]);

  useEffect(() => {
    if (session?.role !== 'super_admin') return;
    let active = true;
    listShopsWithLicenseStatusPage({
      page,
      pageSize: PAGE_SIZE,
      search,
      statusFilter,
    })
      .then((res) => {
        if (!active) return;
        setLoadError(null);
        setRows(res.items);
        setTotalCount(res.totalCount);
        setHasMore(res.hasMore);
        setDataSource(res.source);
        setCloudWarning(res.warning ?? null);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setLoadError(err instanceof Error ? err.message : 'Unable to load shops');
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [page, search, session?.role, statusFilter]);

  const openDetail = async (shopId: string) => {
    try {
      const detail = await getShopFullDetail(shopId);
      if (!detail) return;
      setSelectedDetail(detail);
      setEditShopName(detail.shop.shop_name);
      setEditOwnerName(detail.shop.owner_name);
      setEditCategory(detail.shop.category);
      setEditAddress(detail.shop.address ?? '');
      setEditEmail(detail.shop.email ?? '');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Failed to load shop details');
    }
  };

  const handleSaveShopInfo = async () => {
    if (!selectedDetail || !session) return;
    setSavingEdit(true);
    try {
      await updatePermittedShopInfo({
        actor: { id: session.userId, label: session.fullName, role: session.role },
        shopId: selectedDetail.shop.id,
        shopName: editShopName,
        ownerName: editOwnerName,
        category: editCategory,
        address: editAddress,
        email: editEmail,
      });
      await loadShops();
      await openDetail(selectedDetail.shop.id);
      showToast('success', 'Permitted shop info updated and logged');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Update failed');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleConfirmAccountStatus = async () => {
    if (!statusTarget || !session) return;
    if (!statusReason.trim()) {
      showToast('error', 'Enter a reason for audit trail');
      return;
    }
    setBusyStatus(true);
    try {
      await setShopAccountStatus({
        actor: { id: session.userId, label: session.fullName, role: session.role },
        shopId: statusTarget.shopId,
        status: statusTarget.nextStatus,
        reason: statusReason,
      });
      setStatusTarget(null);
      setStatusReason('');
      await loadShops();
      if (selectedDetail?.shop.id === statusTarget.shopId) {
        await openDetail(statusTarget.shopId);
      }
      showToast(
        'success',
        statusTarget.nextStatus === 'suspended' ? 'Shop suspended cleanly' : 'Shop reactivated',
      );
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Status update failed');
    } finally {
      setBusyStatus(false);
    }
  };

  return (
    <AdminShell
      title="Shop Management"
      subtitle="Search shops, inspect licenses & payment history, edit permitted details, or suspend/reactivate (deletion blocked)"
      headerAction={
        <Button
          title="Refresh"
          variant="outline"
          size="sm"
          icon={<RefreshCw size={14} color={colors.textPrimary} />}
          onPress={() => loadShops(page)}
          loading={loading}
        />
      }
    >
      <View style={{ gap: Spacing.md }}>
        <AdminCloudStatusBar source={dataSource} warning={cloudWarning} error={loadError} />

        <SearchBar
          value={search}
          onChangeText={(txt) => {
            setPage(0);
            setSearch(txt);
          }}
          placeholder="Search Shop Name, Shop ID, Owner, Phone or GSTIN..."
        />

        <View style={styles.chipRow}>
          {STATUS_FILTERS.map((f) => {
            const active = statusFilter === f.id;
            return (
              <Pressable
                key={f.id}
                onPress={() => {
                  setPage(0);
                  setStatusFilter(f.id);
                }}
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
                  {f.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {rows.length === 0 ? (
          <EmptyState
            icon={<Building2 size={24} color={colors.textMuted} />}
            title="No matching shops found"
            description="Registered shops appear once submitted via Registration Approval or onboarding."
          />
        ) : (
          rows.map((item) => {
            const { shop, latestLicense, effectiveLicenseStatus, remainingDays, latestPaymentStatus } = item;
            return (
              <Card key={shop.id}>
                <View style={styles.topRow}>
                  <View style={{ flex: 1 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <Text style={[Typography.h3, { color: colors.textPrimary }]}>{shop.shop_name}</Text>
                      <Badge label={shop.shop_code} tone="neutral" />
                      <Badge
                        label={effectiveLicenseStatus.toUpperCase()}
                        tone={
                          effectiveLicenseStatus === 'active'
                            ? 'success'
                            : effectiveLicenseStatus === 'suspended' || effectiveLicenseStatus === 'expired'
                              ? 'danger'
                              : 'warning'
                        }
                      />
                    </View>
                    <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 4 }}>
                      Owner: {shop.owner_name} • {shop.phone} {shop.email ? `• ${shop.email}` : ''}
                    </Text>
                    <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 2 }}>
                      {shop.category} • {shop.address || 'No address'} • Registered by: {shop.registered_by_name || shop.registered_by_role} ({shop.registration_date.slice(0, 10)})
                    </Text>
                    <Text style={{ fontSize: 11, color: colors.textSecondary, marginTop: 4 }}>
                      Plan: <Text style={{ fontWeight: '700' }}>{latestLicense?.plan_name ?? (shop.trial_expires_at ? '7-Day Trial' : 'None')}</Text>
                      {' • '}Start: {(latestLicense?.start_date ?? shop.trial_started_at)?.slice(0, 10) ?? '-'}
                      {' • '}Expiry: {(latestLicense?.expiry_date ?? shop.trial_expires_at)?.slice(0, 10) ?? '-'}
                      {remainingDays > 0 ? ` (${remainingDays}d left)` : ''}
                      {latestPaymentStatus ? ` • Latest Pay: ${latestPaymentStatus.toUpperCase()}` : ''}
                    </Text>
                  </View>

                  <View style={{ flexDirection: 'row', gap: 8 }}>
                    <Button
                      title="Details"
                      size="sm"
                      variant="outline"
                      onPress={() => openDetail(shop.id)}
                    />
                    <Button
                      title={shop.account_status === 'suspended' ? 'Reactivate' : 'Suspend'}
                      size="sm"
                      variant={shop.account_status === 'suspended' ? 'primary' : 'danger'}
                      onPress={() => {
                        setStatusReason('');
                        setStatusTarget({
                          shopId: shop.id,
                          shopName: shop.shop_name,
                          nextStatus: shop.account_status === 'suspended' ? 'active' : 'suspended',
                        });
                      }}
                    />
                  </View>
                </View>
              </Card>
            );
          })
        )}

        <AdminPaginationBar
          page={page}
          pageSize={PAGE_SIZE}
          totalCount={totalCount}
          hasMore={hasMore}
          loading={loading}
          onPageChange={setPage}
        />
      </View>

      {/* Shop Detail & Edit Modal */}
      <KeyboardSafeModal
        visible={Boolean(selectedDetail)}
        variant="center"
        animationType="fade"
        onRequestClose={() => setSelectedDetail(null)}
      >
        {selectedDetail ? (
          <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <KeyboardAwareScrollView>
              <View style={styles.topRow}>
                <View>
                  <Text style={[Typography.h2, { color: colors.textPrimary }]}>
                    {selectedDetail.shop.shop_name}
                  </Text>
                  <Text style={{ fontSize: 12, color: colors.textMuted }}>
                    {selectedDetail.shop.shop_code} • Phone: {selectedDetail.shop.phone}
                  </Text>
                </View>
                <Button title="Close" variant="outline" size="sm" onPress={() => setSelectedDetail(null)} />
              </View>

              <Text style={[Typography.micro, { color: colors.textMuted, marginTop: 14, marginBottom: 6 }]}>
                EDIT PERMITTED SHOP PROFILE FIELDS
              </Text>
              <Input label="Shop Name" value={editShopName} onChangeText={setEditShopName} />
              <Input label="Owner Name" value={editOwnerName} onChangeText={setEditOwnerName} />
              <Input label="Category" value={editCategory} onChangeText={setEditCategory} />
              <Input label="Address" value={editAddress} onChangeText={setEditAddress} />
              <Input label="Email" value={editEmail} onChangeText={setEditEmail} autoCapitalize="none" />
              <Button
                title="Save Permitted Changes"
                onPress={handleSaveShopInfo}
                loading={savingEdit}
                fullWidth
              />

              <Text style={[Typography.micro, { color: colors.textMuted, marginTop: 16, marginBottom: 6 }]}>
                LICENSE HISTORY ({selectedDetail.licenses.length})
              </Text>
              {selectedDetail.licenses.length === 0 ? (
                <Text style={{ fontSize: 12, color: colors.textMuted }}>No licenses recorded yet.</Text>
              ) : (
                selectedDetail.licenses.map((lic) => (
                  <View key={lic.id} style={[styles.subRow, { borderBottomColor: colors.border }]}>
                    <Text style={{ fontSize: 12, fontWeight: '700', color: colors.textPrimary }}>
                      {lic.license_code} • {lic.plan_name} ({lic.status.toUpperCase()})
                    </Text>
                    <Text style={{ fontSize: 11, color: colors.textMuted }}>
                      {lic.start_date.slice(0, 10)} → {lic.expiry_date.slice(0, 10)} • Paid: {formatMoney(lic.amount_paid, 'INR')} • Ref: {lic.payment_reference ?? '-'}
                    </Text>
                  </View>
                ))
              )}

              <Text style={[Typography.micro, { color: colors.textMuted, marginTop: 14, marginBottom: 6 }]}>
                PAYMENT ORDERS ({selectedDetail.orders.length})
              </Text>
              {selectedDetail.orders.length === 0 ? (
                <Text style={{ fontSize: 12, color: colors.textMuted }}>No payment orders submitted.</Text>
              ) : (
                selectedDetail.orders.map((ord) => (
                  <View key={ord.id} style={[styles.subRow, { borderBottomColor: colors.border }]}>
                    <Text style={{ fontSize: 12, fontWeight: '700', color: colors.textPrimary }}>
                      {ord.order_id} • {ord.plan_name} ({ord.payment_status.toUpperCase()})
                    </Text>
                    <Text style={{ fontSize: 11, color: colors.textMuted }}>
                      Expected {formatMoney(ord.expected_amount, 'INR')} • Submitted {formatMoney(ord.submitted_amount, 'INR')} • UTR: {ord.utr_number ?? 'Not submitted'}
                    </Text>
                  </View>
                ))
              )}
            </KeyboardAwareScrollView>
          </View>
        ) : null}
      </KeyboardSafeModal>

      {/* Suspend / Reactivate Confirmation Dialog */}
      <KeyboardSafeModal
        visible={Boolean(statusTarget)}
        variant="center"
        animationType="fade"
        onRequestClose={() => setStatusTarget(null)}
      >
        {statusTarget ? (
          <View style={[styles.reasonModal, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <Text style={[Typography.h3, { color: colors.textPrimary }]}>
              {statusTarget.nextStatus === 'suspended' ? 'Suspend Shop Account' : 'Reactivate Shop Account'}
            </Text>
            <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 6, marginBottom: 12 }}>
              Target: <Text style={{ fontWeight: '700' }}>{statusTarget.shopName}</Text>. Business data is preserved and never deleted.
            </Text>
            <Input
              label="Audit Reason *"
              placeholder="Enter reason for suspension or reactivation..."
              value={statusReason}
              onChangeText={setStatusReason}
              multiline
            />
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Button title="Cancel" variant="outline" onPress={() => setStatusTarget(null)} style={{ flex: 1 }} />
              <Button
                title={statusTarget.nextStatus === 'suspended' ? 'Confirm Suspend' : 'Confirm Reactivate'}
                variant={statusTarget.nextStatus === 'suspended' ? 'danger' : 'primary'}
                onPress={handleConfirmAccountStatus}
                loading={busyStatus}
                style={{ flex: 1 }}
              />
            </View>
          </View>
        ) : null}
      </KeyboardSafeModal>

      <ConfirmDialog
        visible={false}
        title=""
        message=""
        onConfirm={() => undefined}
        onCancel={() => undefined}
      />
    </AdminShell>
  );
}

const styles = StyleSheet.create({
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  filterChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  topRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: 12,
    flexWrap: 'wrap',
  },
  modalCard: {
    width: '100%',
    maxWidth: 640,
    maxHeight: '90%',
    alignSelf: 'center',
    borderRadius: Radii.xl,
    borderWidth: 1,
    padding: Spacing.lg,
  },
  reasonModal: {
    width: '100%',
    maxWidth: 420,
    alignSelf: 'center',
    borderRadius: Radii.xl,
    borderWidth: 1,
    padding: Spacing.lg,
  },
  subRow: {
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
});
