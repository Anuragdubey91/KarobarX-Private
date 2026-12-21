import * as Crypto from 'expo-crypto';
import * as Linking from 'expo-linking';
import * as Network from 'expo-network';
import type { EmailOtpType, SupabaseClient } from '@supabase/supabase-js';
import { Platform } from 'react-native';
import { isDatabaseInitialized, withDbTransaction } from '@/database/sqlite';
import {
  getBusinessById,
  getBusinessByOwner,
  getBusinessSettings,
} from '@/database/repositories/businessRepo';
import { recordStaffActivity } from '@/database/repositories/staffRepo';
import {
  clearPersistedAdminSessionState,
  syncCloudPlatformRoleForSession,
} from '@/services/adminAuthService';
import { pullShopkeeperCloudEntitlementForAccount } from '@/services/adminCloudService';
import { resolveLocalShopEntitlement } from '@/database/repositories/adminRepo';
import { assertStaffPermission } from '@/services/staffPermissionGuard';
import { getSupabase, getSupabaseProjectRef, isSupabaseConfigured } from '@/services/supabase';
import {
  assertRateLimitNotBlocked,
  consumeRateLimitAttempt,
  invokeServerAuthRateGuard,
  resetRateLimitBucket,
} from '@/services/rateLimitService';
import { useAdminStore } from '@/stores/adminStore';
import { useAuthStore, type AuthUserSummary } from '@/stores/authStore';
import { usePosStore } from '@/stores/posStore';
import { generateId } from '@/utils/id';
import { deleteSecureItem, getSecureItem, setSecureItem } from '@/utils/secureStorage';

const CACHED_USER_KEY = 'karobarx_cached_user_v1';
const ACTIVE_BUSINESS_KEY = 'karobarx_active_business_v1';
const OWNER_UNLOCK_PIN_PREFIX = 'karobarx_owner_unlock_pin_v1';
const AUTH_BROADCAST_CHANNEL = 'karobarx_web_auth_v1';
const AUTH_SESSION_TIMEOUT_MS = 10_000;
const APP_AUTH_SCHEME = 'karobarx';

let authListenersBound = false;
let linkingListenerBound = false;
let restoreInFlight: Promise<void> | null = null;
let lastAuthCallbackError: string | null = null;
const processedCallbackTokens = new Set<string>();
const inFlightCallbacks = new Map<string, Promise<AuthCallbackProcessResult>>();

