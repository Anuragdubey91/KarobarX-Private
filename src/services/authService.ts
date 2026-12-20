import * as Linking from 'expo-linking';
import type { EmailOtpType, SupabaseClient } from '@supabase/supabase-js';
import { Platform } from 'react-native';
import { isDatabaseInitialized, withDbTransaction } from '@/database/sqlite';
import {
  getBusinessById,
  getBusinessByOwner,
  getBusinessSettings,
} from '@/database/repositories/businessRepo';
import { getSupabase, isSupabaseConfigured } from '@/services/supabase';
import {
  assertRateLimitNotBlocked,
  consumeRateLimitAttempt,
  resetRateLimitBucket,
} from '@/services/rateLimitService';
import { useAuthStore, type AuthUserSummary } from '@/stores/authStore';
import { usePosStore } from '@/stores/posStore';
import { generateId } from '@/utils/id';
import { deleteSecureItem, getSecureItem, setSecureItem } from '@/utils/secureStorage';

const CACHED_USER_KEY = 'karobarx_cached_user_v1';
const ACTIVE_BUSINESS_KEY = 'karobarx_active_business_v1';
const AUTH_BROADCAST_CHANNEL = 'karobarx_web_auth_v1';

let authListenersBound = false;
let restoreInFlight: Promise<void> | null = null;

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

async function processWebTokenHashIfPresent(supabase: SupabaseClient): Promise<void> {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return;
  try {
    const url = new URL(window.location.href);
    const tokenHash = url.searchParams.get('token_hash');
    const type = url.searchParams.get('type') as EmailOtpType | null;
    if (tokenHash && type) {
      await supabase.auth.verifyOtp({ token_hash: tokenHash, type });
      url.searchParams.delete('token_hash');
      url.searchParams.delete('type');
      window.history?.replaceState?.({}, '', url.toString());
    }
  } catch {
    // Fall back cleanly to getSession / URL hash detection
  }
}

function bindAuthStateListenersOnce(supabase: SupabaseClient | null): void {
  if (authListenersBound) return;
  authListenersBound = true;

  if (supabase) {
    supabase.auth.onAuthStateChange((event, session) => {
      const store = useAuthStore.getState();
      if (event === 'SIGNED_OUT') {
        void (async () => {
          await clearCachedUser();
          await deleteSecureItem(ACTIVE_BUSINESS_KEY);
          usePosStore.getState().resetCart();
          store.clearSession();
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
          await cacheUserLocally(summary);
          store.setUser(summary, false);
          if (isDatabaseInitialized()) {
            await loadBusinessForUser(summary.id);
          }
          broadcastWebAuthChange();
        })();
      }
    });
  }

  if (Platform.OS === 'web' && typeof BroadcastChannel !== 'undefined') {
    try {
      const bc = new BroadcastChannel(AUTH_BROADCAST_CHANNEL);
      bc.onmessage = (msg) => {
        if (msg?.data?.type === 'KAROBARX_AUTH_UPDATED') {
          void restoreAuthSession();
        }
      };
    } catch {
      // Ignore unsupported BroadcastChannel
    }
  }
}

export async function setActiveBusinessId(businessId: string): Promise<void> {
  await setSecureItem(ACTIVE_BUSINESS_KEY, businessId);
}

export async function getActiveBusinessId(): Promise<string | null> {
  return getSecureItem(ACTIVE_BUSINESS_KEY);
}

async function cacheUserLocally(user: AuthUserSummary): Promise<void> {
  await setSecureItem(CACHED_USER_KEY, JSON.stringify(user));
}

async function getCachedUserLocally(): Promise<AuthUserSummary | null> {
  try {
    const raw = await getSecureItem(CACHED_USER_KEY);
    return raw ? (JSON.parse(raw) as AuthUserSummary) : null;
  } catch {
    return null;
  }
}

async function clearCachedUser(): Promise<void> {
  await deleteSecureItem(CACHED_USER_KEY);
}

export async function restoreAuthSession(options?: {
  skipBusinessLoad?: boolean;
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
          await processWebTokenHashIfPresent(supabase);
          const { data, error } = await supabase.auth.getSession();
          if (!error && data.session?.user) {
            const u = data.session.user;
            const summary: AuthUserSummary = {
              id: u.id,
              email: u.email ?? '',
              fullName: String(u.user_metadata?.full_name ?? ''),
              phone: u.phone ?? null,
              emailConfirmed: Boolean(u.email_confirmed_at),
            };
            await cacheUserLocally(summary);
            store.setUser(summary, false);
            broadcastWebAuthChange();
            if (!options?.skipBusinessLoad && isDatabaseInitialized()) {
              await loadBusinessForUser(summary.id);
            }
            store.setInitialized(true);
            return;
          }
        } catch {
          // Offline or temporary session read failure — fall through to cached user if available
        }
      }

      // Fallback to offline cached user session if device is offline or in local-only mode
      const cached = await getCachedUserLocally();
      if (cached) {
        store.setUser(cached, true);
        if (!options?.skipBusinessLoad && isDatabaseInitialized()) {
          await loadBusinessForUser(cached.id);
        }
      }
    } finally {
      store.setInitialized(true);
    }
  })();

  restoreInFlight = run.finally(() => {
    restoreInFlight = null;
  });
  await restoreInFlight;
}

