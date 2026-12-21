import { useQueryClient } from '@tanstack/react-query';
import * as ImagePicker from 'expo-image-picker';
import { router } from 'expo-router';
import { ImagePlus, Palette } from 'lucide-react-native';
import React, { useState } from 'react';
import { Image, Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { BUSINESS_CATEGORIES, CURRENCIES, FINANCIAL_YEARS, GST_RATES } from '@/constants/categories';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import { businessSetupSchema } from '@/features/validation/schemas';
import { useAppTheme } from '@/hooks/useAppTheme';
import { syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';

export default function BusinessProfileScreen() {
  const { colors } = useAppTheme();
  const queryClient = useQueryClient();
  const user = useAuthStore((s) => s.user);
  const business = useAuthStore((s) => s.business);
  const settings = useAuthStore((s) => s.businessSettings);
  const setBusinessContext = useAuthStore((s) => s.setBusinessContext);
  const showToast = useToastStore((s) => s.show);

  const [name, setName] = useState(business?.name ?? '');
  const [ownerName, setOwnerName] = useState(business?.owner_name ?? '');
  const [category, setCategory] = useState(business?.category ?? BUSINESS_CATEGORIES[0]);
  const [phone, setPhone] = useState(business?.phone ?? '');
  const [email, setEmail] = useState(business?.email ?? '');
  const [address, setAddress] = useState(business?.address ?? '');
  const [gstin, setGstin] = useState(business?.gstin ?? '');
  const [logoUrl, setLogoUrl] = useState<string | null>(business?.logo_url ?? null);
  const [upiId, setUpiId] = useState(business?.upi_id ?? '');
  const [currency, setCurrency] = useState(business?.currency ?? 'INR');
  const [financialYear, setFinancialYear] = useState(business?.financial_year ?? '2026-2027');
  const [invoicePrefix, setInvoicePrefix] = useState(settings?.invoice_prefix ?? 'KX');
  const [gstEnabled, setGstEnabled] = useState(settings?.gst_enabled ?? true);
  const [defaultGstRate, setDefaultGstRate] = useState(settings?.default_gst_rate ?? 18);
  const [allowNegativeStock, setAllowNegativeStock] = useState(settings?.allow_negative_stock ?? false);
  const [invoiceFooter, setInvoiceFooter] = useState(settings?.invoice_footer ?? 'Thank you for your business!');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'settings',
    title: 'Business Profile',
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  const handleSave = async () => {
    if (!user || !business) return;
    const parsed = businessSetupSchema.safeParse({
      name,
      owner_name: ownerName,
      category,
      phone,
      email,
      address,
      gstin,
      upi_id: upiId,
      currency,
      financial_year: financialYear,
      invoice_prefix: invoicePrefix,
      gst_enabled: gstEnabled,
      default_gst_rate: defaultGstRate,
      allow_negative_stock: allowNegativeStock,
      invoice_footer: invoiceFooter,
    });
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const k = String(issue.path[0] ?? '');
        if (k && !next[k]) next[k] = issue.message;
      }
      setErrors(next);
      return;
    }

    setErrors({});
    setSaving(true);
    try {
      const updated = await saveBusinessAndSettings({
        id: business.id,
        owner_id: user.id,
        logo_url: logoUrl,
        ...parsed.data,
      });
      setBusinessContext(updated.business, updated.settings);
      queryClient.invalidateQueries();
      syncNow(updated.business.id).catch(() => undefined);
      showToast('success', 'Business profile updated');
      router.back();
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Update failed');
    } finally {
      setSaving(false);
    }
  };

  const pickLogo = async () => {
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsEditing: true,
      quality: 0.7,
    });
    if (!res.canceled && res.assets[0]) {
      setLogoUrl(res.assets[0].uri);
    }
  };

  return (
    <Screen title="Business Profile" showBack>
      <KeyboardAwareScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <Card style={{ marginBottom: Spacing.md }}>
          <Pressable
            onPress={pickLogo}
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 12,
              padding: 12,
              borderRadius: Radii.md,
              borderWidth: 1,
              borderStyle: 'dashed',
              borderColor: colors.borderStrong,
              backgroundColor: colors.surfaceMuted,
              marginBottom: 14,
            }}
          >
            {logoUrl ? (
              <Image source={{ uri: logoUrl }} style={{ width: 52, height: 52, borderRadius: 8 }} />
            ) : (
              <View
                style={{
                  width: 52,
                  height: 52,
                  borderRadius: 8,
                  backgroundColor: colors.primarySoft,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <ImagePlus size={22} color={colors.primary} />
              </View>
            )}
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 14, fontWeight: '600', color: colors.textPrimary }}>
                {logoUrl ? 'Change Shop Logo' : 'Upload Shop Logo (Optional)'}
              </Text>
              <Text style={{ fontSize: 11, color: colors.textMuted }}>
                Printed on PDF invoices, previews, and quotations
              </Text>
            </View>
          </Pressable>
          <Input label="Business Name *" value={name} onChangeText={setName} error={errors.name} />
          <Input label="Owner Name *" value={ownerName} onChangeText={setOwnerName} error={errors.owner_name} />
          <Text style={[styles.label, { color: colors.textSecondary }]}>Category</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 12 }}>
            <View style={styles.chipRow}>
              {BUSINESS_CATEGORIES.map((c) => (
                <Pressable
                  key={c}
                  onPress={() => setCategory(c)}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: category === c ? colors.primarySoft : colors.surfaceMuted,
                      borderColor: category === c ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 12, fontWeight: '600', color: category === c ? colors.primary : colors.textSecondary }}>
                    {c}
                  </Text>
                </Pressable>
              ))}
            </View>
          </ScrollView>

          <Input label="Phone *" value={phone} onChangeText={setPhone} keyboardType="phone-pad" error={errors.phone} />
          <Input label="Email" value={email} onChangeText={setEmail} autoCapitalize="none" error={errors.email} />
          <Input label="Address" value={address} onChangeText={setAddress} multiline />
          <Input label="GSTIN" value={gstin} onChangeText={setGstin} autoCapitalize="characters" error={errors.gstin} />
          <Input label="Merchant UPI ID (Optional)" placeholder="e.g. shopname@okicici" value={upiId} onChangeText={setUpiId} autoCapitalize="none" error={errors.upi_id} />
          <Button
            title="Open Full Payment & UPI Settings"
            variant="outline"
            size="sm"
            onPress={() => router.push('/settings/payment-settings')}
          />
        </Card>

        <Card style={{ marginBottom: Spacing.md }}>
          <Text style={[styles.label, { color: colors.textSecondary }]}>Currency</Text>
          <View style={[styles.chipRow, { marginBottom: 12 }]}>
            {CURRENCIES.map((c) => (
              <Pressable
                key={c.code}
                onPress={() => setCurrency(c.code)}
                style={[
                  styles.chip,
                  {
                    backgroundColor: currency === c.code ? colors.primarySoft : colors.surfaceMuted,
                    borderColor: currency === c.code ? colors.primary : colors.border,
                  },
                ]}
              >
                <Text style={{ fontSize: 12, fontWeight: '600', color: currency === c.code ? colors.primary : colors.textSecondary }}>
                  {c.symbol} {c.code}
                </Text>
              </Pressable>
            ))}
          </View>

          <Text style={[styles.label, { color: colors.textSecondary }]}>Financial Year</Text>
          <View style={[styles.chipRow, { marginBottom: 12 }]}>
            {FINANCIAL_YEARS.map((fy) => (
              <Pressable
                key={fy}
                onPress={() => setFinancialYear(fy)}
                style={[
                  styles.chip,
                  {
                    backgroundColor: financialYear === fy ? colors.primarySoft : colors.surfaceMuted,
                    borderColor: financialYear === fy ? colors.primary : colors.border,
                  },
                ]}
              >
                <Text style={{ fontSize: 12, fontWeight: '600', color: financialYear === fy ? colors.primary : colors.textSecondary }}>
                  {fy}
                </Text>
              </Pressable>
            ))}
          </View>

          <Input label="Invoice Prefix" value={invoicePrefix} onChangeText={setInvoicePrefix} error={errors.invoice_prefix} />

          <View style={styles.switchRow}>
            <Text style={{ fontSize: 14, fontWeight: '600', color: colors.textPrimary }}>GST Billing Enabled</Text>
            <Switch value={gstEnabled} onValueChange={setGstEnabled} />
          </View>

          {gstEnabled ? (
            <View style={[styles.chipRow, { marginBottom: 12 }]}>
              {GST_RATES.map((r) => (
                <Pressable
                  key={r}
                  onPress={() => setDefaultGstRate(r)}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: defaultGstRate === r ? colors.primarySoft : colors.surfaceMuted,
                      borderColor: defaultGstRate === r ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 12, fontWeight: '600', color: defaultGstRate === r ? colors.primary : colors.textSecondary }}>
                    {r}%
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}

          <View style={styles.switchRow}>
            <Text style={{ fontSize: 14, fontWeight: '600', color: colors.textPrimary }}>Allow Negative Stock</Text>
            <Switch value={allowNegativeStock} onValueChange={setAllowNegativeStock} />
          </View>

          <Input label="Invoice Footer" value={invoiceFooter} onChangeText={setInvoiceFooter} containerStyle={{ marginTop: 8 }} />
          <Button
            title="Customize Invoice Templates & Printer"
            variant="outline"
            icon={<Palette size={15} color={colors.primary} />}
            onPress={() => router.push('/settings/invoice-customization')}
            style={{ marginTop: 8 }}
          />
        </Card>

        <Button title="Save Business Settings" onPress={handleSave} loading={saving} size="lg" fullWidth />
      </KeyboardAwareScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: Spacing.md, paddingBottom: 40 },
  label: { ...Typography.caption, marginBottom: 6 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { paddingHorizontal: 11, paddingVertical: 7, borderRadius: Radii.md, borderWidth: 1 },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 10 },
});
