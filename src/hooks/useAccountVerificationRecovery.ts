import { router } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import {
  ADMIN_VERIFICATION_TIMEOUT_MS,
  syncCloudPlatformRoleForSession,
} from '@/services/adminAuthService';
import { logoutUser } from '@/services/authService';
import { useAdminStore } from '@/stores/adminStore';

const UI_SAFETY_TIMEOUT_MS = ADMIN_VERIFICATION_TIMEOUT_MS + 2_000;

interface UseAccountVerificationRecoveryParams {
  shouldVerify: boolean;
  adminInitialized: boolean;
  adminVerifying: boolean;
  verificationError: string | null;
}

/**
 * Prevents infinite "Verifying account access..." spinners by ensuring server verification
 * runs when needed, bounding wait time with a safe timeout, and exposing retry/sign-out actions.
 */
export function useAccountVerificationRecovery({
  shouldVerify,
  adminInitialized,
  adminVerifying,
  verificationError,
}: UseAccountVerificationRecoveryParams) {
  const [retrying, setRetrying] = useState(false);

  // Trigger verification if a cloud user landed on a guarded route before role check ran
  useEffect(() => {
    if (!shouldVerify || adminInitialized || adminVerifying || verificationError) {
      return;
    }
    void syncCloudPlatformRoleForSession();
  }, [adminInitialized, adminVerifying, shouldVerify, verificationError]);

  // Safety net so UI never spins indefinitely if an underlying call stalls
  useEffect(() => {
    const waiting = shouldVerify && (!adminInitialized || adminVerifying) && !verificationError;
    if (!waiting) {
      return;
    }
    const timer = setTimeout(() => {
      const store = useAdminStore.getState();
      store.clearAdminSession();
      store.setVerificationError(
        'Account verification timed out. Please check your network connection and retry.',
      );
      store.setVerifying(false);
      store.setInitialized(true);
    }, UI_SAFETY_TIMEOUT_MS);

    return () => clearTimeout(timer);
  }, [adminInitialized, adminVerifying, shouldVerify, verificationError]);

  const handleRetry = useCallback(async () => {
    setRetrying(true);
    try {
      useAdminStore.getState().setVerificationError(null);
      await syncCloudPlatformRoleForSession();
    } finally {
      setRetrying(false);
    }
  }, []);

  const handleSignOut = useCallback(async () => {
    await logoutUser();
    router.replace('/(auth)/login');
  }, []);

  return {
    effectiveError: verificationError,
    retrying,
    handleRetry,
    handleSignOut,
  };
}
