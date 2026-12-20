import { useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  Clock,
  FileText,
  MessageCircle,
  Wallet,
  X,
} from 'lucide-react-native';
import React, { useRef, useState } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { UpiQrCard } from '@/components/payments/UpiQrCard';
import { Button } from '@/components/ui/Button';
import { Badge, Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { KeyboardSafeModal } from '@/components/ui/KeyboardSafeModal';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { recordCustomerUdhaarJama } from '@/database/repositories/khataRepo';
import { formatMoney, roundMoney, subtractMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import {
  generateAndShareUdhaarReceiptPdf,
  shareUdhaarReceiptViaWhatsApp,
} from '@/services/pdfService';
import { getShareOutcomeToast } from '@/services/shareService';
import { refreshSyncCounters, syncNow } from '@/services/syncEngine';
import { generateUpiTransactionRef, isValidUpiVpa } from '@/services/upiService';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import type {
  CustomerLedgerEntry,
  ExpensePaymentMethod,
  UpiVerificationSource,
} from '@/types/database';
import { formatDateTime } from '@/utils/date';
import { generateId } from '@/utils/id';

const PAYMENT_METHODS: { key: ExpensePaymentMethod; label: string }[] = [
  { key: 'cash', label: 'Cash' },
  { key: 'upi', label: 'UPI' },
  { key: 'card', label: 'Card' },
  { key: 'bank', label: 'Bank Transfer' },
];

interface UdhaarJamaModalProps {
  visible: boolean;
  customer: {
    id: string;
    name: string;
    phone?: string | null;
    current_balance: number;
  } | null;
  onClose: () => void;
  onPaymentRecorded?: (entry: CustomerLedgerEntry) => void;
}

export function UdhaarJamaModal({
  visible,
  customer,
  onClose,
  onPaymentRecorded,
}: UdhaarJamaModalProps) {
  return (
    <KeyboardSafeModal
      visible={visible && Boolean(customer)}
      variant="sheet"
      animationType="slide"
      onRequestClose={onClose}
    >
      {visible && customer ? (
        <UdhaarJamaModalBody
          customer={customer}
          onClose={onClose}
          onPaymentRecorded={onPaymentRecorded}
        />
      ) : null}
    </KeyboardSafeModal>
  );
}

function UdhaarJamaModalBody({
  customer,
  onClose,
  onPaymentRecorded,
}: {
  customer: NonNullable<UdhaarJamaModalProps['customer']>;
  onClose: () => void;
  onPaymentRecorded?: (entry: CustomerLedgerEntry) => void;
}) {
  const { colors } = useAppTheme();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const businessSettings = useAuthStore((s) => s.businessSettings);
  const activeStaff = useAuthStore((s) => s.activeStaff);
  const user = useAuthStore((s) => s.user);
  const syncState = useAuthStore((s) => s.syncState);
  const showToast = useToastStore((s) => s.show);

  const currency = business?.currency ?? 'INR';
  const outstanding = roundMoney(Math.max(0, customer.current_balance));
  const defaultMethod: ExpensePaymentMethod =
    businessSettings?.preferred_payment_method &&
    businessSettings.preferred_payment_method !== 'credit'
      ? businessSettings.preferred_payment_method
      : 'cash';

  const [amountText, setAmountText] = useState(outstanding > 0 ? outstanding.toFixed(2) : '');
  const [method, setMethod] = useState<ExpensePaymentMethod>(defaultMethod);
  const [refNo, setRefNo] = useState('');
  const [cardConfirmed, setCardConfirmed] = useState(false);
  const [upiTrRef] = useState(() => generateUpiTransactionRef('JAMA'));
  const [upiVerificationState, setUpiVerificationState] = useState<'pending' | 'verified'>('pending');
  const [upiVerifiedBy, setUpiVerifiedBy] = useState<UpiVerificationSource | null>(null);
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [receiptEntry, setReceiptEntry] = useState<CustomerLedgerEntry | null>(null);
  const [shareBusy, setShareBusy] = useState<'pdf' | 'wa' | null>(null);

  const idempotencyKeyRef = useRef(`jama-ui:${customer.id}:${generateId()}`);
  const submitLockRef = useRef(false);

  const parsedAmount = Number(amountText);
  const validPositive = Number.isFinite(parsedAmount) && parsedAmount > 0;
  const roundedEntered = validPositive ? roundMoney(parsedAmount) : 0;
  const exceedsOutstanding = roundedEntered - outstanding > 0.01;
  const remainingBalance =
    validPositive && !exceedsOutstanding
      ? Math.max(0, subtractMoney(outstanding, roundedEntered))
      : outstanding;

  const handleConfirmPayment = async () => {
    if (submitLockRef.current || !business) return;
    if (outstanding <= 0) {
      showToast('error', 'This customer has no outstanding udhaar due.');
      return;
    }
    if (!validPositive) {
      showToast('error', 'Enter a valid payment amount.');
      return;
    }
    if (exceedsOutstanding) {
      showToast('error', `Amount cannot exceed outstanding balance (${formatMoney(outstanding, currency)}).`);
      return;
    }
    if (method === 'upi' && !isValidUpiVpa(business.upi_id)) {
      showToast('error', 'Configure Business UPI ID in Payment Settings first.');
      return;
    }
    if (method === 'card') {
      if (!cardConfirmed) {
        showToast('warning', 'Confirm Card payment authorization before saving.');
        return;
      }
      if (refNo.trim().length > 0 && refNo.trim().length < 4) {
        showToast('error', 'Card reference must be at least 4 characters.');
        return;
      }
    }

    submitLockRef.current = true;
    setSaving(true);
    try {
      const entry = await recordCustomerUdhaarJama({
        businessId: business.id,
        customerId: customer.id,
        amount: roundedEntered,
        paymentMethod: method,
        referenceNo: refNo.trim() || null,
        upiVpa: method === 'upi' ? business.upi_id ?? null : null,
        upiTrRef: method === 'upi' ? upiTrRef : null,
        verificationStatus:
          method === 'upi' ? upiVerificationState : 'verified',
        verifiedBy:
          method === 'upi' ? upiVerifiedBy : 'manual_cashier',
        staffId: activeStaff?.id ?? user?.id ?? null,
        staffName: activeStaff?.name ?? business.owner_name,
        notes: notes.trim() || null,
        idempotencyKey: idempotencyKeyRef.current,
      });

      await queryClient.invalidateQueries();
      await refreshSyncCounters(business.id);
      syncNow(business.id).catch(() => undefined);

      setReceiptEntry(entry);
      onPaymentRecorded?.(entry);

      if (entry.verification_status === 'pending') {
        showToast('info', 'UPI payment saved as PENDING verification — balance unchanged until confirmed.');
      } else if (syncState === 'offline') {
        showToast('success', 'Payment recorded offline (queued for sync)');
      } else {
        showToast('success', `Received ${formatMoney(entry.amount, currency)} from ${customer.name}`);
      }
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Failed to record payment');
    } finally {
      submitLockRef.current = false;
      setSaving(false);
    }
  };

  if (receiptEntry && business) {
    const isPending = receiptEntry.verification_status === 'pending';
    const prevBal =
      typeof receiptEntry.previous_balance === 'number'
        ? receiptEntry.previous_balance
        : outstanding;
    return (
      <View style={[styles.sheet, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        <View style={[styles.headerRow, { borderBottomColor: colors.border }]}>
          <Text style={[Typography.h3, { color: colors.textPrimary }]}>Payment Receipt</Text>
          <Pressable onPress={onClose} hitSlop={10}>
            <X size={20} color={colors.textMuted} />
          </Pressable>
        </View>

        <KeyboardAwareScrollView contentContainerStyle={styles.body}>
          <Card
            style={{
              alignItems: 'center',
              marginBottom: 12,
              backgroundColor: isPending ? colors.warningSoft : colors.successSoft,
              borderColor: isPending ? colors.warning : colors.success,
            }}
          >
            {isPending ? (
              <Clock size={30} color={colors.warning} />
            ) : (
              <CheckCircle2 size={30} color={colors.success} />
            )}
            <Text style={[Typography.h3, { color: colors.textPrimary, marginTop: 8 }]}>
              {isPending
                ? 'Pending UPI Verification'
                : receiptEntry.payment_method === 'upi'
                  ? 'UPI Payment Verified'
                  : 'Udhaar Jama Recorded'}
            </Text>
            <Text style={{ fontSize: 22, fontWeight: '800', color: colors.textPrimary, marginTop: 4 }}>
              {formatMoney(receiptEntry.amount, currency)}
            </Text>
            <Text style={{ fontSize: 12, color: colors.textSecondary, textAlign: 'center', marginTop: 4 }}>
              {isPending
                ? 'Customer balance is NOT reduced until you confirm bank credit in Ledger.'
                : receiptEntry.verified_by === 'merchant_gateway'
                  ? 'Gateway Verified'
                  : 'Manually Verified by Shopkeeper'}
            </Text>
          </Card>

          <Card style={{ marginBottom: 12 }}>
            <ReceiptRow label="Business" value={business.name} />
            <ReceiptRow label="Customer" value={customer.name} />
            <ReceiptRow label="Payment Method" value={(receiptEntry.payment_method || 'cash').toUpperCase()} />
            <ReceiptRow label="Date & Time" value={formatDateTime(receiptEntry.entry_date)} />
            <ReceiptRow label="Previous Outstanding" value={formatMoney(prevBal, currency)} />
            <ReceiptRow
              label={isPending ? 'Pending Amount' : 'Amount Received'}
              value={formatMoney(receiptEntry.amount, currency)}
              bold
            />
            <ReceiptRow
              label="Remaining Balance"
              value={formatMoney(receiptEntry.balance_after, currency)}
              bold
            />
            {receiptEntry.reference_no ? (
              <ReceiptRow label="Ref / UTR" value={receiptEntry.reference_no} />
            ) : null}
            {receiptEntry.verified_by_name ? (
              <ReceiptRow label="Confirmed By" value={receiptEntry.verified_by_name} />
            ) : null}
          </Card>

          <View style={{ flexDirection: 'row', gap: 8, marginBottom: 10 }}>
            <Button
              title="PDF Receipt"
              variant="outline"
              icon={<FileText size={15} color={colors.primary} />}
              loading={shareBusy === 'pdf'}
              disabled={shareBusy !== null && shareBusy !== 'pdf'}
              onPress={() => {
                if (shareBusy) return;
                setShareBusy('pdf');
                generateAndShareUdhaarReceiptPdf({
                  business,
                  customerName: customer.name,
                  customerPhone: customer.phone,
                  entry: receiptEntry,
                })
                  .then((outcome) => {
                    const toast = getShareOutcomeToast(outcome, 'Receipt PDF ready to share');
                    if (toast) showToast(toast.type, toast.text);
                  })
                  .catch((err) =>
                    showToast('error', err instanceof Error ? err.message : 'PDF receipt failed'),
                  )
                  .finally(() => setShareBusy(null));
              }}
              style={{ flex: 1 }}
            />
            <Button
              title="WhatsApp"
              variant="secondary"
              icon={<MessageCircle size={15} color={colors.primary} />}
              loading={shareBusy === 'wa'}
              disabled={shareBusy !== null && shareBusy !== 'wa'}
              onPress={() => {
                if (shareBusy) return;
                setShareBusy('wa');
                shareUdhaarReceiptViaWhatsApp({
                  business,
                  customerName: customer.name,
                  customerPhone: customer.phone,
                  entry: receiptEntry,
                })
                  .then((outcome) => {
                    const toast = getShareOutcomeToast(outcome, 'Select WhatsApp to send receipt');
                    if (toast) showToast(toast.type, toast.text);
                  })
                  .catch((err) =>
                    showToast('error', err instanceof Error ? err.message : 'WhatsApp share failed'),
                  )
                  .finally(() => setShareBusy(null));
              }}
              style={{ flex: 1 }}
            />
          </View>

          <Button title="Done" onPress={onClose} fullWidth />
        </KeyboardAwareScrollView>
      </View>
    );
  }

  return (
    <View style={[styles.sheet, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <View style={[styles.headerRow, { borderBottomColor: colors.border }]}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1 }}>
          <View style={[styles.iconWrap, { backgroundColor: colors.successSoft }]}>
            <Wallet size={18} color={colors.success} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={[Typography.h3, { color: colors.textPrimary }]}>
              Receive Udhaar Jama
            </Text>
            <Text style={{ fontSize: 12, color: colors.textMuted }} numberOfLines={1}>
              {customer.name}
              {customer.phone ? ` • ${customer.phone}` : ''}
            </Text>
          </View>
        </View>
        <Pressable onPress={onClose} hitSlop={10} disabled={saving}>
          <X size={20} color={colors.textMuted} />
        </Pressable>
      </View>

      <KeyboardAwareScrollView
        style={{ maxHeight: 540 }}
        contentContainerStyle={styles.body}
      >
        <Card style={{ marginBottom: 12, backgroundColor: colors.surfaceMuted }}>
          <View style={styles.summaryGrid}>
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 11, color: colors.textMuted }}>Total Outstanding</Text>
              <Text style={{ fontSize: 16, fontWeight: '700', color: colors.danger, marginTop: 2 }}>
                {formatMoney(outstanding, currency)}
              </Text>
            </View>
            <View style={{ flex: 1, alignItems: 'center' }}>
              <Text style={{ fontSize: 11, color: colors.textMuted }}>Paying Now</Text>
              <Text style={{ fontSize: 16, fontWeight: '700', color: colors.success, marginTop: 2 }}>
                {formatMoney(roundedEntered, currency)}
              </Text>
            </View>
            <View style={{ flex: 1, alignItems: 'flex-end' }}>
              <Text style={{ fontSize: 11, color: colors.textMuted }}>Remaining Due</Text>
              <Text style={{ fontSize: 16, fontWeight: '700', color: colors.textPrimary, marginTop: 2 }}>
                {formatMoney(remainingBalance, currency)}
              </Text>
            </View>
          </View>
        </Card>

        {outstanding <= 0 ? (
          <Card style={{ marginBottom: 12, borderColor: colors.warning, backgroundColor: colors.warningSoft }}>
            <Text style={{ fontSize: 13, color: colors.textPrimary, fontWeight: '600' }}>
              No outstanding udhaar due for this customer.
            </Text>
          </Card>
        ) : null}

        <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 8, marginBottom: 4 }}>
          <Input
            label="Amount Received *"
            value={amountText}
            onChangeText={(txt) => {
              setAmountText(txt);
              setUpiVerificationState('pending');
              setUpiVerifiedBy(null);
            }}
            keyboardType="decimal-pad"
            placeholder="0.00"
            error={
              exceedsOutstanding
                ? `Cannot exceed outstanding ${formatMoney(outstanding, currency)}`
                : undefined
            }
            containerStyle={{ flex: 1 }}
            editable={!saving && outstanding > 0}
          />
          {outstanding > 0 ? (
            <Pressable
              onPress={() => setAmountText(outstanding.toFixed(2))}
              style={[
                styles.fullChip,
                { borderColor: colors.primary, backgroundColor: colors.primarySoft },
              ]}
            >
              <Text style={{ fontSize: 12, fontWeight: '700', color: colors.primary }}>Full</Text>
            </Pressable>
          ) : null}
        </View>

        <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textSecondary, marginBottom: 8 }}>
          Payment Method
        </Text>
        <View style={styles.methodRow}>
          {PAYMENT_METHODS.map((pm) => {
            const active = method === pm.key;
            return (
              <Pressable
                key={pm.key}
                onPress={() => {
                  setMethod(pm.key);
                  setUpiVerificationState('pending');
                  setUpiVerifiedBy(null);
                  setCardConfirmed(false);
                  setRefNo('');
                }}
                style={[
                  styles.methodChip,
                  {
                    backgroundColor: active ? colors.primary : colors.surfaceMuted,
                    borderColor: active ? colors.primary : colors.border,
                  },
                ]}
              >
                <Text style={{ fontSize: 12, fontWeight: '600', color: active ? '#FFFFFF' : colors.textPrimary }}>
                  {pm.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {method === 'upi' && validPositive && !exceedsOutstanding ? (
          <UpiQrCard
            business={business}
            settings={businessSettings}
            amount={roundedEntered}
            transactionRef={upiTrRef}
            invoiceNote={`Udhaar Jama - ${customer.name}`}
            utrRef={refNo}
            onChangeUtrRef={setRefNo}
            verificationState={upiVerificationState}
            verifiedBy={upiVerifiedBy}
            onVerificationChange={(nextState, source, utr) => {
              setUpiVerificationState(nextState);
              setUpiVerifiedBy(source);
              if (utr) setRefNo(utr);
            }}
          />
        ) : null}

        {method === 'card' || method === 'bank' ? (
          <Card style={{ marginBottom: 12 }}>
            <Input
              label={method === 'card' ? 'Card Auth / Approval Ref' : 'Bank UTR / Reference No.'}
              value={refNo}
              onChangeText={setRefNo}
              placeholder={method === 'card' ? 'Optional 4+ digit approval code' : 'Optional UTR / NEFT ref'}
              editable={!saving}
            />
            {method === 'card' ? (
              <Pressable
                onPress={() => setCardConfirmed((v) => !v)}
                style={[
                  styles.confirmCheck,
                  {
                    borderColor: cardConfirmed ? colors.success : colors.border,
                    backgroundColor: cardConfirmed ? colors.successSoft : colors.surfaceMuted,
                  },
                ]}
              >
                <Badge
                  label={cardConfirmed ? 'VERIFIED' : 'REQUIRED'}
                  tone={cardConfirmed ? 'success' : 'warning'}
                />
                <Text style={{ fontSize: 12, color: colors.textPrimary, flex: 1 }}>
                  Card POS slip / bank credit approved for {formatMoney(roundedEntered, currency)}
                </Text>
              </Pressable>
            ) : null}
          </Card>
        ) : null}

        <Input
          label="Notes (Optional)"
          value={notes}
          onChangeText={setNotes}
          placeholder="e.g. Partial settlement / counter receipt"
          editable={!saving}
        />
      </KeyboardAwareScrollView>

      <View style={[styles.footerRow, { borderTopColor: colors.border }]}>
        <Button
          title="Cancel"
          variant="outline"
          onPress={onClose}
          disabled={saving}
          style={{ flex: 1 }}
        />
        <Button
          title={
            method === 'upi'
              ? upiVerificationState === 'verified'
                ? 'Confirm UPI Received'
                : 'Save as Pending UPI'
              : `Confirm ${formatMoney(roundedEntered, currency)}`
          }
          onPress={handleConfirmPayment}
          loading={saving}
          disabled={saving || outstanding <= 0 || !validPositive || exceedsOutstanding}
          style={{ flex: 1.6 }}
        />
      </View>
    </View>
  );
}

function ReceiptRow({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  const { colors } = useAppTheme();
  return (
    <View style={styles.receiptRow}>
      <Text style={{ fontSize: 12, color: colors.textMuted }}>{label}</Text>
      <Text
        style={{
          fontSize: bold ? 14 : 12,
          fontWeight: bold ? '700' : '600',
          color: colors.textPrimary,
          maxWidth: '60%',
          textAlign: 'right',
        }}
      >
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end' },
  sheet: {
    borderTopLeftRadius: Radii.xl,
    borderTopRightRadius: Radii.xl,
    borderWidth: 1,
    borderBottomWidth: 0,
    maxHeight: '92%',
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm + 4,
    borderBottomWidth: 1,
  },
  iconWrap: {
    width: 34,
    height: 34,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: {
    padding: Spacing.md,
  },
  summaryGrid: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 8,
  },
  fullChip: {
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderRadius: Radii.md,
    borderWidth: 1,
    marginBottom: 14,
  },
  methodRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 12,
  },
  methodChip: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  confirmCheck: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 10,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  footerRow: {
    flexDirection: 'row',
    gap: 10,
    padding: Spacing.md,
    borderTopWidth: 1,
  },
  receiptRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 6,
  },
});
