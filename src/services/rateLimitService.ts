import * as Network from 'expo-network';
import { getDatabase } from '@/database/sqlite';
import { isSupabaseConfigured, SUPABASE_ANON_KEY, SUPABASE_URL } from '@/services/supabase';
import { generateId, nowIso } from '@/utils/id';

export type RateLimitAction =
  | 'auth_login'
  | 'password_reset'
  | 'staff_pin'
  | 'owner_unlock'
  | 'admin_login'
  | 'registration'
  | 'payment_order'
  | 'utr_submission'
  | 'license_activation';

export interface RateLimitPolicy {
  maxAttempts: number;
  windowMs: number;
  blockMs: number;
}

export const RATE_LIMIT_POLICIES: Record<RateLimitAction, RateLimitPolicy> = {
  auth_login: { maxAttempts: 6, windowMs: 10 * 60 * 1000, blockMs: 3 * 60 * 1000 },
  password_reset: { maxAttempts: 4, windowMs: 15 * 60 * 1000, blockMs: 5 * 60 * 1000 },
  staff_pin: { maxAttempts: 5, windowMs: 5 * 60 * 1000, blockMs: 2 * 60 * 1000 },
  owner_unlock: { maxAttempts: 5, windowMs: 5 * 60 * 1000, blockMs: 2 * 60 * 1000 },
  admin_login: { maxAttempts: 5, windowMs: 10 * 60 * 1000, blockMs: 5 * 60 * 1000 },
  registration: { maxAttempts: 5, windowMs: 30 * 60 * 1000, blockMs: 5 * 60 * 1000 },
  payment_order: { maxAttempts: 10, windowMs: 10 * 60 * 1000, blockMs: 60 * 1000 },
  utr_submission: { maxAttempts: 6, windowMs: 10 * 60 * 1000, blockMs: 2 * 60 * 1000 },
  license_activation: { maxAttempts: 15, windowMs: 5 * 60 * 1000, blockMs: 60 * 1000 },
};

export interface RateLimitCheckResult {
  allowed: boolean;
  remainingAttempts: number;
  retryAfterSeconds: number;
  blockedUntil: string | null;
}

function makeBucketKey(action: RateLimitAction, subject: string): string {
  const cleanSubject = subject.trim().toLowerCase() || 'anonymous';
  return `${action}:${cleanSubject}`;
}

