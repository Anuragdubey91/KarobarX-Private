import { isSupabaseConfigured } from '@/services/supabase';
import { useAdminStore } from '@/stores/adminStore';
import { useAuthStore } from '@/stores/authStore';

/**
 * Defense-in-depth repository guard ensuring suspended, locked, expired, or unverified-trial
 * shops cannot perform paid module writes while keeping local read-only data intact.
 * Repository unit tests that omit `useAuthStore` auth/entitlement hydration or run in offline
 * fixture mode without cloud auth remain unaffected unless an explicit entitlement or lock/suspension applies.
 */
export function assertActiveSubscriptionEntitlement(actionLabel = 'this operation'): void {
  const { user, isOfflineSession, entitlementChecked, entitlement, activeShop } =
    useAuthStore.getState();
  const adminSession = useAdminStore.getState().session;
  const isPlatformRole =
    adminSession?.role === 'super_admin' || adminSession?.role === 'salesman';

  if (activeShop?.login_status === 'locked') {
    throw new Error(
      'Your shop login has been locked by KarobarX administrator. Your business data is preserved; contact support.',
    );
  }

  if (activeShop?.account_status === 'suspended' || entitlement?.effectiveStatus === 'suspended') {
    throw new Error(
      'Your shop account is suspended. Existing business data is preserved; contact KarobarX support.',
    );
  }

  // Fail closed for cloud-authenticated shopkeepers if entitlement check has not completed
  // or no active shop entitlement was resolved (prevents bypassing paid gates before boot check finishes).
  if (
    isSupabaseConfigured &&
    user &&
    !isOfflineSession &&
    !isPlatformRole &&
    (!entitlementChecked || !entitlement)
  ) {
    throw new Error(
      `Subscription verification in progress. Verify your KarobarX plan status before ${actionLabel}.`,
    );
  }

  if (entitlementChecked && entitlement && !entitlement.canUsePaidModules) {
    throw new Error(
      `Active KarobarX plan or approved trial required for ${actionLabel}. Your existing data is safe — open Subscription & Plans to continue.`,
    );
  }
}
