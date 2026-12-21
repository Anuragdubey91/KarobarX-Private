import { useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { AlertTriangle, Building2, CheckCircle2, QrCode, ShieldCheck } from 'lucide-react-native';
import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Badge, Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import { paymentSettingsSchema } from '@/features/validation/schemas';
import { useAppTheme } from '@/hooks/useAppTheme';
import { syncNow } from '@/services/syncEngine';
import { UPI_VERIFY_ENDPOINT } from '@/services/upiService';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import type { DefaultUpiOption, PaymentMethod } from '@/types/database';

const PREFERRED_METHODS: { key: PaymentMethod; label: string }[] = [
  { key: 'cash', label: 'Cash' },
  { key: 'upi', label: 'UPI (Merchant QR)' },
  { key: 'card', label: 'Card' },
  { key: 'bank', label: 'Bank Transfer' },
  { key: 'credit', label: 'Udhaar' },
];

const UPI_OPTIONS: { key: DefaultUpiOption; label: string; desc: string }[] = [
  {
    key: 'dynamic_qr',
    label: 'Dynamic Amount QR',
    desc: 'Show scannable QR pre-filled with exact bill total & invoice ref',
  },
  {
    key: 'upi_intent',
    label: 'QR + Open UPI App',
    desc: 'Show dynamic QR plus quick button to open UPI apps on this device',
  },
  {
    key: 'manual_ref',
    label: 'Manual UTR Reference',
    desc: 'Enter customer UPI UTR / transaction reference directly at billing',
  },
];

export default function PaymentSettingsScreen() {
  const { colors } = useAppTheme();
  const queryClient = useQueryClient();
  const user = useAuthStore((s) => s.user);
  const business = useAuthStore((s) => s.business);
  const settings = useAuthStore((s) => s.businessSettings);
  const setBusinessContext = useAuthStore((s) => s.setBusinessContext);
  const showToast = useToastStore((s) => s.show);

  const [upiId, setUpiId] = useState(business?.upi_id ?? '');
  const [merchantName, setMerchantName] = useState(
    settings?.upi_merchant_name || business?.name || '',
  );
  const [preferredMethod, setPreferredMethod] = useState<PaymentMethod>(
    settings?.preferred_payment_method ?? 'cash',
  );
  const [defaultUpiOption, setDefaultUpiOption] = useState<DefaultUpiOption>(
    settings?.default_upi_option ?? 'dynamic_qr',
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'settings',
    title: 'Payment & UPI Settings',
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  const handleSave = async () => {
    if (!user || !business || !settings) return;
    const parsed = paymentSettingsSchema.safeParse({
      upi_id: upiId.trim() || undefined,
      upi_merchant_name: merchantName.trim() || business.name,
      preferred_payment_method: preferredMethod,
      default_upi_option: defaultUpiOption,
    });

    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? '');
        if (key && !next[key]) next[key] = issue.message;
      }
      setErrors(next);
      showToast('error', parsed.error.issues[0]?.message || 'Check UPI settings');
      return;
    }

    setErrors({});
    setSaving(true);
    try {
      const updated = await saveBusinessAndSettings({
        id: business.id,
        owner_id: user.id,
        name: business.name,
        owner_name: business.owner_name,
        category: business.category,
        phone: business.phone,
        email: business.email ?? undefined,
        address: business.address ?? undefined,
        gstin: business.gstin ?? undefined,
        currency: business.currency,
        financial_year: business.financial_year,
        logo_url: business.logo_url ?? null,
        upi_id: parsed.data.upi_id || null,
        invoice_prefix: settings.invoice_prefix,
        gst_enabled: settings.gst_enabled,
        default_gst_rate: settings.default_gst_rate,
        allow_negative_stock: settings.allow_negative_stock,
        invoice_footer: settings.invoice_footer,
        terms_and_conditions: settings.terms_and_conditions ?? undefined,
        invoice_template: settings.invoice_template,
        invoice_color: settings.invoice_color,
        invoice_paper_size: settings.invoice_paper_size,
        thermal_printer_name: settings.thermal_printer_name,
        thermal_printer_width: settings.thermal_printer_width,
        upi_merchant_name: parsed.data.upi_merchant_name,
        preferred_payment_method: parsed.data.preferred_payment_method,
        default_upi_option: parsed.data.default_upi_option,
      });

      setBusinessContext(updated.business, updated.settings);
      queryClient.invalidateQueries();
      syncNow(updated.business.id).catch(() => undefined);
      showToast('success', 'Business UPI & payment settings saved');
      router.back();
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Failed to save payment settings');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Screen title="Payment & UPI Settings" subtitle={business?.name} showBack>
      <KeyboardAwareScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        {/* Direct Bank Settlement Notice */}
        <Card
          style={{
            marginBottom: 12,
            backgroundColor: colors.primarySoft,
            borderColor: colors.primary,
          }}
        >
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <Building2 size={18} color={colors.primary} style={{ marginTop: 2 }} />
            <View style={{ flex: 1 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary }}>
                  Direct Merchant Bank Settlement
                </Text>
                <Badge label="ISOLATED" tone="primary" />
              </View>
              <Text style={{ fontSize: 12, color: colors.textSecondary, lineHeight: 17 }}>
                UPI QR codes built for {business?.name} use ONLY this business&apos;s own UPI ID.
                Customer payments settle directly into your bank account — KarobarX never collects
                or routes funds.
              </Text>
            </View>
          </View>
        </Card>

        <Card style={{ marginBottom: 12 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 10 }}>
            <QrCode size={17} color={colors.primary} />
            <Text style={[Typography.h3, { color: colors.textPrimary }]}>Merchant UPI Details</Text>
          </View>

          <Input
            label="Business UPI ID (VPA)"
            placeholder="e.g. sharmakirana@okicici or 9876543210@ybl"
            value={upiId}
            onChangeText={setUpiId}
            autoCapitalize="none"
            autoCorrect={false}
            error={errors.upi_id}
          />
          <Input
            label="Registered Merchant / Payee Name *"
            placeholder="Name shown in customer UPI app"
            value={merchantName}
            onChangeText={setMerchantName}
            error={errors.upi_merchant_name}
          />
        </Card>

        <Card style={{ marginBottom: 12 }}>
          <Text style={[styles.label, { color: colors.textSecondary }]}>
            Preferred Billing Payment Method
          </Text>
          <View style={[styles.chipRow, { marginBottom: 14 }]}>
            {PREFERRED_METHODS.map((m) => {
              const active = preferredMethod === m.key;
              return (
                <Pressable
                  key={m.key}
                  onPress={() => setPreferredMethod(m.key)}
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
                      fontSize: 12,
                      fontWeight: '600',
                      color: active ? colors.primary : colors.textSecondary,
                    }}
                  >
                    {m.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <Text style={[styles.label, { color: colors.textSecondary }]}>Default UPI Option</Text>
          <View style={{ gap: 8 }}>
            {UPI_OPTIONS.map((opt) => {
              const active = defaultUpiOption === opt.key;
              return (
                <Pressable
                  key={opt.key}
                  onPress={() => setDefaultUpiOption(opt.key)}
                  style={[
                    styles.optCard,
                    {
                      backgroundColor: active ? colors.primarySoft : colors.surfaceMuted,
                      borderColor: active ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                    <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary }}>
                      {opt.label}
                    </Text>
                    {active ? <CheckCircle2 size={15} color={colors.primary} /> : null}
                  </View>
                  <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 2 }}>{opt.desc}</Text>
                </Pressable>
              );
            })}
          </View>
        </Card>

        {/* Automatic Verification Status Card */}
        <Card
          style={{
            marginBottom: 16,
            backgroundColor: UPI_VERIFY_ENDPOINT ? colors.successSoft : colors.warningSoft,
            borderColor: UPI_VERIFY_ENDPOINT ? colors.success : colors.warning,
          }}
        >
          <View style={{ flexDirection: 'row', gap: 10 }}>
            {UPI_VERIFY_ENDPOINT ? (
              <ShieldCheck size={18} color={colors.success} />
            ) : (
              <AlertTriangle size={18} color={colors.warning} />
            )}
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary }}>
                {UPI_VERIFY_ENDPOINT
                  ? 'Optional Automated Gateway Configured'
                  : 'Manual Shopkeeper Verification Mode (No Gateway Required)'}
              </Text>
              <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 3, lineHeight: 17 }}>
                {UPI_VERIFY_ENDPOINT
                  ? 'Optional server-side gateway verification is configured alongside Manual Shopkeeper verification.'
                  : 'No Razorpay, Cashfree, API keys, or webhooks required and 0% gateway transaction fee. Check your own UPI/bank app after the customer scans your QR, then confirm received (with optional UTR) or keep Pending.'}
              </Text>
            </View>
          </View>
        </Card>

        <Button
          title="Save Payment Settings"
          onPress={handleSave}
          loading={saving}
          size="lg"
          fullWidth
        />
      </KeyboardAwareScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: Spacing.md, paddingBottom: 40 },
  label: { ...Typography.caption, marginBottom: 6 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { paddingHorizontal: 11, paddingVertical: 7, borderRadius: Radii.md, borderWidth: 1 },
  optCard: { padding: 11, borderRadius: Radii.md, borderWidth: 1 },
});
