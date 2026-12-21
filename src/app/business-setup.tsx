import { type Href, Redirect, router, useLocalSearchParams } from 'expo-router';
import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { AccountVerificationView } from '@/components/ui/AccountVerificationView';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { Screen } from '@/components/ui/Screen';
import { StaffAccessDeniedScreen } from '@/components/ui/ShopRouteGuard';
import {
  BUSINESS_CATEGORIES,
  CURRENCIES,
  FINANCIAL_YEARS,
  GST_RATES,
} from '@/constants/categories';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import { isVerifiedPlatformRoleSession } from '@/features/auth/authRouting';
import { businessSetupSchema } from '@/features/validation/schemas';
import { useAccountVerificationRecovery } from '@/hooks/useAccountVerificationRecovery';
import { useAppTheme } from '@/hooks/useAppTheme';
import { refreshActiveShopEntitlement, setActiveBusinessId } from '@/services/authService';
import { syncNow } from '@/services/syncEngine';
import { useAdminStore } from '@/stores/adminStore';
import { useAuthStore } from '@/stores/authStore';
import { usePosStore } from '@/stores/posStore';
import { useToastStore } from '@/stores/toastStore';

export default function BusinessSetupScreen() {
  const { colors } = useAppTheme();
  const { mode } = useLocalSearchParams<{ mode?: string }>();
  const isAddMode = mode === 'add';
  const authInitialized = useAuthStore((s) => s.initialized);
  const user = useAuthStore((s) => s.user);
  const isOfflineSession = useAuthStore((s) => s.isOfflineSession);
  const business = useAuthStore((s) => s.business);
  const activeStaff = useAuthStore((s) => s.activeStaff);
  const setBusinessContext = useAuthStore((s) => s.setBusinessContext);
  const adminInitialized = useAdminStore((s) => s.initialized);
  const adminVerifying = useAdminStore((s) => s.verifying);
  const adminServerVerified = useAdminStore((s) => s.serverVerified);
  const adminSession = useAdminStore((s) => s.session);
  const verificationError = useAdminStore((s) => s.verificationError);
  const isAdminSessionExpired = useAdminStore((s) => s.isSessionExpired);
  const showToast = useToastStore((s) => s.show);

  const shouldVerifyCloudRole = Boolean(authInitialized && user && !isOfflineSession);
  const { effectiveError, retrying, handleRetry, handleSignOut } =
    useAccountVerificationRecovery({
      shouldVerify: shouldVerifyCloudRole,
      adminInitialized,
      adminVerifying,
      verificationError,
    });

  const awaitingVerification =
    !authInitialized || Boolean(user && !isOfflineSession && (!adminInitialized || adminVerifying));

  const isPlatformStaff = Boolean(
    user &&
      isVerifiedPlatformRoleSession({
        adminSession,
        adminServerVerified,
        adminSessionExpired: isAdminSessionExpired(),
        userId: user.id,
        isOfflineSession,
      }),
  );

  const [name, setName] = useState('');
  const [ownerName, setOwnerName] = useState(user?.fullName || '');
  const [category, setCategory] = useState<string>(BUSINESS_CATEGORIES[0]);
  const [phone, setPhone] = useState(user?.phone || '');
  const [email, setEmail] = useState(user?.email || '');
  const [address, setAddress] = useState('');
  const [gstin, setGstin] = useState('');
  const [currency, setCurrency] = useState('INR');
  const [financialYear, setFinancialYear] = useState<string>(FINANCIAL_YEARS[1]);
  const [invoicePrefix, setInvoicePrefix] = useState('KX');
  const [gstEnabled, setGstEnabled] = useState(true);
  const [defaultGstRate, setDefaultGstRate] = useState(18);
  const [allowNegativeStock, setAllowNegativeStock] = useState(false);
  const [invoiceFooter, setInvoiceFooter] = useState('Thank you for your business!');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);

  const handleSave = async () => {
    if (!user) return;
    if (business && activeStaff && activeStaff.role !== 'owner') {
      showToast('error', 'Owner verification required to add or modify businesses.');
      return;
    }
    const parsed = businessSetupSchema.safeParse({
      name,
      owner_name: ownerName,
      category,
      phone,
      email,
      address,
      gstin,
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
      showToast('error', 'Please check highlighted fields');
      return;
    }

    setErrors({});
    setLoading(true);
    try {
      const { business, settings } = await saveBusinessAndSettings({
        owner_id: user.id,
        ...parsed.data,
      });
      await setActiveBusinessId(business.id);
      setBusinessContext(business, settings);
      usePosStore.getState().resetCart(settings.gst_enabled);
      await refreshActiveShopEntitlement({
        pullCloud: true,
        userId: user.id,
        business,
      }).catch(() => undefined);
      syncNow(business.id).catch(() => undefined);
      showToast('success', `${business.name} is ready!`);
      const latestAuth = useAuthStore.getState();
      if (
        latestAuth.activeShop?.account_status === 'suspended' ||
        latestAuth.entitlement?.effectiveStatus === 'suspended'
      ) {
        router.replace('/subscription');
      } else {
        router.replace('/(tabs)');
      }
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Failed to save business');
    } finally {
      setLoading(false);
    }
  };

  if (!authInitialized) {
    return (
      <Screen edges={['top', 'bottom', 'left', 'right']}>
        <AccountVerificationView
          title="Verifying account access..."
          error={null}
          onRetry={handleRetry}
          onSignOut={handleSignOut}
        />
      </Screen>
    );
  }

  if (!user) {
    return <Redirect href="/(auth)/login" />;
  }

  if (isPlatformStaff) {
    return <Redirect href={'/admin' as Href} />;
  }

  if (business && activeStaff && activeStaff.role !== 'owner') {
    return <StaffAccessDeniedScreen requiredPermission="owner_only" title="Add New Business" />;
  }

  if (awaitingVerification || (shouldVerifyCloudRole && effectiveError)) {
    return (
      <Screen edges={['top', 'bottom', 'left', 'right']}>
        <AccountVerificationView
          title="Verifying account access..."
          error={shouldVerifyCloudRole ? effectiveError : null}
          retrying={retrying}
          onRetry={handleRetry}
          onSignOut={handleSignOut}
        />
      </Screen>
    );
  }

  return (
    <Screen
      title={isAddMode ? 'Add New Business' : 'Set Up Your Shop'}
      subtitle={isAddMode ? 'Each business keeps separate UPI, stock & accounts' : 'Configure your business details'}
      showBack={isAddMode}
      edges={isAddMode ? ['left', 'right'] : ['top', 'bottom', 'left', 'right']}
    >
      <KeyboardAwareScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <Card style={styles.section}>
          <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>Business Profile</Text>
          <Input
            label="Business / Shop Name *"
            placeholder="e.g. Sharma Kirana & General Store"
            value={name}
            onChangeText={setName}
            error={errors.name}
          />
          <Input
            label="Owner Name *"
            placeholder="e.g. Ramesh Sharma"
            value={ownerName}
            onChangeText={setOwnerName}
            error={errors.owner_name}
          />

          <Text style={[styles.label, { color: colors.textSecondary }]}>Business Category</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 12 }}>
            <View style={styles.chipRow}>
              {BUSINESS_CATEGORIES.map((cat) => {
                const selected = category === cat;
                return (
                  <Pressable
                    key={cat}
                    onPress={() => setCategory(cat)}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: selected ? colors.primarySoft : colors.surfaceMuted,
                        borderColor: selected ? colors.primary : colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: '600',
                        color: selected ? colors.primary : colors.textSecondary,
                      }}
                    >
                      {cat}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </ScrollView>

          <Input
            label="Phone Number *"
            placeholder="9876543210"
            value={phone}
            onChangeText={setPhone}
            keyboardType="phone-pad"
            error={errors.phone}
          />
          <Input
            label="Business Email"
            placeholder="shop@example.com"
            value={email}
            onChangeText={setEmail}
            autoCapitalize="none"
            keyboardType="email-address"
            error={errors.email}
          />
          <Input
            label="Shop Address"
            placeholder="Main Market, Sector 4, Jaipur"
            value={address}
            onChangeText={setAddress}
            multiline
          />
          <Input
            label="GSTIN (Optional)"
            placeholder="27AAPFU0939F1ZV"
            value={gstin}
            onChangeText={setGstin}
            autoCapitalize="characters"
            error={errors.gstin}
          />
        </Card>

        <Card style={styles.section}>
          <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>
            Currency, Financial Year & Billing
          </Text>

          <Text style={[styles.label, { color: colors.textSecondary }]}>Currency</Text>
          <View style={[styles.chipRow, { marginBottom: 12 }]}>
            {CURRENCIES.map((c) => {
              const selected = currency === c.code;
              return (
                <Pressable
                  key={c.code}
                  onPress={() => setCurrency(c.code)}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: selected ? colors.primarySoft : colors.surfaceMuted,
                      borderColor: selected ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: '600',
                      color: selected ? colors.primary : colors.textSecondary,
                    }}
                  >
                    {c.symbol} {c.code}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <Text style={[styles.label, { color: colors.textSecondary }]}>Financial Year</Text>
          <View style={[styles.chipRow, { marginBottom: 12 }]}>
            {FINANCIAL_YEARS.map((fy) => {
              const selected = financialYear === fy;
              return (
                <Pressable
                  key={fy}
                  onPress={() => setFinancialYear(fy)}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: selected ? colors.primarySoft : colors.surfaceMuted,
                      borderColor: selected ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: '600',
                      color: selected ? colors.primary : colors.textSecondary,
                    }}
                  >
                    {fy}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <Input
            label="Invoice Prefix"
            placeholder="KX"
            value={invoicePrefix}
            onChangeText={setInvoicePrefix}
            autoCapitalize="characters"
            error={errors.invoice_prefix}
          />

          <View style={styles.switchRow}>
            <View style={{ flex: 1 }}>
              <Text style={[styles.switchTitle, { color: colors.textPrimary }]}>Enable GST Billing</Text>
              <Text style={[styles.switchSub, { color: colors.textMuted }]}>
                Calculate CGST/SGST on invoices by default
              </Text>
            </View>
            <Switch value={gstEnabled} onValueChange={setGstEnabled} />
          </View>

          {gstEnabled ? (
            <>
              <Text style={[styles.label, { color: colors.textSecondary, marginTop: 8 }]}>
                Default GST Rate (%)
              </Text>
              <View style={[styles.chipRow, { marginBottom: 12 }]}>
                {GST_RATES.map((rate) => {
                  const selected = defaultGstRate === rate;
                  return (
                    <Pressable
                      key={rate}
                      onPress={() => setDefaultGstRate(rate)}
                      style={[
                        styles.chip,
                        {
                          backgroundColor: selected ? colors.primarySoft : colors.surfaceMuted,
                          borderColor: selected ? colors.primary : colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: '600',
                          color: selected ? colors.primary : colors.textSecondary,
                        }}
                      >
                        {rate}%
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </>
          ) : null}

          <View style={styles.switchRow}>
            <View style={{ flex: 1 }}>
              <Text style={[styles.switchTitle, { color: colors.textPrimary }]}>
                Allow Negative Stock
              </Text>
              <Text style={[styles.switchSub, { color: colors.textMuted }]}>
                Allow selling items even if stock reaches zero
              </Text>
            </View>
            <Switch value={allowNegativeStock} onValueChange={setAllowNegativeStock} />
          </View>

          <Input
            label="Invoice Footer Note"
            placeholder="Thank you for your business!"
            value={invoiceFooter}
            onChangeText={setInvoiceFooter}
            containerStyle={{ marginTop: 10 }}
          />
        </Card>

        <Button
          title="Complete Setup & Open Dashboard"
          onPress={handleSave}
          loading={loading}
          size="lg"
          fullWidth
        />
      </KeyboardAwareScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: {
    padding: Spacing.md,
    paddingBottom: 40,
  },
  section: {
    marginBottom: Spacing.md,
  },
  sectionTitle: {
    ...Typography.h3,
    marginBottom: Spacing.sm,
  },
  label: {
    ...Typography.caption,
    marginBottom: 6,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  chip: {
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 10,
    gap: 12,
  },
  switchTitle: {
    ...Typography.bodyMedium,
  },
  switchSub: {
    fontSize: 12,
    marginTop: 2,
  },
});
