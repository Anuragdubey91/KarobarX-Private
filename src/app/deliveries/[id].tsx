import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import { CheckCircle2, MapPin, Phone, ReceiptText, X } from 'lucide-react-native';
import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Badge, Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { KeyboardSafeModal } from '@/components/ui/KeyboardSafeModal';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { Skeleton } from '@/components/ui/Skeleton';
import { Radii, Spacing, Typography } from '@/constants/theme';
import {
  convertDeliveryOrderToInvoice,
  getDeliveryOrderDetails,
  updateDeliveryOrderStatus,
} from '@/database/repositories/deliveryRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import { syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import type { DeliveryOrderStatus, PaymentMethod } from '@/types/database';
import { formatDateTime } from '@/utils/date';

const STATUS_FLOW: DeliveryOrderStatus[] = [
  'pending',
  'confirmed',
  'processing',
  'ready',
  'dispatched',
  'delivered',
  'cancelled',
];

export default function DeliveryOrderDetailScreen() {
  const { colors } = useAppTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const settings = useAuthStore((s) => s.businessSettings);
  const activeStaff = useAuthStore((s) => s.activeStaff);
  const showToast = useToastStore((s) => s.show);
  const currency = business?.currency ?? 'INR';

  const [convertModal, setConvertModal] = useState(false);
  const [payMethod, setPayMethod] = useState<PaymentMethod>('cash');
  const [paidAmount, setPaidAmount] = useState('');
  const [refNo, setRefNo] = useState('');
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState(false);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'deliveries',
    title: 'Delivery Order',
  });

  const { data: details, isLoading } = useQuery({
    queryKey: ['delivery-detail', id],
    queryFn: () => getDeliveryOrderDetails(id),
    enabled: Boolean(id && !routeGuard.blocked),
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  if (isLoading || !details) {
    return (
      <Screen title="Delivery Order" showBack>
        <View style={{ padding: Spacing.md, gap: 12 }}>
          <Skeleton height={120} />
          <Skeleton height={200} />
        </View>
      </Screen>
    );
  }

  const { order, items } = details;

  const handleStatusUpdate = async (next: DeliveryOrderStatus) => {
    if (!business) return;
    try {
      await updateDeliveryOrderStatus(business.id, order.id, next);
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', `Order marked ${next}`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Status update failed');
    }
  };

  const handleConvert = async () => {
    if (!business) return;
    const amt = payMethod === 'credit' ? 0 : Number(paidAmount || order.total_amount);
    if ((payMethod === 'upi' || payMethod === 'card') && (!verified || refNo.trim().length < 4)) {
      showToast('error', `Confirm ${payMethod.toUpperCase()} payment with at least 4-char reference`);
      return;
    }
    setBusy(true);
    try {
      const saleDetails = await convertDeliveryOrderToInvoice({
        businessId: business.id,
        orderId: order.id,
        gstEnabled: settings?.gst_enabled ?? true,
        paymentMethod: payMethod,
        paidAmount: amt,
        referenceNo: refNo.trim() || null,
        paymentVerificationStatus:
          payMethod === 'upi' || payMethod === 'card' ? (verified ? 'verified' : 'pending') : 'verified',
        staffId: activeStaff?.id ?? null,
        staffName: activeStaff?.name ?? business.owner_name,
      });
      setConvertModal(false);
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', `Invoice ${saleDetails.sale.invoice_number} generated`);
      router.replace(`/sales/${saleDetails.sale.id}`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Conversion failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={order.order_number} subtitle={order.customer_name} showBack>
      <ScrollView contentContainerStyle={{ padding: Spacing.md, paddingBottom: 40 }}>
        <Card style={{ marginBottom: 12 }}>
          <View style={styles.rowBetween}>
            <View style={{ flex: 1 }}>
              <Text style={[Typography.h3, { color: colors.textPrimary }]}>{order.customer_name}</Text>
              <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 2 }}>
                {formatDateTime(order.order_date)}
              </Text>
            </View>
            <Badge
              label={order.status.toUpperCase()}
              tone={
                order.status === 'delivered'
                  ? 'success'
                  : order.status === 'cancelled'
                    ? 'danger'
                    : 'primary'
              }
            />
          </View>

          <View style={{ marginTop: 10, gap: 6 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Phone size={14} color={colors.textMuted} />
              <Text style={{ fontSize: 13, color: colors.textPrimary }}>{order.customer_phone}</Text>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 6 }}>
              <MapPin size={14} color={colors.textMuted} style={{ marginTop: 2 }} />
              <Text style={{ flex: 1, fontSize: 13, color: colors.textSecondary }}>
                {order.delivery_address}
              </Text>
            </View>
          </View>

          <Text style={{ fontSize: 11, fontWeight: '700', color: colors.textMuted, marginTop: 12, marginBottom: 6 }}>
            UPDATE DELIVERY STAGE
          </Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
            {STATUS_FLOW.map((s) => {
              const active = order.status === s;
              return (
                <Pressable
                  key={s}
                  onPress={() => handleStatusUpdate(s)}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: active ? colors.primarySoft : colors.surfaceMuted,
                      borderColor: active ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 11,
                      fontWeight: '600',
                      color: active ? colors.primary : colors.textSecondary,
                      textTransform: 'capitalize',
                    }}
                  >
                    {s}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </Card>

        <Card style={{ marginBottom: 14 }}>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
            Order Items ({items.length})
          </Text>
          {items.map((item) => (
            <View key={item.id} style={[styles.itemRow, { borderBottomColor: colors.border }]}>
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>
                  {item.product_name}
                </Text>
                <Text style={{ fontSize: 11, color: colors.textMuted }}>
                  {item.quantity} {item.unit} × {formatMoney(item.unit_price, currency)}
                </Text>
              </View>
              <Text style={{ fontSize: 14, fontWeight: '700', color: colors.textPrimary }}>
                {formatMoney(item.line_total, currency)}
              </Text>
            </View>
          ))}
          <View style={{ marginTop: 10, gap: 4 }}>
            {order.delivery_charge > 0 ? (
              <View style={styles.rowBetween}>
                <Text style={{ fontSize: 12, color: colors.textSecondary }}>Delivery Charge</Text>
                <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>
                  {formatMoney(order.delivery_charge, currency)}
                </Text>
              </View>
            ) : null}
            <View style={[styles.rowBetween, { paddingTop: 6, borderTopWidth: 1, borderTopColor: colors.border }]}>
              <Text style={{ fontSize: 14, fontWeight: '700', color: colors.textPrimary }}>Total</Text>
              <Text style={{ fontSize: 16, fontWeight: '800', color: colors.primary }}>
                {formatMoney(order.total_amount, currency)}
              </Text>
            </View>
          </View>
        </Card>

        {order.converted_sale_id ? (
          <Button
            title="View Generated Invoice"
            icon={<ReceiptText size={16} color="#FFFFFF" />}
            onPress={() => router.push(`/sales/${order.converted_sale_id}`)}
            fullWidth
          />
        ) : order.status !== 'cancelled' ? (
          <Button
            title="Convert Order to Invoice"
            icon={<ReceiptText size={16} color="#FFFFFF" />}
            onPress={() => {
              setPaidAmount(String(order.total_amount));
              setRefNo('');
              setVerified(false);
              setConvertModal(true);
            }}
            size="lg"
            fullWidth
          />
        ) : null}
      </ScrollView>

      <KeyboardSafeModal visible={convertModal} variant="center" animationType="fade" onRequestClose={() => setConvertModal(false)}>
        <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border, maxHeight: '85%' }]}>
          <KeyboardAwareScrollView>
            <View style={styles.rowBetween}>
              <Text style={[Typography.h3, { color: colors.textPrimary }]}>Convert to Invoice</Text>
              <Pressable onPress={() => setConvertModal(false)}>
                <X size={20} color={colors.textMuted} />
              </Pressable>
            </View>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginVertical: 12 }}>
              {(['cash', 'upi', 'card', 'bank', 'credit'] as PaymentMethod[]).map((m) => (
                <Pressable
                  key={m}
                  onPress={() => {
                    setPayMethod(m);
                    setVerified(false);
                  }}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: payMethod === m ? colors.primarySoft : colors.surfaceMuted,
                      borderColor: payMethod === m ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textPrimary }}>
                    {m === 'credit' ? 'Udhaar' : m.toUpperCase()}
                  </Text>
                </Pressable>
              ))}
            </View>
            {payMethod !== 'credit' ? (
              <Input label="Paid Amount" value={paidAmount} onChangeText={setPaidAmount} keyboardType="decimal-pad" />
            ) : null}
            {(payMethod === 'upi' || payMethod === 'card' || payMethod === 'bank') && (
              <View style={{ marginBottom: 12 }}>
                <Input
                  label="UTR / Auth Reference"
                  value={refNo}
                  onChangeText={setRefNo}
                  placeholder="Min 4 characters"
                />
                {(payMethod === 'upi' || payMethod === 'card') && (
                  <Pressable
                    onPress={() => setVerified((v) => !v)}
                    style={[
                      styles.verifyBox,
                      {
                        borderColor: verified ? colors.success : colors.border,
                        backgroundColor: verified ? colors.successSoft : colors.surfaceMuted,
                      },
                    ]}
                  >
                    <CheckCircle2 size={15} color={verified ? colors.success : colors.textMuted} />
                    <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textPrimary }}>
                      {verified ? `${payMethod.toUpperCase()} Verified` : `Confirm ${payMethod.toUpperCase()} verified`}
                    </Text>
                  </Pressable>
                )}
              </View>
            )}
            <Button title="Generate Invoice" onPress={handleConvert} loading={busy} fullWidth />
          </KeyboardAwareScrollView>
        </View>
      </KeyboardSafeModal>
    </Screen>
  );
}

const styles = StyleSheet.create({
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  chip: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: Radii.md, borderWidth: 1 },
  itemRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 8, borderBottomWidth: 1 },
  backdrop: { flex: 1, justifyContent: 'center', padding: Spacing.lg },
  modalCard: { borderRadius: Radii.xl, borderWidth: 1, padding: Spacing.lg },
  verifyBox: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 10, borderRadius: Radii.md, borderWidth: 1 },
});
