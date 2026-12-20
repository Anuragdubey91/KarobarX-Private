import * as Network from 'expo-network';
import {
  ADMIN_SESSION_TIMEOUT_MS,
  useAdminStore,
  type AdminSession,
} from '@/stores/adminStore';
import {
  assertRateLimitNotBlocked,
  consumeRateLimitAttempt,
  recordSecurityEvent,
  resetRateLimitBucket,
} from '@/services/rateLimitService';
import { getSupabase, isSupabaseConfigured, SUPABASE_ANON_KEY, SUPABASE_URL } from '@/services/supabase';
import type { PlatformRole } from '@/types/database';
import { generateId, nowIso } from '@/utils/id';
import { deleteSecureItem, getSecureItem, setSecureItem } from '@/utils/secureStorage';

const ADMIN_SESSION_STORAGE_KEY = 'karobarx_admin_session_v1';

async function persistAdminSession(session: AdminSession | null): Promise<void> {
  if (!session) {
    await deleteSecureItem(ADMIN_SESSION_STORAGE_KEY);
    return;
  }
  await setSecureItem(ADMIN_SESSION_STORAGE_KEY, JSON.stringify(session));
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
  if (!isSupabaseConfigured || !SUPABASE_URL || !SUPABASE_ANON_KEY || typeof fetch !== 'function') {
    return;
  }
  if (!(await isDeviceOnline())) return;

  try {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/auth-rate-guard`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: SUPABASE_ANON_KEY,
      },
      body: JSON.stringify({ action: 'admin_login', subject: emailKey }),
    });

    if (res.status === 429) {
      const data = (await res.json().catch(() => ({}))) as { retryAfterSeconds?: number; error?: string };
      const secs = data.retryAfterSeconds ?? 300;
      throw new Error(data.error || `Too many Admin login attempts on server. Locked for ${secs}s.`);
    }
  } catch (err) {
    // Re-throw explicit server rate-limit rejections; allow auth flow if Edge Function isn't deployed yet
    if (err instanceof Error && /too many|locked/i.test(err.message)) {
      throw err;
    }
  }
}

export async function restoreAdminSession(): Promise<AdminSession | null> {
  const store = useAdminStore.getState();

  if (isSupabaseConfigured) {
    const supabase = getSupabase();
    if (!supabase) {
      store.clearAdminSession();
      return null;
    }

    const { data, error } = await supabase.auth.getSession();
    if (error || !data.session?.user) {
      await persistAdminSession(null);
      store.clearAdminSession();
      return null;
    }

    const online = await isDeviceOnline();
    if (online) {
      const { data: userData, error: userErr } = await supabase.auth.getUser();
      if (userErr || !userData?.user) {
        // Distinguish network failure from invalid/expired server JWT
        const msg = userErr?.message?.toLowerCase() ?? '';
        const looksOffline = msg.includes('network') || msg.includes('fetch');
        if (!looksOffline) {
          await persistAdminSession(null);
          store.clearAdminSession();
          return null;
        }
      } else {
        try {
          const resolved = await resolveCloudPlatformRole(userData.user.id, userData.user.email ?? '');
          if (!resolved) {
            await persistAdminSession(null);
            store.clearAdminSession();
            return null;
          }
          store.setSession(resolved);
          await persistAdminSession(resolved);
          return resolved;
        } catch (roleErr) {
          const roleMsg = roleErr instanceof Error ? roleErr.message.toLowerCase() : '';
          const roleLooksOffline = roleMsg.includes('network') || roleMsg.includes('fetch');
          if (!roleLooksOffline) {
            await persistAdminSession(null);
            store.clearAdminSession();
            return null;
          }
        }
      }
    }

    // Offline read-only fallback ONLY for a previously server-verified non-expired cloud admin session
    try {
      const raw = await getSecureItem(ADMIN_SESSION_STORAGE_KEY);
      if (!raw) {
        store.clearAdminSession();
        return null;
      }
      const parsed = JSON.parse(raw) as AdminSession;
      const expMs = Date.parse(parsed.expiresAt);
      if (
        parsed.isSandboxMode ||
        parsed.userId !== data.session.user.id ||
        !Number.isFinite(expMs) ||
        Date.now() >= expMs
      ) {
        await persistAdminSession(null);
        store.clearAdminSession();
        return null;
      }
      store.setSession(parsed);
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
    store.setSession(parsed);
    return parsed;
  } catch {
    return null;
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
    throw new Error(`Failed to verify Super Admin profile: ${adminErr.message}`);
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
    throw new Error(`Failed to verify Salesman profile: ${salesErr.message}`);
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
  await checkServerAdminLoginRateLimit(emailKey);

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
  useAdminStore.getState().setSession(session);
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
