import * as Network from 'expo-network';
import { getDatabase, withDbTransaction } from '@/database/sqlite';
import {
  addDaysIso,
  computeEffectiveLicenseStatus,
  computeRemainingDays,
  computeTrialWindow,
  evaluateRegistrationDuplicates,
  FREE_TRIAL_DAYS,
  isValidUtrFormat,
  normalizeTrialEmail,
  normalizeTrialPhone,
  normalizeUtr,
} from '@/services/licensingService';
import { getSupabase, isSupabaseConfigured } from '@/services/supabase';
import type {
  AdminActivityLogRecord,
  AppReleaseChannel,
  AppReleaseRecord,
  AppUpdateType,
  LicenseRecord,
  LicenseRenewalRecord,
  LicenseStatus,
  PaymentOrderRecord,
  PaymentOrderStatus,
  PlatformRole,
  PricingPlanRecord,
  SalesmanRecord,
  ShopRecord,
  ShopRegistrationRecord,
  ShopRegistrationStatus,
  SupportTicketRecord,
  SupportTicketStatus,
} from '@/types/database';
import { generateId, nowIso } from '@/utils/id';

export interface CloudAdminIdentity {
  userId: string;
  email: string;
  label: string;
  role: Extract<PlatformRole, 'super_admin' | 'salesman'>;
}

export interface PagedAdminResult<T> {
  items: T[];
  totalCount: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
  source: 'supabase' | 'sqlite_cache';
  warning?: string;
}

const inFlightPaymentApprovals = new Map<string, Promise<{ license: LicenseRecord; renewal: LicenseRenewalRecord }>>();

export class CloudAdminNetworkError extends Error {
  readonly code = 'CLOUD_NETWORK_ERROR';
  constructor(message: string) {
    super(message);
    this.name = 'CloudAdminNetworkError';
  }
}

export function isCloudNetworkError(err: unknown): boolean {
  if (err instanceof CloudAdminNetworkError) return true;
  if (!(err instanceof Error)) return false;
  return /network|offline|fetch|timed out|timeout|connection/i.test(err.message);
}

