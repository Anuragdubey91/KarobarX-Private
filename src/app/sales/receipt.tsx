import { useQuery } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  FileText,
  Image as ImageIcon,
  MessageCircle,
  Printer,
  ReceiptText,
  X,
} from 'lucide-react-native';
import React, { type ComponentRef, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { captureRef } from 'react-native-view-shot';
import { InvoicePreviewCard } from '@/components/invoices/InvoicePreviewCard';
import { Badge, Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { Skeleton } from '@/components/ui/Skeleton';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { getCustomerById } from '@/database/repositories/customerRepo';
import { getSaleDetails } from '@/database/repositories/salesRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import {
  buildInvoiceShareMessage,
  generateAndShareInvoicePdf,
  printInvoiceHtml,
  shareInvoiceImageFile,
  shareInvoicePdfViaWhatsApp,
  shareViaWhatsAppText,
} from '@/services/pdfService';
import { captureViewToCachePngUri, getShareOutcomeToast } from '@/services/shareService';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import { formatDateTime } from '@/utils/date';

export default function PaymentReceiptScreen() {
  const { colors } = useAppTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const business = useAuthStore((s) => s.business);
  const businessSettings = useAuthStore((s) => s.businessSettings);
  const showToast = useToastStore((s) => s.show);
  const currency = business?.currency ?? 'INR';
  const [shareBusy, setShareBusy] = useState<
    'pdf' | 'print' | 'wa_pdf' | 'wa_image' | 'wa_text' | null
  >(null);
  const [whatsAppModal, setWhatsAppModal] = useState(false);
  const offscreenCardRef = useRef<ComponentRef<typeof View>>(null);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'pos',
    title: 'Payment Receipt',
  });

  const { data: details, isLoading } = useQuery({
    queryKey: ['sale-receipt', id],
    queryFn: () => getSaleDetails(id),
    enabled: Boolean(id && !routeGuard.blocked),
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  if (isLoading || !details) {
    return (
      <Screen title="Payment Receipt" showBack>
        <View style={{ padding: Spacing.md, gap: 12 }}>
          <Skeleton height={150} />
          <Skeleton height={180} />
        </View>
      </Screen>
    );
  }

  const { sale, payments } = details;
  const hasPendingUpi = payments.some(
    (p) => p.payment_method === 'upi' && p.verification_status === 'pending' && p.amount > 0,
  );
  const isPaid = sale.payment_status === 'paid' && !hasPendingUpi;
  const isPartial = sale.payment_status === 'partial';

  const statusTone = hasPendingUpi
    ? 'warning'
    : isPaid
      ? 'success'
      : isPartial
        ? 'warning'
        : 'danger';
  const statusHeading = hasPendingUpi
    ? 'Pending UPI Verification'
    : isPaid
      ? 'Payment Completed'
      : isPartial
        ? 'Partial Payment Recorded'
        : 'Credit / Udhaar Bill Saved';
  const statusSubtext = hasPendingUpi
    ? 'UPI QR was generated or scanned, but bank settlement has NOT been verified yet. Confirm receipt in View Invoice once settled.'
    : isPaid
      ? 'Full invoice amount has been recorded.'
      : `Remaining balance of ${formatMoney(sale.due_amount, currency)} is outstanding.`;

  const methodsLabel =
    payments.length > 0
      ? payments.map((p) => p.payment_method.toUpperCase()).join(' + ')
      : 'UDHAAR / CREDIT';
  const txRefs = payments
    .map((p) => p.reference_no || p.upi_tr_ref)
    .filter((v): v is string => Boolean(v && v.trim()));

  const handleDownloadPdf = async () => {
    if (!business || shareBusy) return;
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
    if (!business || shareBusy) return;
    setShareBusy('print');
    try {
      await printInvoiceHtml(business, details, businessSettings);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Print failed');
    } finally {
      setShareBusy(null);
    }
  };

  const getCustomerPhone = async (): Promise<string | null> => {
    if (!sale.customer_id) return null;
    const cust = await getCustomerById(sale.customer_id);
    return cust?.phone ?? null;
  };

  const handleWhatsAppPdf = async () => {
    if (!business || shareBusy) return;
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
    if (!business || shareBusy) return;
    setShareBusy('wa_image');
    try {
      if (!offscreenCardRef.current) {
        throw new Error('Invoice preview is not ready yet.');
      }
      const [phone, imageUri] = await Promise.all([
        getCustomerPhone(),
        captureViewToCachePngUri(
          (opts) => captureRef(offscreenCardRef.current as never, opts),
          `${business.name}_Invoice_${details.sale.invoice_number}`,
        ),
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
        err instanceof Error ? err.message : 'Could not capture invoice image — use PDF instead.',
      );
    } finally {
      setShareBusy(null);
    }
  };

  const handleWhatsAppText = async () => {
    if (!business || shareBusy) return;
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

  return (
    <Screen title="Payment Result" subtitle={sale.invoice_number} showBack={false}>
      <ScrollView contentContainerStyle={styles.scroll}>
        <Card
          style={{
            alignItems: 'center',
            paddingVertical: Spacing.xl,
            marginBottom: Spacing.md,
            backgroundColor: hasPendingUpi
              ? colors.warningSoft
              : isPaid
                ? colors.successSoft
                : colors.surface,
            borderColor: hasPendingUpi
              ? colors.warning
              : isPaid
                ? colors.success
                : colors.border,
          }}
        >
          <View
            style={[
              styles.iconCircle,
              {
                backgroundColor: hasPendingUpi
                  ? colors.warning
                  : isPaid
                    ? colors.success
                    : colors.primary,
              },
            ]}
          >
            {hasPendingUpi ? (
              <Clock size={28} color="#FFFFFF" />
            ) : isPaid ? (
              <CheckCircle2 size={28} color="#FFFFFF" />
            ) : (
              <AlertTriangle size={28} color="#FFFFFF" />
            )}
          </View>

          <View style={{ marginBottom: 8 }}>
            <Badge label={statusHeading.toUpperCase()} tone={statusTone} />
          </View>
          <Text style={[Typography.display, { color: colors.textPrimary }]}>
            {formatMoney(sale.paid_amount, currency)}
          </Text>
          <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 2 }}>
            Amount Received (of {formatMoney(sale.total_amount, currency)})
          </Text>
          <Text
            style={{
              fontSize: 12,
              color: colors.textSecondary,
              textAlign: 'center',
              marginTop: 10,
              paddingHorizontal: 12,
              lineHeight: 17,
            }}
          >
            {statusSubtext}
          </Text>
        </Card>

        <Card style={{ marginBottom: Spacing.md }}>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 10 }]}>
            Transaction Summary
          </Text>
          <DetailRow label="Invoice Number" value={sale.invoice_number} />
          <DetailRow label="Date & Time" value={formatDateTime(sale.sale_date)} />
          <DetailRow label="Customer" value={sale.customer_name || 'Walk-in Customer'} />
          <DetailRow label="Payment Method" value={methodsLabel} />
          {payments.some((p) => p.payment_method === 'upi' && p.verification_status === 'verified') ? (
            <DetailRow
              label="Verification Status"
              value={
                payments.some((p) => p.verified_by === 'merchant_gateway')
                  ? 'Gateway Verified'
                  : 'Manually Verified by Shopkeeper'
              }
              valueColor={colors.success}
            />
          ) : null}
          <DetailRow
            label="Transaction Reference"
            value={txRefs.length > 0 ? txRefs.join(', ') : 'N/A'}
          />
          <DetailRow
            label="Remaining Balance"
            value={formatMoney(sale.due_amount, currency)}
            valueColor={sale.due_amount > 0 ? colors.danger : colors.success}
            bold
          />
        </Card>

        <View style={styles.btnGrid}>
          <Button
            title="View Invoice"
            variant="secondary"
            icon={<ReceiptText size={15} color={colors.primary} />}
            onPress={() => router.replace(`/sales/${sale.id}`)}
            style={styles.halfBtn}
          />
          <Button
            title="Share PDF"
            variant="outline"
            icon={<FileText size={15} color={colors.primary} />}
            onPress={handleDownloadPdf}
            loading={shareBusy === 'pdf'}
            disabled={shareBusy !== null && shareBusy !== 'pdf'}
            style={styles.halfBtn}
          />
          <Button
            title="Share WhatsApp"
            variant="secondary"
            icon={<MessageCircle size={15} color={colors.primary} />}
            onPress={() => setWhatsAppModal(true)}
            loading={shareBusy === 'wa_pdf' || shareBusy === 'wa_image' || shareBusy === 'wa_text'}
            disabled={shareBusy !== null}
            style={styles.halfBtn}
          />
          <Button
            title="Print Receipt"
            variant="outline"
            icon={<Printer size={15} color={colors.textPrimary} />}
            onPress={handlePrint}
            loading={shareBusy === 'print'}
            disabled={shareBusy !== null && shareBusy !== 'print'}
            style={styles.halfBtn}
          />
        </View>

        <Button
          title="Return to Billing"
          icon={<ArrowLeft size={16} color="#FFFFFF" />}
          onPress={() => router.replace('/(tabs)/pos')}
          size="lg"
          fullWidth
          style={{ marginTop: 12 }}
        />
      </ScrollView>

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
              Attach the invoice PDF or image, or open a summary message in WhatsApp.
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
    </Screen>
  );
}

function DetailRow({
  label,
  value,
  valueColor,
  bold,
}: {
  label: string;
  value: string;
  valueColor?: string;
  bold?: boolean;
}) {
  const { colors } = useAppTheme();
  return (
    <View style={styles.detailRow}>
      <Text style={{ fontSize: 13, color: colors.textSecondary }}>{label}</Text>
      <Text
        numberOfLines={1}
        style={{
          fontSize: 13,
          fontWeight: bold ? '700' : '600',
          color: valueColor ?? colors.textPrimary,
          maxWidth: '58%',
          textAlign: 'right',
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
  iconCircle: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  detailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 6,
  },
  btnGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  halfBtn: {
    width: '48.5%',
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
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  offscreenCapture: {
    position: 'absolute',
    left: -10000,
    top: 0,
    width: 380,
  },
});
