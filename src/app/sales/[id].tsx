import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import {
  Ban,
  CheckCircle2,
  Edit3,
  Eye,
  FileText,
  History,
  Image as ImageIcon,
  IndianRupee,
  MessageCircle,
  Printer,
  RotateCcw,
  X,
} from 'lucide-react-native';
import React, { type ComponentRef, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { captureRef } from 'react-native-view-shot';
import { InvoicePreviewCard } from '@/components/invoices/InvoicePreviewCard';
import { UpiQrCard } from '@/components/payments/UpiQrCard';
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
import { getCustomerById } from '@/database/repositories/customerRepo';
import {
  getSaleDetails,
  reconcilePendingUpiPayment,
  recordSalePayment,
  reverseSale,
} from '@/database/repositories/salesRepo';
import { formatMoney, splitGst } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import {
  buildInvoiceShareMessage,
  generateAndShareInvoicePdf,
  printInvoiceHtml,
  shareInvoiceImageFile,
  shareInvoicePdfViaWhatsApp,
  shareViaWhatsAppText,
} from '@/services/pdfService';
import { printThermalReceipt } from '@/services/printerService';
import { captureViewToCachePngUri, getShareOutcomeToast } from '@/services/shareService';
import { syncNow } from '@/services/syncEngine';
import { generateUpiTransactionRef, isValidUpiVpa } from '@/services/upiService';
import { useAuthStore } from '@/stores/authStore';
import { usePosStore } from '@/stores/posStore';
import { useToastStore } from '@/stores/toastStore';
import { formatDateTime } from '@/utils/date';
import type { PaymentMethod, SalePayment, UpiVerificationSource } from '@/types/database';

export default function SaleDetailScreen() {
  const { colors } = useAppTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const businessSettings = useAuthStore((s) => s.businessSettings);
  const activeStaff = useAuthStore((s) => s.activeStaff);
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const loadForInvoiceEdit = usePosStore((s) => s.loadForInvoiceEdit);
  const showToast = useToastStore((s) => s.show);
  const currency = business?.currency ?? 'INR';

  const [payModal, setPayModal] = useState(false);
  const [payAmount, setPayAmount] = useState('');
  const [payMethod, setPayMethod] = useState<PaymentMethod>('cash');
  const [payReference, setPayReference] = useState('');
  const [payVerified, setPayVerified] = useState(false);
  const [payVerifiedBy, setPayVerifiedBy] = useState<UpiVerificationSource | null>(null);
  const [collectUpiTrRef, setCollectUpiTrRef] = useState(() => generateUpiTransactionRef('DUE'));
  const [reconcilePayment, setReconcilePayment] = useState<SalePayment | null>(null);
  const [reconcileUtr, setReconcileUtr] = useState('');
  const [reconcileVerified, setReconcileVerified] = useState(false);
  const [reconcileSource, setReconcileSource] = useState<UpiVerificationSource | null>(null);
  const [previewModal, setPreviewModal] = useState(false);
  const [whatsAppModal, setWhatsAppModal] = useState(false);
  const [shareBusy, setShareBusy] = useState<
    'pdf' | 'image' | 'wa_pdf' | 'wa_image' | 'wa_text' | 'print' | 'thermal' | null
  >(null);
  const [confirmAction, setConfirmAction] = useState<'returned' | 'cancelled' | null>(null);
  const [busy, setBusy] = useState(false);
  const previewCardRef = useRef<ComponentRef<typeof View>>(null);
  const offscreenCardRef = useRef<ComponentRef<typeof View>>(null);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'pos',
    title: 'Invoice Details',
  });

  const { data: details, isLoading } = useQuery({
    queryKey: ['sale-detail', id],
    queryFn: () => getSaleDetails(id),
    enabled: Boolean(id && !routeGuard.blocked),
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  const handleSharePdf = async () => {
    if (!business || !details || shareBusy) return;
    setShareBusy('pdf');
    try {
      const outcome = await generateAndShareInvoicePdf(business, details, businessSettings);
      const toast = getShareOutcomeToast(outcome, 'Invoice PDF ready to share');
      if (toast) showToast(toast.type, toast.text);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'PDF generation failed');
    } finally {
      setShareBusy(null);
    }
  };

  const handlePrint = async () => {
    if (!business || !details || shareBusy) return;
    setShareBusy('print');
    try {
      await printInvoiceHtml(business, details, businessSettings);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Print failed');
    } finally {
      setShareBusy(null);
    }
  };

  const handleThermalPrint = async () => {
    if (!business || !details || shareBusy) return;
    setShareBusy('thermal');
    try {
      const res = await printThermalReceipt(business, details, businessSettings);
      showToast(
        'success',
        res.mode === 'web_bluetooth'
          ? `Sent receipt to ${res.printerName}`
          : `Opened ${res.printerName} print dialog`,
      );
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Thermal print failed');
    } finally {
      setShareBusy(null);
    }
  };

  const captureInvoicePngUri = async (): Promise<string> => {
    const targetRef = previewCardRef.current ?? offscreenCardRef.current;
    if (!targetRef || !business || !details) {
      throw new Error('Invoice preview is not ready yet. Please try again.');
    }
    const uri = await captureViewToCachePngUri(
      (opts) => captureRef(targetRef as never, opts),
      `${business.name}_Invoice_${details.sale.invoice_number}`,
    );
    if (!uri) {
      throw new Error('Could not capture invoice image.');
    }
    return uri;
  };

  const handleShareImage = async () => {
    if (!business || !details || shareBusy) return;
    setShareBusy('image');
    try {
      const imageUri = await captureInvoicePngUri();
      const outcome = await shareInvoiceImageFile({
        imageUri,
        business,
        details,
        viaWhatsApp: false,
      });
      const toast = getShareOutcomeToast(outcome, 'Invoice image ready to share');
      if (toast) showToast(toast.type, toast.text);
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : 'Image capture unavailable — use Share PDF instead.',
      );
    } finally {
      setShareBusy(null);
    }
  };

  const getCustomerPhone = async (): Promise<string | null> => {
    if (!details?.sale.customer_id) return null;
    const cust = await getCustomerById(details.sale.customer_id);
    return cust?.phone ?? null;
  };

  const handleWhatsAppPdf = async () => {
    if (!business || !details || shareBusy) return;
    setShareBusy('wa_pdf');
    try {
      const phone = await getCustomerPhone();
      const outcome = await shareInvoicePdfViaWhatsApp(
        business,
        details,
        businessSettings,
        phone,
      );
      setWhatsAppModal(false);
      const toast = getShareOutcomeToast(outcome, 'Select WhatsApp to send invoice PDF');
      if (toast) showToast(toast.type, toast.text);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Could not share invoice PDF');
    } finally {
      setShareBusy(null);
    }
  };

  const handleWhatsAppImage = async () => {
    if (!business || !details || shareBusy) return;
    setShareBusy('wa_image');
    try {
      const [phone, imageUri] = await Promise.all([
        getCustomerPhone(),
        captureInvoicePngUri(),
      ]);
      const outcome = await shareInvoiceImageFile({
        imageUri,
        business,
        details,
        viaWhatsApp: true,
        phone,
      });
      setWhatsAppModal(false);
      const toast = getShareOutcomeToast(outcome, 'Select WhatsApp to send invoice image');
      if (toast) showToast(toast.type, toast.text);
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : 'Could not capture invoice image — try PDF instead.',
      );
    } finally {
      setShareBusy(null);
    }
  };

  const handleWhatsAppText = async () => {
    if (!business || !details || shareBusy) return;
    setShareBusy('wa_text');
    try {
      const phone = await getCustomerPhone();
      const msg = buildInvoiceShareMessage(business, details);
      const outcome = await shareViaWhatsAppText(phone, msg);
      setWhatsAppModal(false);
      const toast = getShareOutcomeToast(outcome, 'Opened WhatsApp chat');
      if (toast) showToast(toast.type, toast.text);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Could not open WhatsApp');
    } finally {
      setShareBusy(null);
    }
  };

  const handleRecordPayment = async () => {
    if (!business || !details) return;
    const amt = Number(payAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      showToast('error', 'Enter a valid amount');
      return;
    }
    if (payMethod === 'upi' && !isValidUpiVpa(business.upi_id)) {
      showToast('error', 'Configure a valid Business UPI ID in Payment Settings first');
      return;
    }
    if (payMethod === 'card' && (!payVerified || payReference.trim().length < 4)) {
      showToast('error', 'Confirm CARD payment with at least 4-char Auth reference');
      return;
    }
    if (payMethod === 'upi' && payVerified && payReference.trim().length > 0 && payReference.trim().length < 4) {
      showToast('error', 'Entered UTR/Ref ID must be at least 4 characters (or leave blank)');
      return;
    }
    setBusy(true);
    try {
      await recordSalePayment({
        businessId: business.id,
        saleId: details.sale.id,
        amount: amt,
        paymentMethod: payMethod,
        referenceNo: payReference.trim() || undefined,
        upiVpa: payMethod === 'upi' ? business.upi_id ?? null : null,
        upiTrRef: payMethod === 'upi' ? collectUpiTrRef : null,
        verifiedBy: payMethod === 'upi' && payVerified ? payVerifiedBy ?? 'manual_cashier' : null,
        verificationStatus:
          payMethod === 'upi' || payMethod === 'card' ? (payVerified ? 'verified' : 'pending') : 'verified',
        staffId: activeStaff?.id ?? business.owner_id,
        staffName: activeStaff?.name ?? business.owner_name,
      });
      setPayModal(false);
      setPayAmount('');
      setPayReference('');
      setPayVerified(false);
      setPayVerifiedBy(null);
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast(
        'success',
        payMethod === 'upi' && !payVerified
          ? 'Saved pending UPI payment — awaiting verification'
          : 'Payment recorded',
      );
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Failed to record payment');
    } finally {
      setBusy(false);
    }
  };

  const handleReconcileUpi = async (action: 'manual_confirm' | 'gateway_verify' | 'cancel_pending') => {
    if (!business || !details || !reconcilePayment) return;
    setBusy(true);
    try {
      await reconcilePendingUpiPayment({
        businessId: business.id,
        saleId: details.sale.id,
        paymentId: reconcilePayment.id,
        action,
        utrReference: reconcileUtr.trim(),
        staffId: activeStaff?.id ?? business.owner_id,
        staffName: activeStaff?.name ?? business.owner_name,
      });
      setReconcilePayment(null);
      setReconcileUtr('');
      setReconcileVerified(false);
      setReconcileSource(null);
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast(
        'success',
        action === 'cancel_pending' ? 'Pending UPI attempt cancelled' : 'UPI payment reconciled & confirmed',
      );
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Reconciliation failed');
    } finally {
      setBusy(false);
    }
  };

  const handleEditInvoice = async () => {
    if (!details) return;
    if (!hasPermission('edit_invoice')) {
      showToast('error', 'You do not have permission to edit invoices');
      return;
    }
    const cust = details.sale.customer_id ? await getCustomerById(details.sale.customer_id) : null;
    loadForInvoiceEdit(details, cust);
    router.push('/(tabs)/pos');
  };

  const handleReverse = async () => {
    if (!business || !details || !confirmAction) return;
    if (!hasPermission('cancel_bill')) {
      showToast('error', 'You do not have permission to cancel or refund bills');
      return;
    }
    setBusy(true);
    try {
      await reverseSale({
        businessId: business.id,
        saleId: details.sale.id,
        targetStatus: confirmAction,
        staffId: activeStaff?.id ?? null,
        staffName: activeStaff?.name ?? business.owner_name,
      });
      setConfirmAction(null);
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', `Invoice marked as ${confirmAction}`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Action failed');
    } finally {
      setBusy(false);
    }
  };

  if (isLoading || !details) {
    return (
      <Screen title="Invoice Details" showBack>
        <View style={{ padding: Spacing.md, gap: 12 }}>
          <Skeleton height={120} />
          <Skeleton height={220} />
        </View>
      </Screen>
    );
  }

  const { sale, items, payments, auditLogs } = details;
  const gstSplit = splitGst(sale.tax_amount);

  return (
    <Screen title={sale.invoice_number} subtitle={sale.customer_name || 'Walk-in Customer'} showBack>
      <ScrollView contentContainerStyle={styles.scroll}>
        {/* Quick Share / Print Actions */}
        <View style={styles.shareBar}>
          <Button
            title="Preview"
            variant="secondary"
            size="sm"
            icon={<Eye size={14} color={colors.primary} />}
            onPress={() => setPreviewModal(true)}
            disabled={shareBusy !== null}
            style={{ flex: 1 }}
          />
          <Button
            title="Share PDF"
            variant="outline"
            size="sm"
            icon={<FileText size={14} color={colors.primary} />}
            onPress={handleSharePdf}
            loading={shareBusy === 'pdf'}
            disabled={shareBusy !== null && shareBusy !== 'pdf'}
            style={{ flex: 1 }}
          />
          <Button
            title="WhatsApp"
            variant="secondary"
            size="sm"
            icon={<MessageCircle size={14} color={colors.primary} />}
            onPress={() => setWhatsAppModal(true)}
            loading={shareBusy === 'wa_pdf' || shareBusy === 'wa_image' || shareBusy === 'wa_text'}
            disabled={shareBusy !== null}
            style={{ flex: 1 }}
          />
          <Button
            title="Thermal"
            variant="outline"
            size="sm"
            icon={<Printer size={14} color={colors.textPrimary} />}
            onPress={handleThermalPrint}
            loading={shareBusy === 'thermal'}
            disabled={shareBusy !== null && shareBusy !== 'thermal'}
            style={{ flex: 1 }}
          />
        </View>

        <Card style={{ marginBottom: 12 }}>
          <View style={styles.rowBetween}>
            <View>
              <Text style={[Typography.h3, { color: colors.textPrimary }]}>{sale.invoice_number}</Text>
              <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 2 }}>
                {formatDateTime(sale.sale_date)}
              </Text>
            </View>
            <Badge
              label={
                sale.status !== 'completed'
                  ? sale.status.toUpperCase()
                  : sale.payment_status.toUpperCase()
              }
              tone={
                sale.status !== 'completed'
                  ? 'neutral'
                  : sale.payment_status === 'paid'
                    ? 'success'
                    : sale.payment_status === 'partial'
                      ? 'warning'
                      : 'danger'
              }
            />
          </View>
        </Card>

        {/* Line Items */}
        <Card style={{ marginBottom: 12 }}>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
            Billed Items ({items.length})
          </Text>
          {items.map((item, idx) => (
            <View
              key={item.id}
              style={[
                styles.itemRow,
                idx < items.length - 1
                  ? { borderBottomWidth: 1, borderBottomColor: colors.border }
                  : undefined,
              ]}
            >
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 14, fontWeight: '600', color: colors.textPrimary }}>
                  {item.product_name}
                </Text>
                <Text style={{ fontSize: 12, color: colors.textMuted }}>
                  {item.quantity} {item.unit} × {formatMoney(item.unit_price, currency)}
                  {sale.is_gst_invoice ? ` • GST ${item.tax_rate}%` : ''}
                </Text>
              </View>
              <Text style={{ fontSize: 14, fontWeight: '700', color: colors.textPrimary }}>
                {formatMoney(item.line_total, currency)}
              </Text>
            </View>
          ))}

          <View style={[styles.totalsBox, { borderTopColor: colors.border }]}>
            <TotLine label="Subtotal" value={formatMoney(sale.subtotal, currency)} />
            {sale.discount_amount > 0 ? (
              <TotLine
                label="Discount"
                value={`-${formatMoney(sale.discount_amount, currency)}`}
                color={colors.success}
              />
            ) : null}
            {sale.is_gst_invoice && sale.tax_amount > 0 ? (
              <>
                <TotLine label="CGST" value={formatMoney(gstSplit.cgst, currency)} />
                <TotLine label="SGST" value={formatMoney(gstSplit.sgst, currency)} />
              </>
            ) : null}
            <TotLine label="Grand Total" value={formatMoney(sale.total_amount, currency)} bold />
            <TotLine label="Paid Amount" value={formatMoney(sale.paid_amount, currency)} />
            <TotLine
              label="Balance Due"
              value={formatMoney(sale.due_amount, currency)}
              color={sale.due_amount > 0 ? colors.danger : colors.success}
              bold
            />
          </View>
        </Card>

        {/* Payments */}
        <Card style={{ marginBottom: 14 }}>
          <View style={[styles.rowBetween, { marginBottom: 8 }]}>
            <Text style={[Typography.h3, { color: colors.textPrimary }]}>Payments</Text>
            {sale.status === 'completed' && sale.due_amount > 0 ? (
              <Button
                title="Collect Due"
                size="sm"
                icon={<IndianRupee size={13} color="#FFFFFF" />}
                onPress={() => {
                  setPayAmount(String(sale.due_amount));
                  setPayReference('');
                  setPayVerified(false);
                  setPayVerifiedBy(null);
                  setCollectUpiTrRef(generateUpiTransactionRef(sale.invoice_number));
                  setPayModal(true);
                }}
              />
            ) : null}
          </View>
          {payments.length === 0 ? (
            <Text style={{ fontSize: 13, color: colors.textMuted }}>No payments recorded yet.</Text>
          ) : (
            payments.map((p) => (
              <View key={p.id} style={styles.payRow}>
                <View style={{ flex: 1 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                    <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>
                      {p.payment_method.toUpperCase()}
                    </Text>
                    {(p.payment_method === 'upi' || p.payment_method === 'card') && (
                      <Badge
                        label={
                          p.verification_status === 'verified'
                            ? p.verified_by === 'merchant_gateway'
                              ? 'Gateway Verified'
                              : 'Manually Verified by Shopkeeper'
                            : 'Pending Verification'
                        }
                        tone={p.verification_status === 'verified' ? 'success' : 'warning'}
                      />
                    )}
                  </View>
                  <Text style={{ fontSize: 11, color: colors.textMuted }}>
                    {formatDateTime(p.payment_date)}
                    {p.verification_method ? ` • Method: ${p.verification_method}` : ''}
                    {p.upi_vpa ? ` • VPA: ${p.upi_vpa}` : ''}
                    {p.reference_no ? ` • UTR: ${p.reference_no}` : ''}
                    {p.upi_tr_ref ? ` • TR: ${p.upi_tr_ref}` : ''}
                  </Text>
                  {p.payment_method === 'upi' &&
                  p.verification_status === 'pending' &&
                  p.amount > 0 &&
                  sale.status === 'completed' ? (
                    <View style={{ marginTop: 6 }}>
                      <Button
                        title="Verify / Reconcile UPI"
                        size="sm"
                        variant="secondary"
                        onPress={() => {
                          setReconcilePayment(p);
                          setReconcileUtr(p.reference_no || '');
                          setReconcileVerified(false);
                          setReconcileSource(null);
                        }}
                      />
                    </View>
                  ) : null}
                </View>
                <Text
                  style={{
                    fontSize: 14,
                    fontWeight: '700',
                    color: p.verification_status === 'pending' ? colors.warning : colors.success,
                  }}
                >
                  {formatMoney(p.amount, currency)}
                </Text>
              </View>
            ))
          )}
          {sale.cash_received && sale.cash_received > 0 ? (
            <View style={{ marginTop: 8, paddingTop: 8, borderTopWidth: 1, borderTopColor: colors.border }}>
              <TotLine label="Cash Tendered" value={formatMoney(sale.cash_received, currency)} />
              <TotLine
                label="Change Returned"
                value={formatMoney(sale.change_returned ?? 0, currency)}
                color={colors.primary}
              />
            </View>
          ) : null}
        </Card>

        {auditLogs && auditLogs.length > 0 ? (
          <Card style={{ marginBottom: 14 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 8 }}>
              <History size={15} color={colors.textSecondary} />
              <Text style={[Typography.h3, { color: colors.textPrimary }]}>Audit History</Text>
            </View>
            {auditLogs.map((log) => (
              <View
                key={log.id}
                style={{
                  paddingVertical: 7,
                  borderTopWidth: 1,
                  borderTopColor: colors.border,
                }}
              >
                <View style={styles.rowBetween}>
                  <Text style={{ fontSize: 12, fontWeight: '700', color: colors.textPrimary, textTransform: 'uppercase' }}>
                    {log.action.replace('_', ' ')}
                  </Text>
                  <Text style={{ fontSize: 11, color: colors.textMuted }}>
                    {formatDateTime(log.created_at)}
                  </Text>
                </View>
                <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 2 }}>
                  {log.summary}
                </Text>
                <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 1 }}>
                  By {log.staff_name || 'Owner'}
                </Text>
              </View>
            ))}
          </Card>
        ) : null}

        {sale.status === 'completed' ? (
          <View style={styles.shareBar}>
            {hasPermission('edit_invoice') ? (
              <Button
                title="Edit"
                variant="outline"
                icon={<Edit3 size={15} color={colors.primary} />}
                onPress={() => {
                  void handleEditInvoice();
                }}
                style={{ flex: 1 }}
              />
            ) : null}
            {hasPermission('cancel_bill') ? (
              <>
                <Button
                  title="Return"
                  variant="outline"
                  icon={<RotateCcw size={15} color={colors.warning} />}
                  onPress={() => setConfirmAction('returned')}
                  style={{ flex: 1 }}
                />
                <Button
                  title="Cancel"
                  variant="outline"
                  icon={<Ban size={15} color={colors.danger} />}
                  onPress={() => setConfirmAction('cancelled')}
                  style={{ flex: 1 }}
                />
              </>
            ) : null}
          </View>
        ) : null}
      </ScrollView>

      <KeyboardSafeModal visible={payModal} variant="center" animationType="fade" onRequestClose={() => setPayModal(false)}>
        <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border, maxHeight: '88%' }]}>
          <KeyboardAwareScrollView>
            <View style={styles.rowBetween}>
              <Text style={[Typography.h3, { color: colors.textPrimary }]}>Collect Payment</Text>
              <Pressable onPress={() => setPayModal(false)}>
                <X size={20} color={colors.textMuted} />
              </Pressable>
            </View>
            <Input
              label="Amount Received"
              value={payAmount}
              onChangeText={setPayAmount}
              keyboardType="decimal-pad"
              containerStyle={{ marginTop: 12 }}
            />
            <View style={{ flexDirection: 'row', gap: 8, marginBottom: 12 }}>
              {(['cash', 'upi', 'card', 'bank'] as const).map((m) => (
                <Pressable
                  key={m}
                  onPress={() => {
                    setPayMethod(m);
                    setPayVerified(false);
                    setPayVerifiedBy(null);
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
                    {m.toUpperCase()}
                  </Text>
                </Pressable>
              ))}
            </View>
            {payMethod === 'upi' ? (
              <View style={{ marginBottom: 8 }}>
                <UpiQrCard
                  business={business}
                  settings={businessSettings}
                  amount={Number(payAmount) || 0}
                  transactionRef={collectUpiTrRef}
                  invoiceNote={`Due ${sale.invoice_number}`}
                  utrRef={payReference}
                  onChangeUtrRef={setPayReference}
                  verificationState={payVerified ? 'verified' : 'pending'}
                  verifiedBy={payVerifiedBy}
                  onVerificationChange={(state, source, utr) => {
                    setPayVerified(state === 'verified');
                    setPayVerifiedBy(source);
                    if (utr) setPayReference(utr);
                  }}
                />
              </View>
            ) : (payMethod === 'card' || payMethod === 'bank') && (
              <View style={{ marginBottom: 14 }}>
                <Input
                  label="Auth / Reference No."
                  placeholder="Enter min 4 chars reference"
                  value={payReference}
                  onChangeText={setPayReference}
                />
                {payMethod === 'card' && (
                  <Pressable
                    onPress={() => setPayVerified((v) => !v)}
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 8,
                      padding: 10,
                      borderRadius: Radii.md,
                      borderWidth: 1,
                      borderColor: payVerified ? colors.success : colors.border,
                      backgroundColor: payVerified ? colors.successSoft : colors.surfaceMuted,
                    }}
                  >
                    <CheckCircle2
                      size={16}
                      color={payVerified ? colors.success : colors.textMuted}
                    />
                    <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textPrimary }}>
                      {payVerified ? 'CARD Payment Verified' : 'Confirm CARD received & verified'}
                    </Text>
                  </Pressable>
                )}
              </View>
            )}
            <Button
              title={payMethod === 'upi' && !payVerified ? 'Save as Pending UPI' : 'Record Payment'}
              onPress={handleRecordPayment}
              loading={busy}
              fullWidth
            />
          </KeyboardAwareScrollView>
        </View>
      </KeyboardSafeModal>

      {/* Pending UPI Reconciliation Modal */}
      <KeyboardSafeModal
        visible={Boolean(reconcilePayment)}
        variant="center"
        animationType="fade"
        onRequestClose={() => setReconcilePayment(null)}
      >
        <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border, maxHeight: '88%' }]}>
          <View style={[styles.rowBetween, { marginBottom: 10 }]}>
            <Text style={[Typography.h3, { color: colors.textPrimary }]}>Reconcile Pending UPI</Text>
            <Pressable onPress={() => setReconcilePayment(null)}>
              <X size={20} color={colors.textMuted} />
            </Pressable>
          </View>
          {reconcilePayment ? (
            <KeyboardAwareScrollView style={{ maxHeight: 440 }}>
              <UpiQrCard
                business={business}
                settings={businessSettings}
                amount={reconcilePayment.amount}
                transactionRef={reconcilePayment.upi_tr_ref || sale.invoice_number}
                invoiceNote={`Reconcile ${sale.invoice_number}`}
                utrRef={reconcileUtr}
                onChangeUtrRef={setReconcileUtr}
                verificationState={reconcileVerified ? 'verified' : 'pending'}
                verifiedBy={reconcileSource}
                onVerificationChange={(state, source, utr) => {
                  setReconcileVerified(state === 'verified');
                  setReconcileSource(source);
                  if (utr) setReconcileUtr(utr);
                }}
              />
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 4 }}>
                <Button
                  title="Mark Not Received"
                  variant="outline"
                  onPress={() => {
                    void handleReconcileUpi('cancel_pending');
                  }}
                  loading={busy}
                  style={{ flex: 1 }}
                />
                <Button
                  title="Confirm Settled"
                  disabled={!reconcileVerified}
                  onPress={() => {
                    void handleReconcileUpi(
                      reconcileSource === 'merchant_gateway' ? 'gateway_verify' : 'manual_confirm',
                    );
                  }}
                  loading={busy}
                  style={{ flex: 1 }}
                />
              </View>
            </KeyboardAwareScrollView>
          ) : null}
        </View>
      </KeyboardSafeModal>

      <Modal
        visible={previewModal}
        animationType="slide"
        onRequestClose={() => setPreviewModal(false)}
      >
        <Screen
          title="Invoice Preview"
          subtitle={`${(businessSettings?.invoice_template ?? 'classic').toUpperCase()} • ${(businessSettings?.invoice_paper_size ?? 'a4').toUpperCase()}`}
          rightAction={
            <Pressable onPress={() => setPreviewModal(false)} style={{ padding: 6 }}>
              <X size={20} color={colors.textPrimary} />
            </Pressable>
          }
        >
          <ScrollView contentContainerStyle={{ padding: Spacing.md, paddingBottom: 32 }}>
            {business ? (
              <View ref={previewCardRef} collapsable={false}>
                <InvoicePreviewCard
                  business={business}
                  details={details}
                  settings={businessSettings}
                />
              </View>
            ) : null}

            <View style={{ flexDirection: 'row', gap: 8, marginTop: 14 }}>
              <Button
                title="Share Image"
                variant="secondary"
                icon={<ImageIcon size={15} color={colors.primary} />}
                onPress={handleShareImage}
                loading={shareBusy === 'image'}
                disabled={shareBusy !== null && shareBusy !== 'image'}
                style={{ flex: 1 }}
              />
              <Button
                title="Share PDF"
                icon={<FileText size={15} color="#FFFFFF" />}
                onPress={handleSharePdf}
                loading={shareBusy === 'pdf'}
                disabled={shareBusy !== null && shareBusy !== 'pdf'}
                style={{ flex: 1 }}
              />
            </View>
            <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
              <Button
                title="WhatsApp PDF"
                variant="secondary"
                icon={<MessageCircle size={15} color={colors.primary} />}
                onPress={handleWhatsAppPdf}
                loading={shareBusy === 'wa_pdf'}
                disabled={shareBusy !== null && shareBusy !== 'wa_pdf'}
                style={{ flex: 1 }}
              />
              <Button
                title="WhatsApp Image"
                variant="outline"
                icon={<ImageIcon size={15} color={colors.primary} />}
                onPress={handleWhatsAppImage}
                loading={shareBusy === 'wa_image'}
                disabled={shareBusy !== null && shareBusy !== 'wa_image'}
                style={{ flex: 1 }}
              />
            </View>
            <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
              <Button
                title="Thermal Print"
                variant="outline"
                icon={<Printer size={15} color={colors.textPrimary} />}
                onPress={handleThermalPrint}
                loading={shareBusy === 'thermal'}
                disabled={shareBusy !== null && shareBusy !== 'thermal'}
                style={{ flex: 1 }}
              />
              <Button
                title="System Print"
                variant="outline"
                icon={<Printer size={15} color={colors.textPrimary} />}
                onPress={handlePrint}
                loading={shareBusy === 'print'}
                disabled={shareBusy !== null && shareBusy !== 'print'}
                style={{ flex: 1 }}
              />
            </View>
          </ScrollView>
        </Screen>
      </Modal>

      <Modal
        visible={whatsAppModal}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (!shareBusy) setWhatsAppModal(false);
        }}
      >
        <View style={[styles.backdrop, { backgroundColor: colors.overlay }]}>
          <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <View style={[styles.rowBetween, { marginBottom: 6 }]}>
              <Text style={[Typography.h3, { color: colors.textPrimary }]}>Share via WhatsApp</Text>
              <Pressable onPress={() => !shareBusy && setWhatsAppModal(false)}>
                <X size={20} color={colors.textMuted} />
              </Pressable>
            </View>
            <Text style={{ fontSize: 12, color: colors.textMuted, marginBottom: 14 }}>
              Attach the invoice PDF or image, or open a summary message in WhatsApp. You choose the recipient before sending.
            </Text>
            <View style={{ gap: 8 }}>
              <Button
                title="Send Invoice PDF (Recommended)"
                icon={<FileText size={15} color="#FFFFFF" />}
                onPress={handleWhatsAppPdf}
                loading={shareBusy === 'wa_pdf'}
                disabled={shareBusy !== null && shareBusy !== 'wa_pdf'}
                fullWidth
              />
              <Button
                title="Send Invoice Image (PNG)"
                variant="secondary"
                icon={<ImageIcon size={15} color={colors.primary} />}
                onPress={handleWhatsAppImage}
                loading={shareBusy === 'wa_image'}
                disabled={shareBusy !== null && shareBusy !== 'wa_image'}
                fullWidth
              />
              <Button
                title="Open WhatsApp Summary Message"
                variant="outline"
                icon={<MessageCircle size={15} color={colors.textPrimary} />}
                onPress={handleWhatsAppText}
                loading={shareBusy === 'wa_text'}
                disabled={shareBusy !== null && shareBusy !== 'wa_text'}
                fullWidth
              />
            </View>
          </View>
        </View>
      </Modal>

      {business ? (
        <View pointerEvents="none" collapsable={false} style={styles.offscreenCapture}>
          <View ref={offscreenCardRef} collapsable={false}>
            <InvoicePreviewCard
              business={business}
              details={details}
              settings={businessSettings}
            />
          </View>
        </View>
      ) : null}

      <ConfirmDialog
        visible={Boolean(confirmAction)}
        title={confirmAction === 'returned' ? 'Process Sales Return?' : 'Cancel Invoice?'}
        message="This will restore all item stock back to inventory and reverse any unpaid customer balance."
        confirmLabel={confirmAction === 'returned' ? 'Confirm Return' : 'Cancel Bill'}
        destructive
        loading={busy}
        onConfirm={handleReverse}
        onCancel={() => setConfirmAction(null)}
      />
    </Screen>
  );
}

function TotLine({
  label,
  value,
  bold,
  color,
}: {
  label: string;
  value: string;
  bold?: boolean;
  color?: string;
}) {
  const { colors } = useAppTheme();
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 3 }}>
      <Text
        style={{
          fontSize: bold ? 14 : 13,
          fontWeight: bold ? '700' : '500',
          color: bold ? colors.textPrimary : colors.textSecondary,
        }}
      >
        {label}
      </Text>
      <Text
        style={{
          fontSize: bold ? 15 : 13,
          fontWeight: bold ? '700' : '600',
          color: color ?? colors.textPrimary,
        }}
      >
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  scroll: {
    padding: Spacing.md,
    paddingBottom: 40,
  },
  shareBar: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 12,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  itemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 9,
  },
  totalsBox: {
    marginTop: 8,
    paddingTop: 10,
    borderTopWidth: 1,
  },
  payRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 6,
  },
  backdrop: {
    flex: 1,
    justifyContent: 'center',
    padding: Spacing.lg,
  },
  modalCard: {
    borderRadius: Radii.xl,
    borderWidth: 1,
    padding: Spacing.lg,
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  offscreenCapture: {
    position: 'absolute',
    left: -10000,
    top: 0,
    width: 380,
  },
});