function sanitizeSearchTerm(raw: string | undefined): string {
  return (raw ?? '').trim().replace(/[%_,()'"\\]/g, '').slice(0, 64);
}

function isMissingRpcError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  return err.code === 'PGRST202' || err.code === '42883';
}

function assertWriteOk(res: { error?: { message: string } | null } | null | undefined, context: string): void {
  if (res?.error) {
    throw new Error(`${context}: ${res.error.message}`);
  }
}

async function fetchAllPaginatedRows<T>(
  fetchPage: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>,
  pageSize = 1000,
): Promise<T[]> {
  const out: T[] = [];
  let offset = 0;
  while (true) {
    const { data, error } = await fetchPage(offset, offset + pageSize - 1);
    if (error) throw new Error(error.message);
    const batch = (data ?? []) as T[];
    out.push(...batch);
    if (batch.length < pageSize) break;
    offset += pageSize;
  }
  return out;
}

async function assertOnlineAndSupabase() {
  if (!isSupabaseConfigured) {
    throw new Error('Supabase cloud is not configured.');
  }
  const supabase = getSupabase();
  if (!supabase) {
    throw new Error('Supabase client is unavailable.');
  }
  let online = true;
  try {
    const net = await Network.getNetworkStateAsync();
    online = Boolean(net.isConnected && net.isInternetReachable !== false);
  } catch {
    online = true;
  }
  if (!online) {
    throw new CloudAdminNetworkError(
      'No internet connection. Cloud admin action requires connectivity to Supabase.',
    );
  }
  return supabase;
}

/**
 * Verifies the caller's live Supabase JWT and active `admin_profiles` (or `salesmen`) record on the server.
 * Never trusts client-supplied admin IDs or roles.
 */
export async function requireCloudAdminActor(
  requireSuperAdmin = true,
): Promise<{ supabase: NonNullable<ReturnType<typeof getSupabase>>; admin: CloudAdminIdentity }> {
  const supabase = await assertOnlineAndSupabase();
  const { data: userData, error: userErr } = await supabase.auth.getUser();
  if (userErr) {
    if (isCloudNetworkError(new Error(userErr.message))) {
      throw new CloudAdminNetworkError('Network error while verifying Admin session with Supabase.');
    }
    throw new Error('Unauthorized: Valid Supabase Admin session required.');
  }
  const user = userData?.user;
  if (!user) {
    throw new Error('Unauthorized: Please sign in to the Super Admin Portal.');
  }

  const { data: adminProfile, error: adminErr } = await supabase
    .from('admin_profiles')
    .select('id, full_name, role, is_active')
    .eq('user_id', user.id)
    .eq('role', 'super_admin')
    .eq('is_active', true)
    .maybeSingle();

  if (adminErr) {
    throw new Error(`Unable to verify Super Admin profile: ${adminErr.message}`);
  }

  if (adminProfile) {
    return {
      supabase,
      admin: {
        userId: user.id,
        email: user.email ?? '',
        label: String(adminProfile.full_name || 'Super Admin'),
        role: 'super_admin',
      },
    };
  }

  if (!requireSuperAdmin) {
    const { data: salesmanRow, error: salesErr } = await supabase
      .from('salesmen')
      .select('id, name, is_active')
      .eq('user_id', user.id)
      .eq('is_active', true)
      .maybeSingle();

    if (salesErr) {
      throw new Error(`Unable to verify Salesman profile: ${salesErr.message}`);
    }
    if (salesmanRow) {
      return {
        supabase,
        admin: {
          userId: user.id,
          email: user.email ?? '',
          label: String(salesmanRow.name || 'Salesman'),
          role: 'salesman',
        },
      };
    }
  }

  throw new Error('Forbidden: super_admin role required on server.');
}

// ============================================================================
// CLOUD -> SQLITE RECONCILIATION (PRESERVES PENDING LOCAL EDITS)
// ============================================================================

export async function reconcilePricingPlansIntoSqlite(rows: PricingPlanRecord[]): Promise<void> {
  if (rows.length === 0) return;
  await withDbTransaction(async (txn) => {
    for (const p of rows) {
      await txn.runAsync(
        `INSERT INTO pricing_plans (id, code, name, duration_days, price_inr, is_active, sort_order, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           code = excluded.code,
           name = excluded.name,
           duration_days = excluded.duration_days,
           price_inr = excluded.price_inr,
           is_active = excluded.is_active,
           sort_order = excluded.sort_order,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
        p.id,
        p.code,
        p.name,
        p.duration_days,
        p.price_inr,
        p.is_active ? 1 : 0,
        p.sort_order,
        p.updated_by ?? null,
        p.created_at,
        p.updated_at,
      );
    }
  });
}

export async function reconcileShopsIntoSqlite(rows: ShopRecord[]): Promise<void> {
  if (rows.length === 0) return;
  await withDbTransaction(async (txn) => {
    for (const s of rows) {
      const local = await txn.getFirstAsync<{ sync_status?: string; updated_at?: string }>(
        'SELECT sync_status, updated_at FROM shops WHERE id = ?',
        s.id,
      );
      const isCloudSecurityRestricted =
        s.account_status === 'suspended' || s.login_status === 'locked';
      const hasCloudTrial = Boolean(s.trial_started_at);

      if (local && (local.sync_status === 'pending' || local.sync_status === 'failed')) {
        // Cloud suspension/lock and trial state are ALWAYS authoritative even if local has pending edits
        if (isCloudSecurityRestricted || hasCloudTrial) {
          await txn.runAsync(
            `UPDATE shops
             SET account_status = ?,
                 login_status = ?,
                 trial_started_at = COALESCE(?, trial_started_at),
                 trial_expires_at = COALESCE(?, trial_expires_at)
             WHERE id = ?`,
            s.account_status,
            s.login_status,
            s.trial_started_at ?? null,
            s.trial_expires_at ?? null,
            s.id,
          );
          continue;
        }
        if ((local.updated_at ?? '') > s.updated_at) {
          continue;
        }
      }
      await txn.runAsync(
        `INSERT INTO shops (
          id, shop_code, business_id, owner_user_id, shop_name, owner_name, phone, email, category,
          address, gstin, registered_by_id, registered_by_name, registered_by_role, registration_date,
          account_status, login_status, trial_started_at, trial_expires_at, device_fingerprint,
          created_at, updated_at, sync_status, sync_error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced', NULL)
        ON CONFLICT(id) DO UPDATE SET
          shop_code = excluded.shop_code,
          business_id = excluded.business_id,
          owner_user_id = excluded.owner_user_id,
          shop_name = excluded.shop_name,
          owner_name = excluded.owner_name,
          phone = excluded.phone,
          email = excluded.email,
          category = excluded.category,
          address = excluded.address,
          gstin = excluded.gstin,
          account_status = excluded.account_status,
          login_status = excluded.login_status,
          trial_started_at = excluded.trial_started_at,
          trial_expires_at = excluded.trial_expires_at,
          device_fingerprint = excluded.device_fingerprint,
          updated_at = excluded.updated_at,
          sync_status = 'synced',
          sync_error = NULL`,
        s.id,
        s.shop_code,
        s.business_id ?? null,
        s.owner_user_id ?? null,
        s.shop_name,
        s.owner_name,
        s.phone,
        s.email ?? null,
        s.category ?? 'Retail',
        s.address ?? null,
        s.gstin ?? null,
        s.registered_by_id ?? null,
        s.registered_by_name ?? null,
        s.registered_by_role,
        s.registration_date,
        s.account_status,
        s.login_status,
        s.trial_started_at ?? null,
        s.trial_expires_at ?? null,
        s.device_fingerprint ?? null,
        s.created_at,
        s.updated_at,
      );
    }
  });
}

export async function reconcileRegistrationsIntoSqlite(rows: ShopRegistrationRecord[]): Promise<void> {
  if (rows.length === 0) return;
  await withDbTransaction(async (txn) => {
    for (const r of rows) {
      const matchedJson =
        typeof r.matched_shop_ids_json === 'string'
          ? r.matched_shop_ids_json
          : r.matched_shop_ids_json
            ? JSON.stringify(r.matched_shop_ids_json)
            : null;
      await txn.runAsync(
        `INSERT INTO shop_registrations (
          id, registration_code, shop_id, shop_name, owner_name, phone, email, category, address, gstin,
          registered_by_id, registered_by_name, registered_by_role, duplicate_check_status, duplicate_match_notes,
          matched_shop_ids_json, status, info_request_message, reviewed_by, reviewed_at, rejection_reason,
          created_at, updated_at, sync_status, sync_error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced', NULL)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          info_request_message = excluded.info_request_message,
          reviewed_by = excluded.reviewed_by,
          reviewed_at = excluded.reviewed_at,
          rejection_reason = excluded.rejection_reason,
          duplicate_check_status = excluded.duplicate_check_status,
          duplicate_match_notes = excluded.duplicate_match_notes,
          matched_shop_ids_json = excluded.matched_shop_ids_json,
          updated_at = excluded.updated_at,
          sync_status = 'synced',
          sync_error = NULL`,
        r.id,
        r.registration_code,
        r.shop_id,
        r.shop_name,
        r.owner_name,
        r.phone,
        r.email ?? null,
        r.category ?? 'Retail',
        r.address ?? null,
        r.gstin ?? null,
        r.registered_by_id ?? null,
        r.registered_by_name ?? null,
        r.registered_by_role,
        r.duplicate_check_status,
        r.duplicate_match_notes ?? null,
        matchedJson,
        r.status,
        r.info_request_message ?? null,
        r.reviewed_by ?? null,
        r.reviewed_at ?? null,
        r.rejection_reason ?? null,
        r.created_at,
        r.updated_at,
      );
    }
  });
}

function mapCloudOrder(row: Record<string, unknown>): PaymentOrderRecord {
  const utr = (row.utr_number as string | null) ?? null;
  return {
    id: String(row.id),
    order_id: String(row.order_id),
    shop_id: String(row.shop_id),
    shop_name: String(row.shop_name),
    customer_name: String(row.customer_name),
    phone: String(row.phone),
    plan_id: String(row.plan_id),
    plan_name: String(row.plan_name),
    plan_duration_days: Number(row.plan_duration_days),
    expected_amount: Number(row.expected_amount),
    submitted_amount: Number(row.submitted_amount),
    merchant_upi_id: String(row.merchant_upi_id),
    utr_number: utr,
    normalized_utr: (row.normalized_utr as string | null) ?? normalizeUtr(utr),
    payment_date: (row.payment_date as string | null) ?? null,
    payment_time: (row.payment_time as string | null) ?? null,
    payer_details: (row.payer_details as string | null) ?? null,
    screenshot_uri: (row.screenshot_uri as string | null) ?? null,
    payment_status: String(row.payment_status) as PaymentOrderStatus,
    is_renewal: Boolean(row.is_renewal),
    verified_by: (row.verified_by as string | null) ?? null,
    verified_at: (row.verified_at as string | null) ?? null,
    rejection_reason: (row.rejection_reason as string | null) ?? null,
    info_request_note: (row.info_request_note as string | null) ?? null,
    sync_validation_status: 'synced',
    server_expected_amount: Number(row.expected_amount),
    price_change_note: null,
    sync_status: 'synced',
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export async function reconcilePaymentOrdersIntoSqlite(rows: PaymentOrderRecord[]): Promise<void> {
  if (rows.length === 0) return;
  await withDbTransaction(async (txn) => {
    for (const o of rows) {
      const local = await txn.getFirstAsync<{ sync_status?: string; payment_status?: string }>(
        'SELECT sync_status, payment_status FROM payment_orders WHERE id = ?',
        o.id,
      );
      const isCloudFinalDecision = o.payment_status === 'verified' || o.payment_status === 'rejected';
      // Never overwrite unsynced pending local edits unless cloud holds an authoritative final decision
      if (local && (local.sync_status === 'pending' || local.sync_status === 'failed') && !isCloudFinalDecision) {
        continue;
      }
      const normUtr = o.normalized_utr ?? normalizeUtr(o.utr_number);
      await txn.runAsync(
        `INSERT INTO payment_orders (
          id, order_id, shop_id, shop_name, customer_name, phone, plan_id, plan_name,
          plan_duration_days, expected_amount, submitted_amount, merchant_upi_id,
          utr_number, normalized_utr, payment_date, payment_time, payer_details,
          screenshot_uri, payment_status, is_renewal, verified_by, verified_at,
          rejection_reason, info_request_note,
          sync_validation_status, server_expected_amount, price_change_note, sync_status,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced', ?, NULL, 'synced', ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          plan_name = excluded.plan_name,
          plan_duration_days = excluded.plan_duration_days,
          expected_amount = excluded.expected_amount,
          submitted_amount = excluded.submitted_amount,
          merchant_upi_id = excluded.merchant_upi_id,
          utr_number = excluded.utr_number,
          normalized_utr = excluded.normalized_utr,
          payment_date = excluded.payment_date,
          payment_time = excluded.payment_time,
          payer_details = excluded.payer_details,
          screenshot_uri = excluded.screenshot_uri,
          payment_status = excluded.payment_status,
          verified_by = excluded.verified_by,
          verified_at = excluded.verified_at,
          rejection_reason = excluded.rejection_reason,
          info_request_note = excluded.info_request_note,
          sync_validation_status = 'synced',
          server_expected_amount = excluded.expected_amount,
          price_change_note = NULL,
          sync_status = 'synced',
          updated_at = excluded.updated_at`,
        o.id,
        o.order_id,
        o.shop_id,
        o.shop_name,
        o.customer_name,
        o.phone,
        o.plan_id,
        o.plan_name,
        o.plan_duration_days,
        o.expected_amount,
        o.submitted_amount,
        o.merchant_upi_id,
        o.utr_number ?? null,
        normUtr,
        o.payment_date ?? null,
        o.payment_time ?? null,
        o.payer_details ?? null,
        o.screenshot_uri ?? null,
        o.payment_status,
        o.is_renewal ? 1 : 0,
        o.verified_by ?? null,
        o.verified_at ?? null,
        o.rejection_reason ?? null,
        o.info_request_note ?? null,
        o.expected_amount,
        o.created_at,
        o.updated_at,
      );
    }
  });
}

export async function reconcileLicensesIntoSqlite(rows: LicenseRecord[]): Promise<void> {
  if (rows.length === 0) return;
  await withDbTransaction(async (txn) => {
    for (const l of rows) {
      await txn.runAsync(
        `INSERT INTO licenses (
          id, license_code, shop_id, plan_id, plan_name, duration_days, amount_paid,
          start_date, expiry_date, status, payment_order_id, payment_reference,
          activated_by, activated_at, suspended_reason, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          plan_name = excluded.plan_name,
          duration_days = excluded.duration_days,
          amount_paid = excluded.amount_paid,
          start_date = excluded.start_date,
          expiry_date = excluded.expiry_date,
          status = excluded.status,
          payment_order_id = excluded.payment_order_id,
          payment_reference = excluded.payment_reference,
          activated_by = excluded.activated_by,
          activated_at = excluded.activated_at,
          suspended_reason = excluded.suspended_reason,
          updated_at = excluded.updated_at`,
        l.id,
        l.license_code,
        l.shop_id,
        l.plan_id ?? null,
        l.plan_name,
        Number(l.duration_days),
        Number(l.amount_paid ?? 0),
        l.start_date,
        l.expiry_date,
        l.status,
        l.payment_order_id ?? null,
        l.payment_reference ?? null,
        l.activated_by ?? null,
        l.activated_at ?? null,
        l.suspended_reason ?? null,
        l.created_at,
        l.updated_at,
      );
    }
  });
}

export async function reconcileSupportTicketsIntoSqlite(rows: SupportTicketRecord[]): Promise<void> {
  if (rows.length === 0) return;
  await withDbTransaction(async (txn) => {
    for (const t of rows) {
      await txn.runAsync(
        `INSERT INTO support_tickets (
          id, ticket_code, shop_id, shop_name, customer_name, phone, category, message,
          status, admin_reply, replied_by, replied_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          admin_reply = excluded.admin_reply,
          replied_by = excluded.replied_by,
          replied_at = excluded.replied_at,
          updated_at = excluded.updated_at`,
        t.id,
        t.ticket_code,
        t.shop_id,
        t.shop_name,
        t.customer_name,
        t.phone,
        t.category,
        t.message,
        t.status,
        t.admin_reply ?? null,
        t.replied_by ?? null,
        t.replied_at ?? null,
        t.created_at,
        t.updated_at,
      );
    }
  });
}

export async function reconcileAppReleasesIntoSqlite(rows: AppReleaseRecord[]): Promise<void> {
  if (rows.length === 0) return;
  await withDbTransaction(async (txn) => {
    for (const r of rows) {
      await txn.runAsync(
        `INSERT INTO app_releases (
          id, version, min_supported_version, runtime_version, release_channel, ota_channel,
          update_type, apk_url, apk_size_label, apk_sha256, requires_native_apk, release_notes,
          status, is_current_active, published_by, published_at, disabled_at, rolled_back_from_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          version = excluded.version,
          min_supported_version = excluded.min_supported_version,
          runtime_version = excluded.runtime_version,
          release_channel = excluded.release_channel,
          ota_channel = excluded.ota_channel,
          update_type = excluded.update_type,
          apk_url = excluded.apk_url,
          apk_size_label = excluded.apk_size_label,
          apk_sha256 = excluded.apk_sha256,
          requires_native_apk = excluded.requires_native_apk,
          release_notes = excluded.release_notes,
          status = excluded.status,
          is_current_active = excluded.is_current_active,
          disabled_at = excluded.disabled_at,
          rolled_back_from_id = excluded.rolled_back_from_id,
          updated_at = excluded.updated_at`,
        r.id,
        r.version,
        r.min_supported_version,
        r.runtime_version,
        r.release_channel,
        r.ota_channel ?? null,
        r.update_type,
        r.apk_url ?? null,
        r.apk_size_label ?? null,
        r.apk_sha256 ?? null,
        r.requires_native_apk ? 1 : 0,
        r.release_notes,
        r.status,
        r.is_current_active ? 1 : 0,
        r.published_by,
        r.published_at,
        r.disabled_at ?? null,
        r.rolled_back_from_id ?? null,
        r.created_at,
        r.updated_at,
      );
    }
  });
}

// ============================================================================
// CLOUD QUERIES (DASHBOARD, SHOPS, REGISTRATIONS, PAYMENTS, LICENSES, TICKETS, LOGS)
// ============================================================================

export async function fetchCloudDashboardData(params: {
  fromIso: string;
  toIso: string;
  monthFromIso: string;
  monthToIso: string;
}) {
  const { supabase } = await requireCloudAdminActor(true);

  const relPromise = supabase
    .from('app_releases')
    .select('*')
    .eq('status', 'published')
    .eq('is_current_active', true)
    .order('published_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  const { data: rpcMetrics, error: rpcErr } = await supabase.rpc(
    'get_super_admin_dashboard_metrics',
    {
      p_from: params.fromIso,
      p_to: params.toIso,
      p_month_from: params.monthFromIso,
      p_month_to: params.monthToIso,
    },
  );

  if (!rpcErr && rpcMetrics) {
    const relRes = await relPromise;
    if (relRes.data) {
      await reconcileAppReleasesIntoSqlite([
        {
          ...(relRes.data as AppReleaseRecord),
          requires_native_apk: Boolean((relRes.data as { requires_native_apk?: boolean }).requires_native_apk),
          is_current_active: Boolean((relRes.data as { is_current_active?: boolean }).is_current_active),
        },
      ]);
    }
    const m = rpcMetrics as Record<string, unknown>;
    return {
      metrics: {
        totalShops: Number(m.totalShops ?? 0),
        activeShops: Number(m.activeShops ?? 0),
        trialShops: Number(m.trialShops ?? 0),
        expiredShops: Number(m.expiredShops ?? 0),
        suspendedShops: Number(m.suspendedShops ?? 0),
        pendingRegistrations: Number(m.pendingRegistrations ?? 0),
        pendingPayments: Number(m.pendingPayments ?? 0),
        approvedPayments: Number(m.approvedPayments ?? 0),
        rejectedPayments: Number(m.rejectedPayments ?? 0),
        activeLicenses: Number(m.activeLicenses ?? 0),
        expiringSoonLicenses: Number(m.expiringSoonLicenses ?? 0),
        totalRevenue: Number(m.totalRevenue ?? 0),
        periodRevenue: Number(m.periodRevenue ?? 0),
        monthlyRevenue: Number(m.monthlyRevenue ?? 0),
        newRegistrations: Number(m.newRegistrations ?? 0),
        openSupportTickets: Number(m.openSupportTickets ?? 0),
      },
      activeRelease: relRes.data
        ? {
            ...(relRes.data as AppReleaseRecord),
            requires_native_apk: Boolean((relRes.data as { requires_native_apk?: boolean }).requires_native_apk),
            is_current_active: Boolean((relRes.data as { is_current_active?: boolean }).is_current_active),
          }
        : null,
    };
  }

  if (rpcErr && !isMissingRpcError(rpcErr)) {
    throw new Error(rpcErr.message || 'Unable to fetch dashboard metrics.');
  }

  // Fallback paginated full scan (never truncates silently at 1,000 rows)
  const [shops, regs, orders, licenses, tickets, relRes] = await Promise.all([
    fetchAllPaginatedRows<ShopRecord>((from, to) =>
      supabase.from('shops').select('*').order('created_at', { ascending: false }).range(from, to),
    ),
    fetchAllPaginatedRows<{ id: string; status: ShopRegistrationStatus; created_at: string }>((from, to) =>
      supabase.from('shop_registrations').select('id, status, created_at').range(from, to),
    ),
    fetchAllPaginatedRows<{
      id: string;
      shop_id: string;
      payment_status: PaymentOrderStatus;
      expected_amount: number;
      verified_at: string | null;
      created_at: string;
    }>((from, to) =>
      supabase
        .from('payment_orders')
        .select('id, shop_id, payment_status, expected_amount, verified_at, created_at')
        .range(from, to),
    ),
    fetchAllPaginatedRows<LicenseRecord>((from, to) =>
      supabase.from('licenses').select('*').order('expiry_date', { ascending: false }).range(from, to),
    ),
    fetchAllPaginatedRows<{ id: string; status: SupportTicketStatus }>((from, to) =>
      supabase.from('support_tickets').select('id, status').range(from, to),
    ),
    relPromise,
  ]);

  await Promise.all([
    reconcileShopsIntoSqlite(shops),
    reconcileLicensesIntoSqlite(licenses),
    relRes.data
      ? reconcileAppReleasesIntoSqlite([
          {
            ...(relRes.data as AppReleaseRecord),
            requires_native_apk: Boolean((relRes.data as { requires_native_apk?: boolean }).requires_native_apk),
            is_current_active: Boolean((relRes.data as { is_current_active?: boolean }).is_current_active),
          },
        ])
      : Promise.resolve(),
  ]);

  const now = nowIso();
  const licByShop = new Map<string, LicenseRecord>();
  for (const lic of licenses) {
    if (!licByShop.has(lic.shop_id)) licByShop.set(lic.shop_id, lic);
  }

  let activeShops = 0;
  let trialShops = 0;
  let expiredShops = 0;
  let suspendedShops = 0;
  let activeLicenses = 0;
  let expiringSoonLicenses = 0;

  for (const shop of shops) {
    const latestLicense = licByShop.get(shop.id) ?? null;
    const effective =
      shop.account_status === 'suspended'
        ? 'suspended'
        : latestLicense
          ? computeEffectiveLicenseStatus(latestLicense, now)
          : shop.trial_expires_at && computeRemainingDays(shop.trial_expires_at, now) > 0
            ? 'trial'
            : shop.trial_expires_at
              ? 'expired'
              : 'pending_payment';

    if (shop.account_status === 'suspended' || effective === 'suspended') {
      suspendedShops += 1;
    } else if (effective === 'trial') {
      trialShops += 1;
      activeShops += 1;
    } else if (effective === 'expired') {
      expiredShops += 1;
    } else if (effective === 'active' || effective === 'expiring_soon') {
      activeShops += 1;
      activeLicenses += 1;
      if (effective === 'expiring_soon') expiringSoonLicenses += 1;
    }
  }

  let totalRevenue = 0;
  let periodRevenue = 0;
  let monthlyRevenue = 0;
  let pendingPayments = 0;
  let approvedPayments = 0;
  let rejectedPayments = 0;

  for (const o of orders) {
    if (['pending', 'under_review', 'info_requested'].includes(o.payment_status)) pendingPayments += 1;
    else if (o.payment_status === 'rejected') rejectedPayments += 1;
    else if (o.payment_status === 'verified') {
      approvedPayments += 1;
      const amt = Number(o.expected_amount ?? 0);
      totalRevenue += amt;
      const revTs = o.verified_at || o.created_at;
      if (revTs >= params.fromIso && revTs <= params.toIso) periodRevenue += amt;
      if (revTs >= params.monthFromIso && revTs <= params.monthToIso) monthlyRevenue += amt;
    }
  }

  const newRegistrations = regs.filter((r) => r.created_at >= params.fromIso && r.created_at <= params.toIso).length;
  const pendingRegistrations = regs.filter((r) => r.status === 'pending' || r.status === 'info_requested').length;
  const openSupportTickets = tickets.filter((t) => t.status !== 'resolved').length;

  const activeRelease = relRes.data
    ? {
        ...(relRes.data as AppReleaseRecord),
        requires_native_apk: Boolean((relRes.data as { requires_native_apk?: boolean }).requires_native_apk),
        is_current_active: Boolean((relRes.data as { is_current_active?: boolean }).is_current_active),
      }
    : null;

  return {
    metrics: {
      totalShops: shops.length,
      activeShops,
      trialShops,
      expiredShops,
      suspendedShops,
      pendingRegistrations,
      pendingPayments,
      approvedPayments,
      rejectedPayments,
      activeLicenses,
      expiringSoonLicenses,
      totalRevenue,
      periodRevenue,
      monthlyRevenue,
      newRegistrations,
      openSupportTickets,
    },
    activeRelease,
  };
}

export async function fetchCloudShopsPage(params: {
  page: number;
  pageSize: number;
  search?: string;
  statusFilter?: string;
}) {
  const { supabase } = await requireCloudAdminActor(true);
  const page = Math.max(0, params.page);
  const pageSize = Math.min(100, Math.max(1, params.pageSize));
  const q = sanitizeSearchTerm(params.search);
  const statusFilter = params.statusFilter ?? 'all';

  let query = supabase
    .from('shops')
    .select('*', { count: 'exact' })
    .order('created_at', { ascending: false });

  if (q) {
    query = query.or(
      `shop_name.ilike.%${q}%,shop_code.ilike.%${q}%,owner_name.ilike.%${q}%,phone.ilike.%${q}%,gstin.ilike.%${q}%`,
    );
  }
  if (statusFilter === 'suspended') {
    query = query.eq('account_status', 'suspended');
  }

  // True range pagination when viewing 'all' or 'suspended'; full paginated scan for computed license state
  const useDirectRange = statusFilter === 'all' || statusFilter === 'suspended';
  let shops: ShopRecord[] = [];
  let count: number | null = null;

  if (useDirectRange) {
    const { data: shopsData, count: exactCount, error } = await query.range(
      page * pageSize,
      page * pageSize + pageSize - 1,
    );
    if (error) throw new Error(error.message);
    shops = (shopsData ?? []) as ShopRecord[];
    count = exactCount ?? null;
  } else {
    shops = await fetchAllPaginatedRows<ShopRecord>((from, to) => {
      let pageQuery = supabase
        .from('shops')
        .select('*')
        .order('created_at', { ascending: false })
        .range(from, to);
      if (q) {
        pageQuery = pageQuery.or(
          `shop_name.ilike.%${q}%,shop_code.ilike.%${q}%,owner_name.ilike.%${q}%,phone.ilike.%${q}%,gstin.ilike.%${q}%`,
        );
      }
      return pageQuery;
    });
  }
  const shopIds = shops.map((s) => s.id);
  let licenses: LicenseRecord[] = [];
  let orders: PaymentOrderRecord[] = [];
  let regs: ShopRegistrationRecord[] = [];

  if (shopIds.length > 0) {
    const [licRes, ordRes, regRes] = await Promise.all([
      supabase.from('licenses').select('*').in('shop_id', shopIds).order('expiry_date', { ascending: false }),
      supabase.from('payment_orders').select('*').in('shop_id', shopIds).order('created_at', { ascending: false }),
      supabase.from('shop_registrations').select('*').in('shop_id', shopIds).order('created_at', { ascending: false }),
    ]);
    if (licRes.error) throw new Error(licRes.error.message);
    if (ordRes.error) throw new Error(ordRes.error.message);
    if (regRes.error) throw new Error(regRes.error.message);

    licenses = (licRes.data ?? []) as LicenseRecord[];
    orders = ((ordRes.data ?? []) as Record<string, unknown>[]).map(mapCloudOrder);
    regs = (regRes.data ?? []) as ShopRegistrationRecord[];
  }

  await Promise.all([
    reconcileShopsIntoSqlite(shops),
    reconcileLicensesIntoSqlite(licenses),
    reconcilePaymentOrdersIntoSqlite(orders),
    reconcileRegistrationsIntoSqlite(regs),
  ]);

  const now = nowIso();
  const licByShop = new Map<string, LicenseRecord>();
  for (const lic of licenses) {
    if (!licByShop.has(lic.shop_id)) licByShop.set(lic.shop_id, lic);
  }
  const orderByShop = new Map<string, PaymentOrderRecord>();
  for (const ord of orders) {
    if (!orderByShop.has(ord.shop_id)) orderByShop.set(ord.shop_id, ord);
  }
  const regByShop = new Map<string, ShopRegistrationRecord>();
  for (const reg of regs) {
    if (!regByShop.has(reg.shop_id)) regByShop.set(reg.shop_id, reg);
  }

  const summaries = shops.map((shop) => {
    const latestLicense = licByShop.get(shop.id) ?? null;
    const effectiveLicenseStatus: LicenseStatus =
      shop.account_status === 'suspended'
        ? 'suspended'
        : latestLicense
          ? computeEffectiveLicenseStatus(latestLicense, now)
          : shop.trial_expires_at && computeRemainingDays(shop.trial_expires_at, now) > 0
            ? 'trial'
            : shop.trial_expires_at
              ? 'expired'
              : 'pending_payment';
    const remainingDays = latestLicense
      ? computeRemainingDays(latestLicense.expiry_date, now)
      : shop.trial_expires_at
        ? computeRemainingDays(shop.trial_expires_at, now)
        : 0;

    return {
      shop,
      latestLicense,
      effectiveLicenseStatus,
      remainingDays,
      latestPaymentStatus: orderByShop.get(shop.id)?.payment_status ?? null,
      registrationStatus: regByShop.get(shop.id)?.status ?? null,
    };
  });

  if (!useDirectRange) {
    const filtered = summaries.filter((item) => item.effectiveLicenseStatus === statusFilter);
    const total = filtered.length;
    const sliced = filtered.slice(page * pageSize, page * pageSize + pageSize);
    return {
      items: sliced,
      totalCount: total,
      page,
      pageSize,
      hasMore: (page + 1) * pageSize < total,
      source: 'supabase' as const,
    };
  }

  const totalCount = count ?? summaries.length;
  return {
    items: summaries,
    totalCount,
    page,
    pageSize,
    hasMore: (page + 1) * pageSize < totalCount,
    source: 'supabase' as const,
  };
}

export async function fetchCloudShopFullDetail(shopId: string) {
  const { supabase } = await requireCloudAdminActor(true);

  const [shopRes, licRes, ordRes, renRes, regRes] = await Promise.all([
    supabase.from('shops').select('*').eq('id', shopId).maybeSingle(),
    supabase.from('licenses').select('*').eq('shop_id', shopId).order('created_at', { ascending: false }),
    supabase.from('payment_orders').select('*').eq('shop_id', shopId).order('created_at', { ascending: false }),
    supabase.from('license_renewals').select('*').eq('shop_id', shopId).order('created_at', { ascending: false }),
    supabase.from('shop_registrations').select('*').eq('shop_id', shopId).order('created_at', { ascending: false }),
  ]);

  if (shopRes.error) throw new Error(shopRes.error.message);
  if (!shopRes.data) return null;

  const shop = shopRes.data as ShopRecord;
  const licenses = (licRes.data ?? []) as LicenseRecord[];
  const orders = ((ordRes.data ?? []) as Record<string, unknown>[]).map(mapCloudOrder);
  const renewals = (renRes.data ?? []) as LicenseRenewalRecord[];
  const registrations = (regRes.data ?? []) as ShopRegistrationRecord[];

  await Promise.all([
    reconcileShopsIntoSqlite([shop]),
    reconcileLicensesIntoSqlite(licenses),
    reconcilePaymentOrdersIntoSqlite(orders),
    reconcileRegistrationsIntoSqlite(registrations),
  ]);

  return { shop, licenses, orders, renewals, registrations };
}

export async function fetchCloudRegistrationsPage(params: {
  page: number;
  pageSize: number;
  statusFilter?: ShopRegistrationStatus | 'all';
  search?: string;
  salesmanOnly?: boolean;
}): Promise<PagedAdminResult<ShopRegistrationRecord>> {
  const { supabase, admin } = await requireCloudAdminActor(false);
  const page = Math.max(0, params.page);
  const pageSize = Math.min(100, Math.max(1, params.pageSize));
  const q = sanitizeSearchTerm(params.search);

  let query = supabase
    .from('shop_registrations')
    .select('*', { count: 'exact' })
    .order('created_at', { ascending: false });

  if (admin.role === 'salesman' || params.salesmanOnly) {
    query = query.eq('registered_by_role', 'salesman').eq('registered_by_id', admin.userId);
  }
  if (params.statusFilter && params.statusFilter !== 'all') {
    query = query.eq('status', params.statusFilter);
  }
  if (q) {
    query = query.or(
      `shop_name.ilike.%${q}%,registration_code.ilike.%${q}%,owner_name.ilike.%${q}%,phone.ilike.%${q}%,gstin.ilike.%${q}%`,
    );
  }

  const { data, count, error } = await query.range(page * pageSize, page * pageSize + pageSize - 1);
  if (error) throw new Error(error.message);

  const items = ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    ...(r as unknown as ShopRegistrationRecord),
    matched_shop_ids_json:
      typeof r.matched_shop_ids_json === 'string'
        ? r.matched_shop_ids_json
        : r.matched_shop_ids_json
          ? JSON.stringify(r.matched_shop_ids_json)
          : null,
  }));

  await reconcileRegistrationsIntoSqlite(items);
  const totalCount = count ?? items.length;
  return {
    items,
    totalCount,
    page,
    pageSize,
    hasMore: (page + 1) * pageSize < totalCount,
    source: 'supabase',
  };
}

export async function fetchCloudPaymentOrdersPage(params: {
  page: number;
  pageSize: number;
  statusFilter?: PaymentOrderStatus | 'all';
  search?: string;
}): Promise<PagedAdminResult<PaymentOrderRecord>> {
  const { supabase } = await requireCloudAdminActor(true);
  const page = Math.max(0, params.page);
  const pageSize = Math.min(100, Math.max(1, params.pageSize));
  const q = sanitizeSearchTerm(params.search);

  let query = supabase
    .from('payment_orders')
    .select('*', { count: 'exact' })
    .order('created_at', { ascending: false });

  if (params.statusFilter && params.statusFilter !== 'all') {
    query = query.eq('payment_status', params.statusFilter);
  }
  if (q) {
    query = query.or(
      `order_id.ilike.%${q}%,utr_number.ilike.%${q}%,shop_name.ilike.%${q}%,customer_name.ilike.%${q}%,phone.ilike.%${q}%`,
    );
  }

  const { data, count, error } = await query.range(page * pageSize, page * pageSize + pageSize - 1);
  if (error) throw new Error(error.message);

  const items = ((data ?? []) as Record<string, unknown>[]).map(mapCloudOrder);
  await reconcilePaymentOrdersIntoSqlite(items);
  const totalCount = count ?? items.length;

  return {
    items,
    totalCount,
    page,
    pageSize,
    hasMore: (page + 1) * pageSize < totalCount,
    source: 'supabase',
  };
}

export async function fetchCloudDuplicateUtrOrders(
  utrNumber: string | null | undefined,
  excludeOrderId?: string,
): Promise<PaymentOrderRecord[]> {
  const norm = normalizeUtr(utrNumber);
  if (!norm) return [];
  const { supabase } = await requireCloudAdminActor(true);

  let query = supabase
    .from('payment_orders')
    .select('*')
    .eq('normalized_utr', norm)
    .order('created_at', { ascending: false });
  if (excludeOrderId) {
    query = query.neq('id', excludeOrderId);
  }
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return ((data ?? []) as Record<string, unknown>[]).map(mapCloudOrder);
}

export async function fetchCloudLicensesPage(params: {
  page: number;
  pageSize: number;
  search?: string;
}): Promise<
  PagedAdminResult<
    LicenseRecord & { shop_name: string; shop_code: string; effective_status: LicenseStatus; remaining_days: number }
  >
> {
  const { supabase } = await requireCloudAdminActor(true);
  const page = Math.max(0, params.page);
  const pageSize = Math.min(100, Math.max(1, params.pageSize));
  const q = sanitizeSearchTerm(params.search);

  let query = supabase
    .from('licenses')
    .select('*', { count: 'exact' })
    .order('created_at', { ascending: false });

  if (q) {
    query = query.or(`license_code.ilike.%${q}%,plan_name.ilike.%${q}%,payment_reference.ilike.%${q}%`);
  }

  const { data, count, error } = await query.range(page * pageSize, page * pageSize + pageSize - 1);
  if (error) throw new Error(error.message);

  const licenses = (data ?? []) as LicenseRecord[];
  await reconcileLicensesIntoSqlite(licenses);

  const shopIds = Array.from(new Set(licenses.map((l) => l.shop_id)));
  const shopMap = new Map<string, { shop_name: string; shop_code: string }>();
  if (shopIds.length > 0) {
    const { data: shopRows } = await supabase
      .from('shops')
      .select('id, shop_name, shop_code')
      .in('id', shopIds);
    for (const s of (shopRows ?? []) as { id: string; shop_name: string; shop_code: string }[]) {
      shopMap.set(s.id, { shop_name: s.shop_name, shop_code: s.shop_code });
    }
  }

  const now = nowIso();
  const items = licenses.map((l) => {
    const info = shopMap.get(l.shop_id);
    return {
      ...l,
      amount_paid: Number(l.amount_paid ?? 0),
      shop_name: info?.shop_name || 'Shop',
      shop_code: info?.shop_code || l.shop_id,
      effective_status: computeEffectiveLicenseStatus(l, now),
      remaining_days: computeRemainingDays(l.expiry_date, now),
    };
  });

  const totalCount = count ?? items.length;
  return {
    items,
    totalCount,
    page,
    pageSize,
    hasMore: (page + 1) * pageSize < totalCount,
    source: 'supabase',
  };
}

export async function fetchCloudRenewalDashboardSummary() {
  const { supabase } = await requireCloudAdminActor(true);
  const [ordRes, licRes, renRes] = await Promise.all([
    supabase.from('payment_orders').select('payment_status, is_renewal').limit(1000),
    supabase.from('licenses').select('*').limit(1000),
    supabase.from('license_renewals').select('*').order('created_at', { ascending: false }).limit(100),
  ]);

  if (ordRes.error) throw new Error(ordRes.error.message);
  if (licRes.error) throw new Error(licRes.error.message);
  if (renRes.error) throw new Error(renRes.error.message);

  const orders = (ordRes.data ?? []) as { payment_status: PaymentOrderStatus; is_renewal: boolean }[];
  const licenses = (licRes.data ?? []) as LicenseRecord[];
  const renewals = (renRes.data ?? []) as LicenseRenewalRecord[];

  const shopIds = Array.from(new Set(renewals.map((r) => r.shop_id)));
  const shopNameMap = new Map<string, string>();
  if (shopIds.length > 0) {
    const { data: shopRows } = await supabase.from('shops').select('id, shop_name').in('id', shopIds);
    for (const s of (shopRows ?? []) as { id: string; shop_name: string }[]) {
      shopNameMap.set(s.id, s.shop_name);
    }
  }

  const now = nowIso();
  const nowMs = Date.parse(now);
  let expiringIn7Days = 0;
  let expiringIn15Days = 0;
  let expiringIn30Days = 0;
  let recentlyExpired = 0;

  for (const lic of licenses) {
    if (lic.status === 'suspended' || lic.status === 'rejected') continue;
    const rem = computeRemainingDays(lic.expiry_date, now);
    const expMs = Date.parse(lic.expiry_date);
    if (rem > 0 && rem <= 7) expiringIn7Days += 1;
    if (rem > 0 && rem <= 15) expiringIn15Days += 1;
    if (rem > 0 && rem <= 30) expiringIn30Days += 1;
    if (rem === 0 && Number.isFinite(expMs) && nowMs - expMs <= 30 * 24 * 60 * 60 * 1000) {
      recentlyExpired += 1;
    }
  }

  return {
    renewalsPending: orders.filter((o) => Boolean(o.is_renewal) && ['pending', 'under_review', 'info_requested'].includes(o.payment_status)).length,
    renewalsApproved: orders.filter((o) => Boolean(o.is_renewal) && o.payment_status === 'verified').length,
    renewalsRejected: orders.filter((o) => Boolean(o.is_renewal) && o.payment_status === 'rejected').length,
    expiringIn7Days,
    expiringIn15Days,
    expiringIn30Days,
    recentlyExpired,
    renewals: renewals.map((r) => ({ ...r, amount_paid: Number(r.amount_paid ?? 0), shop_name: shopNameMap.get(r.shop_id) || 'Shop' })),
  };
}

export async function fetchCloudSupportTicketsPage(params: {
  page: number;
  pageSize: number;
  statusFilter?: SupportTicketStatus | 'all';
  search?: string;
}): Promise<PagedAdminResult<SupportTicketRecord>> {
  const { supabase } = await requireCloudAdminActor(true);
  const page = Math.max(0, params.page);
  const pageSize = Math.min(100, Math.max(1, params.pageSize));
  const q = sanitizeSearchTerm(params.search);

  let query = supabase
    .from('support_tickets')
    .select('*', { count: 'exact' })
    .order('created_at', { ascending: false });

  if (params.statusFilter && params.statusFilter !== 'all') {
    query = query.eq('status', params.statusFilter);
  }
  if (q) {
    query = query.or(`ticket_code.ilike.%${q}%,shop_name.ilike.%${q}%,customer_name.ilike.%${q}%,phone.ilike.%${q}%`);
  }

  const { data, count, error } = await query.range(page * pageSize, page * pageSize + pageSize - 1);
  if (error) throw new Error(error.message);

  const items = (data ?? []) as SupportTicketRecord[];
  await reconcileSupportTicketsIntoSqlite(items);
  const totalCount = count ?? items.length;
  return {
    items,
    totalCount,
    page,
    pageSize,
    hasMore: (page + 1) * pageSize < totalCount,
    source: 'supabase',
  };
}

export async function fetchCloudAuditLogsPage(params: {
  page: number;
  pageSize: number;
  search?: string;
}): Promise<PagedAdminResult<AdminActivityLogRecord>> {
  const { supabase } = await requireCloudAdminActor(true);
  const page = Math.max(0, params.page);
  const pageSize = Math.min(150, Math.max(1, params.pageSize));
  const q = sanitizeSearchTerm(params.search);

  let query = supabase
    .from('admin_activity_logs')
    .select('*', { count: 'exact' })
    .order('created_at', { ascending: false });

  if (q) {
    query = query.or(`action.ilike.%${q}%,target_id.ilike.%${q}%,admin_label.ilike.%${q}%`);
  }

  const { data, count, error } = await query.range(page * pageSize, page * pageSize + pageSize - 1);
  if (error) throw new Error(error.message);

  const items = (data ?? []) as AdminActivityLogRecord[];
  const db = await getDatabase();
  await withDbTransaction(async (txn) => {
    for (const log of items) {
      await txn.runAsync(
        `INSERT OR IGNORE INTO admin_activity_logs
          (id, action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        log.id,
        log.action,
        log.admin_id,
        log.admin_label,
        log.target_type,
        log.target_id,
        log.previous_value ?? null,
        log.new_value ?? null,
        log.reason ?? null,
        log.created_at,
      );
    }
  });
  void db;

  const totalCount = count ?? items.length;
  return {
    items,
    totalCount,
    page,
    pageSize,
    hasMore: (page + 1) * pageSize < totalCount,
    source: 'supabase',
  };
}

export async function fetchCloudSalesmen(): Promise<SalesmanRecord[]> {
  const { supabase } = await requireCloudAdminActor(true);
  const { data, error } = await supabase.from('salesmen').select('*').order('created_at', { ascending: false });
  if (error) throw new Error(error.message);
  return ((data ?? []) as SalesmanRecord[]).map((r) => ({ ...r, is_active: Boolean(r.is_active) }));
}

export async function fetchCloudAppReleases(): Promise<AppReleaseRecord[]> {
  const { supabase } = await requireCloudAdminActor(true);
  const { data, error } = await supabase
    .from('app_releases')
    .select('*')
    .order('published_at', { ascending: false })
    .limit(100);
  if (error) throw new Error(error.message);

  const items = ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    ...(r as unknown as AppReleaseRecord),
    requires_native_apk: Boolean(r.requires_native_apk),
    is_current_active: Boolean(r.is_current_active),
  }));
  await reconcileAppReleasesIntoSqlite(items);
  return items;
}

export async function fetchCloudPricingPlans(): Promise<PricingPlanRecord[]> {
  const { supabase } = await requireCloudAdminActor(true);
  const { data, error } = await supabase
    .from('pricing_plans')
    .select('*')
    .order('sort_order', { ascending: true });
  if (error) throw new Error(error.message);

  const plans = ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    ...(r as unknown as PricingPlanRecord),
    price_inr: Number(r.price_inr),
    duration_days: Number(r.duration_days),
    is_active: Boolean(r.is_active),
  }));
  await reconcilePricingPlansIntoSqlite(plans);
  return plans;
}

// ============================================================================
// CLOUD MUTATIONS (RPC PAYMENT APPROVAL, REGISTRATION + TRIAL, SUPPORT, UPDATES)
// ============================================================================

async function runApproveCloudPaymentOrderInternal(
  paymentOrderId: string,
): Promise<{ license: LicenseRecord; renewal: LicenseRenewalRecord }> {
  const { supabase, admin } = await requireCloudAdminActor(true);

  // Fetch authoritative order state from Supabase first
  const { data: ordData, error: ordErr } = await supabase
    .from('payment_orders')
    .select('*')
    .eq('id', paymentOrderId)
    .maybeSingle();

  if (ordErr) throw new Error(ordErr.message);
  if (!ordData) throw new Error('Payment order not found on cloud.');

  const order = mapCloudOrder(ordData as Record<string, unknown>);
  if (!order.order_id.trim()) {
    throw new Error('Payment order is missing a valid Order ID.');
  }
  if (order.payment_status === 'verified') {
    await reconcilePaymentOrdersIntoSqlite([order]);
    throw new Error('Payment order has already been verified and activated.');
  }
  if (order.payment_status === 'rejected') {
    await reconcilePaymentOrdersIntoSqlite([order]);
    throw new Error('Rejected payment order cannot be activated without a new verified submission.');
  }
  if (!isValidUtrFormat(order.utr_number)) {
    throw new Error('A valid 8-30 character UTR / transaction reference is required before verification.');
  }
  const normUtr = normalizeUtr(order.utr_number);
  if (!normUtr) {
    throw new Error('Valid UTR number is required.');
  }
  if (Math.round(order.submitted_amount * 100) !== Math.round(order.expected_amount * 100)) {
    throw new Error(
      `Amount mismatch: submitted ₹${order.submitted_amount} does not match expected plan amount ₹${order.expected_amount}.`,
    );
  }

  // Server-side duplicate UTR pre-check with audit log if contested
  const { data: dupRows, error: dupErr } = await supabase
    .from('payment_orders')
    .select('id, order_id')
    .eq('normalized_utr', normUtr)
    .eq('payment_status', 'verified')
    .neq('id', order.id)
    .limit(1);
  if (dupErr) throw new Error(dupErr.message);

  if (Array.isArray(dupRows) && dupRows.length > 0) {
    const existingOrderCode = String((dupRows[0] as { order_id?: string }).order_id ?? 'UNKNOWN');
    const dupLogRes = await supabase.from('payment_verifications').insert({
      payment_order_id: order.id,
      order_id: order.order_id,
      shop_id: order.shop_id,
      utr_number: order.utr_number,
      submitted_amount: order.submitted_amount,
      expected_amount: order.expected_amount,
      outcome: 'duplicate_blocked',
      notes: `Blocked duplicate UTR already verified on ${existingOrderCode}`,
      admin_id: admin.userId,
    });
    assertWriteOk(dupLogRes, 'Failed to record duplicate UTR verification log');
    throw new Error(
      `Duplicate UTR blocked: UTR ${order.utr_number} was already verified for Order ${existingOrderCode}.`,
    );
  }

  // Execute atomic PostgreSQL verification & license activation RPC
  const { data: rpcData, error: rpcErr } = await supabase.rpc(
    'approve_payment_order_and_activate_license',
    {
      p_payment_order_id: order.id,
      p_admin_id: admin.userId,
    },
  );

  if (rpcErr) {
    throw new Error(rpcErr.message || 'Cloud payment verification failed.');
  }

  const result = (rpcData ?? {}) as {
    license_id?: string;
    license_code?: string;
    start_date?: string;
    expiry_date?: string;
    renewal_mode?: LicenseRenewalRecord['renewal_mode'];
  };

  // Reconcile cloud decisions back into SQLite immediately
  const [{ data: updatedOrderRow }, { data: licRow }, { data: renRow }] = await Promise.all([
    supabase.from('payment_orders').select('*').eq('id', order.id).maybeSingle(),
    result.license_id
      ? supabase.from('licenses').select('*').eq('id', result.license_id).maybeSingle()
      : supabase.from('licenses').select('*').eq('payment_order_id', order.id).maybeSingle(),
    supabase
      .from('license_renewals')
      .select('*')
      .eq('payment_order_id', order.id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);

  const ts = nowIso();
  const reconciledOrder: PaymentOrderRecord = updatedOrderRow
    ? mapCloudOrder(updatedOrderRow as Record<string, unknown>)
    : {
        ...order,
        payment_status: 'verified',
        verified_by: admin.userId,
        verified_at: ts,
        sync_status: 'synced',
        sync_validation_status: 'synced',
        updated_at: ts,
      };

  const license: LicenseRecord = licRow
    ? {
        ...(licRow as LicenseRecord),
        amount_paid: Number((licRow as { amount_paid?: number }).amount_paid ?? order.expected_amount),
      }
    : {
        id: result.license_id ?? generateId(),
        license_code: result.license_code ?? `LIC-${new Date(ts).getUTCFullYear()}-ACTIVE`,
        shop_id: order.shop_id,
        plan_id: order.plan_id,
        plan_name: order.plan_name,
        duration_days: order.plan_duration_days,
        amount_paid: order.expected_amount,
        start_date: result.start_date ?? ts,
        expiry_date: result.expiry_date ?? addDaysIso(ts, order.plan_duration_days),
        status: 'active',
        payment_order_id: order.id,
        payment_reference: order.utr_number,
        activated_by: admin.userId,
        activated_at: ts,
        suspended_reason: null,
        created_at: ts,
        updated_at: ts,
      };

  const renewal: LicenseRenewalRecord = renRow
    ? {
        ...(renRow as LicenseRenewalRecord),
        amount_paid: Number((renRow as { amount_paid?: number }).amount_paid ?? order.expected_amount),
      }
    : {
        id: generateId(),
        shop_id: order.shop_id,
        license_id: license.id,
        payment_order_id: order.id,
        plan_name: order.plan_name,
        duration_days: order.plan_duration_days,
        amount_paid: order.expected_amount,
        previous_expiry_date: null,
        new_start_date: license.start_date,
        new_expiry_date: license.expiry_date,
        renewal_mode: result.renewal_mode ?? (order.is_renewal ? 'expired_restart' : 'initial_activation'),
        reason: `Verified UPI payment ${order.order_id}`,
        approved_by: admin.userId,
        created_at: ts,
      };

  await Promise.all([
    reconcilePaymentOrdersIntoSqlite([reconciledOrder]),
    reconcileLicensesIntoSqlite([license]),
  ]);

  return { license, renewal };
}

export async function approveCloudPaymentOrderAndActivate(
  paymentOrderId: string,
): Promise<{ license: LicenseRecord; renewal: LicenseRenewalRecord }> {
  if (inFlightPaymentApprovals.has(paymentOrderId)) {
    throw new Error('Verification is already in progress for this payment order.');
  }

  const p = runApproveCloudPaymentOrderInternal(paymentOrderId).finally(() => {
    inFlightPaymentApprovals.delete(paymentOrderId);
  });
  inFlightPaymentApprovals.set(paymentOrderId, p);
  return p;
}

export async function rejectCloudPaymentOrder(params: {
  paymentOrderId: string;
  reason: string;
}): Promise<void> {
  if (!params.reason.trim()) throw new Error('Rejection reason is required.');
  const { supabase, admin } = await requireCloudAdminActor(true);

  const { data: ordData, error: ordErr } = await supabase
    .from('payment_orders')
    .select('*')
    .eq('id', params.paymentOrderId)
    .maybeSingle();

  if (ordErr) throw new Error(ordErr.message);
  if (!ordData) throw new Error('Payment order not found on cloud.');

  const order = mapCloudOrder(ordData as Record<string, unknown>);
  if (order.payment_status === 'verified') {
    await reconcilePaymentOrdersIntoSqlite([order]);
    throw new Error('Verified payment order cannot be rejected.');
  }
  if (order.payment_status === 'rejected') {
    await reconcilePaymentOrdersIntoSqlite([order]);
    throw new Error('Payment order is already rejected.');
  }

  const ts = nowIso();
  const { data: rpcData, error: rpcErr } = await supabase.rpc(
    'reject_or_request_info_payment_order',
    {
      p_payment_order_id: order.id,
      p_action: 'reject',
      p_note: params.reason.trim(),
    },
  );

  if (!rpcErr) {
    const outTs = (rpcData as { updated_at?: string } | null)?.updated_at ?? ts;
    await reconcilePaymentOrdersIntoSqlite([
      {
        ...order,
        payment_status: 'rejected',
        rejection_reason: params.reason.trim(),
        verified_by: admin.userId,
        verified_at: outTs,
        updated_at: outTs,
      },
    ]);
    return;
  }

  if (!isMissingRpcError(rpcErr)) {
    throw new Error(rpcErr.message || 'Cloud payment rejection failed.');
  }

  const { data: updatedRow, error: updErr } = await supabase
    .from('payment_orders')
    .update({
      payment_status: 'rejected',
      rejection_reason: params.reason.trim(),
      verified_by: admin.userId,
      verified_at: ts,
      updated_at: ts,
    })
    .eq('id', order.id)
    .in('payment_status', ['pending', 'under_review', 'info_requested'])
    .select('id')
    .single();

  if (updErr || !updatedRow?.id) {
    throw new Error(
      updErr?.message || 'Payment order status changed concurrently and could not be rejected.',
    );
  }

  const [pvRes, logRes] = await Promise.all([
    supabase.from('payment_verifications').insert({
      payment_order_id: order.id,
      order_id: order.order_id,
      shop_id: order.shop_id,
      utr_number: order.utr_number,
      submitted_amount: order.submitted_amount,
      expected_amount: order.expected_amount,
      outcome: 'rejected',
      notes: params.reason.trim(),
      admin_id: admin.userId,
    }),
    supabase.from('admin_activity_logs').insert({
      action: 'payment_rejected',
      admin_id: admin.userId,
      admin_label: admin.label,
      target_type: 'payment_order',
      target_id: order.order_id,
      previous_value: order.payment_status,
      new_value: 'rejected',
      reason: params.reason.trim(),
    }),
  ]);
  assertWriteOk(pvRes, 'Failed to write payment verification audit record');
  assertWriteOk(logRes, 'Failed to write admin activity log');

  await reconcilePaymentOrdersIntoSqlite([
    {
      ...order,
      payment_status: 'rejected',
      rejection_reason: params.reason.trim(),
      verified_by: admin.userId,
      verified_at: ts,
      updated_at: ts,
    },
  ]);
}

export async function requestCloudPaymentOrderInfo(params: {
  paymentOrderId: string;
  note: string;
}): Promise<void> {
  if (!params.note.trim()) throw new Error('Clarification note is required.');
  const { supabase, admin } = await requireCloudAdminActor(true);

  const { data: ordData, error: ordErr } = await supabase
    .from('payment_orders')
    .select('*')
    .eq('id', params.paymentOrderId)
    .maybeSingle();

  if (ordErr) throw new Error(ordErr.message);
  if (!ordData) throw new Error('Payment order not found on cloud.');

  const order = mapCloudOrder(ordData as Record<string, unknown>);
  if (order.payment_status === 'verified') {
    await reconcilePaymentOrdersIntoSqlite([order]);
    throw new Error('Verified payment order does not require clarification.');
  }

  const ts = nowIso();
  const { data: rpcData, error: rpcErr } = await supabase.rpc(
    'reject_or_request_info_payment_order',
    {
      p_payment_order_id: order.id,
      p_action: 'info_requested',
      p_note: params.note.trim(),
    },
  );

  if (!rpcErr) {
    const outTs = (rpcData as { updated_at?: string } | null)?.updated_at ?? ts;
    await reconcilePaymentOrdersIntoSqlite([
      {
        ...order,
        payment_status: 'info_requested',
        info_request_note: params.note.trim(),
        updated_at: outTs,
      },
    ]);
    return;
  }

  if (!isMissingRpcError(rpcErr)) {
    throw new Error(rpcErr.message || 'Failed to request payment clarification.');
  }

  const { data: updatedRow, error: updErr } = await supabase
    .from('payment_orders')
    .update({
      payment_status: 'info_requested',
      info_request_note: params.note.trim(),
      updated_at: ts,
    })
    .eq('id', order.id)
    .in('payment_status', ['pending', 'under_review', 'info_requested'])
    .select('id')
    .single();

  if (updErr || !updatedRow?.id) {
    throw new Error(
      updErr?.message || 'Payment order status changed concurrently; cannot request info.',
    );
  }

  const [pvRes, logRes] = await Promise.all([
    supabase.from('payment_verifications').insert({
      payment_order_id: order.id,
      order_id: order.order_id,
      shop_id: order.shop_id,
      utr_number: order.utr_number,
      submitted_amount: order.submitted_amount,
      expected_amount: order.expected_amount,
      outcome: 'info_requested',
      notes: params.note.trim(),
      admin_id: admin.userId,
    }),
    supabase.from('admin_activity_logs').insert({
      action: 'payment_info_requested',
      admin_id: admin.userId,
      admin_label: admin.label,
      target_type: 'payment_order',
      target_id: order.order_id,
      previous_value: order.payment_status,
      new_value: 'info_requested',
      reason: params.note.trim(),
    }),
  ]);
  assertWriteOk(pvRes, 'Failed to write payment verification audit record');
  assertWriteOk(logRes, 'Failed to write admin activity log');

  await reconcilePaymentOrdersIntoSqlite([
    {
      ...order,
      payment_status: 'info_requested',
      info_request_note: params.note.trim(),
      updated_at: ts,
    },
  ]);
}

export async function approveCloudRegistration(params: {
  registrationId: string;
  grantSevenDayTrial?: boolean;
}): Promise<{ registration: ShopRegistrationRecord; trialActivated: boolean; trialNote: string }> {
  const { supabase, admin } = await requireCloudAdminActor(true);
  const wantTrial = params.grantSevenDayTrial !== false;

  const { data: rpcData, error: rpcErr } = await supabase.rpc(
    'approve_shop_registration_and_start_trial',
    {
      p_registration_id: params.registrationId,
      p_grant_seven_day_trial: wantTrial,
    },
  );

  if (!rpcErr) {
    const out = (rpcData ?? {}) as {
      shop_id?: string;
      trial_activated?: boolean;
      trial_note?: string;
      license_id?: string;
    };

    const [{ data: regRow }, { data: shopRow }, { data: licRow }] = await Promise.all([
      supabase.from('shop_registrations').select('*').eq('id', params.registrationId).single(),
      out.shop_id
        ? supabase.from('shops').select('*').eq('id', out.shop_id).maybeSingle()
        : Promise.resolve({ data: null }),
      out.license_id
        ? supabase.from('licenses').select('*').eq('id', out.license_id).maybeSingle()
        : Promise.resolve({ data: null }),
    ]);

    if (shopRow) await reconcileShopsIntoSqlite([shopRow as ShopRecord]);
    if (licRow) await reconcileLicensesIntoSqlite([licRow as LicenseRecord]);
    const registration = regRow as ShopRegistrationRecord;
    await reconcileRegistrationsIntoSqlite([registration]);

    return {
      registration,
      trialActivated: Boolean(out.trial_activated),
      trialNote: String(out.trial_note || 'Registration approved.'),
    };
  }

  // Fallback allowed ONLY for exact missing-function PostgREST/PostgreSQL error codes
  if (!isMissingRpcError(rpcErr)) {
    throw new Error(rpcErr.message || 'Cloud registration approval failed.');
  }

  const { data: regData, error: regErr } = await supabase
    .from('shop_registrations')
    .select('*')
    .eq('id', params.registrationId)
    .maybeSingle();

  if (regErr) throw new Error(regErr.message);
  if (!regData) throw new Error('Registration record not found on cloud.');

  const reg = regData as ShopRegistrationRecord;
  if (reg.status === 'approved') throw new Error('Registration is already approved.');
  if (reg.status === 'rejected') throw new Error('Rejected registration cannot be approved directly.');

  const { data: shopData, error: shopErr } = await supabase
    .from('shops')
    .select('*')
    .eq('id', reg.shop_id)
    .maybeSingle();

  if (shopErr) throw new Error(shopErr.message);
  if (!shopData) throw new Error('Linked shop record not found on cloud.');

  const shop = shopData as ShopRecord;
  if (shop.account_status === 'suspended') {
    throw new Error('Cannot approve registration for a suspended shop.');
  }

  const normPhone = normalizeTrialPhone(shop.phone);
  if (!shop.owner_name?.trim() || !normPhone) {
    throw new Error('Valid owner name and non-placeholder phone number are required before approval.');
  }

  const trialShops = await fetchAllPaginatedRows<Record<string, unknown>>((from, to) =>
    supabase
      .from('shops')
      .select('id, phone, email, gstin, owner_user_id, device_fingerprint, trial_started_at')
      .neq('id', shop.id)
      .not('trial_started_at', 'is', null)
      .range(from, to),
  );

  const normGstin = (shop.gstin ?? '').trim().toUpperCase();
  const normFp = (shop.device_fingerprint ?? '').trim().toLowerCase();
  const normEmail = normalizeTrialEmail(shop.email);
  const priorTrial = trialShops.some((other) => {
    const otherPhone = normalizeTrialPhone(String(other.phone ?? ''));
    const otherGstin = String(other.gstin ?? '').trim().toUpperCase();
    const otherFp = String(other.device_fingerprint ?? '').trim().toLowerCase();
    const otherEmail = normalizeTrialEmail((other.email as string | null) ?? null);
    return (
      Boolean(otherPhone && otherPhone === normPhone) ||
      Boolean(normGstin && otherGstin && otherGstin === normGstin) ||
      Boolean(shop.owner_user_id && other.owner_user_id === shop.owner_user_id) ||
      Boolean(normFp && otherFp && otherFp === normFp) ||
      Boolean(normEmail && otherEmail && otherEmail === normEmail)
    );
  });

  const ts = nowIso();
  const shouldGrantTrial = wantTrial && !priorTrial && !shop.trial_started_at;
  let trialActivated = false;
  let trialNote = 'Trial eligibility already consumed by prior registration/owner/email/device.';
  let pendingShopReconcile: ShopRecord | null = null;
  let pendingLicReconcile: LicenseRecord | null = null;

  const { data: claimedReg, error: regUpdErr } = await supabase
    .from('shop_registrations')
    .update({
      status: 'approved',
      reviewed_by: admin.userId,
      reviewed_at: ts,
      rejection_reason: null,
      info_request_message: null,
      updated_at: ts,
    })
    .eq('id', reg.id)
    .in('status', ['pending', 'info_requested'])
    .select('id')
    .single();

  if (regUpdErr || !claimedReg?.id) {
    throw new Error(
      regUpdErr?.message || 'Registration status changed concurrently and could not be approved.',
    );
  }

  if (shouldGrantTrial) {
    const win = computeTrialWindow(ts, FREE_TRIAL_DAYS);
    const { data: shopUpdRow, error: shopUpdErr } = await supabase
      .from('shops')
      .update({
        trial_started_at: win.trialStartedAt,
        trial_expires_at: win.trialExpiresAt,
        updated_at: ts,
      })
      .eq('id', shop.id)
      .is('trial_started_at', null)
      .select('id')
      .single();

    if (shopUpdErr || !shopUpdRow?.id) {
      throw new Error(shopUpdErr?.message || 'Trial was already activated concurrently on cloud.');
    }

    const licId = generateId();
    const licCode = `LIC-TRL-${new Date(ts).getUTCFullYear()}-${licId.slice(0, 6).toUpperCase()}`;
    const trialLic: LicenseRecord = {
      id: licId,
      license_code: licCode,
      shop_id: shop.id,
      plan_id: null,
      plan_name: '7-Day Free Trial',
      duration_days: FREE_TRIAL_DAYS,
      amount_paid: 0,
      start_date: win.trialStartedAt,
      expiry_date: win.trialExpiresAt,
      status: 'trial',
      payment_order_id: null,
      payment_reference: 'FREE_TRIAL',
      activated_by: admin.userId,
      activated_at: ts,
      suspended_reason: null,
      created_at: ts,
      updated_at: ts,
    };

    const { error: licErr } = await supabase.from('licenses').insert({
      id: trialLic.id,
      license_code: trialLic.license_code,
      shop_id: trialLic.shop_id,
      plan_id: null,
      plan_name: trialLic.plan_name,
      duration_days: trialLic.duration_days,
      amount_paid: 0,
      start_date: trialLic.start_date,
      expiry_date: trialLic.expiry_date,
      status: 'trial',
      payment_order_id: null,
      payment_reference: 'FREE_TRIAL',
      activated_by: admin.userId,
      activated_at: ts,
    });
    if (licErr) throw new Error(licErr.message);

    pendingShopReconcile = {
      ...shop,
      trial_started_at: win.trialStartedAt,
      trial_expires_at: win.trialExpiresAt,
      updated_at: ts,
    };
    pendingLicReconcile = trialLic;
    trialActivated = true;
    trialNote = `7-Day Free Trial active until ${win.trialExpiresAt.slice(0, 10)}.`;
  }

  const logRes = await supabase.from('admin_activity_logs').insert({
    action: 'registration_approved',
    admin_id: admin.userId,
    admin_label: admin.label,
    target_type: 'registration',
    target_id: reg.registration_code,
    previous_value: reg.status,
    new_value: 'approved',
    reason: trialNote,
  });
  assertWriteOk(logRes, 'Failed to write registration approval audit log');

  if (pendingShopReconcile) await reconcileShopsIntoSqlite([pendingShopReconcile]);
  if (pendingLicReconcile) await reconcileLicensesIntoSqlite([pendingLicReconcile]);

  const updatedReg: ShopRegistrationRecord = {
    ...reg,
    status: 'approved',
    reviewed_by: admin.userId,
    reviewed_at: ts,
    rejection_reason: null,
    info_request_message: null,
    updated_at: ts,
  };
  await reconcileRegistrationsIntoSqlite([updatedReg]);

  return { registration: updatedReg, trialActivated, trialNote };
}

export async function rejectCloudRegistration(params: {
  registrationId: string;
  reason: string;
}): Promise<void> {
  if (!params.reason.trim()) throw new Error('Rejection reason is required.');
  const { supabase, admin } = await requireCloudAdminActor(true);

  const { data: regData, error: regErr } = await supabase
    .from('shop_registrations')
    .select('*')
    .eq('id', params.registrationId)
    .maybeSingle();
  if (regErr) throw new Error(regErr.message);
  if (!regData) throw new Error('Registration not found on cloud.');
  const reg = regData as ShopRegistrationRecord;

  if (reg.status === 'approved') {
    await reconcileRegistrationsIntoSqlite([reg]);
    throw new Error('Approved registration cannot be rejected.');
  }

  const ts = nowIso();
  const { data: rpcData, error: rpcErr } = await supabase.rpc(
    'reject_or_request_info_registration',
    {
      p_registration_id: reg.id,
      p_action: 'reject',
      p_note: params.reason.trim(),
    },
  );

  if (!rpcErr) {
    const outTs = (rpcData as { updated_at?: string } | null)?.updated_at ?? ts;
    await reconcileRegistrationsIntoSqlite([
      {
        ...reg,
        status: 'rejected',
        rejection_reason: params.reason.trim(),
        reviewed_by: admin.userId,
        reviewed_at: outTs,
        updated_at: outTs,
      },
    ]);
    return;
  }

  if (!isMissingRpcError(rpcErr)) {
    throw new Error(rpcErr.message || 'Cloud registration rejection failed.');
  }

  const { data: updRow, error: updErr } = await supabase
    .from('shop_registrations')
    .update({
      status: 'rejected',
      rejection_reason: params.reason.trim(),
      reviewed_by: admin.userId,
      reviewed_at: ts,
      updated_at: ts,
    })
    .eq('id', reg.id)
    .in('status', ['pending', 'info_requested'])
    .select('id')
    .single();
  if (updErr || !updRow?.id) {
    throw new Error(
      updErr?.message || 'Registration status changed concurrently and could not be rejected.',
    );
  }

  const logRes = await supabase.from('admin_activity_logs').insert({
    action: 'registration_rejected',
    admin_id: admin.userId,
    admin_label: admin.label,
    target_type: 'registration',
    target_id: reg.registration_code,
    previous_value: reg.status,
    new_value: 'rejected',
    reason: params.reason.trim(),
  });
  assertWriteOk(logRes, 'Failed to write registration rejection audit log');

  await reconcileRegistrationsIntoSqlite([
    {
      ...reg,
      status: 'rejected',
      rejection_reason: params.reason.trim(),
      reviewed_by: admin.userId,
      reviewed_at: ts,
      updated_at: ts,
    },
  ]);
}

export async function requestCloudRegistrationInfo(params: {
  registrationId: string;
  message: string;
}): Promise<void> {
  if (!params.message.trim()) throw new Error('Please enter what additional details are needed.');
  const { supabase, admin } = await requireCloudAdminActor(true);

  const { data: regData, error: regErr } = await supabase
    .from('shop_registrations')
    .select('*')
    .eq('id', params.registrationId)
    .maybeSingle();
  if (regErr) throw new Error(regErr.message);
  if (!regData) throw new Error('Registration not found on cloud.');
  const reg = regData as ShopRegistrationRecord;

  if (reg.status === 'approved') {
    await reconcileRegistrationsIntoSqlite([reg]);
    throw new Error('Approved registration cannot be reverted to info requested.');
  }

  const ts = nowIso();
  const { data: rpcData, error: rpcErr } = await supabase.rpc(
    'reject_or_request_info_registration',
    {
      p_registration_id: reg.id,
      p_action: 'info_requested',
      p_note: params.message.trim(),
    },
  );

  if (!rpcErr) {
    const outTs = (rpcData as { updated_at?: string } | null)?.updated_at ?? ts;
    await reconcileRegistrationsIntoSqlite([
      {
        ...reg,
        status: 'info_requested',
        info_request_message: params.message.trim(),
        reviewed_by: admin.userId,
        reviewed_at: outTs,
        updated_at: outTs,
      },
    ]);
    return;
  }

  if (!isMissingRpcError(rpcErr)) {
    throw new Error(rpcErr.message || 'Failed to request registration clarification.');
  }

  const { data: updRow, error: updErr } = await supabase
    .from('shop_registrations')
    .update({
      status: 'info_requested',
      info_request_message: params.message.trim(),
      reviewed_by: admin.userId,
      reviewed_at: ts,
      updated_at: ts,
    })
    .eq('id', reg.id)
    .in('status', ['pending', 'info_requested'])
    .select('id')
    .single();
  if (updErr || !updRow?.id) {
    throw new Error(
      updErr?.message || 'Registration status changed concurrently; cannot request info.',
    );
  }

  const logRes = await supabase.from('admin_activity_logs').insert({
    action: 'registration_info_requested',
    admin_id: admin.userId,
    admin_label: admin.label,
    target_type: 'registration',
    target_id: reg.registration_code,
    previous_value: reg.status,
    new_value: 'info_requested',
    reason: params.message.trim(),
  });
  assertWriteOk(logRes, 'Failed to write registration info-request audit log');

  await reconcileRegistrationsIntoSqlite([
    {
      ...reg,
      status: 'info_requested',
      info_request_message: params.message.trim(),
      reviewed_by: admin.userId,
      reviewed_at: ts,
      updated_at: ts,
    },
  ]);
}

export async function submitCloudShopRegistration(input: {
  businessId?: string | null;
  ownerUserId?: string | null;
  shopName: string;
  ownerName: string;
  phone: string;
  email?: string | null;
  category?: string;
  address?: string | null;
  gstin?: string | null;
  deviceFingerprint?: string | null;
}): Promise<{ shop: ShopRecord; registration: ShopRegistrationRecord }> {
  const { supabase, admin } = await requireCloudAdminActor(false);
  if (!normalizeTrialPhone(input.phone)) {
    throw new Error('A valid non-placeholder mobile number (at least 8 digits) is required.');
  }

  let dup: {
    status: ShopRegistrationRecord['duplicate_check_status'];
    notes: string;
    matchedShopIds: string[];
  };

  if (admin.role === 'salesman') {
    // Salesman RLS restricts `shops` SELECT; use privacy-preserving RPC that never exposes other shops' PII
    const { data: dupSummary, error: dupRpcErr } = await supabase.rpc(
      'check_registration_duplicates_summary',
      {
        p_phone: input.phone,
        p_gstin: input.gstin?.trim().toUpperCase() || null,
        p_email: input.email?.trim() || null,
      },
    );
    if (!dupRpcErr && dupSummary) {
      const ds = dupSummary as { status?: ShopRegistrationRecord['duplicate_check_status']; notes?: string };
      dup = {
        status: ds.status ?? 'possible_match',
        notes: ds.notes ?? 'Reviewed via privacy-safe platform duplicate check.',
        matchedShopIds: [],
      };
    } else if (isMissingRpcError(dupRpcErr)) {
      dup = {
        status: 'possible_match',
        notes: 'Cross-shop duplicate check pending Super Admin review (salesman scope restricted by RLS).',
        matchedShopIds: [],
      };
    } else {
      throw new Error(dupRpcErr?.message || 'Unable to check registration duplicates.');
    }
  } else {
    const existingShopsData = await fetchAllPaginatedRows<
      Pick<ShopRecord, 'id' | 'shop_code' | 'shop_name' | 'phone' | 'gstin' | 'address'>
    >((from, to) =>
      supabase
        .from('shops')
        .select('id, shop_code, shop_name, phone, gstin, address')
        .range(from, to),
    );
    dup = evaluateRegistrationDuplicates(
      {
        phone: input.phone,
        gstin: input.gstin,
        shopName: input.shopName,
        address: input.address,
      },
      existingShopsData,
    );
  }

  const ts = nowIso();
  const yr = new Date(ts).getUTCFullYear();
  const shopId = generateId();
  const regId = generateId();
  const suffix = shopId.slice(0, 4).toUpperCase();
  const shopCode = `KX-SHP-${yr}-${suffix}`;
  const regCode = `KX-REG-${yr}-${regId.slice(0, 5).toUpperCase()}`;

  const shop: ShopRecord = {
    id: shopId,
    shop_code: shopCode,
    business_id: input.businessId ?? null,
    owner_user_id: input.ownerUserId ?? null,
    shop_name: input.shopName.trim(),
    owner_name: input.ownerName.trim(),
    phone: input.phone.trim(),
    email: input.email?.trim() || null,
    category: input.category?.trim() || 'Retail',
    address: input.address?.trim() || null,
    gstin: input.gstin?.trim().toUpperCase() || null,
    registered_by_id: admin.userId,
    registered_by_name: admin.label,
    registered_by_role: admin.role === 'salesman' ? 'salesman' : 'super_admin',
    registration_date: ts,
    account_status: 'active',
    login_status: 'active',
    trial_started_at: null,
    trial_expires_at: null,
    device_fingerprint: input.deviceFingerprint ?? null,
    created_at: ts,
    updated_at: ts,
  };

  const { error: shopInsErr } = await supabase.from('shops').insert({
    id: shop.id,
    shop_code: shop.shop_code,
    business_id: shop.business_id,
    owner_user_id: shop.owner_user_id,
    shop_name: shop.shop_name,
    owner_name: shop.owner_name,
    phone: shop.phone,
    email: shop.email,
    category: shop.category,
    address: shop.address,
    gstin: shop.gstin,
    registered_by_id: shop.registered_by_id,
    registered_by_name: shop.registered_by_name,
    registered_by_role: shop.registered_by_role,
    registration_date: shop.registration_date,
    account_status: 'active',
    login_status: 'active',
    trial_started_at: null,
    trial_expires_at: null,
    device_fingerprint: shop.device_fingerprint,
  });
  if (shopInsErr) throw new Error(shopInsErr.message);

  const registration: ShopRegistrationRecord = {
    id: regId,
    registration_code: regCode,
    shop_id: shop.id,
    shop_name: shop.shop_name,
    owner_name: shop.owner_name,
    phone: shop.phone,
    email: shop.email,
    category: shop.category,
    address: shop.address,
    gstin: shop.gstin,
    registered_by_id: admin.userId,
    registered_by_name: admin.label,
    registered_by_role: shop.registered_by_role,
    duplicate_check_status: dup.status,
    duplicate_match_notes: dup.notes,
    matched_shop_ids_json: JSON.stringify(dup.matchedShopIds),
    status: 'pending',
    info_request_message: null,
    reviewed_by: null,
    reviewed_at: null,
    rejection_reason: null,
    created_at: ts,
    updated_at: ts,
  };

  const { error: regInsErr } = await supabase.from('shop_registrations').insert({
    id: registration.id,
    registration_code: registration.registration_code,
    shop_id: registration.shop_id,
    shop_name: registration.shop_name,
    owner_name: registration.owner_name,
    phone: registration.phone,
    email: registration.email,
    category: registration.category,
    address: registration.address,
    gstin: registration.gstin,
    registered_by_id: admin.userId,
    registered_by_name: admin.label,
    registered_by_role: registration.registered_by_role,
    duplicate_check_status: registration.duplicate_check_status,
    duplicate_match_notes: registration.duplicate_match_notes,
    matched_shop_ids_json: dup.matchedShopIds,
    status: 'pending',
  });
  if (regInsErr) throw new Error(regInsErr.message);

  await reconcileShopsIntoSqlite([shop]);
  await reconcileRegistrationsIntoSqlite([registration]);

  return { shop, registration };
}

export async function updateCloudPermittedShopInfo(params: {
  shopId: string;
  shopName: string;
  ownerName: string;
  category: string;
  address?: string | null;
  email?: string | null;
}): Promise<void> {
  const { supabase, admin } = await requireCloudAdminActor(true);
  const { data: existing, error: fetchErr } = await supabase
    .from('shops')
    .select('*')
    .eq('id', params.shopId)
    .maybeSingle();
  if (fetchErr) throw new Error(fetchErr.message);
  if (!existing) throw new Error('Shop not found on cloud.');

  const shop = existing as ShopRecord;
  const ts = nowIso();
  const { error: updErr } = await supabase
    .from('shops')
    .update({
      shop_name: params.shopName.trim(),
      owner_name: params.ownerName.trim(),
      category: params.category.trim(),
      address: params.address?.trim() || null,
      email: params.email?.trim() || null,
      updated_at: ts,
    })
    .eq('id', shop.id);
  if (updErr) throw new Error(updErr.message);

  const logRes = await supabase.from('admin_activity_logs').insert({
    action: 'shop_updated',
    admin_id: admin.userId,
    admin_label: admin.label,
    target_type: 'shop',
    target_id: shop.shop_code,
    previous_value: shop.shop_name,
    new_value: params.shopName.trim(),
    reason: 'Permitted profile fields updated',
  });
  assertWriteOk(logRes, 'Failed to write shop update audit log');

  await reconcileShopsIntoSqlite([
    {
      ...shop,
      shop_name: params.shopName.trim(),
      owner_name: params.ownerName.trim(),
      category: params.category.trim(),
      address: params.address?.trim() || null,
      email: params.email?.trim() || null,
      updated_at: ts,
    },
  ]);
}

export async function setCloudShopAccountStatus(params: {
  shopId: string;
  status: 'active' | 'suspended';
  reason: string;
}): Promise<void> {
  if (!params.reason.trim()) throw new Error('Reason is required.');
  const { supabase, admin } = await requireCloudAdminActor(true);

  const { data: existing, error: fetchErr } = await supabase
    .from('shops')
    .select('*')
    .eq('id', params.shopId)
    .maybeSingle();
  if (fetchErr) throw new Error(fetchErr.message);
  if (!existing) throw new Error('Shop not found on cloud.');

  const shop = existing as ShopRecord;
  const ts = nowIso();
  const loginStatus = params.status === 'suspended' ? 'locked' : 'active';

  const { error: updErr } = await supabase
    .from('shops')
    .update({ account_status: params.status, login_status: loginStatus, updated_at: ts })
    .eq('id', shop.id);
  if (updErr) throw new Error(updErr.message);

  if (params.status === 'suspended') {
    const { error: licSuspErr } = await supabase
      .from('licenses')
      .update({ status: 'suspended', suspended_reason: params.reason.trim(), updated_at: ts })
      .eq('shop_id', shop.id)
      .in('status', ['active', 'expiring_soon', 'trial']);
    if (licSuspErr) throw new Error(licSuspErr.message);
  } else {
    const { data: suspLicenses, error: licFetchErr } = await supabase
      .from('licenses')
      .select('id, expiry_date, payment_reference, plan_name')
      .eq('shop_id', shop.id)
      .eq('status', 'suspended');
    if (licFetchErr) throw new Error(licFetchErr.message);
    for (const lic of (suspLicenses ?? []) as {
      id: string;
      expiry_date: string;
      payment_reference?: string | null;
      plan_name?: string | null;
    }[]) {
      const isFreeTrial =
        (lic.payment_reference ?? '').trim().toUpperCase() === 'FREE_TRIAL' ||
        lic.plan_name === '7-Day Free Trial';
      const notExpired = Date.parse(lic.expiry_date) > Date.parse(ts);
      const nextLicStatus: LicenseStatus = notExpired ? (isFreeTrial ? 'trial' : 'active') : 'expired';
      const { error: licUpdErr } = await supabase
        .from('licenses')
        .update({ status: nextLicStatus, suspended_reason: null, updated_at: ts })
        .eq('id', lic.id);
      if (licUpdErr) throw new Error(licUpdErr.message);
    }
  }

  const logRes = await supabase.from('admin_activity_logs').insert({
    action: params.status === 'suspended' ? 'shop_suspended' : 'shop_reactivated',
    admin_id: admin.userId,
    admin_label: admin.label,
    target_type: 'shop',
    target_id: shop.shop_code,
    previous_value: shop.account_status,
    new_value: params.status,
    reason: params.reason.trim(),
  });
  assertWriteOk(logRes, 'Failed to write shop status audit log');

  await reconcileShopsIntoSqlite([
    { ...shop, account_status: params.status, login_status: loginStatus, updated_at: ts },
  ]);
}

export interface CloudPlatformPaymentSettings {
  id: string;
  merchant_upi_id: string;
  merchant_name: string;
  is_active: boolean;
  updated_at: string;
}

export async function fetchCloudPlatformPaymentSettings(): Promise<CloudPlatformPaymentSettings> {
  const { supabase } = await requireCloudAdminActor(true);
  const { data, error } = await supabase
    .from('platform_payment_settings')
    .select('id, merchant_upi_id, merchant_name, is_active, updated_at')
    .eq('id', 'default')
    .maybeSingle();

  if (error) throw new Error(error.message || 'Unable to load platform UPI settings.');
  return {
    id: data?.id ? String(data.id) : 'default',
    merchant_upi_id: data?.merchant_upi_id ? String(data.merchant_upi_id) : '9149155095@ibl',
    merchant_name: data?.merchant_name ? String(data.merchant_name) : 'KarobarX Official',
    is_active: data?.is_active !== false,
    updated_at: data?.updated_at ? String(data.updated_at) : nowIso(),
  };
}

export async function updateCloudPlatformPaymentSettings(params: {
  merchantUpiId: string;
  merchantName?: string;
  reason?: string;
}): Promise<CloudPlatformPaymentSettings> {
  const cleanVpa = params.merchantUpiId.trim();
  if (!/^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/.test(cleanVpa)) {
    throw new Error('Enter a valid merchant UPI ID (e.g. 9149155095@ibl).');
  }
  const cleanName = (params.merchantName ?? 'KarobarX Official').trim() || 'KarobarX Official';
  const { supabase, admin } = await requireCloudAdminActor(true);

  const { data: prevRow } = await supabase
    .from('platform_payment_settings')
    .select('merchant_upi_id')
    .eq('id', 'default')
    .maybeSingle();

  const ts = nowIso();
  const { error: updErr } = await supabase
    .from('platform_payment_settings')
    .upsert(
      {
        id: 'default',
        merchant_upi_id: cleanVpa,
        merchant_name: cleanName,
        is_active: true,
        updated_by: admin.userId,
        updated_at: ts,
      },
      { onConflict: 'id' },
    );
  if (updErr) throw new Error(updErr.message || 'Failed to update platform UPI settings.');

  const logRes = await supabase.from('admin_activity_logs').insert({
    action: 'platform_upi_updated',
    admin_id: admin.userId,
    admin_label: admin.label,
    target_type: 'pricing_plan',
    target_id: 'platform_payment_settings',
    previous_value: prevRow?.merchant_upi_id ? String(prevRow.merchant_upi_id) : null,
    new_value: cleanVpa,
    reason: params.reason?.trim() || 'Updated subscription merchant UPI ID',
  });
  assertWriteOk(logRes, 'Failed to write platform UPI audit log');

  return {
    id: 'default',
    merchant_upi_id: cleanVpa,
    merchant_name: cleanName,
    is_active: true,
    updated_at: ts,
  };
}

export async function updateCloudPricingPlanPrice(params: {
  planId: string;
  newPriceInr: number;
  reason?: string;
}): Promise<PricingPlanRecord> {
  if (!Number.isFinite(params.newPriceInr) || params.newPriceInr <= 0) {
    throw new Error('Plan price must be greater than zero.');
  }
  const { supabase, admin } = await requireCloudAdminActor(true);
  const { data: existing, error: fetchErr } = await supabase
    .from('pricing_plans')
    .select('*')
    .eq('id', params.planId)
    .maybeSingle();
  if (fetchErr) throw new Error(fetchErr.message);
  if (!existing) throw new Error('Pricing plan not found on cloud.');

  const rounded = Math.round(params.newPriceInr * 100) / 100;
  const ts = nowIso();
  const { error: updErr } = await supabase
    .from('pricing_plans')
    .update({ price_inr: rounded, updated_by: admin.userId, updated_at: ts })
    .eq('id', params.planId);
  if (updErr) throw new Error(updErr.message);

  const logRes = await supabase.from('admin_activity_logs').insert({
    action: 'pricing_changed',
    admin_id: admin.userId,
    admin_label: admin.label,
    target_type: 'pricing_plan',
    target_id: String((existing as { code: string }).code),
    previous_value: String((existing as { price_inr: number }).price_inr),
    new_value: String(rounded),
    reason: params.reason?.trim() || 'Plan price updated for new orders',
  });
  assertWriteOk(logRes, 'Failed to write pricing change audit log');

  const updated: PricingPlanRecord = {
    ...(existing as PricingPlanRecord),
    price_inr: rounded,
    updated_by: admin.userId,
    updated_at: ts,
    is_active: Boolean((existing as { is_active?: boolean }).is_active),
  };
  await reconcilePricingPlansIntoSqlite([updated]);
  return updated;
}

export async function setCloudLicenseSuspension(params: {
  licenseId: string;
  suspend: boolean;
  reason: string;
}): Promise<void> {
  if (!params.reason.trim()) throw new Error('Reason is required.');
  const { supabase, admin } = await requireCloudAdminActor(true);

  const { data: licData, error: fetchErr } = await supabase
    .from('licenses')
    .select('*')
    .eq('id', params.licenseId)
    .maybeSingle();
  if (fetchErr) throw new Error(fetchErr.message);
  if (!licData) throw new Error('License not found on cloud.');

  const lic = licData as LicenseRecord;
  const ts = nowIso();
  const isFreeTrial =
    (lic.payment_reference ?? '').trim().toUpperCase() === 'FREE_TRIAL' ||
    lic.plan_name === '7-Day Free Trial';
  const nextStatus: LicenseStatus = params.suspend
    ? 'suspended'
    : Date.parse(lic.expiry_date) > Date.parse(ts)
      ? isFreeTrial
        ? 'trial'
        : 'active'
      : 'expired';

  const { error: updErr } = await supabase
    .from('licenses')
    .update({
      status: nextStatus,
      suspended_reason: params.suspend ? params.reason.trim() : null,
      updated_at: ts,
    })
    .eq('id', lic.id);
  if (updErr) throw new Error(updErr.message);

  const logRes = await supabase.from('admin_activity_logs').insert({
    action: params.suspend ? 'license_suspended' : 'license_reactivated',
    admin_id: admin.userId,
    admin_label: admin.label,
    target_type: 'license',
    target_id: lic.license_code,
    previous_value: lic.status,
    new_value: nextStatus,
    reason: params.reason.trim(),
  });
  assertWriteOk(logRes, 'Failed to write license status audit log');

  await reconcileLicensesIntoSqlite([
    { ...lic, status: nextStatus, suspended_reason: params.suspend ? params.reason.trim() : null, updated_at: ts },
  ]);
}

export async function manuallyExtendCloudLicense(params: {
  licenseId: string;
  extraDays: number;
  reason: string;
}): Promise<LicenseRecord> {
  if (!Number.isFinite(params.extraDays) || params.extraDays <= 0 || params.extraDays > 365) {
    throw new Error('Extension days must be between 1 and 365.');
  }
  if (!params.reason.trim()) throw new Error('An audit reason is required to extend validity.');

  const { supabase, admin } = await requireCloudAdminActor(true);
  const { data: licData, error: fetchErr } = await supabase
    .from('licenses')
    .select('*')
    .eq('id', params.licenseId)
    .maybeSingle();
  if (fetchErr) throw new Error(fetchErr.message);
  if (!licData) throw new Error('License not found on cloud.');

  const lic = licData as LicenseRecord;
  const ts = nowIso();
  const baseIso = Date.parse(lic.expiry_date) > Date.parse(ts) ? lic.expiry_date : ts;
  const newExpiry = addDaysIso(baseIso, params.extraDays);
  const nextStatus: LicenseStatus = lic.status === 'suspended' ? 'suspended' : 'active';

  const { error: updErr } = await supabase
    .from('licenses')
    .update({ expiry_date: newExpiry, status: nextStatus, updated_at: ts })
    .eq('id', lic.id);
  if (updErr) throw new Error(updErr.message);

  const renRes = await supabase.from('license_renewals').insert({
    shop_id: lic.shop_id,
    license_id: lic.id,
    payment_order_id: null,
    plan_name: `Manual Extension (+${params.extraDays}d)`,
    duration_days: params.extraDays,
    amount_paid: 0,
    previous_expiry_date: lic.expiry_date,
    new_start_date: baseIso,
    new_expiry_date: newExpiry,
    renewal_mode: 'manual_extension',
    reason: params.reason.trim(),
    approved_by: admin.userId,
  });
  assertWriteOk(renRes, 'Failed to record license extension history');

  const logRes = await supabase.from('admin_activity_logs').insert({
    action: 'license_extended',
    admin_id: admin.userId,
    admin_label: admin.label,
    target_type: 'license',
    target_id: lic.license_code,
    previous_value: lic.expiry_date,
    new_value: newExpiry,
    reason: params.reason.trim(),
  });
  assertWriteOk(logRes, 'Failed to write license extension audit log');

  const updated: LicenseRecord = { ...lic, expiry_date: newExpiry, status: nextStatus, updated_at: ts };
  await reconcileLicensesIntoSqlite([updated]);
  return updated;
}

export async function publishCloudAppRelease(params: {
  version: string;
  minSupportedVersion: string;
  runtimeVersion: string;
  releaseChannel: AppReleaseChannel;
  otaChannel?: 'development' | 'preview' | 'production' | null;
  updateType: AppUpdateType;
  apkUrl?: string | null;
  apkSizeLabel?: string | null;
  apkSha256?: string | null;
  releaseNotes: string;
  requiresNativeApk?: boolean;
}): Promise<AppReleaseRecord> {
  const { supabase, admin } = await requireCloudAdminActor(true);
  const ts = nowIso();
  const needsApk = params.releaseChannel === 'apk' || Boolean(params.requiresNativeApk);

  const { error: deactErr } = await supabase
    .from('app_releases')
    .update({ is_current_active: false, updated_at: ts })
    .eq('is_current_active', true);
  if (deactErr) throw new Error(deactErr.message);

  const record: AppReleaseRecord = {
    id: generateId(),
    version: params.version.trim(),
    min_supported_version: params.minSupportedVersion.trim(),
    runtime_version: params.runtimeVersion.trim() || params.version.trim(),
    release_channel: params.releaseChannel,
    ota_channel: params.releaseChannel === 'ota' ? (params.otaChannel ?? 'production') : null,
    update_type: params.updateType,
    apk_url: params.apkUrl?.trim() || null,
    apk_size_label: params.apkSizeLabel?.trim() || null,
    apk_sha256: params.apkSha256?.trim().toLowerCase() || null,
    requires_native_apk: needsApk,
    release_notes: params.releaseNotes.trim(),
    status: 'published',
    is_current_active: true,
    published_by: admin.userId,
    published_at: ts,
    disabled_at: null,
    rolled_back_from_id: null,
    created_at: ts,
    updated_at: ts,
  };

  const { error: insErr } = await supabase.from('app_releases').insert({
    id: record.id,
    version: record.version,
    min_supported_version: record.min_supported_version,
    runtime_version: record.runtime_version,
    release_channel: record.release_channel,
    ota_channel: record.ota_channel,
    update_type: record.update_type,
    apk_url: record.apk_url,
    apk_size_label: record.apk_size_label,
    apk_sha256: record.apk_sha256,
    requires_native_apk: record.requires_native_apk,
    release_notes: record.release_notes,
    status: 'published',
    is_current_active: true,
    published_by: admin.userId,
    published_at: ts,
  });
  if (insErr) throw new Error(insErr.message);

  const logRes = await supabase.from('admin_activity_logs').insert({
    action: 'update_published',
    admin_id: admin.userId,
    admin_label: admin.label,
    target_type: 'app_release',
    target_id: record.version,
    previous_value: null,
    new_value: `${record.update_type} (${record.release_channel})`,
    reason: record.release_notes,
  });
  assertWriteOk(logRes, 'Failed to write release publish audit log');

  await reconcileAppReleasesIntoSqlite([record]);
  return record;
}

export async function updateCloudReleaseStatus(params: {
  releaseId: string;
  action: 'disable' | 'deprecate';
  reason: string;
}): Promise<void> {
  const { supabase, admin } = await requireCloudAdminActor(true);
  const { data: rel, error: fetchErr } = await supabase
    .from('app_releases')
    .select('*')
    .eq('id', params.releaseId)
    .maybeSingle();
  if (fetchErr) throw new Error(fetchErr.message);
  if (!rel) throw new Error('Release record not found on cloud.');

  const ts = nowIso();
  const nextStatus = params.action === 'disable' ? 'disabled' : 'deprecated';
  const { error: updErr } = await supabase
    .from('app_releases')
    .update({ status: nextStatus, is_current_active: false, disabled_at: ts, updated_at: ts })
    .eq('id', params.releaseId);
  if (updErr) throw new Error(updErr.message);

  const logRes = await supabase.from('admin_activity_logs').insert({
    action: params.action === 'disable' ? 'update_disabled' : 'update_deprecated',
    admin_id: admin.userId,
    admin_label: admin.label,
    target_type: 'app_release',
    target_id: String((rel as { version: string }).version),
    previous_value: String((rel as { status: string }).status),
    new_value: nextStatus,
    reason: params.reason.trim() || 'Status updated by Super Admin',
  });
  assertWriteOk(logRes, 'Failed to write release status audit log');
}

export async function rollbackCloudToAppRelease(params: {
  targetReleaseId: string;
  reason: string;
}): Promise<void> {
  if (!params.reason.trim()) throw new Error('Rollback reason is required.');
  const { supabase, admin } = await requireCloudAdminActor(true);

  const { data: target, error: targetErr } = await supabase
    .from('app_releases')
    .select('*')
    .eq('id', params.targetReleaseId)
    .maybeSingle();
  if (targetErr) throw new Error(targetErr.message);
  if (!target) throw new Error('Target release not found on cloud.');

  const ts = nowIso();
  const { data: currentActive } = await supabase
    .from('app_releases')
    .select('id, version')
    .eq('is_current_active', true)
    .maybeSingle();

  if (currentActive && currentActive.id !== params.targetReleaseId) {
    await supabase
      .from('app_releases')
      .update({ status: 'rolled_back', is_current_active: false, disabled_at: ts, updated_at: ts })
      .eq('id', currentActive.id);
  }

  const { error: updErr } = await supabase
    .from('app_releases')
    .update({
      status: 'published',
      is_current_active: true,
      disabled_at: null,
      rolled_back_from_id: currentActive?.id ?? null,
      updated_at: ts,
    })
    .eq('id', params.targetReleaseId);
  if (updErr) throw new Error(updErr.message);

  const logRes = await supabase.from('admin_activity_logs').insert({
    action: 'update_rolled_back',
    admin_id: admin.userId,
    admin_label: admin.label,
    target_type: 'app_release',
    target_id: String((target as { version: string }).version),
    previous_value: (currentActive as { version?: string } | null)?.version ?? 'none',
    new_value: String((target as { version: string }).version),
    reason: params.reason.trim(),
  });
  assertWriteOk(logRes, 'Failed to write release rollback audit log');
}

export async function replyCloudSupportTicket(params: {
  ticketId: string;
  reply: string;
  markResolved: boolean;
}): Promise<void> {
  if (!params.reply.trim()) throw new Error('Reply text cannot be empty.');
  const { supabase, admin } = await requireCloudAdminActor(true);

  const { data: ticket, error: fetchErr } = await supabase
    .from('support_tickets')
    .select('*')
    .eq('id', params.ticketId)
    .maybeSingle();
  if (fetchErr) throw new Error(fetchErr.message);
  if (!ticket) throw new Error('Support ticket not found on cloud.');

  const t = ticket as SupportTicketRecord;
  const ts = nowIso();
  const nextStatus: SupportTicketStatus = params.markResolved ? 'resolved' : 'replied';

  const { error: updErr } = await supabase
    .from('support_tickets')
    .update({
      admin_reply: params.reply.trim(),
      status: nextStatus,
      replied_by: admin.userId,
      replied_at: ts,
      updated_at: ts,
    })
    .eq('id', t.id);
  if (updErr) throw new Error(updErr.message);

  const logRes = await supabase.from('admin_activity_logs').insert({
    action: 'support_ticket_replied',
    admin_id: admin.userId,
    admin_label: admin.label,
    target_type: 'support_ticket',
    target_id: t.ticket_code,
    previous_value: t.status,
    new_value: nextStatus,
    reason: params.reply.trim(),
  });
  assertWriteOk(logRes, 'Failed to write support reply audit log');

  await reconcileSupportTicketsIntoSqlite([
    {
      ...t,
      admin_reply: params.reply.trim(),
      status: nextStatus,
      replied_by: admin.userId,
      replied_at: ts,
      updated_at: ts,
    },
  ]);
}

export async function createCloudSalesman(params: {
  name: string;
  phone: string;
  email?: string | null;
  territory?: string | null;
}): Promise<SalesmanRecord> {
  if (!params.name.trim() || !params.phone.trim()) {
    throw new Error('Salesman name and mobile number are required.');
  }
  const { supabase, admin } = await requireCloudAdminActor(true);
  const ts = nowIso();
  const record: SalesmanRecord = {
    id: generateId(),
    user_id: null,
    name: params.name.trim(),
    phone: params.phone.trim(),
    email: params.email?.trim() || null,
    territory: params.territory?.trim() || null,
    is_active: true,
    created_at: ts,
    updated_at: ts,
  };

  const { error: insErr } = await supabase.from('salesmen').insert({
    id: record.id,
    user_id: null,
    name: record.name,
    phone: record.phone,
    email: record.email,
    territory: record.territory,
    is_active: true,
  });
  if (insErr) throw new Error(insErr.message);

  const logRes = await supabase.from('admin_activity_logs').insert({
    action: 'salesman_created',
    admin_id: admin.userId,
    admin_label: admin.label,
    target_type: 'shop',
    target_id: record.id,
    new_value: `${record.name} (${record.phone})`,
  });
  assertWriteOk(logRes, 'Failed to write salesman creation audit log');

  const db = await getDatabase();
  await db.runAsync(
    `INSERT OR IGNORE INTO salesmen (id, user_id, name, phone, email, territory, is_active, created_at, updated_at)
     VALUES (?, NULL, ?, ?, ?, ?, 1, ?, ?)`,
    record.id,
    record.name,
    record.phone,
    record.email,
    record.territory,
    record.created_at,
    record.updated_at,
  );

  return record;
}

/**
 * Pulls authoritative Super Admin decisions (registrations, 7-day trials, payment verification,
 * activated licenses, support ticket replies) from Supabase into the shopkeeper's SQLite cache.
 */
export async function pullShopkeeperCloudEntitlement(shopId: string): Promise<boolean> {
  if (!isSupabaseConfigured) return false;
  let online = false;
  try {
    const net = await Network.getNetworkStateAsync();
    online = Boolean(net.isConnected && net.isInternetReachable !== false);
  } catch {
    online = false;
  }
  if (!online) return false;

  const supabase = getSupabase();
  if (!supabase || typeof supabase.from !== 'function') return false;
  const { data: sess } = await supabase.auth.getSession();
  if (!sess?.session) return false;

  try {
    const [shopRes, regRes, ordRes, licRes, tktRes] = await Promise.all([
      supabase.from('shops').select('*').eq('id', shopId).maybeSingle(),
      supabase.from('shop_registrations').select('*').eq('shop_id', shopId).order('created_at', { ascending: false }),
      supabase.from('payment_orders').select('*').eq('shop_id', shopId).order('created_at', { ascending: false }),
      supabase.from('licenses').select('*').eq('shop_id', shopId).order('expiry_date', { ascending: false }),
      supabase.from('support_tickets').select('*').eq('shop_id', shopId).order('created_at', { ascending: false }),
    ]);

    await Promise.all([
      shopRes.data ? reconcileShopsIntoSqlite([shopRes.data as ShopRecord]) : Promise.resolve(),
      regRes.data ? reconcileRegistrationsIntoSqlite(regRes.data as ShopRegistrationRecord[]) : Promise.resolve(),
      ordRes.data ? reconcilePaymentOrdersIntoSqlite(((ordRes.data ?? []) as Record<string, unknown>[]).map(mapCloudOrder)) : Promise.resolve(),
      licRes.data ? reconcileLicensesIntoSqlite(licRes.data as LicenseRecord[]) : Promise.resolve(),
      tktRes.data ? reconcileSupportTicketsIntoSqlite(tktRes.data as SupportTicketRecord[]) : Promise.resolve(),
    ]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pulls authoritative shop, registration, suspension/lock, and license entitlement
 * for the authenticated shopkeeper by shopId, businessId, or ownerUserId (safe after reinstall).
 */
export async function pullShopkeeperCloudEntitlementForAccount(params: {
  ownerUserId: string;
  businessId?: string | null;
  shopId?: string | null;
}): Promise<boolean> {
  if (!isSupabaseConfigured) return false;
  let online = false;
  try {
    const net = await Network.getNetworkStateAsync();
    online = Boolean(net.isConnected && net.isInternetReachable !== false);
  } catch {
    online = false;
  }
  if (!online) return false;

  const supabase = getSupabase();
  if (!supabase || typeof supabase.from !== 'function') return false;
  const { data: sess } = await supabase.auth.getSession();
  if (!sess?.session?.user) return false;

  try {
    const shopQuery = supabase.from('shops').select('*').eq('owner_user_id', params.ownerUserId);
    const { data: ownerShops, error: shopErr } = await shopQuery.order('created_at', { ascending: false });
    if (shopErr) return false;

    const shops = (ownerShops ?? []) as ShopRecord[];
    if (shops.length === 0 && params.shopId) {
      return await pullShopkeeperCloudEntitlement(params.shopId);
    }
    if (shops.length === 0) return true;

    await reconcileShopsIntoSqlite(shops);

    const targetShop =
      (params.shopId ? shops.find((s) => s.id === params.shopId) : undefined) ??
      (params.businessId ? shops.find((s) => s.business_id === params.businessId) : undefined) ??
      shops[0];

    if (targetShop) {
      await pullShopkeeperCloudEntitlement(targetShop.id);
    }
    return true;
  } catch {
    return false;
  }
}
