import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import { CheckCircle2, FileText, MessageCircle, ReceiptText, X } from 'lucide-react-native';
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
  convertQuotationToInvoice,
  getQuotationDetails,
  updateQuotationStatus,
} from '@/database/repositories/quotationRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import {
  generateAndShareQuotationPdf,
  shareQuotationPdfViaWhatsApp,
} from '@/services/pdfService';
import { getShareOutcomeToast } from '@/services/shareService';
import { syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import type { PaymentMethod, QuotationStatus } from '@/types/database';
import { formatShortDate } from '@/utils/date';

const STATUS_ACTIONS: { status: Exclude<QuotationStatus, 'converted'>; label: string }[] = [
  { status: 'sent', label: 'Sent' },
  { status: 'approved', label: 'Approved' },
  { status: 'rejected', label: 'Rejected' },
];

export default function QuotationDetailScreen() {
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
  const [shareBusy, setShareBusy] = useState<'pdf' | 'whatsapp' | null>(null);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'quotations',
    title: 'Quotation Details',
  });

  const { data: details, isLoading } = useQuery({
    queryKey: ['quotation-detail', id],
    queryFn: () => getQuotationDetails(id),
    enabled: Boolean(id && !routeGuard.blocked),
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  if (isLoading || !details) {
    return (
      <Screen title="Quotation Details" showBack>
        <View style={{ padding: Spacing.md, gap: 12 }}>
          <Skeleton height={110} />
          <Skeleton height={200} />
        </View>
      </Screen>
    );
  }

  const { quotation, items } = details;
  const isConverted = Boolean(quotation.converted_sale_id || quotation.status === 'converted');

  const handleStatusChange = async (next: Exclude<QuotationStatus, 'converted'>) => {
    if (!business) return;
    try {
      await updateQuotationStatus(business.id, quotation.id, next);
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', `Marked as ${next}`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Status update failed');
    }
  };

  const handleSharePdf = async () => {
    if (!business || shareBusy) return;
    setShareBusy('pdf');
    try {
      const outcome = await generateAndShareQuotationPdf(business, quotation, items, settings);
      const toast = getShareOutcomeToast(outcome, 'Quotation PDF ready to share');
      if (toast) showToast(toast.type, toast.text);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'PDF failed');
    } finally {
      setShareBusy(null);
    }
  };

  const handleWhatsApp = async () => {
    if (!business || shareBusy) return;
    setShareBusy('whatsapp');
    try {
      const outcome = await shareQuotationPdfViaWhatsApp(business, quotation, items, settings);
      const toast = getShareOutcomeToast(outcome, 'Select WhatsApp to send quotation PDF');
      if (toast) showToast(toast.type, toast.text);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Could not share quotation on WhatsApp');
    } finally {
      setShareBusy(null);
    }
  };

  const handleConvert = async () => {
    if (!business) return;
    const amt = payMethod === 'credit' ? 0 : Number(paidAmount || quotation.total_amount);
    if ((payMethod === 'upi' || payMethod === 'card') && (!verified || refNo.trim().length < 4)) {
      showToast('error', `Confirm ${payMethod.toUpperCase()} payment with at least 4-char UTR/Auth reference`);
      return;
    }

    setBusy(true);
    try {
      const saleDetails = await convertQuotationToInvoice({
        businessId: business.id,
        quotationId: quotation.id,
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
      showToast('success', `Converted to Invoice ${saleDetails.sale.invoice_number}`);
      router.replace(`/sales/${saleDetails.sale.id}`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Conversion failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={quotation.quotation_number} subtitle={quotation.customer_name || 'Customer'} showBack>
      <ScrollView contentContainerStyle={{ padding: Spacing.md, paddingBottom: 40 }}>
        <View style={{ flexDirection: 'row', gap: 8, marginBottom: 12 }}>
          <Button
            title="PDF Estimate"
            variant="outline"
            size="sm"
            icon={<FileText size={14} color={colors.primary} />}
            onPress={handleSharePdf}
            loading={shareBusy === 'pdf'}
            disabled={shareBusy !== null && shareBusy !== 'pdf'}
            style={{ flex: 1 }}
          />
          <Button
            title="WhatsApp PDF"
            variant="secondary"
            size="sm"
            icon={<MessageCircle size={14} color={colors.primary} />}
            onPress={handleWhatsApp}
            loading={shareBusy === 'whatsapp'}
            disabled={shareBusy !== null && shareBusy !== 'whatsapp'}
            style={{ flex: 1 }}
          />
        </View>

        <Card style={{ marginBottom: 12 }}>
          <View style={styles.rowBetween}>
            <View>
              <Text style={[Typography.h3, { color: colors.textPrimary }]}>
                {quotation.quotation_number}
              </Text>
              <Text style={{ fontSize: 12, color: colors.textMuted }}>
                Date: {formatShortDate(quotation.quotation_date)}
                {quotation.valid_until ? ` • Valid until ${quotation.valid_until}` : ''}
              </Text>
            </View>
            <Badge
              label={quotation.status.toUpperCase()}
              tone={
                quotation.status === 'converted' || quotation.status === 'approved'
                  ? 'success'
                  : quotation.status === 'rejected'
                    ? 'danger'
                    : 'primary'
              }
            />
          </View>

          {!isConverted ? (
            <View style={{ flexDirection: 'row', gap: 6, marginTop: 12 }}>
              {STATUS_ACTIONS.map((s) => (
                <Pressable
                  key={s.status}
                  onPress={() => handleStatusChange(s.status)}
                  style={[
                    styles.chip,
                    {
                      backgroundColor:
                        quotation.status === s.status ? colors.primarySoft : colors.surfaceMuted,
                      borderColor: quotation.status === s.status ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 11, fontWeight: '600', color: colors.textPrimary }}>
                    {s.label}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}
        </Card>

        <Card style={{ marginBottom: 14 }}>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
            Items ({items.length})
          </Text>
          {items.map((item) => (
            <View key={item.id} style={[styles.itemRow, { borderBottomColor: colors.border }]}>
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>
                  {item.product_name}
                </Text>
                <Text style={{ fontSize: 11, color: colors.textMuted }}>
                  {item.quantity} {item.unit} × {formatMoney(item.unit_price, currency)}
                  {quotation.is_gst ? ` • GST ${item.tax_rate}%` : ''}
                </Text>
              </View>
              <Text style={{ fontSize: 14, fontWeight: '700', color: colors.textPrimary }}>
                {formatMoney(item.line_total, currency)}
              </Text>
            </View>
          ))}
          <View style={{ marginTop: 10, paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.border }}>
            <View style={styles.rowBetween}>
              <Text style={{ fontSize: 14, fontWeight: '700', color: colors.textPrimary }}>Estimated Total</Text>
              <Text style={{ fontSize: 16, fontWeight: '800', color: colors.primary }}>
                {formatMoney(quotation.total_amount, currency)}
              </Text>
            </View>
          </View>
        </Card>

        {isConverted && quotation.converted_sale_id ? (
          <Button
            title="View Converted Invoice"
            icon={<ReceiptText size={16} color="#FFFFFF" />}
            onPress={() => router.push(`/sales/${quotation.converted_sale_id}`)}
            fullWidth
          />
        ) : quotation.status !== 'rejected' && quotation.status !== 'expired' ? (
          <Button
            title="Convert Quotation to Final Invoice"
            icon={<ReceiptText size={16} color="#FFFFFF" />}
            onPress={() => {
              setPaidAmount(String(quotation.total_amount));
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
            <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 4, marginBottom: 12 }}>
              This will generate a bill and deduct stock once.
            </Text>

            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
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
              <Input
                label="Paid Amount"
                value={paidAmount}
                onChangeText={setPaidAmount}
                keyboardType="decimal-pad"
              />
            ) : null}

            {(payMethod === 'upi' || payMethod === 'card' || payMethod === 'bank') && (
              <View style={{ marginBottom: 12 }}>
                <Input
                  label={payMethod === 'upi' ? 'UPI UTR / Transaction Ref' : 'Auth / Reference No.'}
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

            <Button title="Create Invoice Now" onPress={handleConvert} loading={busy} fullWidth />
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