async function withAuthTimeout<T>(
  promise: PromiseLike<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function broadcastWebAuthChange(): void {
  if (Platform.OS !== 'web' || typeof BroadcastChannel === 'undefined') return;
  try {
    const bc = new BroadcastChannel(AUTH_BROADCAST_CHANNEL);
    bc.postMessage({ type: 'KAROBARX_AUTH_UPDATED', at: Date.now() });
    bc.close();
  } catch {
    // Ignore BroadcastChannel unavailability in restricted browser contexts
  }
}

export interface ParsedAuthCallbackUrl {
  tokenHash: string | null;
  type: EmailOtpType | null;
  code: string | null;
  accessToken: string | null;
  refreshToken: string | null;
  error: string | null;
  errorDescription: string | null;
  next: string | null;
}

export interface AuthCallbackProcessResult {
  handled: boolean;
  verified: boolean;
  isRecovery?: boolean;
  errorMessage?: string;
}

export function getLastAuthCallbackError(): string | null {
  return lastAuthCallbackError;
}

export function clearLastAuthCallbackError(): void {
  lastAuthCallbackError = null;
}

/**
 * Resolves the platform-specific Supabase auth redirect URL:
 * - Android/iOS native: strictly uses the app deep-link scheme `karobarx://` (never localhost/127.0.0.1).
 * - Web: uses the current browser origin path.
 */
export function getAuthRedirectUrl(
  flow: 'email_confirmation' | 'password_reset' = 'email_confirmation',
): string {
  const path = flow === 'password_reset' ? 'reset-password' : 'auth/callback';

  if (Platform.OS === 'web') {
    if (typeof window !== 'undefined' && window.location?.origin) {
      return `${window.location.origin.replace(/\/+$/, '')}/${path}`;
    }
    return Linking.createURL(`/${path}`);
  }

  // Native Android / iOS: force karobarx:// scheme and never allow localhost/http redirects
  const candidate =
    typeof Linking.createURL === 'function'
      ? Linking.createURL(`/${path}`, { scheme: APP_AUTH_SCHEME })
      : `${APP_AUTH_SCHEME}://${path}`;

  const normalized = candidate.trim();
  const isNativeCustomScheme = normalized.startsWith(`${APP_AUTH_SCHEME}://`);
  const containsLocalhost = /(?:localhost|127\.0\.0\.1|10\.0\.2\.2|^https?:\/\/|^exps?:\/\/)/i.test(
    normalized,
  );

  if (!isNativeCustomScheme || containsLocalhost) {
    return `${APP_AUTH_SCHEME}://${path}`;
  }

  return normalized;
}

/**
 * Parses Supabase confirmation, PKCE, magic-link, or recovery callback URLs across
 * query parameters (`?token_hash=...`, `?code=...`) and hash fragments (`#access_token=...`).
 */
export function parseSupabaseAuthCallbackUrl(rawUrl: string): ParsedAuthCallbackUrl {
  const empty: ParsedAuthCallbackUrl = {
    tokenHash: null,
    type: null,
    code: null,
    accessToken: null,
    refreshToken: null,
    error: null,
    errorDescription: null,
    next: null,
  };
  if (!rawUrl || typeof rawUrl !== 'string') return empty;

  const trimmed = rawUrl.trim();
  if (!trimmed) return empty;

  const qIdx = trimmed.indexOf('?');
  const hIdx = trimmed.indexOf('#');

  const queryPart =
    qIdx >= 0
      ? trimmed.slice(qIdx + 1, hIdx > qIdx ? hIdx : undefined)
      : '';
  const hashPart = hIdx >= 0 ? trimmed.slice(hIdx + 1) : '';

  const queryParams = new URLSearchParams(queryPart);
  const hashParams = new URLSearchParams(hashPart);

  const pick = (key: string): string | null => {
    const val = queryParams.get(key) ?? hashParams.get(key);
    return val && val.trim() ? val.trim() : null;
  };

  return {
    tokenHash: pick('token_hash'),
    type: pick('type') as EmailOtpType | null,
    code: pick('code'),
    accessToken: pick('access_token'),
    refreshToken: pick('refresh_token'),
    error: pick('error'),
    errorDescription: pick('error_description'),
    next: pick('next'),
  };
}

function buildCallbackDedupeKey(parsed: ParsedAuthCallbackUrl): string | null {
  if (parsed.tokenHash) return `otp:${parsed.type ?? 'email'}:${parsed.tokenHash}`;
  if (parsed.code) return `code:${parsed.code}`;
  if (parsed.accessToken && parsed.refreshToken) return `tok:${parsed.accessToken.slice(0, 24)}`;
  return null;
}

async function processAuthCallbackUrl(
  rawUrl: string | null | undefined,
  supabase: SupabaseClient,
): Promise<AuthCallbackProcessResult> {
  if (!rawUrl) return { handled: false, verified: false };

  const parsed = parseSupabaseAuthCallbackUrl(rawUrl);
  if (!parsed.tokenHash && !parsed.code && !(parsed.accessToken && parsed.refreshToken)) {
    if (parsed.error || parsed.errorDescription) {
      const msg = parsed.errorDescription || parsed.error || 'Email verification link expired or invalid.';
      lastAuthCallbackError = msg;
      return { handled: true, verified: false, errorMessage: msg };
    }
    return { handled: false, verified: false };
  }

  const dedupeKey = buildCallbackDedupeKey(parsed);
  if (dedupeKey && processedCallbackTokens.has(dedupeKey)) {
    return {
      handled: true,
      verified: true,
      isRecovery: parsed.type === 'recovery' || parsed.next === 'reset-password',
    };
  }
  if (dedupeKey && inFlightCallbacks.has(dedupeKey)) {
    return inFlightCallbacks.get(dedupeKey)!;
  }

  const execute = (async (): Promise<AuthCallbackProcessResult> => {
    try {
      if (parsed.tokenHash && parsed.type) {
        const { error } = await withAuthTimeout(
          supabase.auth.verifyOtp({ token_hash: parsed.tokenHash, type: parsed.type }),
          AUTH_SESSION_TIMEOUT_MS,
          'Email verification timed out.',
        );
        if (error) {
          lastAuthCallbackError = error.message;
          return { handled: true, verified: false, errorMessage: error.message };
        }
      } else if (parsed.code) {
        const { error } = await withAuthTimeout(
          supabase.auth.exchangeCodeForSession(parsed.code),
          AUTH_SESSION_TIMEOUT_MS,
          'Email verification timed out.',
        );
        if (error) {
          lastAuthCallbackError = error.message;
          return { handled: true, verified: false, errorMessage: error.message };
        }
      } else if (parsed.accessToken && parsed.refreshToken) {
        const { error } = await withAuthTimeout(
          supabase.auth.setSession({
            access_token: parsed.accessToken,
            refresh_token: parsed.refreshToken,
          }),
          AUTH_SESSION_TIMEOUT_MS,
          'Session restoration timed out.',
        );
        if (error) {
          lastAuthCallbackError = error.message;
          return { handled: true, verified: false, errorMessage: error.message };
        }
      }

      lastAuthCallbackError = null;
      if (dedupeKey) processedCallbackTokens.add(dedupeKey);

      if (Platform.OS === 'web' && typeof window !== 'undefined') {
        try {
          const url = new URL(window.location.href);
          url.searchParams.delete('token_hash');
          url.searchParams.delete('type');
          url.searchParams.delete('code');
          url.searchParams.delete('error');
          url.searchParams.delete('error_description');
          url.hash = '';
          window.history?.replaceState?.({}, '', url.toString());
        } catch {
          // Ignore URL cleanup error in restricted browser contexts
        }
      }

      return {
        handled: true,
        verified: true,
        isRecovery: parsed.type === 'recovery' || parsed.next === 'reset-password',
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to verify email confirmation link.';
      lastAuthCallbackError = msg;
      return { handled: true, verified: false, errorMessage: msg };
    } finally {
      if (dedupeKey) inFlightCallbacks.delete(dedupeKey);
    }
  })();

  if (dedupeKey) {
    inFlightCallbacks.set(dedupeKey, execute);
  }
  return execute;
}

async function processInitialAuthCallbackIfPresent(
  supabase: SupabaseClient,
): Promise<AuthCallbackProcessResult> {
  if (Platform.OS === 'web') {
    if (typeof window === 'undefined' || !window.location?.href) {
      return { handled: false, verified: false };
    }
    return processAuthCallbackUrl(window.location.href, supabase);
  }

  try {
    if (typeof Linking.getInitialURL === 'function') {
      const initialUrl = await Linking.getInitialURL();
      if (initialUrl) {
        return await processAuthCallbackUrl(initialUrl, supabase);
      }
    }
  } catch {
    // Fall back safely to existing stored session
  }
  return { handled: false, verified: false };
}

function bindAuthStateListenersOnce(supabase: SupabaseClient | null): void {
  if (authListenersBound) return;
  authListenersBound = true;

  if (supabase && typeof supabase.auth?.onAuthStateChange === 'function') {
    supabase.auth.onAuthStateChange((event, session) => {
      const store = useAuthStore.getState();
      if (event === 'SIGNED_OUT') {
        void (async () => {
          await clearCachedUser();
          await deleteSecureItem(ACTIVE_BUSINESS_KEY);
          await clearPersistedAdminSessionState();
          usePosStore.getState().resetCart();
          store.clearSession();
          const adminStore = useAdminStore.getState();
          adminStore.setVerifying(false);
          adminStore.setInitialized(true);
          broadcastWebAuthChange();
        })();
        return;
      }

      if (
        session?.user &&
        (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED' || event === 'USER_UPDATED')
      ) {
        const u = session.user;
        const summary: AuthUserSummary = {
          id: u.id,
          email: u.email ?? '',
          fullName: String(u.user_metadata?.full_name ?? ''),
          phone: u.phone ?? null,
          emailConfirmed: Boolean(u.email_confirmed_at),
        };
        void (async () => {
          const prevUserId = store.user?.id ?? null;
          const adminState = useAdminStore.getState();
          const shouldVerifyRole =
            event !== 'TOKEN_REFRESHED' ||
            prevUserId !== u.id ||
            !adminState.initialized ||
            adminState.verificationError !== null;

          const adminSession = shouldVerifyRole
            ? await syncCloudPlatformRoleForSession()
            : adminState.session;

          await cacheUserLocally(summary);
          if (adminSession?.role === 'super_admin' || adminSession?.role === 'salesman') {
            store.setBusinessContext(null, null);
            store.setShopEntitlement(null, null, null, false);
          } else if (isDatabaseInitialized()) {
            await loadBusinessForUser(summary.id);
            const entRes = await refreshActiveShopEntitlement({
              pullCloud: false,
              userId: summary.id,
              business: useAuthStore.getState().business,
            });
            if (entRes?.hasLockedShop) {
              await supabase.auth.signOut().catch(() => undefined);
              await clearCachedUser();
              store.clearSession();
              return;
            }
          }
          store.setUser(summary, false);
          if (event === 'SIGNED_IN' && prevUserId !== u.id) {
            broadcastWebAuthChange();
          }
        })();
      }
    });
  }

  if (Platform.OS === 'web' && typeof BroadcastChannel !== 'undefined') {
    try {
      const bc = new BroadcastChannel(AUTH_BROADCAST_CHANNEL);
      bc.onmessage = (msg) => {
        if (msg?.data?.type === 'KAROBARX_AUTH_UPDATED') {
          void restoreAuthSession({ fromBroadcast: true });
        }
      };
    } catch {
      // Ignore unsupported BroadcastChannel
    }
  }

  if (Platform.OS !== 'web' && !linkingListenerBound && typeof Linking.addEventListener === 'function') {
    linkingListenerBound = true;
    Linking.addEventListener('url', ({ url }) => {
      if (!url) return;
      void handleIncomingAuthCallbackUrl(url).catch(() => undefined);
    });
  }
}

export async function setActiveBusinessId(businessId: string): Promise<void> {
  await setSecureItem(ACTIVE_BUSINESS_KEY, businessId);
}

export async function getActiveBusinessId(): Promise<string | null> {
  return getSecureItem(ACTIVE_BUSINESS_KEY);
}

interface PersistedCachedUser {
  user: AuthUserSummary;
  projectRef?: string | null;
  isLocalOfflineOnly?: boolean;
}

function readActiveProjectRef(): string | null {
  if (!isSupabaseConfigured) return null;
  return typeof getSupabaseProjectRef === 'function' ? getSupabaseProjectRef() : null;
}

async function cacheUserLocally(user: AuthUserSummary, isLocalOfflineOnly = false): Promise<void> {
  const payload: PersistedCachedUser = {
    user,
    projectRef: readActiveProjectRef(),
    isLocalOfflineOnly,
  };
  await setSecureItem(CACHED_USER_KEY, JSON.stringify(payload));
}

async function getCachedUserLocally(): Promise<AuthUserSummary | null> {
  try {
    const raw = await getSecureItem(CACHED_USER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedCachedUser | AuthUserSummary;
    if ('user' in parsed && parsed.user) {
      const currentRef = readActiveProjectRef();
      if (
        (isSupabaseConfigured && parsed.isLocalOfflineOnly) ||
        (isSupabaseConfigured && currentRef && !parsed.projectRef) ||
        (parsed.projectRef && currentRef && parsed.projectRef !== currentRef)
      ) {
        await clearCachedUser();
        return null;
      }
      return parsed.user;
    }
    return parsed as AuthUserSummary;
  } catch {
    return null;
  }
}

async function clearCachedUser(): Promise<void> {
  await deleteSecureItem(CACHED_USER_KEY);
}

export async function restoreAuthSession(options?: {
  skipBusinessLoad?: boolean;
  fromBroadcast?: boolean;
}): Promise<void> {
  if (restoreInFlight) {
    await restoreInFlight;
    if (!options?.skipBusinessLoad) {
      await loadActiveUserBusinessContext();
    }
    return;
  }

  const run = (async () => {
    const store = useAuthStore.getState();

    try {
      const supabase = getSupabase();
      bindAuthStateListenersOnce(supabase);

      if (supabase) {
        try {
          const callbackResult = await processInitialAuthCallbackIfPresent(supabase);
          const processedUrlToken = callbackResult.handled && callbackResult.verified;
          const { data, error } = await withAuthTimeout(
            supabase.auth.getSession(),
            AUTH_SESSION_TIMEOUT_MS,
            'Timed out restoring Supabase session.',
          );
          if (!error && data.session?.user) {
            const u = data.session.user;
            const summary: AuthUserSummary = {
              id: u.id,
              email: u.email ?? '',
              fullName: String(u.user_metadata?.full_name ?? ''),
              phone: u.phone ?? null,
              emailConfirmed: Boolean(u.email_confirmed_at),
            };
            const adminSession = await syncCloudPlatformRoleForSession();
            await cacheUserLocally(summary);
            if (!options?.skipBusinessLoad && isDatabaseInitialized()) {
              if (adminSession?.role === 'super_admin' || adminSession?.role === 'salesman') {
                store.setBusinessContext(null, null);
                store.setShopEntitlement(null, null, null, false);
              } else {
                await loadBusinessForUser(summary.id);
                const entRes = await refreshActiveShopEntitlement({
                  pullCloud: true,
                  userId: summary.id,
                  business: useAuthStore.getState().business,
                });
                if (entRes?.hasLockedShop) {
                  await supabase.auth.signOut().catch(() => undefined);
                  await clearCachedUser();
                  store.clearSession();
                  store.setInitialized(true);
                  return;
                }
              }
            }
            store.setUser(summary, false);
            if (processedUrlToken && !options?.fromBroadcast) {
              broadcastWebAuthChange();
            }
            store.setInitialized(true);
            return;
          }
        } catch {
          // Offline or temporary session read failure — fall through to cached user if available
        }
      }

      // Fallback to offline cached user session if device is offline or in local-only mode
      // Never trust locally cached admin role for automatic privilege routing
      await clearPersistedAdminSessionState();
      const cached = await getCachedUserLocally();
      if (cached) {
        if (!options?.skipBusinessLoad && isDatabaseInitialized()) {
          await loadBusinessForUser(cached.id);
          const entRes = await refreshActiveShopEntitlement({
            pullCloud: false,
            userId: cached.id,
            business: useAuthStore.getState().business,
          });
          if (entRes?.hasLockedShop) {
            await clearCachedUser();
            store.clearSession();
            return;
          }
        }
        store.setUser(cached, true);
      }
    } finally {
      const adminStore = useAdminStore.getState();
      adminStore.setVerifying(false);
      adminStore.setInitialized(true);
      store.setInitialized(true);
    }
  })();

  restoreInFlight = run.finally(() => {
    restoreInFlight = null;
  });
  await restoreInFlight;
}

export async function handleIncomingAuthCallbackUrl(
  rawUrl: string,
): Promise<AuthCallbackProcessResult> {
  const supabase = getSupabase();
  if (!supabase) {
    return {
      handled: false,
      verified: false,
      errorMessage: 'Supabase is not configured.',
    };
  }

  const res = await processAuthCallbackUrl(rawUrl, supabase);
  if (!res.handled || !res.verified) {
    return res;
  }

  const { data, error } = await withAuthTimeout(
    supabase.auth.getSession(),
    AUTH_SESSION_TIMEOUT_MS,
    'Timed out restoring session after email verification.',
  );
  if (error || !data.session?.user) {
    return {
      handled: true,
      verified: false,
      errorMessage: error?.message || 'Verification completed, please sign in with your email and password.',
    };
  }

  const u = data.session.user;
  const summary: AuthUserSummary = {
    id: u.id,
    email: u.email ?? '',
    fullName: String(u.user_metadata?.full_name ?? ''),
    phone: u.phone ?? null,
    emailConfirmed: Boolean(u.email_confirmed_at),
  };

  const store = useAuthStore.getState();
  const adminSession = await syncCloudPlatformRoleForSession();
  await cacheUserLocally(summary);
  if (isDatabaseInitialized()) {
    if (adminSession?.role === 'super_admin' || adminSession?.role === 'salesman') {
      store.setBusinessContext(null, null);
      store.setShopEntitlement(null, null, null, false);
    } else {
      await loadBusinessForUser(summary.id);
      const entRes = await refreshActiveShopEntitlement({
        pullCloud: true,
        userId: summary.id,
        business: useAuthStore.getState().business,
      });
      if (entRes?.hasLockedShop) {
        await supabase.auth.signOut().catch(() => undefined);
        await clearCachedUser();
        store.clearSession();
        return {
          handled: true,
          verified: false,
          errorMessage: 'Your shop login is locked by KarobarX administrator. Contact support.',
        };
      }
    }
  }
  store.setUser(summary, false);
  store.setInitialized(true);
  broadcastWebAuthChange();

  return res;
}

export async function refreshActiveShopEntitlement(options?: {
  pullCloud?: boolean;
  userId?: string | null;
  business?: ReturnType<typeof useAuthStore.getState>['business'];
}) {
  if (!isDatabaseInitialized()) return null;
  const state = useAuthStore.getState();
  const userId = options?.userId ?? state.user?.id ?? null;
  const business = options?.business !== undefined ? options.business : state.business;
  if (!userId && !business) {
    return null;
  }

  if (options?.pullCloud && isSupabaseConfigured && userId) {
    try {
      await withAuthTimeout(
        pullShopkeeperCloudEntitlementForAccount({
          ownerUserId: userId,
          businessId: business?.id ?? null,
          shopId: state.activeShop?.id ?? null,
        }),
        6_000,
        'Shop entitlement sync timed out.',
      );
    } catch {
      // Preserve offline cached entitlement on transient network failure
    }
  }

  const resolved = await resolveLocalShopEntitlement({
    ownerUserId: userId,
    businessId: business?.id ?? null,
    businessPhone: business?.phone ?? null,
    allowOfflineWorkspaceFallback: !isSupabaseConfigured,
  });

  useAuthStore
    .getState()
    .setShopEntitlement(resolved.shop, resolved.latestLicense, resolved.entitlement, true);
  return resolved;
}

export async function loadActiveUserBusinessContext(): Promise<void> {
  const state = useAuthStore.getState();
  const userId = state.user?.id;
  if (!userId || !isDatabaseInitialized()) return;
  const adminState = useAdminStore.getState();
  if (
    adminState.serverVerified &&
    (adminState.session?.role === 'super_admin' || adminState.session?.role === 'salesman') &&
    adminState.session.userId === userId &&
    !adminState.isSessionExpired()
  ) {
    state.setBusinessContext(null, null);
    state.setShopEntitlement(null, null, null, false);
    return;
  }
  await loadBusinessForUser(userId);
  const entRes = await refreshActiveShopEntitlement({
    pullCloud: isSupabaseConfigured && !state.isOfflineSession,
    userId,
    business: useAuthStore.getState().business,
  });
  if (entRes?.hasLockedShop) {
    const supabase = getSupabase();
    await supabase?.auth.signOut().catch(() => undefined);
    await clearCachedUser();
    useAuthStore.getState().clearSession();
  }
}

export async function loadBusinessForUser(userId: string): Promise<void> {
  const store = useAuthStore.getState();
  const preferredId = await getActiveBusinessId();
  const business = await getBusinessByOwner(userId, preferredId);
  if (business) {
    const settings = await getBusinessSettings(business.id);
    await setActiveBusinessId(business.id);
    store.setBusinessContext(business, settings);
    usePosStore.getState().resetCart(settings?.gst_enabled ?? true);
  } else {
    store.setBusinessContext(null, null);
  }
}

/**
 * Switches the active shop context cleanly so UPI ID, cart, and permissions are strictly isolated per business.
 */
export async function switchActiveBusiness(businessId: string): Promise<void> {
  assertStaffPermission('owner_only', 'switching businesses');
  const store = useAuthStore.getState();
  const userId = store.user?.id;
  if (!userId) throw new Error('No signed-in user session.');

  const target = await getBusinessById(businessId);
  if (!target || target.owner_id !== userId) {
    throw new Error('Selected business was not found for this account.');
  }

  const settings = await getBusinessSettings(target.id);
  store.setBusinessContext(target, settings);
  usePosStore.getState().resetCart(settings?.gst_enabled ?? true);
  await setActiveBusinessId(target.id);
  await refreshActiveShopEntitlement({
    pullCloud: isSupabaseConfigured && !store.isOfflineSession,
    userId,
    business: target,
  });
}

export async function signUpWithEmail(params: {
  fullName: string;
  email: string;
  phone?: string;
  password: string;
}): Promise<{ needsEmailVerification: boolean }> {
  const supabase = getSupabase();
  if (!supabase) {
    throw new Error(
      'Supabase is not configured. Add EXPO_PUBLIC_SUPABASE_URL and EXPO_PUBLIC_SUPABASE_ANON_KEY to .env, or use Local Offline Mode.',
    );
  }

  const redirectTo = getAuthRedirectUrl('email_confirmation');
  const { data, error } = await supabase.auth.signUp({
    email: params.email.trim(),
    password: params.password,
    options: {
      emailRedirectTo: redirectTo,
      data: {
        full_name: params.fullName.trim(),
        phone: params.phone?.trim() || null,
      },
    },
  });

  if (error) throw new Error(error.message);
  if (!data.user) throw new Error('Registration failed. Please try again.');

  const needsEmailVerification = !data.session;
  if (data.session) {
    const summary: AuthUserSummary = {
      id: data.user.id,
      email: data.user.email ?? params.email,
      fullName: params.fullName.trim(),
      phone: params.phone?.trim() || null,
      emailConfirmed: Boolean(data.user.email_confirmed_at),
    };
    const adminSession = await syncCloudPlatformRoleForSession();
    await cacheUserLocally(summary);
    if (adminSession?.role === 'super_admin' || adminSession?.role === 'salesman') {
      useAuthStore.getState().setBusinessContext(null, null);
    } else {
      await loadBusinessForUser(summary.id);
    }
    useAuthStore.getState().setUser(summary, false);
  }

  return { needsEmailVerification };
}

export async function loginWithEmail(params: {
  email: string;
  password: string;
}): Promise<AuthUserSummary> {
  const emailKey = params.email.trim().toLowerCase() || 'unknown';
  const adminStore = useAdminStore.getState();
  adminStore.setVerificationError(null);
  adminStore.setVerifying(true);
  try {
    await assertRateLimitNotBlocked('auth_login', emailKey);

    const supabase = getSupabase();
    if (!supabase) {
      throw new Error(
        'Supabase is not configured. Configure .env credentials or use Local Offline Mode.',
      );
    }

    const { data, error } = await supabase.auth.signInWithPassword({
      email: params.email.trim(),
      password: params.password,
    });

    if (error || !data.user) {
      await invokeServerAuthRateGuard('auth_login', emailKey);
      const rl = await consumeRateLimitAttempt('auth_login', emailKey);
      if (!rl.allowed) {
        throw new Error(`Too many login attempts. Locked for ${rl.retryAfterSeconds}s.`);
      }
      throw new Error(error?.message || 'Unable to sign in. Check credentials.');
    }

    await resetRateLimitBucket('auth_login', emailKey);

    const adminSession = await syncCloudPlatformRoleForSession();

    const summary: AuthUserSummary = {
      id: data.user.id,
      email: data.user.email ?? params.email,
      fullName: String(data.user.user_metadata?.full_name ?? ''),
      phone: data.user.phone ?? null,
      emailConfirmed: Boolean(data.user.email_confirmed_at),
    };

    await cacheUserLocally(summary);
    if (adminSession?.role === 'super_admin' || adminSession?.role === 'salesman') {
      useAuthStore.getState().setBusinessContext(null, null);
      useAuthStore.getState().setShopEntitlement(null, null, null, false);
    } else {
      await loadBusinessForUser(summary.id);
      const entRes = await refreshActiveShopEntitlement({
        pullCloud: true,
        userId: summary.id,
        business: useAuthStore.getState().business,
      });
      if (entRes?.hasLockedShop) {
        await supabase.auth.signOut().catch(() => undefined);
        await clearCachedUser();
        useAuthStore.getState().clearSession();
        throw new Error(
          'Your shop login has been locked by KarobarX administrator. Your business data is preserved; contact support.',
        );
      }
    }
    useAuthStore.getState().setUser(summary, false);
    return summary;
  } finally {
    const latestAdmin = useAdminStore.getState();
    latestAdmin.setVerifying(false);
    latestAdmin.setInitialized(true);
  }
}

/**
 * Used ONLY when Supabase cloud credentials are not configured in .env so the shopkeeper
 * or developer can still run and test all local SQLite billing, inventory & khata workflows offline.
 */
export async function enterLocalOfflineSession(ownerName: string, email?: string): Promise<AuthUserSummary> {
  if (isSupabaseConfigured) {
    throw new Error('Cloud authentication is active. Please sign in with your account.');
  }
  await clearPersistedAdminSessionState();
  useAdminStore.getState().setInitialized(true);
  const existing = await getCachedUserLocally();
  const user: AuthUserSummary = existing ?? {
    id: generateId(),
    email: email?.trim() || 'offline@karobarx.local',
    fullName: ownerName.trim() || 'Shop Owner',
    phone: null,
    emailConfirmed: true,
  };
  await cacheUserLocally(user, true);
  await loadBusinessForUser(user.id);
  await refreshActiveShopEntitlement({
    pullCloud: false,
    userId: user.id,
    business: useAuthStore.getState().business,
  });
  useAuthStore.getState().setUser(user, true);
  return user;
}

export async function sendPasswordResetEmail(email: string): Promise<void> {
  const emailKey = email.trim().toLowerCase() || 'unknown';
  await assertRateLimitNotBlocked('password_reset', emailKey);
  await invokeServerAuthRateGuard('password_reset', emailKey);
  const rl = await consumeRateLimitAttempt('password_reset', emailKey);
  if (!rl.allowed) {
    throw new Error(`Too many password reset requests. Wait ${rl.retryAfterSeconds}s.`);
  }

  const supabase = getSupabase();
  if (!supabase) {
    throw new Error('Supabase is not configured. Configure .env to enable password reset.');
  }
  const redirectTo = getAuthRedirectUrl('password_reset');
  const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), { redirectTo });
  if (error) throw new Error(error.message);
}

export async function updateUserPassword(newPassword: string): Promise<void> {
  const supabase = getSupabase();
  if (!supabase) {
    throw new Error('Supabase is not configured.');
  }
  const { error } = await supabase.auth.updateUser({ password: newPassword });
  if (error) throw new Error(error.message);
}

export async function logoutUser(): Promise<void> {
  const supabase = getSupabase();
  if (supabase) {
    try {
      await supabase.auth.signOut();
    } catch {
      // Proceed with local sign-out even if network fails
    }
  }
  await clearCachedUser();
  await deleteSecureItem(ACTIVE_BUSINESS_KEY);
  await clearPersistedAdminSessionState();
  usePosStore.getState().resetCart();
  useAuthStore.getState().clearSession();
  broadcastWebAuthChange();
}

export async function deleteAccountAndLocalData(): Promise<void> {
  assertStaffPermission('owner_only', 'deleting the business account');
  const supabase = getSupabase();
  if (supabase) {
    const { data: sessionData } = await supabase.auth.getSession();
    if (!sessionData?.session?.user) {
      throw new Error('Your cloud session has expired. Please sign in again before deleting your account.');
    }
    const { error } = await supabase.rpc('delete_my_account');
    if (error) {
      if (/schema cache|PGRST202/i.test(error.message)) {
        throw new Error(
          `${error.message} (Verify your authenticated session is active, migrations 0002 & 0013 are applied, and PostgREST schema cache is reloaded.)`,
        );
      }
      throw new Error(error.message);
    }
    try {
      await supabase.auth.signOut();
    } catch {
      // Ignore post-deletion signout error
    }
  }

  // Purge all local SQLite user, business, licensing, and security tables atomically
  await withDbTransaction(async (txn) => {
    await txn.execAsync(`
      DELETE FROM sync_outbox;
      DELETE FROM sync_metadata;
      DELETE FROM notifications;
      DELETE FROM staff_activity_logs;
      DELETE FROM staff_members;
      DELETE FROM supplier_ledger;
      DELETE FROM customer_ledger;
      DELETE FROM expenses;
      DELETE FROM expense_categories;
      DELETE FROM purchase_payments;
      DELETE FROM purchase_items;
      DELETE FROM purchases;
      DELETE FROM sale_audit_logs;
      DELETE FROM sale_payments;
      DELETE FROM sale_items;
      DELETE FROM sales;
      DELETE FROM held_bills;
      DELETE FROM delivery_order_items;
      DELETE FROM delivery_orders;
      DELETE FROM quotation_items;
      DELETE FROM quotations;
      DELETE FROM inventory_movements;
      DELETE FROM products;
      DELETE FROM product_categories;
      DELETE FROM suppliers;
      DELETE FROM customers;
      DELETE FROM business_settings;
      DELETE FROM businesses;
      DELETE FROM payment_verifications;
      DELETE FROM payment_orders;
      DELETE FROM license_renewals;
      DELETE FROM licenses;
      DELETE FROM support_tickets;
      DELETE FROM shop_registrations;
      DELETE FROM shops;
      DELETE FROM admin_activity_logs;
      DELETE FROM security_rate_limits;
      DELETE FROM security_events;
      DELETE FROM platform_counters;
    `);
  });

  await clearCachedUser();
  await deleteSecureItem(ACTIVE_BUSINESS_KEY);
  await clearPersistedAdminSessionState();
  usePosStore.getState().resetCart();
  useAuthStore.getState().clearSession();
  broadcastWebAuthChange();
}

function ownerUnlockPinStorageKey(businessId: string, ownerUserId: string): string {
  return `${OWNER_UNLOCK_PIN_PREFIX}:${businessId}:${ownerUserId}`;
}

async function hashOwnerUnlockPin(
  businessId: string,
  ownerUserId: string,
  pin: string,
): Promise<string> {
  return Crypto.digestStringAsync(
    Crypto.CryptoDigestAlgorithm.SHA256,
    `${businessId}:karobarx-owner:${ownerUserId}:${pin.trim()}`,
  );
}

export async function hasOwnerUnlockPin(
  businessId: string,
  ownerUserId: string,
): Promise<boolean> {
  const stored = await getSecureItem(ownerUnlockPinStorageKey(businessId, ownerUserId));
  return Boolean(stored && stored.trim().length > 0);
}

export async function setOwnerUnlockPin(pin: string): Promise<void> {
  assertStaffPermission('owner_only', 'configuring Owner Security PIN');
  const state = useAuthStore.getState();
  const user = state.user;
  const business = state.business;
  if (!user || !business || business.owner_id !== user.id) {
    throw new Error('Active business owner session is required to configure Owner PIN.');
  }
  const cleanPin = pin.trim();
  if (!/^\d{4,6}$/.test(cleanPin)) {
    throw new Error('Owner Security PIN must be 4 to 6 numeric digits.');
  }
  const hash = await hashOwnerUnlockPin(business.id, user.id, cleanPin);
  await setSecureItem(ownerUnlockPinStorageKey(business.id, user.id), hash);
}

/**
 * Verifies the business Owner via Supabase Owner Password (when cloud-connected & online)
 * or a configured Owner Security PIN before exiting Cashier/Manager restrictions.
 */
export async function verifyOwnerAndExitStaffMode(params: {
  password?: string;
  ownerPin?: string;
}): Promise<void> {
  const state = useAuthStore.getState();
  const user = state.user;
  const business = state.business;
  const prevStaff = state.activeStaff;

  if (!user || !business || business.owner_id !== user.id) {
    throw new Error('Valid business owner session required.');
  }
  if (!prevStaff || prevStaff.role === 'owner') {
    state.exitStaffMode();
    return;
  }

  await assertRateLimitNotBlocked('owner_unlock', business.id);

  const trimmedPin = params.ownerPin?.trim() ?? '';
  const trimmedPassword = params.password ?? '';
  let verified = false;

  if (trimmedPin.length > 0) {
    if (!/^\d{4,6}$/.test(trimmedPin)) {
      const rl = await consumeRateLimitAttempt('owner_unlock', business.id);
      if (!rl.allowed) {
        throw new Error(`Too many Owner unlock attempts. Locked for ${rl.retryAfterSeconds}s.`);
      }
      throw new Error(`Enter a valid 4 to 6 digit Owner Security PIN (${rl.remainingAttempts} attempt(s) left).`);
    }
    const storedHash = await getSecureItem(ownerUnlockPinStorageKey(business.id, user.id));
    if (!storedHash) {
      throw new Error(
        'No Owner Security PIN is configured for this shop. Verify with your Owner account password.',
      );
    }
    const candidateHash = await hashOwnerUnlockPin(business.id, user.id, trimmedPin);
    if (candidateHash !== storedHash) {
      const rl = await consumeRateLimitAttempt('owner_unlock', business.id);
      if (!rl.allowed) {
        throw new Error(`Too many invalid Owner unlock attempts. Locked for ${rl.retryAfterSeconds}s.`);
      }
      throw new Error(`Invalid Owner Security PIN (${rl.remainingAttempts} attempt(s) left).`);
    }
    verified = true;
  } else if (trimmedPassword.length > 0) {
    if (!isSupabaseConfigured || state.isOfflineSession || !user.email) {
      throw new Error(
        'Cloud password verification is unavailable offline. Enter your configured Owner Security PIN.',
      );
    }
    let online = true;
    try {
      const net = await Network.getNetworkStateAsync();
      online = Boolean(net.isConnected && net.isInternetReachable !== false);
    } catch {
      online = false;
    }
    if (!online) {
      throw new Error(
        'Device is offline. Connect to internet for password verification or enter your Owner Security PIN.',
      );
    }
    const supabase = getSupabase();
    if (!supabase) {
      throw new Error('Supabase client is unavailable. Enter your Owner Security PIN.');
    }
    const { data, error } = await withAuthTimeout(
      supabase.auth.signInWithPassword({
        email: user.email,
        password: trimmedPassword,
      }),
      AUTH_SESSION_TIMEOUT_MS,
      'Owner password verification timed out.',
    );
    if (error || !data.user || data.user.id !== user.id) {
      const rl = await consumeRateLimitAttempt('owner_unlock', business.id);
      if (!rl.allowed) {
        throw new Error(`Too many invalid Owner unlock attempts. Locked for ${rl.retryAfterSeconds}s.`);
      }
      throw new Error(`Invalid Owner account password (${rl.remainingAttempts} attempt(s) left).`);
    }
    verified = true;
  } else {
    throw new Error('Enter your Owner password or Owner Security PIN to return to Owner mode.');
  }

  if (!verified) {
    throw new Error('Owner authentication failed.');
  }

  await resetRateLimitBucket('owner_unlock', business.id);
  useAuthStore.getState().exitStaffMode();
  await recordStaffActivity({
    businessId: business.id,
    staffId: prevStaff.id,
    staffName: prevStaff.name,
    action: 'owner_unlocked',
    entityType: 'staff_member',
    entityId: prevStaff.id,
    description: `Owner verified credentials and exited ${prevStaff.role} mode (${prevStaff.name})`,
  }).catch(() => undefined);
}
