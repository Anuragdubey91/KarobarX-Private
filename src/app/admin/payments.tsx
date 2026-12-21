import { useFocusEffect } from 'expo-router';
import { AlertTriangle, BadgeIndianRupee, CheckCircle2, RefreshCw, ShieldAlert } from 'lucide-react-native';
import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { AdminCloudStatusBar, AdminPaginationBar } from '@/components/admin/AdminListControls';
import { AdminShell } from '@/components/admin/AdminShell';
import { Badge, Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { EmptyState } from '@/components/ui/EmptyState';
import { Input } from '@/components/ui/Input';
import { KeyboardSafeModal } from '@/components/ui/KeyboardSafeModal';
import { SearchBar } from '@/components/ui/SearchBar';
import { Radii, Spacing, Typography } from '@/constants/theme';
import {
  approveAndActivatePaymentOrder,
  findDuplicateUtrOrders,
  listPaymentOrdersPage,
  rejectPaymentOrder,
  requestPaymentOrderInfo,
} from '@/database/repositories/adminRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useAdminStore } from '@/stores/adminStore';
import { useToastStore } from '@/stores/toastStore';
import type { PaymentOrderRecord, PaymentOrderStatus } from '@/types/database';

const ORDER_FILTERS: { id: PaymentOrderStatus | 'all'; label: string }[] = [
  { id: 'under_review', label: 'Awaiting Verification' },
  { id: 'pending', label: 'Pending UTR' },
  { id: 'info_requested', label: 'Info Requested' },
  { id: 'verified', label: 'Verified' },
  { id: 'rejected', label: 'Rejected' },
  { id: 'all', label: 'All' },
];

export default function AdminPaymentsScreen() {
  const { colors } = useAppTheme();
  const session = useAdminStore((s) => s.session);
  const showToast = useToastStore((s) => s.show);

  const [filter, setFilter] = useState<PaymentOrderStatus | 'all'>('under_review');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [dataSource, setDataSource] = useState<'supabase' | 'sqlite_cache'>('sqlite_cache');
  const [cloudWarning, setCloudWarning] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [orders, setOrders] = useState<PaymentOrderRecord[]>([]);
  const [selectedOrder, setSelectedOrder] = useState<PaymentOrderRecord | null>(null);
  const [duplicateMatches, setDuplicateMatches] = useState<PaymentOrderRecord[]>([]);
  const [confirmApprove, setConfirmApprove] = useState(false);
  const [busyAction, setBusyAction] = useState(false);

  const [noteModal, setNoteModal] = useState<{ kind: 'reject' | 'info' } | null>(null);
  const [noteText, setNoteText] = useState('');

  const PAGE_SIZE = 20;

  const loadOrders = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await listPaymentOrdersPage({
        page,
        pageSize: PAGE_SIZE,
        statusFilter: filter,
        search,
      });
      setOrders(res.items);
      setTotalCount(res.totalCount);
      setHasMore(res.hasMore);
      setDataSource(res.source);
      setCloudWarning(res.warning ?? null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load payment orders');
    } finally {
      setLoading(false);
    }
  }, [filter, page, search]);

  useEffect(() => {
    if (session?.role !== 'super_admin') return;
    let active = true;
    listPaymentOrdersPage({
      page,
      pageSize: PAGE_SIZE,
      statusFilter: filter,
      search,
    })
      .then((res) => {
        if (!active) return;
        setLoadError(null);
        setOrders(res.items);
        setTotalCount(res.totalCount);
        setHasMore(res.hasMore);
        setDataSource(res.source);
        setCloudWarning(res.warning ?? null);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setLoadError(err instanceof Error ? err.message : 'Unable to load payment orders');
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [filter, page, search, session?.role]);

  useFocusEffect(
    useCallback(() => {
      if (session?.role !== 'super_admin') return;
      void loadOrders();
    }, [loadOrders, session?.role]),
  );

  const openOrderVerification = async (order: PaymentOrderRecord) => {
    setSelectedOrder(order);
    try {
      const matches = await findDuplicateUtrOrders(order.utr_number, order.id);
      setDuplicateMatches(matches);
    } catch {
      setDuplicateMatches([]);
    }
  };

  const handleApproveAndActivate = async () => {
    if (!selectedOrder || !session || busyAction) return;
    setBusyAction(true);
    try {
      const res = await approveAndActivatePaymentOrder({
        actor: { id: session.userId, label: session.fullName, role: session.role },
        paymentOrderId: selectedOrder.id,
      });
      setConfirmApprove(false);
      setSelectedOrder(null);
      await loadOrders();
      showToast(
        'success',
        `Verified & Activated ${res.license.license_code} (Valid until ${res.license.expiry_date.slice(0, 10)})`,
      );
    } catch (err) {
      setConfirmApprove(false);
      showToast('error', err instanceof Error ? err.message : 'Verification failed');
    } finally {
      setBusyAction(false);
    }
  };

  const handleRejectOrInfo = async () => {
    if (!selectedOrder || !noteModal || !session) return;
    if (!noteText.trim()) {
      showToast('error', 'Please enter a clear reason/note');
      return;
    }
    setBusyAction(true);
    try {
      const actor = { id: session.userId, label: session.fullName, role: session.role };
      if (noteModal.kind === 'reject') {
        await rejectPaymentOrder({ actor, paymentOrderId: selectedOrder.id, reason: noteText });
        showToast('info', `${selectedOrder.order_id} marked Rejected`);
      } else {
        await requestPaymentOrderInfo({ actor, paymentOrderId: selectedOrder.id, note: noteText });
        showToast('info', `More info requested for ${selectedOrder.order_id}`);
      }
      setNoteModal(null);
      setNoteText('');
      setSelectedOrder(null);
      await loadOrders();
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Action failed');
    } finally {
      setBusyAction(false);
    }
  };

  return (
    <AdminShell
      title="Manual UPI Payment Verification"
      subtitle="Verify bank/UPI credit against Order ID & unique UTR before activating any KarobarX license"
      headerAction={
        <Button
          title="Refresh"
          variant="outline"
          size="sm"
          icon={<RefreshCw size={14} color={colors.textPrimary} />}
          onPress={loadOrders}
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
          placeholder="Search Order ID, UTR, Shop Name, or Phone..."
        />

        <View style={styles.chipRow}>
          {ORDER_FILTERS.map((f) => {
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

        {orders.length === 0 ? (
          <EmptyState
            icon={<BadgeIndianRupee size={24} color={colors.textMuted} />}
            title="No payment orders in this queue"
            description="When shopkeepers submit UTR details for a plan purchase or renewal, orders appear here."
          />
        ) : (
          orders.map((ord) => {
            const amountMismatch = Math.round(ord.submitted_amount * 100) !== Math.round(ord.expected_amount * 100);
            return (
              <Card key={ord.id}>
                <View style={styles.topRow}>
                  <View style={{ flex: 1 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <Text style={[Typography.h3, { color: colors.textPrimary }]}>{ord.order_id}</Text>
                      <Badge label={ord.plan_name} tone="primary" />
                      <Badge
                        label={ord.payment_status.toUpperCase()}
                        tone={
                          ord.payment_status === 'verified'
                            ? 'success'
                            : ord.payment_status === 'rejected'
                              ? 'danger'
                              : 'warning'
                        }
                      />
                      {ord.is_renewal ? <Badge label="RENEWAL" tone="neutral" /> : null}
                      {amountMismatch ? <Badge label="AMOUNT MISMATCH" tone="danger" /> : null}
                    </View>
                    <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 4 }}>
                      {ord.shop_name} • {ord.customer_name} ({ord.phone})
                    </Text>
                    <Text style={{ fontSize: 12, color: colors.textPrimary, marginTop: 4 }}>
                      Expected: <Text style={{ fontWeight: '700' }}>{formatMoney(ord.expected_amount, 'INR')}</Text>
                      {' • '}Submitted: <Text style={{ fontWeight: '700' }}>{formatMoney(ord.submitted_amount, 'INR')}</Text>
                      {' • '}UTR: <Text style={{ fontWeight: '700' }}>{ord.utr_number || 'Pending'}</Text>
                    </Text>
                    <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 2 }}>
                      Paid: {ord.payment_date || '-'} {ord.payment_time || ''} • Payer: {ord.payer_details || '-'}
                    </Text>
                  </View>

                  <Button
                    title={ord.payment_status === 'verified' ? 'View Record' : 'Verify Payment'}
                    size="sm"
                    variant={ord.payment_status === 'verified' ? 'outline' : 'primary'}
                    onPress={() => openOrderVerification(ord)}
                  />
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

      {/* Verify Payment Detail Modal */}
      <KeyboardSafeModal
        visible={Boolean(selectedOrder)}
        variant="center"
        animationType="fade"
        onRequestClose={() => setSelectedOrder(null)}
      >
        {selectedOrder ? (
          <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <View style={styles.topRow}>
              <View>
                <Text style={[Typography.h2, { color: colors.textPrimary }]}>
                  Verify Payment {selectedOrder.order_id}
                </Text>
                <Text style={{ fontSize: 12, color: colors.textMuted }}>
                  {selectedOrder.shop_name} • {selectedOrder.customer_name} ({selectedOrder.phone})
                </Text>
              </View>
              <Button title="Close" variant="outline" size="sm" onPress={() => setSelectedOrder(null)} />
            </View>

            <View style={[styles.infoBox, { backgroundColor: colors.surfaceMuted, borderColor: colors.border }]}>
              <Text style={{ fontSize: 12, color: colors.textPrimary }}>
                Plan: <Text style={{ fontWeight: '700' }}>{selectedOrder.plan_name} ({selectedOrder.plan_duration_days} days)</Text>
              </Text>
              <Text style={{ fontSize: 12, color: colors.textPrimary, marginTop: 4 }}>
                Expected Amount: <Text style={{ fontWeight: '700' }}>{formatMoney(selectedOrder.expected_amount, 'INR')}</Text>
                {' • '}Submitted Amount: <Text style={{ fontWeight: '700' }}>{formatMoney(selectedOrder.submitted_amount, 'INR')}</Text>
              </Text>
              <Text style={{ fontSize: 12, color: colors.textPrimary, marginTop: 4 }}>
                UTR Number: <Text style={{ fontWeight: '700' }}>{selectedOrder.utr_number || 'Not submitted yet'}</Text>
              </Text>
              <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 4 }}>
                Date/Time: {selectedOrder.payment_date || '-'} {selectedOrder.payment_time || ''} • Merchant VPA: {selectedOrder.merchant_upi_id}
              </Text>
              {selectedOrder.payer_details ? (
                <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 4 }}>
                  Payer Info: {selectedOrder.payer_details}
                </Text>
              ) : null}
              {selectedOrder.screenshot_uri ? (
                <Text style={{ fontSize: 11, color: colors.primary, marginTop: 4 }}>
                  Attached Screenshot URI: {selectedOrder.screenshot_uri} (Do not activate from screenshot alone — match bank credit)
                </Text>
              ) : null}
            </View>

            {duplicateMatches.length > 0 ? (
              <View style={[styles.alertBox, { backgroundColor: colors.dangerSoft, borderColor: colors.danger }]}>
                <ShieldAlert size={18} color={colors.danger} />
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 12, fontWeight: '700', color: colors.danger }}>
                    DUPLICATE UTR MATCH DETECTED ({duplicateMatches.length} OTHER ORDER(S))
                  </Text>
                  {duplicateMatches.map((m) => (
                    <Text key={m.id} style={{ fontSize: 11, color: colors.textPrimary, marginTop: 2 }}>
                      • {m.order_id} — {m.shop_name} ({m.payment_status.toUpperCase()})
                    </Text>
                  ))}
                  <Text style={{ fontSize: 11, color: colors.textSecondary, marginTop: 4 }}>
                    Verify in your bank app which shop actually transferred the funds. If already verified on another order, approval is blocked.
                  </Text>
                </View>
              </View>
            ) : null}

            {Math.round(selectedOrder.submitted_amount * 100) !== Math.round(selectedOrder.expected_amount * 100) ? (
              <View style={[styles.alertBox, { backgroundColor: colors.warningSoft, borderColor: colors.warning }]}>
                <AlertTriangle size={18} color={colors.warning} />
                <Text style={{ flex: 1, fontSize: 12, color: colors.textPrimary }}>
                  Submitted amount does not match plan amount. Keep Pending or Request Info before approving.
                </Text>
              </View>
            ) : null}

            {selectedOrder.payment_status !== 'verified' && selectedOrder.payment_status !== 'rejected' ? (
              <View style={{ gap: 8, marginTop: 14 }}>
                <Button
                  title="Approve & Activate License"
                  icon={<CheckCircle2 size={16} color="#FFFFFF" />}
                  onPress={() => setConfirmApprove(true)}
                  loading={busyAction}
                  fullWidth
                />
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <Button
                    title="Request More Info"
                    variant="outline"
                    onPress={() => {
                      setNoteText('');
                      setNoteModal({ kind: 'info' });
                    }}
                    style={{ flex: 1 }}
                  />
                  <Button
                    title="Reject Payment"
                    variant="danger"
                    onPress={() => {
                      setNoteText('');
                      setNoteModal({ kind: 'reject' });
                    }}
                    style={{ flex: 1 }}
                  />
                </View>
              </View>
            ) : null}
          </View>
        ) : null}
      </KeyboardSafeModal>

      <ConfirmDialog
        visible={confirmApprove}
        title="Confirm Bank Credit & Activate"
        message={
          selectedOrder
            ? `Have you confirmed in your bank/UPI app that ${formatMoney(selectedOrder.expected_amount, 'INR')} (UTR: ${selectedOrder.utr_number ?? '-'}) was credited for ${selectedOrder.shop_name} (${selectedOrder.order_id})?`
            : ''
        }
        confirmLabel="Approve & Activate License"
        loading={busyAction}
        onConfirm={handleApproveAndActivate}
        onCancel={() => setConfirmApprove(false)}
      />

      <KeyboardSafeModal
        visible={Boolean(noteModal)}
        variant="center"
        animationType="fade"
        onRequestClose={() => setNoteModal(null)}
      >
        {noteModal ? (
          <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border, maxWidth: 420 }]}>
            <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
              {noteModal.kind === 'reject' ? 'Reject Payment Order' : 'Request Payment Clarification'}
            </Text>
            <Input
              label={noteModal.kind === 'reject' ? 'Rejection Reason *' : 'Note to Customer *'}
              placeholder="e.g. UTR not found in bank statement, verify transaction ID"
              value={noteText}
              onChangeText={setNoteText}
              multiline
            />
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Button title="Cancel" variant="outline" onPress={() => setNoteModal(null)} style={{ flex: 1 }} />
              <Button
                title="Confirm"
                variant={noteModal.kind === 'reject' ? 'danger' : 'primary'}
                onPress={handleRejectOrInfo}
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
    maxWidth: 560,
    alignSelf: 'center',
    borderRadius: Radii.xl,
    borderWidth: 1,
    padding: Spacing.lg,
  },
  infoBox: {
    marginTop: 12,
    padding: 12,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  alertBox: {
    marginTop: 12,
    padding: 12,
    borderRadius: Radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 8,
  },
});
