import * as Network from 'expo-network';
import {
  ADMIN_SESSION_TIMEOUT_MS,
  useAdminStore,
  type AdminSession,
} from '@/stores/adminStore';
import {
  assertRateLimitNotBlocked,
  consumeRateLimitAttempt,
  invokeServerAuthRateGuard,
  recordSecurityEvent,
  resetRateLimitBucket,
} from '@/services/rateLimitService';
import {
  getSupabase,
  getSupabaseProjectRef,
  isSupabaseConfigured,
} from '@/services/supabase';
import type { PlatformRole } from '@/types/database';
import { generateId, nowIso } from '@/utils/id';
import { deleteSecureItem, getSecureItem, setSecureItem } from '@/utils/secureStorage';

const ADMIN_SESSION_STORAGE_KEY = 'karobarx_admin_session_v1';
export const ADMIN_VERIFICATION_TIMEOUT_MS = 10_000;
let roleSyncInFlight: Promise<AdminSession | null> | null = null;

async function withVerificationTimeout<T>(
  promise: PromiseLike<T>,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

interface PersistedAdminSession extends AdminSession {
  projectRef?: string | null;
}

function readActiveProjectRef(): string | null {
  return typeof getSupabaseProjectRef === 'function' ? getSupabaseProjectRef() : null;
}

async function persistAdminSession(session: AdminSession | null): Promise<void> {
  if (!session) {
    await deleteSecureItem(ADMIN_SESSION_STORAGE_KEY);
    return;
  }
  const payload: PersistedAdminSession = {
    ...session,
    projectRef: session.isSandboxMode ? null : readActiveProjectRef(),
  };
  await setSecureItem(ADMIN_SESSION_STORAGE_KEY, JSON.stringify(payload));
}

export function isProductionAdminAuthConfigured(): boolean {
  return isSupabaseConfigured;
}

async function isDeviceOnline(): Promise<boolean> {
  try {
    const net = await Network.getNetworkStateAsync();
    return Boolean(net.isConnected && net.isInternetReachable !== false);
  } catch {
    return true;
  }
}

async function checkServerAdminLoginRateLimit(emailKey: string): Promise<void> {
  await invokeServerAuthRateGuard('admin_login', emailKey);
}

export async function clearPersistedAdminSessionState(): Promise<void> {
  await persistAdminSession(null);
  const store = useAdminStore.getState();
  store.clearAdminSession();
  store.setVerificationError(null);
}

/**
 * Verifies the active Supabase user's platform role directly on the server
 * (`auth.getUser()` + `public.admin_profiles` / `public.salesmen`) without trusting
 * locally persisted role values. Bounded by a strict timeout so verification never hangs.
 */
export async function syncCloudPlatformRoleForSession(): Promise<AdminSession | null> {
  if (roleSyncInFlight) return roleSyncInFlight;

  const run = (async (): Promise<AdminSession | null> => {
    const store = useAdminStore.getState();
    store.setVerifying(true);
    store.setVerificationError(null);
    try {
      if (!isSupabaseConfigured) {
        const current = store.session;
        if (current && !current.isSandboxMode) {
          await persistAdminSession(null);
          store.clearAdminSession();
        }
        return null;
      }

      const supabase = getSupabase();
      if (
        !supabase ||
        typeof supabase.auth?.getUser !== 'function' ||
        typeof supabase.from !== 'function'
      ) {
        await persistAdminSession(null);
        store.clearAdminSession();
        return null;
      }

      const { data: userData, error: userErr } = await withVerificationTimeout(
        supabase.auth.getUser(),
        ADMIN_VERIFICATION_TIMEOUT_MS,
        'Account verification timed out while confirming Supabase session. Please retry.',
      );
      if (userErr || !userData?.user) {
        const msg = userErr?.message?.toLowerCase() ?? '';
        const looksOffline = msg.includes('network') || msg.includes('fetch');
        if (!looksOffline) {
          await persistAdminSession(null);
        }
        store.clearAdminSession();
        if (userErr?.message) {
          store.setVerificationError(`Unable to verify session: ${userErr.message}`);
        }
        return null;
      }

      const resolved = await withVerificationTimeout(
        resolveCloudPlatformRole(userData.user.id, userData.user.email ?? ''),
        ADMIN_VERIFICATION_TIMEOUT_MS,
        'Admin role verification timed out while querying Supabase. Please retry.',
      );
      if (!resolved) {
        await persistAdminSession(null);
        store.clearAdminSession();
        store.setVerificationError(null);
        return null;
      }

      store.setSession(resolved, { serverVerified: true });
      store.setVerificationError(null);
      await persistAdminSession(resolved);
      return resolved;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Unable to verify account role.';
      const lower = errMsg.toLowerCase();
      const looksTransient =
        lower.includes('network') || lower.includes('fetch') || lower.includes('timed out');
      if (!looksTransient) {
        await persistAdminSession(null).catch(() => undefined);
      }
      const current = useAdminStore.getState();
      current.clearAdminSession();
      current.setVerificationError(errMsg);
      return null;
    } finally {
      const latest = useAdminStore.getState();
      latest.setVerifying(false);
      latest.setInitialized(true);
    }
  })();

  roleSyncInFlight = run.finally(() => {
    roleSyncInFlight = null;
  });
  return roleSyncInFlight;
}

export async function restoreAdminSession(): Promise<AdminSession | null> {
  const store = useAdminStore.getState();
  store.setVerifying(true);
  store.setVerificationError(null);
  try {
    if (isSupabaseConfigured) {
      const supabase = getSupabase();
      if (!supabase) {
        store.clearAdminSession();
        return null;
      }

      const { data, error } = await withVerificationTimeout(
        supabase.auth.getSession(),
        ADMIN_VERIFICATION_TIMEOUT_MS,
        'Supabase session check timed out.',
      );
      if (error || !data.session?.user) {
        await persistAdminSession(null);
        store.clearAdminSession();
        return null;
      }

      const online = await isDeviceOnline();
      if (online) {
        const { data: userData, error: userErr } = await withVerificationTimeout(
          supabase.auth.getUser(),
          ADMIN_VERIFICATION_TIMEOUT_MS,
          'Supabase user verification timed out.',
        );
        if (userErr || !userData?.user) {
          // Distinguish network failure from invalid/expired server JWT
          const msg = userErr?.message?.toLowerCase() ?? '';
          const looksOffline = msg.includes('network') || msg.includes('fetch') || msg.includes('timed out');
          if (!looksOffline) {
            await persistAdminSession(null);
            store.clearAdminSession();
            return null;
          }
        } else {
          try {
            const resolved = await withVerificationTimeout(
              resolveCloudPlatformRole(userData.user.id, userData.user.email ?? ''),
              ADMIN_VERIFICATION_TIMEOUT_MS,
              'Admin profile verification timed out.',
            );
            if (!resolved) {
              await persistAdminSession(null);
              store.clearAdminSession();
              return null;
            }
            store.setSession(resolved, { serverVerified: true });
            await persistAdminSession(resolved);
            return resolved;
          } catch (roleErr) {
            const roleMsg = roleErr instanceof Error ? roleErr.message.toLowerCase() : '';
            const roleLooksOffline =
              roleMsg.includes('network') || roleMsg.includes('fetch') || roleMsg.includes('timed out');
            if (!roleLooksOffline) {
              await persistAdminSession(null);
              store.clearAdminSession();
              store.setVerificationError(
                roleErr instanceof Error ? roleErr.message : 'Failed to verify admin profile.',
              );
              return null;
            }
          }
        }
      }

      // Offline read-only fallback ONLY for a previously server-verified non-expired cloud admin session on the active project
      // Note: serverVerified stays false so offline cache is never trusted for automatic privilege elevation
      try {
        const raw = await getSecureItem(ADMIN_SESSION_STORAGE_KEY);
        if (!raw) {
          store.clearAdminSession();
          return null;
        }
        const parsed = JSON.parse(raw) as PersistedAdminSession;
        const currentRef = readActiveProjectRef();
        const expMs = Date.parse(parsed.expiresAt);
        if (
          parsed.isSandboxMode ||
          (parsed.projectRef && currentRef && parsed.projectRef !== currentRef) ||
          parsed.userId !== data.session.user.id ||
          !Number.isFinite(expMs) ||
          Date.now() >= expMs
        ) {
          await persistAdminSession(null);
          store.clearAdminSession();
          return null;
        }
        store.setSession(parsed, { serverVerified: false });
        return parsed;
      } catch {
        store.clearAdminSession();
        return null;
      }
    }

    // Local Sandbox Preview recovery ONLY when Supabase is NOT configured
    try {
      const raw = await getSecureItem(ADMIN_SESSION_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as AdminSession;
      if (!parsed.isSandboxMode) {
        await persistAdminSession(null);
        return null;
      }
      const expMs = Date.parse(parsed.expiresAt);
      if (!Number.isFinite(expMs) || Date.now() >= expMs) {
        await persistAdminSession(null);
        store.clearAdminSession();
        return null;
      }
      store.setSession(parsed, { serverVerified: false });
      return parsed;
    } catch {
      return null;
    }
  } finally {
    const latest = useAdminStore.getState();
    latest.setVerifying(false);
    latest.setInitialized(true);
  }
}

export async function resolveCloudPlatformRole(userId: string, email: string): Promise<AdminSession | null> {
  const supabase = getSupabase();
  if (!supabase) return null;

  const { data: adminRow, error: adminErr } = await supabase
    .from('admin_profiles')
    .select('id, full_name, role, is_active')
    .eq('user_id', userId)
    .eq('role', 'super_admin')
    .eq('is_active', true)
    .maybeSingle();

  if (adminErr) {
    const schemaHint = /schema cache|PGRST205|42501/i.test(adminErr.message)
      ? ' (verify migrations 0009–0013 are applied and PostgREST schema cache is reloaded)'
      : '';
    throw new Error(`Failed to verify Super Admin profile: ${adminErr.message}${schemaHint}`);
  }

  const issuedAt = nowIso();
  const expiresAt = new Date(Date.now() + ADMIN_SESSION_TIMEOUT_MS).toISOString();

  if (adminRow) {
    return {
      userId,
      email,
      fullName: String(adminRow.full_name || 'Super Admin'),
      role: 'super_admin',
      isSandboxMode: false,
      issuedAt,
      expiresAt,
    };
  }

  const { data: salesmanRow, error: salesErr } = await supabase
    .from('salesmen')
    .select('id, name, is_active')
    .eq('user_id', userId)
    .eq('is_active', true)
    .maybeSingle();

  if (salesErr) {
    const schemaHint = /schema cache|PGRST205|42501/i.test(salesErr.message)
      ? ' (verify migrations 0009–0013 are applied and PostgREST schema cache is reloaded)'
      : '';
    throw new Error(`Failed to verify Salesman profile: ${salesErr.message}${schemaHint}`);
  }

  if (salesmanRow) {
    return {
      userId,
      email,
      fullName: String(salesmanRow.name || 'Salesman'),
      role: 'salesman',
      isSandboxMode: false,
      issuedAt,
      expiresAt,
    };
  }

  return null;
}

export async function signInAdminWithSupabase(params: {
  email: string;
  password: string;
}): Promise<AdminSession> {
  const emailKey = params.email.trim().toLowerCase() || 'unknown';
  await assertRateLimitNotBlocked('admin_login', emailKey);

  const supabase = getSupabase();
  if (!isSupabaseConfigured || !supabase) {
    throw new Error(
      'PENDING SUPABASE CONFIGURATION: Real Admin authentication requires Supabase credentials in .env.',
    );
  }

  const { data, error } = await supabase.auth.signInWithPassword({
    email: params.email.trim(),
    password: params.password,
  });
  if (error || !data.user) {
    await checkServerAdminLoginRateLimit(emailKey);
    const rl = await consumeRateLimitAttempt('admin_login', emailKey);
    if (!rl.allowed) {
      throw new Error(`Too many Admin login attempts. Locked for ${rl.retryAfterSeconds}s.`);
    }
    throw new Error(error?.message || 'Admin sign-in failed.');
  }

  // Strictly require server-side auth.getUser() verification before resolving role
  const { data: verifiedData, error: verifiedErr } = await supabase.auth.getUser();
  if (verifiedErr || !verifiedData?.user) {
    await supabase.auth.signOut().catch(() => undefined);
    await persistAdminSession(null);
    useAdminStore.getState().clearAdminSession();
    throw new Error(verifiedErr?.message || 'Unable to verify authenticated session on server.');
  }
  const authUser = verifiedData.user;

  const session = await resolveCloudPlatformRole(authUser.id, authUser.email ?? params.email.trim());
  if (!session) {
    // Reject normal shopkeepers or inactive staff without granting Admin session
    await supabase.auth.signOut().catch(() => undefined);
    await persistAdminSession(null);
    useAdminStore.getState().clearAdminSession();
    await checkServerAdminLoginRateLimit(emailKey);
    await consumeRateLimitAttempt('admin_login', emailKey);
    await recordSecurityEvent({
      eventType: 'unauthorized_admin_portal_attempt',
      severity: 'high',
      actorKey: emailKey,
      details: 'Non-admin user attempted to sign in to KarobarX Super Admin Portal',
    });
    throw new Error(
      'Unauthorized: This account does not have Super Admin or Salesman privileges.',
    );
  }

  await resetRateLimitBucket('admin_login', emailKey);
  const adminStore = useAdminStore.getState();
  adminStore.setSession(session, { serverVerified: true });
  adminStore.setVerifying(false);
  adminStore.setInitialized(true);
  await persistAdminSession(session);
  return session;
}

/**
 * Local Sandbox Preview ONLY when Supabase cloud credentials are NOT configured.
 * Never embeds any production password or secrets and is strictly blocked once Supabase is configured.
 */
export async function enterLocalAdminSandbox(params: {
  email: string;
  fullName: string;
  role: Extract<PlatformRole, 'super_admin' | 'salesman'>;
}): Promise<AdminSession> {
  if (isSupabaseConfigured) {
    throw new Error('Local sandbox preview is disabled while Supabase cloud authentication is configured.');
  }

  const issuedAt = nowIso();
  const expiresAt = new Date(Date.now() + ADMIN_SESSION_TIMEOUT_MS).toISOString();
  const session: AdminSession = {
    userId: `sandbox_${params.role}_${generateId().slice(0, 8)}`,
    email: params.email.trim() || `${params.role}@karobarx.local`,
    fullName: params.fullName.trim() || (params.role === 'super_admin' ? 'Local Admin Sandbox' : 'Salesman Sandbox'),
    role: params.role,
    isSandboxMode: true,
    issuedAt,
    expiresAt,
  };

  useAdminStore.getState().setSession(session);
  await persistAdminSession(session);
  return session;
}

export async function logoutAdminSession(): Promise<void> {
  const current = useAdminStore.getState().session;
  if (current && !current.isSandboxMode && isSupabaseConfigured) {
    const supabase = getSupabase();
    await supabase?.auth.signOut().catch(() => undefined);
  }
  await persistAdminSession(null);
  useAdminStore.getState().clearAdminSession();
}
