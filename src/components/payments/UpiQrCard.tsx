import * as Linking from 'expo-linking';
import { router } from 'expo-router';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  RefreshCw,
  Share2,
  ShieldAlert,
} from 'lucide-react-native';
import React, { type ComponentRef, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Svg, { Rect } from 'react-native-svg';
import { captureRef } from 'react-native-view-shot';
import { Badge } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Radii, Spacing } from '@/constants/theme';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import {
  captureViewToCachePngUri,
  getShareOutcomeToast,
  shareDocumentFile,
  sharePlainText,
} from '@/services/shareService';
import {
  buildMerchantUpiUri,
  buildUpiQrMatrix,
  checkMerchantGatewayVerification,
  isValidUpiVpa,
  UPI_VERIFY_ENDPOINT,
} from '@/services/upiService';
import { useToastStore } from '@/stores/toastStore';
import type { Business, BusinessSettings, UpiVerificationSource } from '@/types/database';

interface UpiQrCardProps {
  business: Business | null;
  settings?: BusinessSettings | null;
  amount: number;
  transactionRef: string;
  invoiceNote?: string;
  utrRef: string;
  onChangeUtrRef: (text: string) => void;
  verificationState: 'pending' | 'verified';
  verifiedBy: UpiVerificationSource | null;
  onVerificationChange: (state: 'pending' | 'verified', source: UpiVerificationSource | null, utr?: string) => void;
}

