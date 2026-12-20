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
import { getSupabase, isSupabaseConfigured } from '@/services/supabase';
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

    const userId = data.session.user.id;
    const email = data.session.user.email ?? '';
    const resolved = await resolveCloudPlatformRole(userId, email);
    if (!resolved) {
      await persistAdminSession(null);
      store.clearAdminSession();
      return null;
    }

    store.setSession(resolved);
    await persistAdminSession(resolved);
    return resolved;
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

async function resolveCloudPlatformRole(userId: string, email: string): Promise<AdminSession | null> {
  const supabase = getSupabase();
  if (!supabase) return null;

  const { data: adminRow } = await supabase
    .from('admin_profiles')
    .select('id, full_name, role, is_active')
    .eq('user_id', userId)
    .eq('role', 'super_admin')
    .eq('is_active', true)
    .maybeSingle();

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

  const { data: salesmanRow } = await supabase
    .from('salesmen')
    .select('id, name, is_active')
    .eq('user_id', userId)
    .eq('is_active', true)
    .maybeSingle();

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
    const rl = await consumeRateLimitAttempt('admin_login', emailKey);
    if (!rl.allowed) {
      throw new Error(`Too many Admin login attempts. Locked for ${rl.retryAfterSeconds}s.`);
    }
    throw new Error(error?.message || 'Admin sign-in failed.');
  }

  const session = await resolveCloudPlatformRole(data.user.id, data.user.email ?? params.email.trim());
  if (!session) {
    // Reject normal shopkeepers or inactive staff without granting Admin session
    await supabase.auth.signOut().catch(() => undefined);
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
