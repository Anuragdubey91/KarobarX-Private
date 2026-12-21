import { router, useLocalSearchParams } from 'expo-router';
import * as Linking from 'expo-linking';
import React, { useEffect, useState } from 'react';
import { Platform } from 'react-native';
import { AccountVerificationView } from '@/components/ui/AccountVerificationView';
import { resolvePostAuthRoute } from '@/features/auth/authRouting';
import {
  clearLastAuthCallbackError,
  getLastAuthCallbackError,
  handleIncomingAuthCallbackUrl,
  logoutUser,
} from '@/services/authService';
import { useAdminStore } from '@/stores/adminStore';
import { useAuthStore } from '@/stores/authStore';
import { useSettingsStore } from '@/stores/settingsStore';

function readParamString(val: string | string[] | undefined): string | null {
  if (Array.isArray(val)) return val[0]?.trim() || null;
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

export default function AuthCallbackScreen() {
  const params = useLocalSearchParams<{
    token_hash?: string | string[];
    type?: string | string[];
    code?: string | string[];
    access_token?: string | string[];
    refresh_token?: string | string[];
    error?: string | string[];
    error_description?: string | string[];
    next?: string | string[];
  }>();
  const linkingUrl = Linking.useURL();

  const settingsHydrated = useSettingsStore((s) => s.hydrated);
  const hasSeenOnboarding = useSettingsStore((s) => s.hasSeenOnboarding);
  const authInitialized = useAuthStore((s) => s.initialized);
  const user = useAuthStore((s) => s.user);
  const business = useAuthStore((s) => s.business);
  const activeShop = useAuthStore((s) => s.activeShop);
  const entitlement = useAuthStore((s) => s.entitlement);
  const isOfflineSession = useAuthStore((s) => s.isOfflineSession);

  const adminInitialized = useAdminStore((s) => s.initialized);
  const adminVerifying = useAdminStore((s) => s.verifying);
  const adminServerVerified = useAdminStore((s) => s.serverVerified);
  const adminSession = useAdminStore((s) => s.session);
  const isAdminSessionExpired = useAdminStore((s) => s.isSessionExpired);

  const [processing, setProcessing] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isRecoveryFlow, setIsRecoveryFlow] = useState(false);

  useEffect(() => {
    let mounted = true;
    (async () => {
      setProcessing(true);
      setErrorMsg(null);
      clearLastAuthCallbackError();

      const candidateUrls: string[] = [];
      if (linkingUrl) candidateUrls.push(linkingUrl);
      if (Platform.OS === 'web' && typeof window !== 'undefined' && window.location?.href) {
        candidateUrls.push(window.location.href);
      }

      const qs = new URLSearchParams();
      for (const [k, raw] of Object.entries(params)) {
        const s = readParamString(raw);
        if (s) qs.set(k, s);
      }
      if (qs.toString()) {
        candidateUrls.push(`karobarx://auth/callback?${qs.toString()}`);
      }

      for (const candidate of candidateUrls) {
        const res = await handleIncomingAuthCallbackUrl(candidate);
        if (!mounted) return;
        if (res.handled) {
          if (res.verified) {
            setIsRecoveryFlow(Boolean(res.isRecovery));
            setProcessing(false);
            return;
          }
          setErrorMsg(res.errorMessage || 'Email verification link expired or invalid.');
          setProcessing(false);
          return;
        }
      }

      const bootErr = getLastAuthCallbackError();
      if (bootErr) {
        setErrorMsg(bootErr);
      }
      if (mounted) {
        setProcessing(false);
      }
    })();

    return () => {
      mounted = false;
    };
  }, [linkingUrl, params]);

  useEffect(() => {
    if (processing || errorMsg) return;

    if (isRecoveryFlow) {
      router.replace('/(auth)/reset-password');
      return;
    }

    const nextTarget = resolvePostAuthRoute({
      settingsHydrated,
      hasSeenOnboarding,
      authInitialized,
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

    if (nextTarget) {
      router.replace(nextTarget);
    }
  }, [
    processing,
    errorMsg,
    isRecoveryFlow,
    settingsHydrated,
    hasSeenOnboarding,
    authInitialized,
    adminInitialized,
    adminVerifying,
    adminServerVerified,
    adminSession,
    isAdminSessionExpired,
    user,
    business,
    activeShop,
    entitlement,
    isOfflineSession,
  ]);

  return (
    <AccountVerificationView
      showLogo
      title={errorMsg ? 'Verification Failed' : 'Verifying Email...'}
      subtitle={
        errorMsg
          ? 'Please sign in or request a new confirmation email.'
          : 'Restoring your KarobarX account session...'
      }
      error={errorMsg}
      onRetry={() => {
        router.replace('/(auth)/login');
      }}
      onSignOut={() => {
        void logoutUser()
          .catch(() => undefined)
          .finally(() => {
            router.replace('/(auth)/login');
          });
      }}
    />
  );
}
