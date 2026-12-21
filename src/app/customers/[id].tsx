import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import { CheckCircle2, Edit3, FileText, MessageCircle, Trash2, X } from 'lucide-react-native';
import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { UdhaarJamaModal } from '@/components/khata/UdhaarJamaModal';
import { Badge, Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { KeyboardSafeModal } from '@/components/ui/KeyboardSafeModal';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { Skeleton } from '@/components/ui/Skeleton';
import { Radii, Spacing, Typography } from '@/constants/theme';
import {
  getCustomerById,
  getCustomerStats,
  softDeleteCustomer,
} from '@/database/repositories/customerRepo';
import {
  addCustomerKhataEntry,
  listCustomerLedger,
  reconcilePendingCustomerJama,
} from '@/database/repositories/khataRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import {
  exportKhataLedgerPdf,
  generateAndShareUdhaarReceiptPdf,
  shareKhataLedgerPdfViaWhatsApp,
  shareUdhaarReceiptViaWhatsApp,
  shareViaWhatsAppText,
} from '@/services/pdfService';
import { getShareOutcomeToast } from '@/services/shareService';
import { refreshSyncCounters, syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import type { CustomerLedgerEntry } from '@/types/database';
import { formatShortDate } from '@/utils/date';

export default function CustomerDetailScreen() {
  const { colors } = useAppTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const activeStaff = useAuthStore((s) => s.activeStaff);
  const user = useAuthStore((s) => s.user);
  const showToast = useToastStore((s) => s.show);
  const currency = business?.currency ?? 'INR';

  const [entryType, setEntryType] = useState<'baaki' | null>(null);
  const [jamaModalOpen, setJamaModalOpen] = useState(false);
  const [reconcileEntry, setReconcileEntry] = useState<CustomerLedgerEntry | null>(null);
  const [reconcileUtr, setReconcileUtr] = useState('');
  const [reconcileAck, setReconcileAck] = useState(false);
  const [reconcileBusy, setReconcileBusy] = useState(false);
  const [amountText, setAmountText] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const [shareBusy, setShareBusy] = useState<'pdf' | 'wa_pdf' | 'wa_text' | 'receipt_pdf' | 'receipt_wa' | null>(null);
  const [whatsAppModal, setWhatsAppModal] = useState(false);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'khata',
    title: 'Customer Ledger',
  });

  const { data: customer, isLoading } = useQuery({
    queryKey: ['customer', id],
    queryFn: () => getCustomerById(id),
    enabled: Boolean(id && !routeGuard.blocked),
  });

  const { data: stats } = useQuery({
    queryKey: ['customer-stats', business?.id, id],
    queryFn: () => getCustomerStats(business!.id, id),
    enabled: Boolean(business?.id && id && !routeGuard.blocked),
  });

  const { data: ledger = [] } = useQuery({
    queryKey: ['customer-ledger', business?.id, id],
    queryFn: () => listCustomerLedger(business!.id, id),
    enabled: Boolean(business?.id && id && !routeGuard.blocked),
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  const handleSaveEntry = async () => {
    if (!business || !customer || !entryType) return;
    const amt = Number(amountText);
    if (!Number.isFinite(amt) || amt <= 0) {
      showToast('error', 'Enter a valid amount');
      return;
    }
    setBusy(true);
    try {
      await addCustomerKhataEntry({
        businessId: business.id,
        customerId: customer.id,
        entryType,
        amount: amt,
        paymentMethod: 'cash',
        notes,
      });
      setEntryType(null);
      setAmountText('');
      setNotes('');
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', 'Ledger updated');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Failed');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmPendingUpi = async () => {
    if (!business || !reconcileEntry || reconcileBusy) return;
    if (!reconcileAck) {
      showToast('warning', 'Confirm that you verified the credit in your banking/UPI app.');
      return;
    }
    setReconcileBusy(true);
    try {
      await reconcilePendingCustomerJama({
        businessId: business.id,
        ledgerEntryId: reconcileEntry.id,
        confirmed: true,
        utr: reconcileUtr.trim() || null,
        verifiedBy: 'manual_cashier',
        staffId: activeStaff?.id ?? user?.id ?? null,
        staffName: activeStaff?.name ?? business.owner_name,
      });
      setReconcileEntry(null);
      setReconcileUtr('');
      setReconcileAck(false);
      await queryClient.invalidateQueries();
      await refreshSyncCounters(business.id);
      syncNow(business.id).catch(() => undefined);
      showToast('success', 'UPI Jama verified & balance updated');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Verification failed');
    } finally {
      setReconcileBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!business || !customer) return;
    setBusy(true);
    try {
      await softDeleteCustomer(business.id, customer.id);
      setConfirmDel(false);
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', 'Customer deleted');
      router.back();
    } catch (err) {
      setConfirmDel(false);
      showToast('error', err instanceof Error ? err.message : 'Cannot delete customer');
    } finally {
      setBusy(false);
    }
  };

  const handleExportPdf = async () => {
    if (!business || !customer || shareBusy) return;
    setShareBusy('pdf');
    try {
      const outcome = await exportKhataLedgerPdf({
        business,
        partyType: 'Customer',
        partyName: customer.name,
        partyPhone: customer.phone,
        currentBalance: customer.current_balance,
        entries: ledger,
      });
      const toast = getShareOutcomeToast(outcome, 'Customer PDF statement ready');
      if (toast) showToast(toast.type, toast.text);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Failed to export ledger PDF');
    } finally {
      setShareBusy(null);
    }
  };

  const handleWhatsAppPdf = async () => {
    if (!business || !customer || shareBusy) return;
    setShareBusy('wa_pdf');
    try {
      const outcome = await shareKhataLedgerPdfViaWhatsApp({
        business,
        partyType: 'Customer',
        partyName: customer.name,
        partyPhone: customer.phone,
        currentBalance: customer.current_balance,
        entries: ledger,
      });
      setWhatsAppModal(false);
      const toast = getShareOutcomeToast(outcome, 'Select WhatsApp to send PDF statement');
      if (toast) showToast(toast.type, toast.text);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Could not share ledger PDF');
    } finally {
      setShareBusy(null);
    }
  };

  const handleRemind = async () => {
    if (!business || !customer || shareBusy) return;
    setShareBusy('wa_text');
    const msg = `Namaste ${customer.name},\nYour statement with *${business.name}* shows balance: *${formatMoney(customer.current_balance, currency)}*. Thank you!`;
    try {
      const outcome = await shareViaWhatsAppText(customer.phone, msg);
      setWhatsAppModal(false);
      const toast = getShareOutcomeToast(outcome, 'Opened WhatsApp chat');
      if (toast) showToast(toast.type, toast.text);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Could not open WhatsApp');
    } finally {
      setShareBusy(null);
    }
  };

  if (isLoading || !customer) {
    return (
      <Screen title="Customer" showBack>
        <View style={{ padding: Spacing.md, gap: 12 }}>
          <Skeleton height={120} />
          <Skeleton height={220} />
        </View>
      </Screen>
    );
  }

  return (
    <Screen
      title={customer.name}
      subtitle={customer.phone || 'Customer Account'}
      showBack
      rightAction={
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Pressable
            onPress={() => router.push({ pathname: '/customers/form', params: { id: customer.id } })}
            style={[styles.iconBtn, { borderColor: colors.border }]}
          >
            <Edit3 size={16} color={colors.textPrimary} />
          </Pressable>
          <Pressable
            onPress={() => setConfirmDel(true)}
            style={[styles.iconBtn, { borderColor: colors.border }]}
          >
            <Trash2 size={16} color={colors.danger} />
          </Pressable>
        </View>
      }
    >
      <ScrollView contentContainerStyle={styles.scroll}>
        <Card style={{ marginBottom: 12 }}>
          <View style={styles.rowBetween}>
            <View>
              <Text style={{ fontSize: 12, color: colors.textMuted }}>Outstanding Balance</Text>
              <Text
                style={{
                  fontSize: 22,
                  fontWeight: '700',
                  color: customer.current_balance > 0 ? colors.success : colors.textPrimary,
                  marginTop: 2,
                }}
              >
                {formatMoney(Math.abs(customer.current_balance), currency)}
              </Text>
            </View>
            <View style={{ alignItems: 'flex-end' }}>
              <Text style={{ fontSize: 12, color: colors.textMuted }}>
                Total Purchases ({stats?.salesCount ?? 0})
              </Text>
              <Text style={{ fontSize: 15, fontWeight: '700', color: colors.textPrimary, marginTop: 2 }}>
                {formatMoney(stats?.totalPurchased ?? 0, currency)}
              </Text>
            </View>
          </View>

          <View style={{ flexDirection: 'row', gap: 8, marginTop: 14 }}>
            <Button
              title="Receive Payment (Jama)"
              variant="primary"
              size="sm"
              onPress={() => setJamaModalOpen(true)}
              style={{ flex: 1.2 }}
            />
            <Button
              title="+ Baaki (Credit)"
              variant="outline"
              size="sm"
              onPress={() => setEntryType('baaki')}
              style={{ flex: 1 }}
            />
          </View>

          <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
            <Button
              title="PDF Statement"
              variant="outline"
              size="sm"
              icon={<FileText size={14} color={colors.primary} />}
              onPress={handleExportPdf}
              loading={shareBusy === 'pdf'}
              disabled={shareBusy !== null && shareBusy !== 'pdf'}
              style={{ flex: 1 }}
            />
            <Button
              title="WhatsApp"
              variant="outline"
              size="sm"
              icon={<MessageCircle size={14} color={colors.success} />}
              onPress={() => setWhatsAppModal(true)}
              loading={shareBusy === 'wa_pdf' || shareBusy === 'wa_text'}
              disabled={shareBusy !== null}
              style={{ flex: 1 }}
            />
          </View>
        </Card>

        <Card style={{ marginBottom: 12 }}>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
            Khata Ledger ({ledger.length})
          </Text>
          {ledger.length === 0 ? (
            <Text style={{ color: colors.textMuted, fontSize: 13 }}>No ledger entries yet.</Text>
          ) : (
            ledger.map((e, idx) => {
              const isPendingUpi = e.verification_status === 'pending';
              const isPaymentEntry = e.entry_type === 'jama' || e.entry_type === 'payment';
              return (
                <View
                  key={e.id}
                  style={[
                    { paddingVertical: 10 },
                    idx < ledger.length - 1 ? { borderBottomWidth: 1, borderBottomColor: colors.border } : undefined,
                  ]}
                >
                  <View style={styles.rowBetween}>
                    <View style={{ flex: 1, paddingRight: 8 }}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>
                          {e.entry_type.toUpperCase()}
                          {e.payment_method ? ` • ${e.payment_method.toUpperCase()}` : ''}
                        </Text>
                        {isPendingUpi ? (
                          <Badge label="PENDING VERIFICATION" tone="warning" />
                        ) : e.verification_method === 'MANUAL' && e.payment_method === 'upi' ? (
                          <Badge label="MANUALLY VERIFIED" tone="success" />
                        ) : null}
                      </View>
                      <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 2 }}>
                        {e.notes || '-'} • {formatShortDate(e.entry_date)}
                      </Text>
                      {e.reference_no ? (
                        <Text style={{ fontSize: 11, color: colors.textSecondary, marginTop: 2 }}>
                          Ref / UTR: {e.reference_no}
                        </Text>
                      ) : null}
                      {e.verified_by_name && !isPendingUpi ? (
                        <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 1 }}>
                          Confirmed by {e.verified_by_name}
                        </Text>
                      ) : null}
                    </View>
                    <View style={{ alignItems: 'flex-end' }}>
                      <Text
                        style={{
                          fontSize: 14,
                          fontWeight: '700',
                          color: isPendingUpi
                            ? colors.warning
                            : e.direction === 'debit'
                              ? colors.danger
                              : colors.success,
                        }}
                      >
                        {isPendingUpi ? '' : e.direction === 'debit' ? '+' : '-'}
                        {formatMoney(e.amount, currency)}
                      </Text>
                      <Text style={{ fontSize: 11, color: colors.textMuted }}>
                        Bal: {formatMoney(e.balance_after, currency)}
                      </Text>
                    </View>
                  </View>

                  {isPendingUpi ? (
                    <View style={{ marginTop: 8 }}>
                      <Button
                        title="Confirm UPI Payment Received"
                        size="sm"
                        variant="secondary"
                        onPress={() => {
                          setReconcileUtr(e.reference_no ?? '');
                          setReconcileAck(false);
                          setReconcileEntry(e);
                        }}
                      />
                    </View>
                  ) : isPaymentEntry && business ? (
                    <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
                      <Button
                        title="Receipt PDF"
                        size="sm"
                        variant="outline"
                        loading={shareBusy === 'receipt_pdf'}
                        disabled={shareBusy !== null && shareBusy !== 'receipt_pdf'}
                        onPress={() => {
                          if (shareBusy) return;
                          setShareBusy('receipt_pdf');
                          generateAndShareUdhaarReceiptPdf({
                            business,
                            customerName: customer.name,
                            customerPhone: customer.phone,
                            entry: e,
                          })
                            .then((outcome) => {
                              const toast = getShareOutcomeToast(outcome, 'Payment receipt PDF ready');
                              if (toast) showToast(toast.type, toast.text);
                            })
                            .catch((err) =>
                              showToast('error', err instanceof Error ? err.message : 'PDF failed'),
                            )
                            .finally(() => setShareBusy(null));
                        }}
                        style={{ flex: 1 }}
                      />
                      <Button
                        title="WhatsApp Receipt"
                        size="sm"
                        variant="secondary"
                        loading={shareBusy === 'receipt_wa'}
                        disabled={shareBusy !== null && shareBusy !== 'receipt_wa'}
                        onPress={() => {
                          if (shareBusy) return;
                          setShareBusy('receipt_wa');
                          shareUdhaarReceiptViaWhatsApp({
                            business,
                            customerName: customer.name,
                            customerPhone: customer.phone,
                            entry: e,
                          })
                            .then((outcome) => {
                              const toast = getShareOutcomeToast(outcome, 'Select WhatsApp to send receipt');
                              if (toast) showToast(toast.type, toast.text);
                            })
                            .catch((err) =>
                              showToast('error', err instanceof Error ? err.message : 'WhatsApp failed'),
                            )
                            .finally(() => setShareBusy(null));
                        }}
                        style={{ flex: 1 }}
                      />
                    </View>
                  ) : null}
                </View>
              );
            })
          )}
        </Card>

        <Card>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
            Recent Bills
          </Text>
          {(stats?.recentSales ?? []).length === 0 ? (
            <Text style={{ color: colors.textMuted, fontSize: 13 }}>No invoices for this customer yet.</Text>
          ) : (
            stats!.recentSales.map((s) => (
              <Pressable
                key={s.id}
                onPress={() => router.push(`/sales/${s.id}`)}
                style={styles.row}
              >
                <View>
                  <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>
                    {s.invoice_number}
                  </Text>
                  <Text style={{ fontSize: 11, color: colors.textMuted }}>
                    {formatShortDate(s.sale_date)} • {s.payment_status.toUpperCase()}
                  </Text>
                </View>
                <Text style={{ fontSize: 14, fontWeight: '700', color: colors.textPrimary }}>
                  {formatMoney(s.total_amount, currency)}
                </Text>
              </Pressable>
            ))
          )}
        </Card>
      </ScrollView>

      <KeyboardSafeModal visible={Boolean(entryType)} variant="center" animationType="fade" onRequestClose={() => setEntryType(null)}>
        <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border, maxHeight: '85%' }]}>
          <KeyboardAwareScrollView>
            <View style={styles.rowBetween}>
              <Text style={[Typography.h3, { color: colors.textPrimary }]}>
                Record Baaki (Credit)
              </Text>
              <Pressable onPress={() => setEntryType(null)}><X size={20} color={colors.textMuted} /></Pressable>
            </View>
            <Input
              label="Amount *"
              value={amountText}
              onChangeText={setAmountText}
              keyboardType="decimal-pad"
              containerStyle={{ marginTop: 12 }}
              autoFocus
            />
            <Input label="Notes" value={notes} onChangeText={setNotes} />
            <Button title="Save Entry" onPress={handleSaveEntry} loading={busy} fullWidth />
          </KeyboardAwareScrollView>
        </View>
      </KeyboardSafeModal>

      <KeyboardSafeModal
        visible={Boolean(reconcileEntry)}
        variant="center"
        animationType="fade"
        onRequestClose={() => {
          if (!reconcileBusy) setReconcileEntry(null);
        }}
      >
        <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border, maxHeight: '85%' }]}>
          <KeyboardAwareScrollView>
            <View style={[styles.rowBetween, { marginBottom: 8 }]}>
              <Text style={[Typography.h3, { color: colors.textPrimary }]}>Verify UPI Udhaar Payment</Text>
              <Pressable onPress={() => !reconcileBusy && setReconcileEntry(null)}>
                <X size={20} color={colors.textMuted} />
              </Pressable>
            </View>
            <Text style={{ fontSize: 13, color: colors.textSecondary, marginBottom: 12 }}>
              Confirm {formatMoney(reconcileEntry?.amount ?? 0, currency)} credited in your own bank/UPI app before reducing {customer.name}&apos;s udhaar balance.
            </Text>
            <Input
              label="UPI UTR / Transaction ID (Optional)"
              value={reconcileUtr}
              onChangeText={setReconcileUtr}
              placeholder="e.g. 12-digit UTR from UPI app"
            />
            <Pressable
              onPress={() => setReconcileAck((v) => !v)}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 14 }}
            >
              <CheckCircle2 size={18} color={reconcileAck ? colors.success : colors.textMuted} />
              <Text style={{ fontSize: 12, color: colors.textPrimary, flex: 1 }}>
                I verified actual bank credit for this amount.
              </Text>
            </Pressable>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <Button
                title="Keep Pending"
                variant="outline"
                onPress={() => setReconcileEntry(null)}
                disabled={reconcileBusy}
                style={{ flex: 1 }}
              />
              <Button
                title="Confirm Received"
                onPress={handleConfirmPendingUpi}
                loading={reconcileBusy}
                disabled={reconcileBusy}
                style={{ flex: 1.4 }}
              />
            </View>
          </KeyboardAwareScrollView>
        </View>
      </KeyboardSafeModal>

      <UdhaarJamaModal
        visible={jamaModalOpen}
        customer={customer}
        onClose={() => setJamaModalOpen(false)}
      />

      <ConfirmDialog
        visible={confirmDel}
        title="Delete Customer?"
        message="Customer can be deleted only if their balance is zero."
        confirmLabel="Delete"
        destructive
        loading={busy}
        onConfirm={handleDelete}
        onCancel={() => setConfirmDel(false)}
      />

      <KeyboardSafeModal
        visible={whatsAppModal}
        variant="center"
        animationType="fade"
        onRequestClose={() => {
          if (!shareBusy) setWhatsAppModal(false);
        }}
      >
        <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
          <View style={[styles.rowBetween, { marginBottom: 6 }]}>
            <Text style={[Typography.h3, { color: colors.textPrimary }]}>Share via WhatsApp</Text>
            <Pressable onPress={() => !shareBusy && setWhatsAppModal(false)}>
              <X size={20} color={colors.textMuted} />
            </Pressable>
          </View>
          <Text style={{ fontSize: 12, color: colors.textMuted, marginBottom: 14 }}>
            Attach the customer ledger PDF or send a quick payment reminder message.
          </Text>
          <View style={{ gap: 8 }}>
            <Button
              title="Send PDF Ledger Statement"
              icon={<FileText size={15} color="#FFFFFF" />}
              onPress={handleWhatsAppPdf}
              loading={shareBusy === 'wa_pdf'}
              disabled={shareBusy !== null && shareBusy !== 'wa_pdf'}
              fullWidth
            />
            <Button
              title="Send Payment Reminder Message"
              variant="outline"
              icon={<MessageCircle size={15} color={colors.textPrimary} />}
              onPress={handleRemind}
              loading={shareBusy === 'wa_text'}
              disabled={shareBusy !== null && shareBusy !== 'wa_text'}
              fullWidth
            />
          </View>
        </View>
      </KeyboardSafeModal>
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: Spacing.md, paddingBottom: 40 },
  iconBtn: { width: 34, height: 34, borderRadius: 8, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 9 },
  backdrop: { flex: 1, justifyContent: 'center', padding: Spacing.lg },
  modalCard: { borderRadius: Radii.xl, borderWidth: 1, padding: Spacing.lg },
});