export async function loadActiveUserBusinessContext(): Promise<void> {
  const userId = useAuthStore.getState().user?.id;
  if (!userId || !isDatabaseInitialized()) return;
  await loadBusinessForUser(userId);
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
  const store = useAuthStore.getState();
  const userId = store.user?.id;
  if (!userId) throw new Error('No signed-in user session.');

  const target = await getBusinessById(businessId);
  if (!target || target.owner_id !== userId) {
    throw new Error('Selected business was not found for this account.');
  }

  const settings = await getBusinessSettings(target.id);
  store.exitStaffMode();
  store.setBusinessContext(target, settings);
  usePosStore.getState().resetCart(settings?.gst_enabled ?? true);
  await setActiveBusinessId(target.id);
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

  const redirectTo = Linking.createURL('/(auth)/login');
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
    await cacheUserLocally(summary);
    useAuthStore.getState().setUser(summary, false);
    await loadBusinessForUser(summary.id);
  }

  return { needsEmailVerification };
}

export async function loginWithEmail(params: {
  email: string;
  password: string;
}): Promise<AuthUserSummary> {
  const emailKey = params.email.trim().toLowerCase() || 'unknown';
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
    const rl = await consumeRateLimitAttempt('auth_login', emailKey);
    if (!rl.allowed) {
      throw new Error(`Too many login attempts. Locked for ${rl.retryAfterSeconds}s.`);
    }
    throw new Error(error?.message || 'Unable to sign in. Check credentials.');
  }

  await resetRateLimitBucket('auth_login', emailKey);

  const summary: AuthUserSummary = {
    id: data.user.id,
    email: data.user.email ?? params.email,
    fullName: String(data.user.user_metadata?.full_name ?? ''),
    phone: data.user.phone ?? null,
    emailConfirmed: Boolean(data.user.email_confirmed_at),
  };

  await cacheUserLocally(summary);
  useAuthStore.getState().setUser(summary, false);
  await loadBusinessForUser(summary.id);
  return summary;
}

/**
 * Used ONLY when Supabase cloud credentials are not configured in .env so the shopkeeper
 * or developer can still run and test all local SQLite billing, inventory & khata workflows offline.
 */
export async function enterLocalOfflineSession(ownerName: string, email?: string): Promise<AuthUserSummary> {
  if (isSupabaseConfigured) {
    throw new Error('Cloud authentication is active. Please sign in with your account.');
  }
  const existing = await getCachedUserLocally();
  const user: AuthUserSummary = existing ?? {
    id: generateId(),
    email: email?.trim() || 'offline@karobarx.local',
    fullName: ownerName.trim() || 'Shop Owner',
    phone: null,
    emailConfirmed: true,
  };
  await cacheUserLocally(user);
  useAuthStore.getState().setUser(user, true);
  await loadBusinessForUser(user.id);
  return user;
}

export async function sendPasswordResetEmail(email: string): Promise<void> {
  const emailKey = email.trim().toLowerCase() || 'unknown';
  await assertRateLimitNotBlocked('password_reset', emailKey);
  const rl = await consumeRateLimitAttempt('password_reset', emailKey);
  if (!rl.allowed) {
    throw new Error(`Too many password reset requests. Wait ${rl.retryAfterSeconds}s.`);
  }

  const supabase = getSupabase();
  if (!supabase) {
    throw new Error('Supabase is not configured. Configure .env to enable password reset.');
  }
  const redirectTo = Linking.createURL('/(auth)/reset-password');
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
  usePosStore.getState().resetCart();
  useAuthStore.getState().clearSession();
  broadcastWebAuthChange();
}

export async function deleteAccountAndLocalData(): Promise<void> {
  const supabase = getSupabase();
  if (supabase) {
    const { error } = await supabase.rpc('delete_my_account');
    if (error) {
      throw new Error(error.message);
    }
    try {
      await supabase.auth.signOut();
    } catch {
      // Ignore post-deletion signout error
    }
  }

  // Purge local SQLite tables atomically for clean state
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
    `);
  });

  await clearCachedUser();
  await deleteSecureItem(ACTIVE_BUSINESS_KEY);
  usePosStore.getState().resetCart();
  useAuthStore.getState().clearSession();
  broadcastWebAuthChange();
}
