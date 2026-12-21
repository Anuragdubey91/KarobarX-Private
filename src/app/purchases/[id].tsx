import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams } from 'expo-router';
import { IndianRupee, RotateCcw, X } from 'lucide-react-native';
import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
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
  getPurchaseDetails,
  recordPurchasePayment,
  returnPurchase,
} from '@/database/repositories/purchaseRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import { syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import { formatDateTime } from '@/utils/date';
import type { PaymentMethod } from '@/types/database';

export default function PurchaseDetailScreen() {
  const { colors } = useAppTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const showToast = useToastStore((s) => s.show);
  const currency = business?.currency ?? 'INR';

  const [payModal, setPayModal] = useState(false);
  const [payAmount, setPayAmount] = useState('');
  const [payMethod, setPayMethod] = useState<PaymentMethod>('cash');
  const [returnConfirm, setReturnConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'purchases',
    title: 'Purchase Details',
  });

  const { data: details, isLoading } = useQuery({
    queryKey: ['purchase-detail', id],
    queryFn: () => getPurchaseDetails(id),
    enabled: Boolean(id && !routeGuard.blocked),
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  const handlePay = async () => {
    if (!business || !details) return;
    const amt = Number(payAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      showToast('error', 'Enter valid amount');
      return;
    }
    setBusy(true);
    try {
      await recordPurchasePayment({
        businessId: business.id,
        purchaseId: details.purchase.id,
        amount: amt,
        paymentMethod: payMethod,
      });
      setPayModal(false);
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', 'Supplier payment recorded');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Failed to record payment');
    } finally {
      setBusy(false);
    }
  };

  const handleReturn = async () => {
    if (!business || !details) return;
    setBusy(true);
    try {
      await returnPurchase({ businessId: business.id, purchaseId: details.purchase.id });
      setReturnConfirm(false);
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', 'Purchase returned and stock adjusted');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Return failed');
    } finally {
      setBusy(false);
    }
  };

  if (isLoading || !details) {
    return (
      <Screen title="Purchase Details" showBack>
        <View style={{ padding: Spacing.md, gap: 12 }}>
          <Skeleton height={120} />
          <Skeleton height={200} />
        </View>
      </Screen>
    );
  }

  const { purchase, items, payments } = details;

  return (
    <Screen title={purchase.invoice_number} subtitle={purchase.supplier_name || 'Cash Purchase'} showBack>
      <ScrollView contentContainerStyle={styles.scroll}>
        <Card style={{ marginBottom: 12 }}>
          <View style={styles.rowBetween}>
            <View>
              <Text style={[Typography.h3, { color: colors.textPrimary }]}>{purchase.invoice_number}</Text>
              <Text style={{ fontSize: 12, color: colors.textMuted }}>
                {formatDateTime(purchase.purchase_date)}
              </Text>
            </View>
            <Badge
              label={purchase.status !== 'completed' ? purchase.status.toUpperCase() : purchase.payment_status.toUpperCase()}
              tone={purchase.payment_status === 'paid' ? 'success' : 'warning'}
            />
          </View>
        </Card>

        <Card style={{ marginBottom: 12 }}>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
            Items ({items.length})
          </Text>
          {items.map((i, idx) => (
            <View
              key={i.id}
              style={[
                styles.itemRow,
                idx < items.length - 1 ? { borderBottomWidth: 1, borderBottomColor: colors.border } : undefined,
              ]}
            >
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 14, fontWeight: '600', color: colors.textPrimary }}>{i.product_name}</Text>
                <Text style={{ fontSize: 12, color: colors.textMuted }}>
                  {i.quantity} {i.unit} × {formatMoney(i.unit_cost, currency)}
                </Text>
              </View>
              <Text style={{ fontSize: 14, fontWeight: '700', color: colors.textPrimary }}>
                {formatMoney(i.line_total, currency)}
              </Text>
            </View>
          ))}
          <View style={[styles.totBox, { borderTopColor: colors.border }]}>
            <View style={styles.rowBetween}>
              <Text style={{ color: colors.textSecondary }}>Subtotal</Text>
              <Text style={{ fontWeight: '600', color: colors.textPrimary }}>{formatMoney(purchase.subtotal, currency)}</Text>
            </View>
            {purchase.additional_costs > 0 ? (
              <View style={styles.rowBetween}>
                <Text style={{ color: colors.textSecondary }}>Additional Costs</Text>
                <Text style={{ fontWeight: '600', color: colors.textPrimary }}>{formatMoney(purchase.additional_costs, currency)}</Text>
              </View>
            ) : null}
            <View style={[styles.rowBetween, { marginTop: 4 }]}>
              <Text style={{ fontWeight: '700', color: colors.textPrimary }}>Total</Text>
              <Text style={{ fontWeight: '700', fontSize: 15, color: colors.textPrimary }}>{formatMoney(purchase.total_amount, currency)}</Text>
            </View>
            <View style={[styles.rowBetween, { marginTop: 4 }]}>
              <Text style={{ color: colors.textSecondary }}>Paid / Due</Text>
              <Text style={{ fontWeight: '700', color: purchase.due_amount > 0 ? colors.danger : colors.success }}>
                {formatMoney(purchase.paid_amount, currency)} / {formatMoney(purchase.due_amount, currency)}
              </Text>
            </View>
          </View>
        </Card>

        <Card style={{ marginBottom: 14 }}>
          <View style={[styles.rowBetween, { marginBottom: 8 }]}>
            <Text style={[Typography.h3, { color: colors.textPrimary }]}>Payments</Text>
            {purchase.status === 'completed' && purchase.due_amount > 0 ? (
              <Button
                title="Pay Supplier"
                size="sm"
                icon={<IndianRupee size={13} color="#FFFFFF" />}
                onPress={() => {
                  setPayAmount(String(purchase.due_amount));
                  setPayModal(true);
                }}
              />
            ) : null}
          </View>
          {payments.length === 0 ? (
            <Text style={{ color: colors.textMuted, fontSize: 13 }}>No payments recorded yet.</Text>
          ) : (
            payments.map((p) => (
              <View key={p.id} style={styles.rowBetween}>
                <Text style={{ color: colors.textSecondary }}>{p.payment_method.toUpperCase()} • {formatDateTime(p.payment_date)}</Text>
                <Text style={{ fontWeight: '700', color: colors.success }}>{formatMoney(p.amount, currency)}</Text>
              </View>
            ))
          )}
        </Card>

        {purchase.status === 'completed' ? (
          <Button
            title="Process Purchase Return"
            variant="outline"
            icon={<RotateCcw size={15} color={colors.danger} />}
            onPress={() => setReturnConfirm(true)}
            fullWidth
          />
        ) : null}
      </ScrollView>

      <KeyboardSafeModal visible={payModal} variant="center" animationType="fade" onRequestClose={() => setPayModal(false)}>
        <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border, maxHeight: '85%' }]}>
          <KeyboardAwareScrollView>
            <View style={styles.rowBetween}>
              <Text style={[Typography.h3, { color: colors.textPrimary }]}>Pay Supplier</Text>
              <Pressable onPress={() => setPayModal(false)}><X size={20} color={colors.textMuted} /></Pressable>
            </View>
            <Input
              label="Amount"
              value={payAmount}
              onChangeText={setPayAmount}
              keyboardType="decimal-pad"
              containerStyle={{ marginTop: 12 }}
            />
            <View style={{ flexDirection: 'row', gap: 8, marginBottom: 14 }}>
              {(['cash', 'upi', 'bank'] as const).map((m) => (
                <Pressable
                  key={m}
                  onPress={() => setPayMethod(m)}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: payMethod === m ? colors.primarySoft : colors.surfaceMuted,
                      borderColor: payMethod === m ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textPrimary }}>{m.toUpperCase()}</Text>
                </Pressable>
              ))}
            </View>
            <Button title="Record Payment" onPress={handlePay} loading={busy} fullWidth />
          </KeyboardAwareScrollView>
        </View>
      </KeyboardSafeModal>

      <ConfirmDialog
        visible={returnConfirm}
        title="Return Purchase?"
        message="This will deduct purchased quantities from inventory and reduce supplier balance."
        confirmLabel="Confirm Return"
        destructive
        loading={busy}
        onConfirm={handleReturn}
        onCancel={() => setReturnConfirm(false)}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: Spacing.md, paddingBottom: 40 },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 3 },
  itemRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 9 },
  totBox: { marginTop: 8, paddingTop: 10, borderTopWidth: 1 },
  backdrop: { flex: 1, justifyContent: 'center', padding: Spacing.lg },
  modalCard: { borderRadius: Radii.xl, borderWidth: 1, padding: Spacing.lg },
  chip: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: Radii.md, borderWidth: 1 },
});
