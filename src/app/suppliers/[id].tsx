import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import { Edit3, FileText, Trash2, X } from 'lucide-react-native';
import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { KeyboardSafeModal } from '@/components/ui/KeyboardSafeModal';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { Skeleton } from '@/components/ui/Skeleton';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { addSupplierKhataEntry, listSupplierLedger } from '@/database/repositories/khataRepo';
import {
  getSupplierById,
  getSupplierStats,
  softDeleteSupplier,
} from '@/database/repositories/supplierRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import { exportKhataLedgerPdf } from '@/services/pdfService';
import { getShareOutcomeToast } from '@/services/shareService';
import { syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import { formatShortDate } from '@/utils/date';

export default function SupplierDetailScreen() {
  const { colors } = useAppTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const showToast = useToastStore((s) => s.show);
  const currency = business?.currency ?? 'INR';

  const [entryType, setEntryType] = useState<'jama' | 'baaki' | null>(null);
  const [amountText, setAmountText] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const [pdfBusy, setPdfBusy] = useState(false);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'purchases',
    title: 'Supplier Ledger',
  });

  const { data: supplier, isLoading } = useQuery({
    queryKey: ['supplier', id],
    queryFn: () => getSupplierById(id),
    enabled: Boolean(id && !routeGuard.blocked),
  });

  const { data: stats } = useQuery({
    queryKey: ['supplier-stats', business?.id, id],
    queryFn: () => getSupplierStats(business!.id, id),
    enabled: Boolean(business?.id && id && !routeGuard.blocked),
  });

  const { data: ledger = [] } = useQuery({
    queryKey: ['supplier-ledger', business?.id, id],
    queryFn: () => listSupplierLedger(business!.id, id),
    enabled: Boolean(business?.id && id && !routeGuard.blocked),
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  const handleSaveEntry = async () => {
    if (!business || !supplier || !entryType) return;
    const amt = Number(amountText);
    if (!Number.isFinite(amt) || amt <= 0) {
      showToast('error', 'Enter a valid amount');
      return;
    }
    setBusy(true);
    try {
      await addSupplierKhataEntry({
        businessId: business.id,
        supplierId: supplier.id,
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
      showToast('success', 'Supplier ledger updated');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Failed');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!business || !supplier) return;
    setBusy(true);
    try {
      await softDeleteSupplier(business.id, supplier.id);
      setConfirmDel(false);
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', 'Supplier deleted');
      router.back();
    } catch (err) {
      setConfirmDel(false);
      showToast('error', err instanceof Error ? err.message : 'Cannot delete supplier');
    } finally {
      setBusy(false);
    }
  };

  if (isLoading || !supplier) {
    return (
      <Screen title="Supplier" showBack>
        <View style={{ padding: Spacing.md, gap: 12 }}>
          <Skeleton height={120} />
          <Skeleton height={220} />
        </View>
      </Screen>
    );
  }

  return (
    <Screen
      title={supplier.name}
      subtitle={supplier.phone || 'Supplier Account'}
      showBack
      rightAction={
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Pressable
            onPress={() => router.push({ pathname: '/suppliers/form', params: { id: supplier.id } })}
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
              <Text style={{ fontSize: 12, color: colors.textMuted }}>Payable Balance</Text>
              <Text
                style={{
                  fontSize: 22,
                  fontWeight: '700',
                  color: supplier.current_balance > 0 ? colors.danger : colors.textPrimary,
                  marginTop: 2,
                }}
              >
                {formatMoney(Math.abs(supplier.current_balance), currency)}
              </Text>
            </View>
            <View style={{ alignItems: 'flex-end' }}>
              <Text style={{ fontSize: 12, color: colors.textMuted }}>
                Total Purchases ({stats?.purchaseCount ?? 0})
              </Text>
              <Text style={{ fontSize: 15, fontWeight: '700', color: colors.textPrimary, marginTop: 2 }}>
                {formatMoney(stats?.totalSupplied ?? 0, currency)}
              </Text>
            </View>
          </View>

          <View style={{ flexDirection: 'row', gap: 8, marginTop: 14 }}>
            <Button title="+ Jama (Paid)" variant="secondary" size="sm" onPress={() => setEntryType('jama')} style={{ flex: 1 }} />
            <Button title="+ Baaki (Credit)" variant="outline" size="sm" onPress={() => setEntryType('baaki')} style={{ flex: 1 }} />
          </View>

          <Button
            title="Export PDF Ledger"
            variant="outline"
            size="sm"
            icon={<FileText size={14} color={colors.primary} />}
            loading={pdfBusy}
            disabled={pdfBusy}
            onPress={() => {
              if (!business || pdfBusy) return;
              setPdfBusy(true);
              exportKhataLedgerPdf({
                business,
                partyType: 'Supplier',
                partyName: supplier.name,
                partyPhone: supplier.phone,
                currentBalance: supplier.current_balance,
                entries: ledger,
              })
                .then((outcome) => {
                  const toast = getShareOutcomeToast(outcome, 'Supplier PDF ledger ready');
                  if (toast) showToast(toast.type, toast.text);
                })
                .catch((err) =>
                  showToast('error', err instanceof Error ? err.message : 'Failed to export PDF'),
                )
                .finally(() => setPdfBusy(false));
            }}
            style={{ marginTop: 8 }}
            fullWidth
          />
        </Card>

        <Card style={{ marginBottom: 12 }}>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
            Supplier Ledger ({ledger.length})
          </Text>
          {ledger.length === 0 ? (
            <Text style={{ color: colors.textMuted, fontSize: 13 }}>No ledger entries yet.</Text>
          ) : (
            ledger.map((e, idx) => (
              <View
                key={e.id}
                style={[
                  styles.row,
                  idx < ledger.length - 1 ? { borderBottomWidth: 1, borderBottomColor: colors.border } : undefined,
                ]}
              >
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>
                    {e.entry_type.toUpperCase()}
                  </Text>
                  <Text style={{ fontSize: 12, color: colors.textMuted }}>
                    {e.notes || '-'} • {formatShortDate(e.entry_date)}
                  </Text>
                </View>
                <View style={{ alignItems: 'flex-end' }}>
                  <Text
                    style={{
                      fontSize: 14,
                      fontWeight: '700',
                      color: e.direction === 'debit' ? colors.danger : colors.success,
                    }}
                  >
                    {e.direction === 'debit' ? '+' : '-'}
                    {formatMoney(e.amount, currency)}
                  </Text>
                  <Text style={{ fontSize: 11, color: colors.textMuted }}>
                    Bal: {formatMoney(e.balance_after, currency)}
                  </Text>
                </View>
              </View>
            ))
          )}
        </Card>

        <Card>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
            Purchase History
          </Text>
          {(stats?.recentPurchases ?? []).length === 0 ? (
            <Text style={{ color: colors.textMuted, fontSize: 13 }}>No purchases recorded for this supplier.</Text>
          ) : (
            stats!.recentPurchases.map((p) => (
              <Pressable key={p.id} onPress={() => router.push(`/purchases/${p.id}`)} style={styles.row}>
                <View>
                  <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>{p.invoice_number}</Text>
                  <Text style={{ fontSize: 11, color: colors.textMuted }}>
                    {formatShortDate(p.purchase_date)} • {p.payment_status.toUpperCase()}
                  </Text>
                </View>
                <Text style={{ fontSize: 14, fontWeight: '700', color: colors.textPrimary }}>
                  {formatMoney(p.total_amount, currency)}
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
                {entryType === 'jama' ? 'Record Payment Given' : 'Record Credit Taken'}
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

      <ConfirmDialog
        visible={confirmDel}
        title="Delete Supplier?"
        message="Supplier can be deleted only if their payable balance is zero."
        confirmLabel="Delete"
        destructive
        loading={busy}
        onConfirm={handleDelete}
        onCancel={() => setConfirmDel(false)}
      />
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
