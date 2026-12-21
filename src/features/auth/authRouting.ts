import type { Href } from 'expo-router';
import type { ShopEntitlementState } from '@/services/licensingService';
import {
  getRequiredPermissionForRoute,
  type RequiredStaffPermission,
} from '@/services/staffPermissionGuard';
import type { AdminSession } from '@/stores/adminStore';
import type { ActiveStaffOperator, AuthUserSummary } from '@/stores/authStore';
import type { Business, ShopRecord } from '@/types/database';

export interface SuperAdminCheckParams {
  adminSession: AdminSession | null;
  adminServerVerified: boolean;
  adminSessionExpired: boolean;
  userId?: string | null;
  isOfflineSession?: boolean;
}

export interface AuthRoutingState {
  settingsHydrated: boolean;
  hasSeenOnboarding: boolean;
  authInitialized: boolean;
  adminInitialized: boolean;
  adminVerifying: boolean;
  adminServerVerified: boolean;
  adminSession: AdminSession | null;
  adminSessionExpired: boolean;
  user: AuthUserSummary | null;
  business: Business | null;
  activeShop?: ShopRecord | null;
  entitlement?: ShopEntitlementState | null;
  isOfflineSession?: boolean;
}

/**
 * Returns true ONLY when the active user's Super Admin identity has been verified
 * against the Supabase server (`admin_profiles` where role='super_admin' and is_active=true).
 * Never trusts locally cached/offline role values or sandbox sessions.
 */
export function isVerifiedSuperAdminSession(params: SuperAdminCheckParams): boolean {
  const {
    adminSession,
    adminServerVerified,
    adminSessionExpired,
    userId,
    isOfflineSession,
  } = params;

  if (isOfflineSession) return false;
  if (!adminServerVerified || !adminSession) return false;
  if (adminSession.isSandboxMode) return false;
  if (adminSession.role !== 'super_admin') return false;
  if (adminSessionExpired) return false;
  if (userId && adminSession.userId !== userId) return false;
  return true;
}

/**
 * Returns true ONLY when the active user holds a server-verified cloud platform role
 * (`super_admin` or `salesman`). Never trusts cached local roles or sandbox sessions.
 */
export function isVerifiedPlatformRoleSession(params: SuperAdminCheckParams): boolean {
  const {
    adminSession,
    adminServerVerified,
    adminSessionExpired,
    userId,
    isOfflineSession,
  } = params;

  if (isOfflineSession) return false;
  if (!adminServerVerified || !adminSession) return false;
  if (adminSession.isSandboxMode) return false;
  if (adminSession.role !== 'super_admin' && adminSession.role !== 'salesman') return false;
  if (adminSessionExpired) return false;
  if (userId && adminSession.userId !== userId) return false;
  return true;
}

/**
 * True while initial hydration or server-side Super Admin verification is still in progress
 * for an authenticated session, preventing Shop Setup from flashing prematurely.
 */
export function isAuthRoutingPending(state: AuthRoutingState): boolean {
  if (!state.settingsHydrated || !state.authInitialized) return true;
  if (state.user && !state.isOfflineSession && (!state.adminInitialized || state.adminVerifying)) {
    return true;
  }
  return false;
}

/**
 * Resolves the target route for the root gate / post-auth redirect, or null while loading.
 */
export function resolvePostAuthRoute(state: AuthRoutingState): Href | null {
  if (isAuthRoutingPending(state)) {
    return null;
  }

  if (!state.user) {
    return state.hasSeenOnboarding ? '/(auth)/login' : '/onboarding';
  }

  if (
    isVerifiedPlatformRoleSession({
      adminSession: state.adminSession,
      adminServerVerified: state.adminServerVerified,
      adminSessionExpired: state.adminSessionExpired,
      userId: state.user.id,
      isOfflineSession: state.isOfflineSession,
    })
  ) {
    return '/admin' as Href;
  }

  if (
    state.activeShop?.login_status === 'locked'
  ) {
    return '/(auth)/login';
  }

  if (
    state.activeShop?.account_status === 'suspended' ||
    state.entitlement?.effectiveStatus === 'suspended'
  ) {
    return '/subscription';
  }

  if (!state.business) {
    return '/business-setup';
  }

  return '/(tabs)';
}

export interface ShopkeeperRouteAccessResult {
  redirectHref: Href | null;
  deniedPermission: RequiredStaffPermission | null;
}

const PUBLIC_OR_AUTH_PREFIXES = [
  '/onboarding',
  '/(auth)',
  '/auth',
  '/login',
  '/signup',
  '/forgot-password',
  '/reset-password',
  '/admin',
];

function isPublicOrAdminPathname(cleanPath: string): boolean {
  if (cleanPath === '/' || cleanPath === '/index') return true;
  return PUBLIC_OR_AUTH_PREFIXES.some(
    (prefix) => cleanPath === prefix || cleanPath.startsWith(`${prefix}/`),
  );
}

/**
 * Centralized guard for ALL non-tab and tab shopkeeper stack routes so direct URLs,
 * Web browser refreshes, and deep-links cannot bypass auth, business setup, lock/suspension,
 * platform role isolation, or staff RBAC permissions.
 */
export function resolveShopkeeperRouteAccess(
  state: AuthRoutingState & {
    pathname: string;
    activeStaff: ActiveStaffOperator | null;
    searchParams?: { mode?: string | string[] };
  },
): ShopkeeperRouteAccessResult {
  const cleanPath = state.pathname.split('?')[0].replace(/\/+$/, '') || '/';

  if (isPublicOrAdminPathname(cleanPath)) {
    return { redirectHref: null, deniedPermission: null };
  }

  if (isAuthRoutingPending(state)) {
    return { redirectHref: null, deniedPermission: null };
  }

  if (!state.user) {
    return { redirectHref: '/(auth)/login', deniedPermission: null };
  }

  if (
    isVerifiedPlatformRoleSession({
      adminSession: state.adminSession,
      adminServerVerified: state.adminServerVerified,
      adminSessionExpired: state.adminSessionExpired,
      userId: state.user.id,
      isOfflineSession: state.isOfflineSession,
    })
  ) {
    return { redirectHref: '/admin' as Href, deniedPermission: null };
  }

  if (state.activeShop?.login_status === 'locked') {
    return { redirectHref: '/(auth)/login', deniedPermission: null };
  }

  if (cleanPath === '/business-setup') {
    if (state.business && state.activeStaff && state.activeStaff.role !== 'owner') {
      return { redirectHref: null, deniedPermission: 'owner_only' };
    }
    return { redirectHref: null, deniedPermission: null };
  }

  if (!state.business) {
    return { redirectHref: '/business-setup', deniedPermission: null };
  }

  const isSuspended =
    state.activeShop?.account_status === 'suspended' ||
    state.entitlement?.effectiveStatus === 'suspended';

  if (isSuspended && cleanPath !== '/subscription' && cleanPath !== '/settings/backup-export') {
    return { redirectHref: '/subscription', deniedPermission: null };
  }

  const reqPerm = getRequiredPermissionForRoute(cleanPath, state.searchParams);
  if (state.activeStaff && state.activeStaff.role !== 'owner' && reqPerm) {
    if (reqPerm === 'owner_only' || !state.activeStaff.permissions[reqPerm]) {
      return { redirectHref: null, deniedPermission: reqPerm };
    }
  }

  return { redirectHref: null, deniedPermission: null };
}
