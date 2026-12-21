import { type Href, Redirect, router } from 'expo-router';
import { Lock } from 'lucide-react-native';
import React from 'react';
import { StyleSheet, View } from 'react-native';
import { OwnerUnlockCard } from '@/components/staff/OwnerUnlockCard';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { Screen } from '@/components/ui/Screen';
import { Spacing } from '@/constants/theme';
import { isVerifiedPlatformRoleSession } from '@/features/auth/authRouting';
import { useAppTheme } from '@/hooks/useAppTheme';
import {
  PERMISSION_DESCRIPTIONS,
  type RequiredStaffPermission,
} from '@/services/staffPermissionGuard';
import { useAdminStore } from '@/stores/adminStore';
import { useAuthStore } from '@/stores/authStore';

export function StaffAccessDeniedScreen({
  requiredPermission,
  title,
  onGoBack,
}: {
  requiredPermission: RequiredStaffPermission;
  title?: string;
  onGoBack?: () => void;
}) {
  const { colors } = useAppTheme();
  const activeStaff = useAuthStore((s) => s.activeStaff);
  const label = PERMISSION_DESCRIPTIONS[requiredPermission] ?? 'this module';

  return (
    <Screen title={title ?? 'Access Restricted'} showBack={false} keyboardSafe={false}>
      <View style={styles.wrap}>
        <EmptyState
          icon={<Lock size={28} color={colors.danger} />}
          title={requiredPermission === 'owner_only' ? 'Owner Access Required' : `${label} Restricted`}
          description={
            activeStaff
              ? `Signed in as ${activeStaff.name} (${activeStaff.role}). "${label}" permission is required to open this screen.`
              : `Permission for ${label} is required.`
          }
        />

        {activeStaff ? (
          <View style={styles.unlockWrap}>
            <OwnerUnlockCard />
          </View>
        ) : null}

        <View style={styles.backWrap}>
          <Button
            title="Return to Home"
            variant="outline"
            onPress={() => {
              if (onGoBack) {
                onGoBack();
              } else {
                router.replace('/(tabs)');
              }
            }}
            fullWidth
          />
        </View>
      </View>
    </Screen>
  );
}

export function useShopRouteGuard(options: {
  requiredPermission?: RequiredStaffPermission | RequiredStaffPermission[];
  allowWithoutBusiness?: boolean;
  allowWhenSuspended?: boolean;
  title?: string;
} = {}): { blocked: boolean; fallback: React.ReactNode } {
  const authInitialized = useAuthStore((s) => s.initialized);
  const user = useAuthStore((s) => s.user);
  const business = useAuthStore((s) => s.business);
  const activeShop = useAuthStore((s) => s.activeShop);
  const entitlement = useAuthStore((s) => s.entitlement);
  const activeStaff = useAuthStore((s) => s.activeStaff);
  const isOfflineSession = useAuthStore((s) => s.isOfflineSession);

  const adminInitialized = useAdminStore((s) => s.initialized);
  const adminVerifying = useAdminStore((s) => s.verifying);
  const adminServerVerified = useAdminStore((s) => s.serverVerified);
  const adminSession = useAdminStore((s) => s.session);
  const isAdminSessionExpired = useAdminStore((s) => s.isSessionExpired);

  if (!authInitialized) return { blocked: true, fallback: null };
  if (!user) return { blocked: true, fallback: <Redirect href="/(auth)/login" /> };
  if (!isOfflineSession && (!adminInitialized || adminVerifying)) {
    return { blocked: true, fallback: null };
  }

  if (
    isVerifiedPlatformRoleSession({
      adminSession,
      adminServerVerified,
      adminSessionExpired: isAdminSessionExpired(),
      userId: user.id,
      isOfflineSession,
    })
  ) {
    return { blocked: true, fallback: <Redirect href={'/admin' as Href} /> };
  }

  if (activeShop?.login_status === 'locked') {
    return { blocked: true, fallback: <Redirect href="/(auth)/login" /> };
  }

  if (!options.allowWithoutBusiness && !business) {
    return { blocked: true, fallback: <Redirect href="/business-setup" /> };
  }

  if (
    !options.allowWhenSuspended &&
    (activeShop?.account_status === 'suspended' || entitlement?.effectiveStatus === 'suspended')
  ) {
    return { blocked: true, fallback: <Redirect href="/subscription" /> };
  }

  if (options.requiredPermission && activeStaff && activeStaff.role !== 'owner') {
    const perms = Array.isArray(options.requiredPermission)
      ? options.requiredPermission
      : [options.requiredPermission];
    const hasAny = perms.some(
      (p) => p !== 'owner_only' && Boolean(activeStaff.permissions[p]),
    );
    if (!hasAny) {
      return {
        blocked: true,
        fallback: (
          <StaffAccessDeniedScreen
            requiredPermission={perms[0]}
            title={options.title}
          />
        ),
      };
    }
  }

  return { blocked: false, fallback: null };
}

/**
 * Screen-level guard for non-tab shopkeeper stack routes when mounted directly
 * or accessed via deep-link / Web browser refresh.
 */
export function ShopRouteGuard({
  requiredPermission,
  allowWithoutBusiness = false,
  allowWhenSuspended = false,
  title,
  children,
}: {
  requiredPermission?: RequiredStaffPermission | RequiredStaffPermission[];
  allowWithoutBusiness?: boolean;
  allowWhenSuspended?: boolean;
  title?: string;
  children: React.ReactNode;
}) {
  const guard = useShopRouteGuard({
    requiredPermission,
    allowWithoutBusiness,
    allowWhenSuspended,
    title,
  });

  if (guard.blocked) {
    return <>{guard.fallback}</>;
  }

  return <>{children}</>;
}

const styles = StyleSheet.create({
  wrap: {
    padding: Spacing.md,
    gap: 14,
  },
  unlockWrap: {
    width: '100%',
  },
  backWrap: {
    marginTop: 4,
  },
});
