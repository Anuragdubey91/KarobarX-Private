import { type Href, Redirect } from 'expo-router';
import React from 'react';
import { AccountVerificationView } from '@/components/ui/AccountVerificationView';
import { resolvePostAuthRoute } from '@/features/auth/authRouting';
import { useAccountVerificationRecovery } from '@/hooks/useAccountVerificationRecovery';
import { useAdminStore } from '@/stores/adminStore';
import { useAuthStore } from '@/stores/authStore';
import { useSettingsStore } from '@/stores/settingsStore';

export default function IndexGateScreen() {
  const hydrated = useSettingsStore((s) => s.hydrated);
  const hasSeenOnboarding = useSettingsStore((s) => s.hasSeenOnboarding);
  const initialized = useAuthStore((s) => s.initialized);
  const user = useAuthStore((s) => s.user);
  const business = useAuthStore((s) => s.business);
  const activeShop = useAuthStore((s) => s.activeShop);
  const entitlement = useAuthStore((s) => s.entitlement);
  const isOfflineSession = useAuthStore((s) => s.isOfflineSession);

  const adminInitialized = useAdminStore((s) => s.initialized);
  const adminVerifying = useAdminStore((s) => s.verifying);
  const adminServerVerified = useAdminStore((s) => s.serverVerified);
  const adminSession = useAdminStore((s) => s.session);
  const verificationError = useAdminStore((s) => s.verificationError);
  const isAdminSessionExpired = useAdminStore((s) => s.isSessionExpired);

  const shouldVerify = Boolean(hydrated && initialized && user && !isOfflineSession);
  const { effectiveError, retrying, handleRetry, handleSignOut } =
    useAccountVerificationRecovery({
      shouldVerify,
      adminInitialized,
      adminVerifying,
      verificationError,
    });

  const targetRoute = resolvePostAuthRoute({
    settingsHydrated: hydrated,
    hasSeenOnboarding,
    authInitialized: initialized,
    adminInitialized,
    adminVerifying,
    adminServerVerified,
    adminSession,
    adminSessionExpired: isAdminSessionExpired(),
    user,
    business,
    activeShop,
    entitlement,
    isOfflineSession,
  });

  if (!targetRoute) {
    return (
      <AccountVerificationView
        showLogo
        title="KarobarX"
        subtitle="Business Billing, Inventory & Khata"
        error={shouldVerify ? effectiveError : null}
        retrying={retrying}
        onRetry={handleRetry}
        onSignOut={handleSignOut}
      />
    );
  }

  if (shouldVerify && effectiveError && targetRoute !== ('/admin' as Href)) {
    return (
      <AccountVerificationView
        showLogo
        title="KarobarX"
        error={effectiveError}
        retrying={retrying}
        onRetry={handleRetry}
        onSignOut={handleSignOut}
      />
    );
  }

  return <Redirect href={targetRoute as Href} />;
}