export async function recordSecurityEvent(params: {
  eventType: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  actorKey: string;
  details: string;
}): Promise<void> {
  try {
    const db = await getDatabase();
    await db.runAsync(
      `INSERT INTO security_events (id, event_type, severity, actor_key, details, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      generateId(),
      params.eventType,
      params.severity,
      params.actorKey,
      params.details,
      nowIso(),
    );
  } catch {
    // Non-blocking audit telemetry
  }
}

export async function assertRateLimitNotBlocked(
  action: RateLimitAction,
  subject: string,
  nowMs = Date.now(),
): Promise<RateLimitCheckResult> {
  const db = await getDatabase();
  const key = makeBucketKey(action, subject);
  const policy = RATE_LIMIT_POLICIES[action];
  const row = await db.getFirstAsync<{
    attempt_count: number;
    window_started_at: string;
    blocked_until: string | null;
  }>('SELECT attempt_count, window_started_at, blocked_until FROM security_rate_limits WHERE bucket_key = ?', key);

  if (!row) {
    return {
      allowed: true,
      remainingAttempts: policy.maxAttempts,
      retryAfterSeconds: 0,
      blockedUntil: null,
    };
  }

  const blockedMs = row.blocked_until ? Date.parse(row.blocked_until) : NaN;
  if (Number.isFinite(blockedMs) && blockedMs > nowMs) {
    const retryAfterSeconds = Math.max(1, Math.ceil((blockedMs - nowMs) / 1000));
    throw new Error(
      `Too many attempts (${action.replace('_', ' ')}). Please wait ${retryAfterSeconds}s before retrying.`,
    );
  }

  const winStartMs = Date.parse(row.window_started_at);
  const expiredWindow = !Number.isFinite(winStartMs) || nowMs - winStartMs > policy.windowMs;
  const activeCount = expiredWindow ? 0 : row.attempt_count;

  return {
    allowed: true,
    remainingAttempts: Math.max(0, policy.maxAttempts - activeCount),
    retryAfterSeconds: 0,
    blockedUntil: null,
  };
}

export async function consumeRateLimitAttempt(
  action: RateLimitAction,
  subject: string,
  nowMs = Date.now(),
): Promise<RateLimitCheckResult> {
  const db = await getDatabase();
  const key = makeBucketKey(action, subject);
  const policy = RATE_LIMIT_POLICIES[action];
  const nowStr = new Date(nowMs).toISOString();

  const existing = await db.getFirstAsync<{
    attempt_count: number;
    window_started_at: string;
    blocked_until: string | null;
  }>('SELECT attempt_count, window_started_at, blocked_until FROM security_rate_limits WHERE bucket_key = ?', key);

  if (existing?.blocked_until) {
    const blockedMs = Date.parse(existing.blocked_until);
    if (Number.isFinite(blockedMs) && blockedMs > nowMs) {
      const retryAfterSeconds = Math.max(1, Math.ceil((blockedMs - nowMs) / 1000));
      return {
        allowed: false,
        remainingAttempts: 0,
        retryAfterSeconds,
        blockedUntil: existing.blocked_until,
      };
    }
  }

  const winStartMs = existing ? Date.parse(existing.window_started_at) : NaN;
  const resetWindow = !existing || !Number.isFinite(winStartMs) || nowMs - winStartMs > policy.windowMs;
  const nextCount = resetWindow ? 1 : existing.attempt_count + 1;
  const windowStartedAt = resetWindow ? nowStr : existing.window_started_at;

  let blockedUntil: string | null = null;
  if (nextCount >= policy.maxAttempts) {
    blockedUntil = new Date(nowMs + policy.blockMs).toISOString();
  }

  await db.runAsync(
    `INSERT INTO security_rate_limits (bucket_key, action, subject, attempt_count, window_started_at, blocked_until, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(bucket_key) DO UPDATE SET
       attempt_count = excluded.attempt_count,
       window_started_at = excluded.window_started_at,
       blocked_until = excluded.blocked_until,
       updated_at = excluded.updated_at`,
    key,
    action,
    subject.trim().toLowerCase() || 'anonymous',
    nextCount,
    windowStartedAt,
    blockedUntil,
    nowStr,
  );

  if (blockedUntil) {
    await recordSecurityEvent({
      eventType: `${action}_rate_limited`,
      severity: action === 'admin_login' || action === 'staff_pin' ? 'high' : 'medium',
      actorKey: subject,
      details: `Blocked ${action} for ${Math.round(policy.blockMs / 1000)}s after ${nextCount} attempts`,
    });
    return {
      allowed: false,
      remainingAttempts: 0,
      retryAfterSeconds: Math.max(1, Math.ceil(policy.blockMs / 1000)),
      blockedUntil,
    };
  }

  return {
    allowed: true,
    remainingAttempts: Math.max(0, policy.maxAttempts - nextCount),
    retryAfterSeconds: 0,
    blockedUntil: null,
  };
}

export async function resetRateLimitBucket(action: RateLimitAction, subject: string): Promise<void> {
  const db = await getDatabase();
  await db.runAsync('DELETE FROM security_rate_limits WHERE bucket_key = ?', makeBucketKey(action, subject));
}

export async function invokeServerAuthRateGuard(
  action: 'auth_login' | 'password_reset' | 'admin_login' | 'registration' | 'payment_order' | 'utr_submission',
  subject: string,
  accessToken?: string | null,
): Promise<void> {
  if (!isSupabaseConfigured || !SUPABASE_URL || !SUPABASE_ANON_KEY || typeof fetch !== 'function') {
    return;
  }
  try {
    const net = await Network.getNetworkStateAsync();
    if (!net.isConnected || net.isInternetReachable === false) return;
  } catch {
    // Proceed when Network state check is unavailable (e.g. web/tests)
  }

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      apikey: SUPABASE_ANON_KEY,
    };
    if (accessToken) {
      headers.Authorization = `Bearer ${accessToken}`;
    }
    const res = await fetch(`${SUPABASE_URL}/functions/v1/auth-rate-guard`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action, subject }),
    });
    if (res.status === 429) {
      const data = (await res.json().catch(() => ({}))) as { retryAfterSeconds?: number; error?: string };
      const secs = data.retryAfterSeconds ?? 180;
      throw new Error(data.error || `Too many attempts on server (${action.replace('_', ' ')}). Locked for ${secs}s.`);
    }
  } catch (err) {
    if (err instanceof Error && /too many|locked/i.test(err.message)) {
      throw err;
    }
  }
}

export async function listSecurityEvents(limit = 100): Promise<
  { id: string; event_type: string; severity: string; actor_key: string; details: string; created_at: string }[]
> {
  const db = await getDatabase();
  return db.getAllAsync(
    'SELECT * FROM security_events ORDER BY created_at DESC LIMIT ?',
    limit,
  );
}
