import { useFocusEffect } from 'expo-router';
import { ClipboardCheck, Plus, RefreshCw } from 'lucide-react-native';
import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { AdminCloudStatusBar, AdminPaginationBar } from '@/components/admin/AdminListControls';
import { AdminShell } from '@/components/admin/AdminShell';
import { Badge, Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { KeyboardSafeModal } from '@/components/ui/KeyboardSafeModal';
import { SearchBar } from '@/components/ui/SearchBar';
import { BUSINESS_CATEGORIES } from '@/constants/categories';
import { Radii, Spacing, Typography } from '@/constants/theme';
import {
  approveRegistration,
  listRegistrationsPage,
  rejectRegistration,
  requestRegistrationInfo,
  submitShopRegistration,
} from '@/database/repositories/adminRepo';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useAdminStore } from '@/stores/adminStore';
import { useToastStore } from '@/stores/toastStore';
import type { ShopRegistrationRecord, ShopRegistrationStatus } from '@/types/database';

const REG_FILTERS: { id: ShopRegistrationStatus | 'all'; label: string }[] = [
  { id: 'pending', label: 'Pending' },
  { id: 'info_requested', label: 'Info Requested' },
  { id: 'approved', label: 'Approved' },
  { id: 'rejected', label: 'Rejected' },
  { id: 'all', label: 'All' },
];

