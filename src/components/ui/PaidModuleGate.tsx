import { type Href, Redirect, router } from 'expo-router';
import { AlertTriangle, Download, ShieldAlert } from 'lucide-react-native';
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Screen } from '@/components/ui/Screen';
import { StaffAccessDeniedScreen } from '@/components/ui/ShopRouteGuard';
import { Spacing, Typography } from '@/constants/theme';
import { useAppTheme } from '@/hooks/useAppTheme';
import { evaluateShopEntitlement } from '@/services/licensingService';
import type { RequiredStaffPermission } from '@/services/staffPermissionGuard';
import { isSupabaseConfigured } from '@/services/supabase';
import { useAdminStore } from '@/stores/adminStore';
import { useAuthStore } from '@/stores/authStore';

export function useShopEntitlementGuard() {
  const user = useAuthStore((s) => s.user);
  const isOfflineSession = useAuthStore((s) => s.isOfflineSession);
  const activeShop = useAuthStore((s) => s.activeShop);
  const latestLicense = useAuthStore((s) => s.latestLicense);
  const storeEntitlement = useAuthStore((s) => s.entitlement);
  const entitlementChecked = useAuthStore((s) => s.entitlementChecked);
  const adminRole = useAdminStore((s) => s.session?.role);
  const isPlatformRole = adminRole === 'super_admin' || adminRole === 'salesman';

  const entitlement =
    storeEntitlement ??
    (entitlementChecked
      ? evaluateShopEntitlement(activeShop, latestLicense, undefined, {
          allowOfflineWorkspaceFallback: !isSupabaseConfigured,
        })
      : null);

  const isLocked = activeShop?.login_status === 'locked';
  const isSuspended =
    activeShop?.account_status === 'suspended' || entitlement?.effectiveStatus === 'suspended';
  const isUnverifiedCloudEntitlement = Boolean(
    isSupabaseConfigured && user && !isOfflineSession && !isPlatformRole && (!entitlementChecked || !entitlement),
  );
  const isBlockedPaid =
    isUnverifiedCloudEntitlement ||
    Boolean(entitlementChecked && entitlement && !entitlement.canUsePaidModules);

  return {
    shop: activeShop,
    latestLicense,
    entitlement,
    entitlementChecked,
    isLocked,
    isSuspended,
    canUsePaidModules: !isLocked && !isSuspended && !isBlockedPaid,
  };
}

export function SubscriptionStatusBanner() {
  const { colors } = useAppTheme();
  const { entitlement, canUsePaidModules, isSuspended } = useShopEntitlementGuard();

  if (!entitlement) return null;
  if (canUsePaidModules && entitlement.effectiveStatus !== 'expiring_soon') {
    return null;
  }

  const isDanger = isSuspended || !canUsePaidModules;
  const bg = isDanger ? colors.dangerSoft : colors.warningSoft;
  const border = isDanger ? colors.danger : colors.warning;

  return (
    <Card
      style={{
        marginBottom: Spacing.md,
        backgroundColor: bg,
        borderColor: border,
      }}
    >
      <View style={styles.bannerRow}>
        <AlertTriangle size={18} color={border} />
        <View style={{ flex: 1 }}>
          <Text style={[Typography.h3, { color: colors.textPrimary, fontSize: 13 }]}>
            {isSuspended
              ? 'Shop Account Suspended'
              : !canUsePaidModules
                ? 'Plan Required / Expired'
                : `Plan Expiring in ${entitlement.remainingDays} Day(s)`}
          </Text>
          <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 2 }}>
            {entitlement.statusMessage}
          </Text>
        </View>
      </View>
      <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
        <Button
          title={!canUsePaidModules ? 'Activate / Renew Plan' : 'Renew Early'}
          size="sm"
          onPress={() => router.push('/subscription' as Href)}
          style={{ flex: 1 }}
        />
        <Button
          title="Backup Data"
          variant="outline"
          size="sm"
          onPress={() => router.push('/settings/backup-export' as Href)}
          style={{ flex: 1 }}
        />
      </View>
    </Card>
  );
}

export function PaidModuleGate({
  moduleTitle,
  requiredPermission,
  children,
}: {
  moduleTitle: string;
  requiredPermission?: RequiredStaffPermission | RequiredStaffPermission[];
  children: React.ReactNode;
}) {
  const { colors } = useAppTheme();
  const activeStaff = useAuthStore((s) => s.activeStaff);
  const { isLocked, isSuspended, canUsePaidModules, entitlement } = useShopEntitlementGuard();

  if (isLocked) {
    return <Redirect href="/(auth)/login" />;
  }

  if (isSuspended) {
    return <Redirect href="/subscription" />;
  }

  if (requiredPermission && activeStaff && activeStaff.role !== 'owner') {
    const perms = Array.isArray(requiredPermission) ? requiredPermission : [requiredPermission];
    const hasAny = perms.some(
      (p) => p !== 'owner_only' && Boolean(activeStaff.permissions[p]),
    );
    if (!hasAny) {
      return <StaffAccessDeniedScreen requiredPermission={perms[0]} title={moduleTitle} />;
    }
  }

  if (!canUsePaidModules) {
    return (
      <Screen title={moduleTitle} showBack>
        <View style={styles.lockWrap}>
          <Card style={{ maxWidth: 420, width: '100%' }}>
            <View style={{ alignItems: 'center' }}>
              <ShieldAlert size={36} color={colors.warning} />
              <Text style={[Typography.h2, { color: colors.textPrimary, marginTop: 12, textAlign: 'center' }]}>
                Subscription Required for {moduleTitle}
              </Text>
              <Text
                style={[
                  Typography.body,
                  { color: colors.textSecondary, textAlign: 'center', marginTop: 8, lineHeight: 20 },
                ]}
              >
                {entitlement?.statusMessage ||
                  'Your trial or subscription plan is not active. Existing business records remain safe.'}
              </Text>
              <View style={styles.lockActions}>
                <Button
                  title="View Plans & Activate"
                  onPress={() => router.push('/subscription' as Href)}
                  fullWidth
                />
                <Button
                  title="Export Data Backup"
                  variant="outline"
                  icon={<Download size={15} color={colors.textPrimary} />}
                  onPress={() => router.push('/settings/backup-export' as Href)}
                  fullWidth
                />
                <Button
                  title="Back to Home"
                  variant="ghost"
                  onPress={() => router.replace('/(tabs)' as Href)}
                  fullWidth
                />
              </View>
            </View>
          </Card>
        </View>
      </Screen>
    );
  }

  return <>{children}</>;
}

const styles = StyleSheet.create({
  bannerRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  lockWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: Spacing.lg,
  },
  lockActions: {
    width: '100%',
    gap: 10,
    marginTop: 18,
  },
});