export function UpiQrCard({
  business,
  settings,
  amount,
  transactionRef,
  invoiceNote,
  utrRef,
  onChangeUtrRef,
  verificationState,
  verifiedBy,
  onVerificationChange,
}: UpiQrCardProps) {
  const { colors } = useAppTheme();
  const showToast = useToastStore((s) => s.show);
  const [checkingGateway, setCheckingGateway] = useState(false);
  const [gatewayMsg, setGatewayMsg] = useState<string | null>(null);
  const [showConfirmForm, setShowConfirmForm] = useState(false);
  const [verifiedAmountText, setVerifiedAmountText] = useState(() =>
    amount > 0 ? amount.toFixed(2) : '',
  );
  const [manualAck, setManualAck] = useState(false);
  const [sharingQr, setSharingQr] = useState(false);
  const qrCaptureRef = useRef<ComponentRef<typeof View>>(null);

  const hasValidVpa = Boolean(business && isValidUpiVpa(business.upi_id));
  const showIntentBtn = settings?.default_upi_option === 'upi_intent';
  const currency = business?.currency ?? 'INR';

  const qrBundle = useMemo(() => {
    if (!business || !hasValidVpa || amount <= 0) return null;
    try {
      const uri = buildMerchantUpiUri({
        business,
        settings,
        amount,
        transactionRef,
        note: invoiceNote,
      });
      const matrix = buildUpiQrMatrix(uri);
      return { uri, matrix };
    } catch {
      return null;
    }
  }, [business, settings, hasValidVpa, amount, transactionRef, invoiceNote]);

  const handleOpenUpiApp = async () => {
    if (!qrBundle?.uri) return;
    try {
      const can = await Linking.canOpenURL(qrBundle.uri);
      if (can) {
        await Linking.openURL(qrBundle.uri);
      } else {
        showToast('info', 'No UPI app detected on this device — let the customer scan the QR code.');
      }
    } catch {
      showToast('error', 'Could not launch UPI app');
    }
  };

  const handleAutoCheck = async () => {
    if (!business || !business.upi_id) return;
    setCheckingGateway(true);
    try {
      const res = await checkMerchantGatewayVerification({
        businessId: business.id,
        upiVpa: business.upi_id,
        transactionRef,
        amount,
      });
      setGatewayMsg(res.message);
      if (res.verified && res.utr) {
        onChangeUtrRef(res.utr);
        onVerificationChange('verified', 'merchant_gateway', res.utr);
        showToast('success', 'Payment verified by merchant gateway');
      } else {
        showToast('info', 'Payment still Pending — manual bank check required if paid');
      }
    } finally {
      setCheckingGateway(false);
    }
  };

  const handleShareQr = async () => {
    if (!business || !qrBundle || sharingQr) return;
    setSharingQr(true);
    const shareMessage = `Pay ${formatMoney(amount, currency)} to ${business.name}\nUPI ID: ${business.upi_id}\nRef: ${transactionRef}\nUPI Link: ${qrBundle.uri}`;
    try {
      if (qrCaptureRef.current) {
        const uri = await captureViewToCachePngUri(
          (opts) => captureRef(qrCaptureRef.current as never, opts),
          `${business.name}_UPI_QR_${transactionRef}`,
        );
        if (uri) {
          const outcome = await shareDocumentFile({
            sourceUri: uri,
            filenamePrefix: `${business.name}_UPI_QR_${transactionRef}`,
            extension: 'png',
            mimeType: 'image/png',
            uti: 'public.png',
            dialogTitle: `Share UPI QR (${formatMoney(amount, currency)})`,
            textMessage: shareMessage,
          });
          const toast = getShareOutcomeToast(outcome, 'UPI QR image ready to share / save');
          if (toast) showToast(toast.type, toast.text);
          return;
        }
      }
      const fallback = await sharePlainText({
        title: `UPI Payment ${formatMoney(amount, currency)}`,
        message: shareMessage,
      });
      const toast = getShareOutcomeToast(fallback, 'UPI payment details ready to share');
      if (toast) showToast(toast.type, toast.text);
    } catch {
      const fallback = await sharePlainText({
        title: `UPI Payment ${formatMoney(amount, currency)}`,
        message: shareMessage,
      }).catch(() => ({ status: 'cancelled' as const }));
      const toast = getShareOutcomeToast(fallback, 'UPI payment details ready to share');
      if (toast) showToast(toast.type, toast.text);
    } finally {
      setSharingQr(false);
    }
  };

  if (!business || !hasValidVpa) {
    return (
      <View
        style={[
          styles.box,
          { backgroundColor: colors.dangerSoft, borderColor: colors.danger },
        ]}
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 6 }}>
          <ShieldAlert size={18} color={colors.danger} />
          <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary }}>
            Merchant UPI ID Not Configured
          </Text>
        </View>
        <Text style={{ fontSize: 12, color: colors.textSecondary, marginBottom: 10, lineHeight: 17 }}>
          Each business must use its own bank-linked UPI ID so customer money settles directly to
          the shop&apos;s bank account. Add {business?.name || 'your shop'}&apos;s UPI ID first.
        </Text>
        <Button
          title="Configure Shop UPI ID"
          size="sm"
          onPress={() => router.push('/settings/payment-settings')}
        />
      </View>
    );
  }

  const merchantPayee = settings?.upi_merchant_name || business.name;
  const qrSizePx = 176;
  const cellSize = qrBundle ? qrSizePx / qrBundle.matrix.size : 0;

  return (
    <View
      style={[
        styles.box,
        {
          backgroundColor: verificationState === 'verified' ? colors.successSoft : colors.surfaceMuted,
          borderColor: verificationState === 'verified' ? colors.success : colors.primary,
        },
      ]}
    >
      <View style={styles.headerRow}>
        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary }}>
            {merchantPayee}
          </Text>
          <Text style={{ fontSize: 11, color: colors.textSecondary }}>
            Direct VPA: {business.upi_id}
          </Text>
        </View>
        <Badge
          label={
            verificationState === 'verified'
              ? verifiedBy === 'merchant_gateway'
                ? 'GATEWAY VERIFIED'
                : 'MANUALLY VERIFIED BY SHOPKEEPER'
              : 'PENDING VERIFICATION'
          }
          tone={verificationState === 'verified' ? 'success' : 'warning'}
        />
      </View>

      {qrBundle && settings?.default_upi_option !== 'manual_ref' ? (
        <View style={styles.qrCenter}>
          <View ref={qrCaptureRef} collapsable={false} style={styles.qrFrame}>
            <Svg width={qrSizePx} height={qrSizePx} viewBox={`0 0 ${qrSizePx} ${qrSizePx}`}>
              <Rect x={0} y={0} width={qrSizePx} height={qrSizePx} fill="#FFFFFF" />
              {qrBundle.matrix.modules.map((dark, idx) => {
                if (!dark) return null;
                const row = Math.floor(idx / qrBundle.matrix.size);
                const col = idx % qrBundle.matrix.size;
                return (
                  <Rect
                    key={idx}
                    x={col * cellSize}
                    y={row * cellSize}
                    width={cellSize + 0.15}
                    height={cellSize + 0.15}
                    fill="#0F172A"
                  />
                );
              })}
            </Svg>
          </View>
          <Text style={{ fontSize: 16, fontWeight: '800', color: colors.textPrimary, marginTop: 8 }}>
            Pay {formatMoney(amount, currency)}
          </Text>
          <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 2 }}>
            Ref: {transactionRef} • Direct to {business.upi_id}
          </Text>

          <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
            <Button
              title="Share / Save QR"
              variant="outline"
              size="sm"
              icon={<Share2 size={13} color={colors.primary} />}
              onPress={handleShareQr}
              loading={sharingQr}
              disabled={sharingQr}
            />
            {showIntentBtn ? (
              <Button
                title="Open UPI App"
                variant="outline"
                size="sm"
                icon={<ExternalLink size={13} color={colors.primary} />}
                onPress={handleOpenUpiApp}
              />
            ) : null}
          </View>
        </View>
      ) : null}

      {/* Honest Manual Verification Instructions (Zero Gateway Fees Required) */}
      <View
        style={[
          styles.warnBox,
          { backgroundColor: colors.warningSoft, borderColor: colors.warning },
        ]}
      >
        <AlertTriangle size={15} color={colors.warning} style={{ marginTop: 1 }} />
        <Text style={{ flex: 1, fontSize: 11, color: colors.textSecondary, lineHeight: 16 }}>
          {gatewayMsg ||
            'After customer scans this QR in Google Pay / PhonePe / Paytm, open your own banking or UPI app to check actual credit. Never rely solely on screenshots — keep Pending until confirmed.'}
        </Text>
      </View>

      {UPI_VERIFY_ENDPOINT ? (
        <View style={{ flexDirection: 'row', gap: 8, marginBottom: 10 }}>
          <Button
            title="Check Automated Gateway"
            variant="outline"
            size="sm"
            loading={checkingGateway}
            icon={<RefreshCw size={13} color={colors.primary} />}
            onPress={handleAutoCheck}
            style={{ flex: 1 }}
          />
        </View>
      ) : null}

      {/* Two Primary Shopkeeper Actions */}
      <View style={{ flexDirection: 'row', gap: 8, marginBottom: showConfirmForm ? 10 : 0 }}>
        <Button
          title="Payment Not Received / Keep Pending"
          variant={verificationState === 'pending' && !showConfirmForm ? 'secondary' : 'outline'}
          size="sm"
          onPress={() => {
            setShowConfirmForm(false);
            setManualAck(false);
            onVerificationChange('pending', null);
          }}
          style={{ flex: 1 }}
        />
        <Button
          title={verificationState === 'verified' ? 'Manually Verified' : 'Confirm Payment Received'}
          variant={verificationState === 'verified' || showConfirmForm ? 'primary' : 'outline'}
          size="sm"
          icon={<CheckCircle2 size={14} color={verificationState === 'verified' || showConfirmForm ? '#FFFFFF' : colors.success} />}
          onPress={() => {
            setVerifiedAmountText(amount > 0 ? amount.toFixed(2) : '');
            setShowConfirmForm(true);
          }}
          style={{ flex: 1 }}
        />
      </View>

      {showConfirmForm ? (
        <View
          style={{
            marginTop: 8,
            paddingTop: 10,
            borderTopWidth: 1,
            borderTopColor: colors.border,
          }}
        >
          <Input
            label={`Verify Amount Credited in Your UPI/Bank App (${currency}) *`}
            value={verifiedAmountText}
            onChangeText={(txt) => {
              setVerifiedAmountText(txt);
              if (verificationState === 'verified') {
                onVerificationChange('pending', null);
              }
            }}
            keyboardType="decimal-pad"
            placeholder={amount.toFixed(2)}
            containerStyle={{ marginBottom: 8 }}
          />
          <Input
            label="UPI Transaction ID / UTR (Optional)"
            value={utrRef}
            onChangeText={(txt) => {
              onChangeUtrRef(txt);
              if (verificationState === 'verified') {
                onVerificationChange('pending', null);
              }
            }}
            placeholder="Optional — e.g. 12-digit UTR from bank app"
            containerStyle={{ marginBottom: 8 }}
          />

          <Pressable
            onPress={() => setManualAck((v) => !v)}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 10 }}
          >
            <View
              style={[
                styles.checkbox,
                {
                  borderColor: manualAck ? colors.primary : colors.borderStrong,
                  backgroundColor: manualAck ? colors.primary : colors.surface,
                },
              ]}
            >
              {manualAck ? <CheckCircle2 size={12} color="#FFFFFF" /> : null}
            </View>
            <Text style={{ flex: 1, fontSize: 11, color: colors.textSecondary }}>
              I opened my UPI / banking app and verified {formatMoney(amount, currency)} credited to{' '}
              {business.upi_id}.
            </Text>
          </Pressable>

          <Button
            title={
              verificationState === 'verified'
                ? 'Manually Verified by Shopkeeper'
                : `Confirm ${formatMoney(amount, currency)} Received`
            }
            variant="primary"
            size="sm"
            icon={<CheckCircle2 size={14} color="#FFFFFF" />}
            onPress={() => {
              const verifiedAmt = Number(verifiedAmountText);
              if (!Number.isFinite(verifiedAmt) || Math.abs(verifiedAmt - amount) > 0.01) {
                showToast(
                  'error',
                  `Verified amount must match expected ${formatMoney(amount, currency)}. Keep Pending if partial/short.`,
                );
                return;
              }
              if (!manualAck) {
                showToast('warning', 'Confirm that you checked your UPI / banking app first.');
                return;
              }
              const trimmedUtr = utrRef.trim();
              if (trimmedUtr.length > 0 && trimmedUtr.length < 4) {
                showToast('error', 'Entered UTR must be at least 4 characters (or leave blank).');
                return;
              }
              onVerificationChange('verified', 'manual_cashier', trimmedUtr || undefined);
            }}
            fullWidth
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    borderWidth: 1,
    borderRadius: Radii.lg,
    padding: Spacing.md,
    marginBottom: 12,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 10,
  },
  qrCenter: {
    alignItems: 'center',
    paddingVertical: 10,
  },
  qrFrame: {
    padding: 12,
    backgroundColor: '#FFFFFF',
    borderRadius: Radii.lg,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  warnBox: {
    flexDirection: 'row',
    gap: 8,
    padding: 9,
    borderRadius: Radii.md,
    borderWidth: 1,
    marginTop: 8,
    marginBottom: 10,
  },
  checkbox: {
    width: 18,
    height: 18,
    borderRadius: 4,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