export default function AdminRegistrationsScreen() {
  const { colors } = useAppTheme();
  const session = useAdminStore((s) => s.session);
  const showToast = useToastStore((s) => s.show);
  const isSalesman = session?.role === 'salesman';

  const [filter, setFilter] = useState<ShopRegistrationStatus | 'all'>('pending');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [dataSource, setDataSource] = useState<'supabase' | 'sqlite_cache'>('sqlite_cache');
  const [cloudWarning, setCloudWarning] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [rows, setRows] = useState<ShopRegistrationRecord[]>([]);
  const [showNewModal, setShowNewModal] = useState(false);

  const PAGE_SIZE = 20;

  const [shopName, setShopName] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [category, setCategory] = useState<string>(BUSINESS_CATEGORIES[0]);
  const [address, setAddress] = useState('');
  const [gstin, setGstin] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const [actionTarget, setActionTarget] = useState<{
    reg: ShopRegistrationRecord;
    kind: 'reject' | 'info';
  } | null>(null);
  const [actionNote, setActionNote] = useState('');
  const [actionBusy, setActionBusy] = useState(false);

  const fetchRegistrations = useCallback(async () => {
    if (!session) return null;
    return listRegistrationsPage({
      page,
      pageSize: PAGE_SIZE,
      statusFilter: filter,
      search,
      salesmanOnly: isSalesman,
    });
  }, [filter, isSalesman, page, search, session]);

  const loadData = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetchRegistrations();
      if (!res) return;
      setRows(res.items);
      setTotalCount(res.totalCount);
      setHasMore(res.hasMore);
      setDataSource(res.source);
      setCloudWarning(res.warning ?? null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load registrations');
    } finally {
      setLoading(false);
    }
  }, [fetchRegistrations]);

  useEffect(() => {
    let active = true;
    fetchRegistrations()
      .then((res) => {
        if (!active || !res) return;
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
        setLoadError(err instanceof Error ? err.message : 'Failed to load registrations');
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [fetchRegistrations]);

  useFocusEffect(
    useCallback(() => {
      if (!session) return;
      void loadData();
    }, [loadData, session]),
  );

  const handleSubmitNew = async () => {
    if (!shopName.trim() || !ownerName.trim() || phone.trim().length < 8) {
      showToast('error', 'Shop name, owner name, and valid mobile number are required');
      return;
    }
    setSubmitting(true);
    try {
      const res = await submitShopRegistration({
        shopName,
        ownerName,
        phone,
        email,
        category,
        address,
        gstin,
        registeredById: session?.userId ?? null,
        registeredByName: session?.fullName ?? 'Admin',
        registeredByRole: session?.role === 'salesman' ? 'salesman' : 'super_admin',
      });
      setShowNewModal(false);
      setShopName('');
      setOwnerName('');
      setPhone('');
      setEmail('');
      setAddress('');
      setGstin('');
      await loadData();
      showToast(
        res.registration.duplicate_check_status === 'clear' ? 'success' : 'warning',
        `Submitted ${res.registration.registration_code} (Dup check: ${res.registration.duplicate_check_status})`,
      );
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Submission failed');
    } finally {
      setSubmitting(false);
    }
  };

  const handleApprove = async (reg: ShopRegistrationRecord) => {
    if (!session || isSalesman) return;
    setActionBusy(true);
    try {
      const out = await approveRegistration({
        actor: { id: session.userId, label: session.fullName, role: session.role },
        registrationId: reg.id,
        grantSevenDayTrial: true,
      });
      await loadData();
      showToast('success', `${reg.shop_name} approved • ${out.trialNote}`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Approval failed');
    } finally {
      setActionBusy(false);
    }
  };

  const handleSubmitRejectOrInfo = async () => {
    if (!actionTarget || !session || isSalesman) return;
    if (!actionNote.trim()) {
      showToast('error', 'Please enter details/reason');
      return;
    }
    setActionBusy(true);
    try {
      const actor = { id: session.userId, label: session.fullName, role: session.role };
      if (actionTarget.kind === 'reject') {
        await rejectRegistration({
          actor,
          registrationId: actionTarget.reg.id,
          reason: actionNote,
        });
        showToast('info', `${actionTarget.reg.registration_code} rejected`);
      } else {
        await requestRegistrationInfo({
          actor,
          registrationId: actionTarget.reg.id,
          message: actionNote,
        });
        showToast('info', `Additional info requested for ${actionTarget.reg.registration_code}`);
      }
      setActionTarget(null);
      setActionNote('');
      await loadData();
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Action failed');
    } finally {
      setActionBusy(false);
    }
  };

  return (
    <AdminShell
      title="Registration Approval Management"
      subtitle={
        isSalesman
          ? 'Submit new shop registrations and monitor review status'
          : 'Review duplicate checks (mobile, GSTIN, shop identity), approve 7-day trial, reject, or request info'
      }
      requireSuperAdmin={false}
      headerAction={
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Button
            title="Refresh"
            size="sm"
            variant="outline"
            icon={<RefreshCw size={14} color={colors.textPrimary} />}
            onPress={loadData}
            loading={loading}
          />
          <Button
            title="New Registration"
            size="sm"
            icon={<Plus size={14} color="#FFFFFF" />}
            onPress={() => setShowNewModal(true)}
          />
        </View>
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
          placeholder="Search Shop, Reg Code, Owner, Phone, GSTIN..."
        />

        <View style={styles.chipRow}>
          {REG_FILTERS.map((f) => {
            const active = filter === f.id;
            return (
              <Pressable
                key={f.id}
                onPress={() => {
                  setPage(0);
                  setFilter(f.id);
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
            icon={<ClipboardCheck size={24} color={colors.textMuted} />}
            title="No registrations in this filter"
            description="Submit a shop registration or wait for self/salesman onboarding submissions."
          />
        ) : (
          rows.map((reg) => (
            <Card key={reg.id}>
              <View style={styles.topRow}>
                <View style={{ flex: 1 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <Text style={[Typography.h3, { color: colors.textPrimary }]}>{reg.shop_name}</Text>
                    <Badge label={reg.registration_code} tone="neutral" />
                    <Badge
                      label={reg.status.toUpperCase()}
                      tone={
                        reg.status === 'approved'
                          ? 'success'
                          : reg.status === 'rejected'
                            ? 'danger'
                            : 'warning'
                      }
                    />
                    <Badge
                      label={`DUP: ${reg.duplicate_check_status.toUpperCase()}`}
                      tone={
                        reg.duplicate_check_status === 'clear'
                          ? 'success'
                          : reg.duplicate_check_status === 'exact_match'
                            ? 'danger'
                            : 'warning'
                      }
                    />
                  </View>

                  <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 4 }}>
                    Owner: {reg.owner_name} • {reg.phone} {reg.email ? `• ${reg.email}` : ''}
                  </Text>
                  <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 2 }}>
                    Category: {reg.category} {reg.gstin ? `• GSTIN: ${reg.gstin}` : ''} • Address: {reg.address || '-'}
                  </Text>
                  <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 2 }}>
                    Registered By: {reg.registered_by_name || reg.registered_by_role} • Date: {reg.created_at.slice(0, 10)}
                  </Text>
                  {reg.duplicate_match_notes ? (
                    <Text
                      style={{
                        fontSize: 11,
                        color: reg.duplicate_check_status === 'clear' ? colors.textMuted : colors.warning,
                        marginTop: 4,
                      }}
                    >
                      Duplicate Check: {reg.duplicate_match_notes}
                    </Text>
                  ) : null}
                  {reg.info_request_message ? (
                    <Text style={{ fontSize: 11, color: colors.info, marginTop: 4 }}>
                      Info Requested: {reg.info_request_message}
                    </Text>
                  ) : null}
                  {reg.rejection_reason ? (
                    <Text style={{ fontSize: 11, color: colors.danger, marginTop: 4 }}>
                      Rejection Reason: {reg.rejection_reason}
                    </Text>
                  ) : null}
                </View>

                {!isSalesman && (reg.status === 'pending' || reg.status === 'info_requested') ? (
                  <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
                    <Button
                      title="Approve"
                      size="sm"
                      onPress={() => handleApprove(reg)}
                      loading={actionBusy}
                    />
                    <Button
                      title="Request Info"
                      size="sm"
                      variant="outline"
                      onPress={() => {
                        setActionNote('');
                        setActionTarget({ reg, kind: 'info' });
                      }}
                    />
                    <Button
                      title="Reject"
                      size="sm"
                      variant="danger"
                      onPress={() => {
                        setActionNote('');
                        setActionTarget({ reg, kind: 'reject' });
                      }}
                    />
                  </View>
                ) : null}
              </View>
            </Card>
          ))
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

      {/* New Registration Modal */}
      <KeyboardSafeModal
        visible={showNewModal}
        variant="center"
        animationType="fade"
        onRequestClose={() => setShowNewModal(false)}
      >
        <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
          <KeyboardAwareScrollView>
            <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 10 }]}>
              Submit Shop Registration
            </Text>
            <Input label="Shop Name *" value={shopName} onChangeText={setShopName} placeholder="e.g. Gupta Kirana Store" />
            <Input label="Owner Name *" value={ownerName} onChangeText={setOwnerName} placeholder="e.g. Ramesh Gupta" />
            <Input label="Mobile Number *" value={phone} onChangeText={setPhone} keyboardType="phone-pad" placeholder="9876543210" />
            <Input label="Email" value={email} onChangeText={setEmail} autoCapitalize="none" placeholder="owner@shop.in" />
            <Input label="Business Category" value={category} onChangeText={setCategory} />
            <Input label="Business Address" value={address} onChangeText={setAddress} multiline />
            <Input label="GSTIN (Optional)" value={gstin} onChangeText={setGstin} autoCapitalize="characters" />

            <View style={{ flexDirection: 'row', gap: 10, marginTop: 8 }}>
              <Button title="Cancel" variant="outline" onPress={() => setShowNewModal(false)} style={{ flex: 1 }} />
              <Button title="Submit Registration" onPress={handleSubmitNew} loading={submitting} style={{ flex: 1 }} />
            </View>
          </KeyboardAwareScrollView>
        </View>
      </KeyboardSafeModal>

      {/* Reject / Request Info Modal */}
      <KeyboardSafeModal
        visible={Boolean(actionTarget)}
        variant="center"
        animationType="fade"
        onRequestClose={() => setActionTarget(null)}
      >
        {actionTarget ? (
          <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border, maxWidth: 420 }]}>
            <Text style={[Typography.h3, { color: colors.textPrimary }]}>
              {actionTarget.kind === 'reject' ? 'Reject Registration' : 'Request Additional Information'}
            </Text>
            <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 4, marginBottom: 10 }}>
              {actionTarget.reg.shop_name} ({actionTarget.reg.registration_code})
            </Text>
            <Input
              label={actionTarget.kind === 'reject' ? 'Rejection Reason *' : 'Information Needed *'}
              placeholder="Enter clear message..."
              value={actionNote}
              onChangeText={setActionNote}
              multiline
            />
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Button title="Cancel" variant="outline" onPress={() => setActionTarget(null)} style={{ flex: 1 }} />
              <Button
                title="Submit"
                variant={actionTarget.kind === 'reject' ? 'danger' : 'primary'}
                onPress={handleSubmitRejectOrInfo}
                loading={actionBusy}
                style={{ flex: 1 }}
              />
            </View>
          </View>
        ) : null}
      </KeyboardSafeModal>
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
    maxWidth: 520,
    maxHeight: '90%',
    alignSelf: 'center',
    borderRadius: Radii.xl,
    borderWidth: 1,
    padding: Spacing.lg,
  },
});
