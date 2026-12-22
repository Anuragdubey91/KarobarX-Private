import type * as SQLite from 'expo-sqlite';
import * as Network from 'expo-network';
import { getDatabase, withDbTransaction } from '@/database/sqlite';
import {
  addDaysIso,
  canRolePerform,
  computeEffectiveLicenseStatus,
  computeRemainingDays,
  computeRenewalDates,
  computeTrialWindow,
  evaluateRegistrationDuplicates,
  evaluateShopEntitlement,
  formatOrderId,
  FREE_TRIAL_DAYS,
  isValidUtrFormat,
  normalizeTrialEmail,
  normalizeTrialPhone,
  normalizeUtr,
  type AdminPermissionAction,
  type ShopEntitlementState,
} from '@/services/licensingService';
import { isValidApkDownloadUrl, isValidSha256Hex } from '@/services/appUpdateService';
import { consumeRateLimitAttempt, recordSecurityEvent } from '@/services/rateLimitService';
import {
  approveCloudPaymentOrderAndActivate,
  approveCloudRegistration,
  createCloudSalesman,
  fetchCloudAppReleases,
  fetchCloudAuditLogsPage,
  fetchCloudDashboardData,
  fetchCloudDuplicateUtrOrders,
  fetchCloudLicensesPage,
  fetchCloudPaymentOrdersPage,
  fetchCloudPlatformPaymentSettings,
  fetchCloudPricingPlans,
  fetchCloudRegistrationsPage,
  fetchCloudRenewalDashboardSummary,
  fetchCloudSalesmen,
  fetchCloudShopFullDetail,
  fetchCloudShopsPage,
  fetchCloudSupportTicketsPage,
  isCloudNetworkError,
  manuallyExtendCloudLicense,
  publishCloudAppRelease,
  rejectCloudPaymentOrder,
  rejectCloudRegistration,
  replyCloudSupportTicket,
  requestCloudPaymentOrderInfo,
  requestCloudRegistrationInfo,
  rollbackCloudToAppRelease,
  setCloudLicenseSuspension,
  setCloudShopAccountStatus,
  submitCloudShopRegistration,
  updateCloudPermittedShopInfo,
  updateCloudPlatformPaymentSettings,
  updateCloudPricingPlanPrice,
  updateCloudReleaseStatus,
  type CloudPlatformPaymentSettings,
  type PagedAdminResult,
} from '@/services/adminCloudService';
import { getSupabase, isSupabaseConfigured } from '@/services/supabase';
import { useAdminStore } from '@/stores/adminStore';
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
  PaymentOrderSyncValidationStatus,
  PaymentVerificationRecord,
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

export type AdminDatePreset = 'today' | '7d' | 'this_month' | 'last_month' | 'custom';

export interface AdminDateFilter {
  preset: AdminDatePreset;
  fromIso?: string;
  toIso?: string;
}

export interface AdminDashboardMetrics {
  totalShops: number;
  activeShops: number;
  trialShops: number;
  expiredShops: number;
  suspendedShops: number;
  pendingRegistrations: number;
  pendingPayments: number;
  approvedPayments: number;
  rejectedPayments: number;
  activeLicenses: number;
  expiringSoonLicenses: number;
  totalRevenue: number;
  periodRevenue: number;
  monthlyRevenue: number;
  newRegistrations: number;
  openSupportTickets: number;
}

export interface AdminActor {
  id: string;
  label: string;
  role: PlatformRole;
}

export type { PagedAdminResult };

async function shouldUseCloudAdmin(): Promise<boolean> {
  // Fail closed when Supabase is configured: NEVER execute privileged Admin operations in local sandbox/SQLite
  return isSupabaseConfigured;
}

function canServeOfflineAdminCache(): boolean {
  if (!isSupabaseConfigured) return true;
  const store = useAdminStore.getState();
  return Boolean(store.session && !store.session.isSandboxMode && !store.isSessionExpired());
}

function assertAdminAction(actor: AdminActor, action: AdminPermissionAction): void {
  if (!canRolePerform(actor.role, action)) {
    void recordSecurityEvent({
      eventType: 'unauthorized_admin_action',
      severity: 'high',
      actorKey: `${actor.role}:${actor.id}`,
      details: `Blocked unauthorized attempt for action "${action}"`,
    });
    throw new Error(`Forbidden: ${actor.role} is not authorized for "${action}".`);
  }
}

export function resolveDateFilterWindow(filter: AdminDateFilter): { fromIso: string; toIso: string } {
  const now = new Date();
  const endOfToday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 23, 59, 59, 999));

  switch (filter.preset) {
    case 'today': {
      const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
      return { fromIso: start.toISOString(), toIso: endOfToday.toISOString() };
    }
    case '7d': {
      const start = new Date(endOfToday.getTime() - 6 * 24 * 60 * 60 * 1000);
      start.setUTCHours(0, 0, 0, 0);
      return { fromIso: start.toISOString(), toIso: endOfToday.toISOString() };
    }
    case 'this_month': {
      const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
      return { fromIso: start.toISOString(), toIso: endOfToday.toISOString() };
    }
    case 'last_month': {
      const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1, 0, 0, 0, 0));
      const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0, 23, 59, 59, 999));
      return { fromIso: start.toISOString(), toIso: end.toISOString() };
    }
    case 'custom':
    default: {
      const from = filter.fromIso || new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
      const to = filter.toIso || endOfToday.toISOString();
      return { fromIso: from, toIso: to };
    }
  }
}

export async function appendAuditLog(params: {
  action: string;
  adminId: string;
  adminLabel: string;
  targetType: AdminActivityLogRecord['target_type'];
  targetId: string;
  previousValue?: string | null;
  newValue?: string | null;
  reason?: string | null;
}): Promise<AdminActivityLogRecord> {
  const db = await getDatabase();
  const row: AdminActivityLogRecord = {
    id: generateId(),
    action: params.action,
    admin_id: params.adminId,
    admin_label: params.adminLabel,
    target_type: params.targetType,
    target_id: params.targetId,
    previous_value: params.previousValue ?? null,
    new_value: params.newValue ?? null,
    reason: params.reason ?? null,
    created_at: nowIso(),
  };

  await db.runAsync(
    `INSERT INTO admin_activity_logs
      (id, action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id,
    row.action,
    row.admin_id,
    row.admin_label,
    row.target_type,
    row.target_id,
    row.previous_value,
    row.new_value,
    row.reason,
    row.created_at,
  );

  // Best-effort cloud audit entry when an authenticated Super Admin session is active
  if (await shouldUseCloudAdmin()) {
    const supabase = getSupabase();
    const adminSession = useAdminStore.getState().session;
    if (supabase && adminSession?.role === 'super_admin' && !adminSession.isSandboxMode) {
      try {
        await supabase.from('admin_activity_logs').insert({
          id: row.id,
          action: row.action,
          admin_id: adminSession.userId,
          admin_label: adminSession.fullName,
          target_type: row.target_type,
          target_id: row.target_id,
          previous_value: row.previous_value,
          new_value: row.new_value,
          reason: row.reason,
        });
      } catch {
        // Non-blocking audit log telemetry
      }
    }
  }

  return row;
}

export async function listAuditLogsPage(params: {
  page?: number;
  pageSize?: number;
  search?: string;
} = {}): Promise<PagedAdminResult<AdminActivityLogRecord>> {
  const page = Math.max(0, params.page ?? 0);
  const pageSize = Math.min(150, Math.max(1, params.pageSize ?? 50));

  if (await shouldUseCloudAdmin()) {
    try {
      return await fetchCloudAuditLogsPage({ page, pageSize, search: params.search });
    } catch (err) {
      if (!isCloudNetworkError(err) || !canServeOfflineAdminCache()) throw err;
    }
  }

  const db = await getDatabase();
  const q = (params.search ?? '').trim().toLowerCase();
  const all = await db.getAllAsync<AdminActivityLogRecord>(
    'SELECT * FROM admin_activity_logs ORDER BY created_at DESC LIMIT 500',
  );
  const filtered = q
    ? all.filter(
        (l) =>
          l.action.toLowerCase().includes(q) ||
          l.target_id.toLowerCase().includes(q) ||
          l.admin_label.toLowerCase().includes(q),
      )
    : all;
  const items = filtered.slice(page * pageSize, page * pageSize + pageSize);
  return {
    items,
    totalCount: filtered.length,
    page,
    pageSize,
    hasMore: (page + 1) * pageSize < filtered.length,
    source: 'sqlite_cache',
    warning: (await shouldUseCloudAdmin())
      ? 'Offline — showing cached local audit logs.'
      : undefined,
  };
}

export async function listAuditLogs(limit = 150): Promise<AdminActivityLogRecord[]> {
  const res = await listAuditLogsPage({ page: 0, pageSize: limit });
  return res.items;
}

// ============================================================================
// PRICING PLANS
// ============================================================================

export async function listPricingPlans(): Promise<PricingPlanRecord[]> {
  const adminSession = useAdminStore.getState().session;
  if (isSupabaseConfigured && adminSession?.role === 'super_admin' && !adminSession.isSandboxMode) {
    try {
      return await fetchCloudPricingPlans();
    } catch (err) {
      if (!isCloudNetworkError(err) || !canServeOfflineAdminCache()) throw err;
    }
  }
  const db = await getDatabase();
  const rows = await db.getAllAsync<Omit<PricingPlanRecord, 'is_active'> & { is_active: number }>(
    'SELECT * FROM pricing_plans ORDER BY sort_order ASC',
  );
  return rows.map((r) => ({ ...r, is_active: Boolean(r.is_active) }));
}

export async function getPlatformPaymentSettings(): Promise<CloudPlatformPaymentSettings> {
  if (await shouldUseCloudAdmin()) {
    try {
      return await fetchCloudPlatformPaymentSettings();
    } catch (err) {
      if (!isCloudNetworkError(err) || !canServeOfflineAdminCache()) throw err;
    }
  }
  const res = await refreshPricingPlansFromSupabase().catch(() => null);
  return {
    id: 'default',
    merchant_upi_id: res?.serverVpa || '9149155095@ibl',
    merchant_name: 'KarobarX Official',
    is_active: true,
    updated_at: nowIso(),
  };
}

export async function updatePlatformPaymentSettings(params: {
  actor: AdminActor;
  merchantUpiId: string;
  merchantName?: string;
  reason?: string;
}): Promise<CloudPlatformPaymentSettings> {
  assertAdminAction(params.actor, 'change_pricing');
  if (await shouldUseCloudAdmin()) {
    return updateCloudPlatformPaymentSettings({
      merchantUpiId: params.merchantUpiId,
      merchantName: params.merchantName,
      reason: params.reason,
    });
  }
  const cleanVpa = params.merchantUpiId.trim();
  if (!/^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/.test(cleanVpa)) {
    throw new Error('Enter a valid merchant UPI ID (e.g. 9149155095@ibl).');
  }
  const ts = nowIso();
  const db = await getDatabase();
  await db.runAsync(
    `INSERT INTO admin_activity_logs
      (id, action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason, created_at)
     VALUES (?, 'platform_upi_updated', ?, ?, 'pricing_plan', 'platform_payment_settings', NULL, ?, ?, ?)`,
    generateId(),
    params.actor.id,
    params.actor.label,
    cleanVpa,
    params.reason?.trim() || 'Updated local sandbox platform UPI ID',
    ts,
  );
  return {
    id: 'default',
    merchant_upi_id: cleanVpa,
    merchant_name: (params.merchantName ?? 'KarobarX Official').trim() || 'KarobarX Official',
    is_active: true,
    updated_at: ts,
  };
}

export async function updatePricingPlanPrice(params: {
  actor: AdminActor;
  planId: string;
  newPriceInr: number;
  reason?: string;
}): Promise<PricingPlanRecord> {
  assertAdminAction(params.actor, 'change_pricing');
  if (!Number.isFinite(params.newPriceInr) || params.newPriceInr <= 0) {
    throw new Error('Plan price must be greater than zero.');
  }

  if (await shouldUseCloudAdmin()) {
    return updateCloudPricingPlanPrice({
      planId: params.planId,
      newPriceInr: params.newPriceInr,
      reason: params.reason,
    });
  }

  const ts = nowIso();
  return withDbTransaction(async (txn) => {
    const existing = await txn.getFirstAsync<
      Omit<PricingPlanRecord, 'is_active'> & { is_active: number }
    >('SELECT * FROM pricing_plans WHERE id = ?', params.planId);

    if (!existing) throw new Error('Pricing plan not found.');

    const rounded = Math.round(params.newPriceInr * 100) / 100;
    await txn.runAsync(
      'UPDATE pricing_plans SET price_inr = ?, updated_by = ?, updated_at = ? WHERE id = ?',
      rounded,
      params.actor.id,
      ts,
      params.planId,
    );

    // Log audit record inside same transaction (existing pending orders retain their snapshot expected_amount)
    await txn.runAsync(
      `INSERT INTO admin_activity_logs
        (id, action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason, created_at)
       VALUES (?, 'pricing_changed', ?, ?, 'pricing_plan', ?, ?, ?, ?, ?)`,
      generateId(),
      params.actor.id,
      params.actor.label,
      existing.code,
      String(existing.price_inr),
      String(rounded),
      params.reason?.trim() || 'Plan price updated for new orders',
      ts,
    );

    return {
      ...existing,
      price_inr: rounded,
      updated_by: params.actor.id,
      updated_at: ts,
      is_active: Boolean(existing.is_active),
    };
  });
}

// ============================================================================
// SHOPS & REGISTRATIONS
// ============================================================================

export async function submitShopRegistration(input: {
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
  registeredById?: string | null;
  registeredByName?: string | null;
  registeredByRole?: 'self' | 'salesman' | 'super_admin';
}): Promise<{ shop: ShopRecord; registration: ShopRegistrationRecord }> {
  if (!normalizeTrialPhone(input.phone)) {
    throw new Error('A valid non-placeholder mobile number (at least 8 digits) is required.');
  }
  if (
    isSupabaseConfigured &&
    (input.registeredByRole === 'salesman' || input.registeredByRole === 'super_admin')
  ) {
    return submitCloudShopRegistration(input);
  }

  const ts = nowIso();
  const yr = new Date(ts).getUTCFullYear();

  return withDbTransaction(async (txn) => {
    const existingShops = await txn.getAllAsync<ShopRecord>('SELECT * FROM shops');
    const dup = evaluateRegistrationDuplicates(
      {
        phone: input.phone,
        gstin: input.gstin,
        shopName: input.shopName,
        address: input.address,
      },
      existingShops,
    );

    const shopCounterRow = await txn.getFirstAsync<{ next_value: number }>(
      "SELECT next_value FROM platform_counters WHERE counter_key = 'shop_code'",
    );
    const shopSeq = shopCounterRow?.next_value ?? 1;
    await txn.runAsync(
      `INSERT INTO platform_counters (counter_key, next_value) VALUES ('shop_code', ?)
       ON CONFLICT(counter_key) DO UPDATE SET next_value = excluded.next_value`,
      shopSeq + 1,
    );

    const regCounterRow = await txn.getFirstAsync<{ next_value: number }>(
      "SELECT next_value FROM platform_counters WHERE counter_key = 'reg_code'",
    );
    const regSeq = regCounterRow?.next_value ?? 1;
    await txn.runAsync(
      `INSERT INTO platform_counters (counter_key, next_value) VALUES ('reg_code', ?)
       ON CONFLICT(counter_key) DO UPDATE SET next_value = excluded.next_value`,
      regSeq + 1,
    );

    const shopId = generateId();
    const regId = generateId();
    const shopCode = `KX-SHP-${yr}-${String(shopSeq).padStart(4, '0')}-${shopId.slice(0, 4).toUpperCase()}`;
    const regCode = `KX-REG-${yr}-${String(regSeq).padStart(5, '0')}-${regId.slice(0, 4).toUpperCase()}`;

    const role = input.registeredByRole ?? 'self';
    const effectiveRegisteredById =
      input.registeredById ?? (role === 'self' ? input.ownerUserId ?? null : null);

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
      registered_by_id: effectiveRegisteredById,
      registered_by_name: input.registeredByName ?? (role === 'salesman' ? 'Salesman' : 'Self Registered'),
      registered_by_role: role,
      registration_date: ts,
      account_status: 'active',
      login_status: 'active',
      trial_started_at: null,
      trial_expires_at: null,
      device_fingerprint: input.deviceFingerprint ?? null,
      created_at: ts,
      updated_at: ts,
    };

    const registration: ShopRegistrationRecord = {
      id: regId,
      registration_code: regCode,
      shop_id: shopId,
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

    await txn.runAsync(
      `INSERT INTO shops (
        id, shop_code, business_id, owner_user_id, shop_name, owner_name, phone, email, category,
        address, gstin, registered_by_id, registered_by_name, registered_by_role, registration_date,
        account_status, login_status, trial_started_at, trial_expires_at, device_fingerprint, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      shop.id,
      shop.shop_code,
      shop.business_id,
      shop.owner_user_id,
      shop.shop_name,
      shop.owner_name,
      shop.phone,
      shop.email,
      shop.category,
      shop.address,
      shop.gstin,
      shop.registered_by_id,
      shop.registered_by_name,
      shop.registered_by_role,
      shop.registration_date,
      shop.account_status,
      shop.login_status,
      shop.trial_started_at,
      shop.trial_expires_at,
      shop.device_fingerprint,
      shop.created_at,
      shop.updated_at,
    );

    await txn.runAsync(
      `INSERT INTO shop_registrations (
        id, registration_code, shop_id, shop_name, owner_name, phone, email, category, address, gstin,
        registered_by_id, registered_by_name, registered_by_role, duplicate_check_status, duplicate_match_notes,
        matched_shop_ids_json, status, info_request_message, reviewed_by, reviewed_at, rejection_reason,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      registration.id,
      registration.registration_code,
      registration.shop_id,
      registration.shop_name,
      registration.owner_name,
      registration.phone,
      registration.email,
      registration.category,
      registration.address,
      registration.gstin,
      registration.registered_by_id,
      registration.registered_by_name,
      registration.registered_by_role,
      registration.duplicate_check_status,
      registration.duplicate_match_notes,
      registration.matched_shop_ids_json,
      registration.status,
      registration.info_request_message,
      registration.reviewed_by,
      registration.reviewed_at,
      registration.rejection_reason,
      registration.created_at,
      registration.updated_at,
    );

    return { shop, registration };
  });
}

export async function listRegistrationsPage(params: {
  page?: number;
  pageSize?: number;
  statusFilter?: ShopRegistrationStatus | 'all';
  search?: string;
  salesmanOnly?: boolean;
} = {}): Promise<PagedAdminResult<ShopRegistrationRecord>> {
  const page = Math.max(0, params.page ?? 0);
  const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 25));

  if (await shouldUseCloudAdmin()) {
    try {
      return await fetchCloudRegistrationsPage({
        page,
        pageSize,
        statusFilter: params.statusFilter,
        search: params.search,
        salesmanOnly: params.salesmanOnly,
      });
    } catch (err) {
      if (!isCloudNetworkError(err) || !canServeOfflineAdminCache()) throw err;
    }
  }

  const db = await getDatabase();
  const rows =
    params.statusFilter && params.statusFilter !== 'all'
      ? await db.getAllAsync<ShopRegistrationRecord>(
          'SELECT * FROM shop_registrations WHERE status = ? ORDER BY created_at DESC',
          params.statusFilter,
        )
      : await db.getAllAsync<ShopRegistrationRecord>(
          'SELECT * FROM shop_registrations ORDER BY created_at DESC',
        );

  const q = (params.search ?? '').trim().toLowerCase();
  const filtered = rows.filter((r) => {
    if (params.salesmanOnly && r.registered_by_role !== 'salesman') return false;
    if (!q) return true;
    return (
      r.shop_name.toLowerCase().includes(q) ||
      r.registration_code.toLowerCase().includes(q) ||
      r.owner_name.toLowerCase().includes(q) ||
      r.phone.toLowerCase().includes(q) ||
      (r.gstin ?? '').toLowerCase().includes(q)
    );
  });

  const items = filtered.slice(page * pageSize, page * pageSize + pageSize);
  return {
    items,
    totalCount: filtered.length,
    page,
    pageSize,
    hasMore: (page + 1) * pageSize < filtered.length,
    source: 'sqlite_cache',
    warning: (await shouldUseCloudAdmin())
      ? 'Offline — showing cached registration records.'
      : undefined,
  };
}

export async function listRegistrations(statusFilter?: ShopRegistrationStatus | 'all'): Promise<ShopRegistrationRecord[]> {
  const res = await listRegistrationsPage({ page: 0, pageSize: 100, statusFilter });
  return res.items;
}

export async function listRegistrationsBySalesman(salesmanUserId: string): Promise<ShopRegistrationRecord[]> {
  if (await shouldUseCloudAdmin()) {
    try {
      const res = await fetchCloudRegistrationsPage({
        page: 0,
        pageSize: 100,
        statusFilter: 'all',
        salesmanOnly: true,
      });
      return res.items;
    } catch (err) {
      if (!isCloudNetworkError(err) || !canServeOfflineAdminCache()) throw err;
    }
  }
  const db = await getDatabase();
  return db.getAllAsync<ShopRegistrationRecord>(
    "SELECT * FROM shop_registrations WHERE registered_by_role = 'salesman' AND registered_by_id = ? ORDER BY created_at DESC",
    salesmanUserId,
  );
}

export async function approveRegistration(params: {
  actor: AdminActor;
  registrationId: string;
  grantSevenDayTrial?: boolean;
}): Promise<{ registration: ShopRegistrationRecord; trialActivated: boolean; trialNote: string }> {
  assertAdminAction(params.actor, 'approve_registration');

  if (await shouldUseCloudAdmin()) {
    return approveCloudRegistration({
      registrationId: params.registrationId,
      grantSevenDayTrial: params.grantSevenDayTrial,
    });
  }

  const ts = nowIso();

  return withDbTransaction(async (txn) => {
    const reg = await txn.getFirstAsync<ShopRegistrationRecord>(
      'SELECT * FROM shop_registrations WHERE id = ?',
      params.registrationId,
    );
    if (!reg) throw new Error('Registration record not found.');
    if (reg.status === 'approved') {
      throw new Error('Registration is already approved.');
    }

    const shop = await txn.getFirstAsync<ShopRecord>('SELECT * FROM shops WHERE id = ?', reg.shop_id);
    if (!shop) throw new Error('Linked shop record not found.');

    // Anti-trial-reset check across prior shops/devices/GSTIN/phone/email
    const normPhone = normalizeTrialPhone(shop.phone);
    const normEmail = normalizeTrialEmail(shop.email);
    const priorTrial = await txn.getFirstAsync<{ id: string }>(
      `SELECT id FROM shops
       WHERE id <> ?
         AND trial_started_at IS NOT NULL
         AND (
           (phone = ? AND ? <> '')
           OR (? IS NOT NULL AND (phone LIKE '%' || ?))
           OR (gstin = ? AND ? IS NOT NULL AND ? <> '')
           OR (device_fingerprint = ? AND ? IS NOT NULL AND ? <> '')
           OR (? IS NOT NULL AND LOWER(TRIM(COALESCE(email, ''))) = ?)
         )
       LIMIT 1`,
      shop.id,
      shop.phone,
      shop.phone,
      normPhone,
      normPhone ?? '',
      shop.gstin ?? '',
      shop.gstin ?? null,
      shop.gstin ?? '',
      shop.device_fingerprint ?? '',
      shop.device_fingerprint ?? null,
      shop.device_fingerprint ?? '',
      normEmail,
      normEmail ?? '',
    );

    const shouldGrantTrial = params.grantSevenDayTrial !== false && !priorTrial && !shop.trial_started_at;
    let trialActivated = false;
    let trialNote = 'Trial eligibility already consumed by prior registration/device.';

    if (shouldGrantTrial) {
      const win = computeTrialWindow(ts, FREE_TRIAL_DAYS);
      await txn.runAsync(
        'UPDATE shops SET trial_started_at = ?, trial_expires_at = ?, updated_at = ? WHERE id = ?',
        win.trialStartedAt,
        win.trialExpiresAt,
        ts,
        shop.id,
      );

      const yr = new Date(ts).getUTCFullYear();
      const licId = generateId();
      const licCode = `LIC-TRL-${yr}-${licId.slice(0, 6).toUpperCase()}`;
      await txn.runAsync(
        `INSERT INTO licenses (
          id, license_code, shop_id, plan_id, plan_name, duration_days, amount_paid,
          start_date, expiry_date, status, payment_order_id, payment_reference,
          activated_by, activated_at, suspended_reason, created_at, updated_at
        ) VALUES (?, ?, ?, NULL, '7-Day Free Trial', ?, 0, ?, ?, 'trial', NULL, 'FREE_TRIAL', ?, ?, NULL, ?, ?)`,
        licId,
        licCode,
        shop.id,
        FREE_TRIAL_DAYS,
        win.trialStartedAt,
        win.trialExpiresAt,
        params.actor.id,
        ts,
        ts,
        ts,
      );
      trialActivated = true;
      trialNote = `7-Day Free Trial active until ${win.trialExpiresAt.slice(0, 10)}.`;
    }

    await txn.runAsync(
      `UPDATE shop_registrations
       SET status = 'approved', reviewed_by = ?, reviewed_at = ?, rejection_reason = NULL, updated_at = ?
       WHERE id = ?`,
      params.actor.id,
      ts,
      ts,
      reg.id,
    );

    await txn.runAsync(
      `INSERT INTO admin_activity_logs
        (id, action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason, created_at)
       VALUES (?, 'registration_approved', ?, ?, 'registration', ?, ?, 'approved', ?, ?)`,
      generateId(),
      params.actor.id,
      params.actor.label,
      reg.registration_code,
      reg.status,
      trialNote,
      ts,
    );

    return {
      registration: {
        ...reg,
        status: 'approved',
        reviewed_by: params.actor.id,
        reviewed_at: ts,
        updated_at: ts,
      },
      trialActivated,
      trialNote,
    };
  });
}

export async function rejectRegistration(params: {
  actor: AdminActor;
  registrationId: string;
  reason: string;
}): Promise<void> {
  assertAdminAction(params.actor, 'approve_registration');
  if (!params.reason.trim()) throw new Error('Rejection reason is required.');

  if (await shouldUseCloudAdmin()) {
    await rejectCloudRegistration({
      registrationId: params.registrationId,
      reason: params.reason,
    });
    return;
  }

  const ts = nowIso();

  await withDbTransaction(async (txn) => {
    const reg = await txn.getFirstAsync<ShopRegistrationRecord>(
      'SELECT * FROM shop_registrations WHERE id = ?',
      params.registrationId,
    );
    if (!reg) throw new Error('Registration not found.');

    await txn.runAsync(
      `UPDATE shop_registrations
       SET status = 'rejected', rejection_reason = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
       WHERE id = ?`,
      params.reason.trim(),
      params.actor.id,
      ts,
      ts,
      reg.id,
    );

    await txn.runAsync(
      `INSERT INTO admin_activity_logs
        (id, action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason, created_at)
       VALUES (?, 'registration_rejected', ?, ?, 'registration', ?, ?, 'rejected', ?, ?)`,
      generateId(),
      params.actor.id,
      params.actor.label,
      reg.registration_code,
      reg.status,
      params.reason.trim(),
      ts,
    );
  });
}

export async function requestRegistrationInfo(params: {
  actor: AdminActor;
  registrationId: string;
  message: string;
}): Promise<void> {
  assertAdminAction(params.actor, 'approve_registration');
  if (!params.message.trim()) throw new Error('Please enter what additional details are needed.');

  if (await shouldUseCloudAdmin()) {
    await requestCloudRegistrationInfo({
      registrationId: params.registrationId,
      message: params.message,
    });
    return;
  }

  const ts = nowIso();

  await withDbTransaction(async (txn) => {
    const reg = await txn.getFirstAsync<ShopRegistrationRecord>(
      'SELECT * FROM shop_registrations WHERE id = ?',
      params.registrationId,
    );
    if (!reg) throw new Error('Registration not found.');

    await txn.runAsync(
      `UPDATE shop_registrations
       SET status = 'info_requested', info_request_message = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
       WHERE id = ?`,
      params.message.trim(),
      params.actor.id,
      ts,
      ts,
      reg.id,
    );

    await txn.runAsync(
      `INSERT INTO admin_activity_logs
        (id, action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason, created_at)
       VALUES (?, 'registration_info_requested', ?, ?, 'registration', ?, ?, 'info_requested', ?, ?)`,
      generateId(),
      params.actor.id,
      params.actor.label,
      reg.registration_code,
      reg.status,
      params.message.trim(),
      ts,
    );
  });
}

export interface ShopWithLicenseSummary {
  shop: ShopRecord;
  latestLicense: LicenseRecord | null;
  effectiveLicenseStatus: LicenseStatus;
  remainingDays: number;
  latestPaymentStatus: PaymentOrderStatus | null;
  registrationStatus: ShopRegistrationStatus | null;
}

export async function listShopsWithLicenseStatusPage(params: {
  page?: number;
  pageSize?: number;
  search?: string;
  statusFilter?: string;
} = {}): Promise<PagedAdminResult<ShopWithLicenseSummary>> {
  const page = Math.max(0, params.page ?? 0);
  const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 25));

  if (await shouldUseCloudAdmin()) {
    try {
      return await fetchCloudShopsPage({
        page,
        pageSize,
        search: params.search,
        statusFilter: params.statusFilter,
      });
    } catch (err) {
      if (!isCloudNetworkError(err) || !canServeOfflineAdminCache()) throw err;
    }
  }

  const db = await getDatabase();
  const [shops, licenses, orders, regs] = await Promise.all([
    db.getAllAsync<ShopRecord>('SELECT * FROM shops ORDER BY created_at DESC'),
    db.getAllAsync<LicenseRecord>('SELECT * FROM licenses ORDER BY expiry_date DESC, created_at DESC'),
    db.getAllAsync<PaymentOrderRecord>('SELECT * FROM payment_orders ORDER BY created_at DESC'),
    db.getAllAsync<ShopRegistrationRecord>('SELECT * FROM shop_registrations ORDER BY created_at DESC'),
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

  const all = shops.map((shop) => {
    const latestLicense = licByShop.get(shop.id) ?? null;
    const effectiveStatus =
      shop.account_status === 'suspended'
        ? 'suspended'
        : latestLicense
          ? computeEffectiveLicenseStatus(latestLicense, now)
          : shop.trial_expires_at && computeRemainingDays(shop.trial_expires_at, now) > 0
            ? 'trial'
            : shop.trial_expires_at
              ? 'expired'
              : 'pending_payment';
    const rem = latestLicense
      ? computeRemainingDays(latestLicense.expiry_date, now)
      : shop.trial_expires_at
        ? computeRemainingDays(shop.trial_expires_at, now)
        : 0;

    return {
      shop,
      latestLicense,
      effectiveLicenseStatus: effectiveStatus,
      remainingDays: rem,
      latestPaymentStatus: orderByShop.get(shop.id)?.payment_status ?? null,
      registrationStatus: regByShop.get(shop.id)?.status ?? null,
    };
  });

  const q = (params.search ?? '').trim().toLowerCase();
  const statusFilter = params.statusFilter ?? 'all';
  const filtered = all.filter((item) => {
    if (statusFilter !== 'all' && item.effectiveLicenseStatus !== statusFilter) return false;
    if (!q) return true;
    return (
      item.shop.shop_name.toLowerCase().includes(q) ||
      item.shop.shop_code.toLowerCase().includes(q) ||
      item.shop.owner_name.toLowerCase().includes(q) ||
      item.shop.phone.toLowerCase().includes(q) ||
      (item.shop.gstin ?? '').toLowerCase().includes(q)
    );
  });

  const items = filtered.slice(page * pageSize, page * pageSize + pageSize);
  return {
    items,
    totalCount: filtered.length,
    page,
    pageSize,
    hasMore: (page + 1) * pageSize < filtered.length,
    source: 'sqlite_cache',
    warning: (await shouldUseCloudAdmin())
      ? 'Offline — showing cached local shops.'
      : undefined,
  };
}

export async function listShopsWithLicenseStatus(): Promise<ShopWithLicenseSummary[]> {
  const adminSession = useAdminStore.getState().session;
  if (isSupabaseConfigured && adminSession?.role === 'super_admin' && !adminSession.isSandboxMode) {
    try {
      const res = await listShopsWithLicenseStatusPage({ page: 0, pageSize: 100 });
      return res.items;
    } catch (err) {
      if (!isCloudNetworkError(err)) throw err;
    }
  }
  const db = await getDatabase();
  const [shops, licenses, orders, regs] = await Promise.all([
    db.getAllAsync<ShopRecord>('SELECT * FROM shops ORDER BY created_at DESC'),
    db.getAllAsync<LicenseRecord>('SELECT * FROM licenses ORDER BY expiry_date DESC, created_at DESC'),
    db.getAllAsync<PaymentOrderRecord>('SELECT * FROM payment_orders ORDER BY created_at DESC'),
    db.getAllAsync<ShopRegistrationRecord>('SELECT * FROM shop_registrations ORDER BY created_at DESC'),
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

  return shops.map((shop) => {
    const latestLicense = licByShop.get(shop.id) ?? null;
    const effectiveStatus =
      shop.account_status === 'suspended'
        ? 'suspended'
        : latestLicense
          ? computeEffectiveLicenseStatus(latestLicense, now)
          : shop.trial_expires_at && computeRemainingDays(shop.trial_expires_at, now) > 0
            ? 'trial'
            : shop.trial_expires_at
              ? 'expired'
              : 'pending_payment';
    const rem = latestLicense
      ? computeRemainingDays(latestLicense.expiry_date, now)
      : shop.trial_expires_at
        ? computeRemainingDays(shop.trial_expires_at, now)
        : 0;

    return {
      shop,
      latestLicense,
      effectiveLicenseStatus: effectiveStatus,
      remainingDays: rem,
      latestPaymentStatus: orderByShop.get(shop.id)?.payment_status ?? null,
      registrationStatus: regByShop.get(shop.id)?.status ?? null,
    };
  });
}

export async function getShopFullDetail(shopId: string): Promise<{
  shop: ShopRecord;
  licenses: LicenseRecord[];
  orders: PaymentOrderRecord[];
  renewals: LicenseRenewalRecord[];
  registrations: ShopRegistrationRecord[];
} | null> {
  const adminSession = useAdminStore.getState().session;
  if (isSupabaseConfigured && adminSession?.role === 'super_admin' && !adminSession.isSandboxMode) {
    try {
      return await fetchCloudShopFullDetail(shopId);
    } catch (err) {
      if (!isCloudNetworkError(err)) throw err;
    }
  }
  const db = await getDatabase();
  const shop = await db.getFirstAsync<ShopRecord>('SELECT * FROM shops WHERE id = ?', shopId);
  if (!shop) return null;

  const [licenses, orders, renewals, registrations] = await Promise.all([
    db.getAllAsync<LicenseRecord>('SELECT * FROM licenses WHERE shop_id = ? ORDER BY created_at DESC', shopId),
    db.getAllAsync<PaymentOrderRecord>('SELECT * FROM payment_orders WHERE shop_id = ? ORDER BY created_at DESC', shopId),
    db.getAllAsync<LicenseRenewalRecord>('SELECT * FROM license_renewals WHERE shop_id = ? ORDER BY created_at DESC', shopId),
    db.getAllAsync<ShopRegistrationRecord>('SELECT * FROM shop_registrations WHERE shop_id = ? ORDER BY created_at DESC', shopId),
  ]);

  return { shop, licenses, orders, renewals, registrations };
}

export async function updatePermittedShopInfo(params: {
  actor: AdminActor;
  shopId: string;
  shopName: string;
  ownerName: string;
  category: string;
  address?: string | null;
  email?: string | null;
}): Promise<void> {
  assertAdminAction(params.actor, 'view_all_shops');
  if (await shouldUseCloudAdmin()) {
    await updateCloudPermittedShopInfo({
      shopId: params.shopId,
      shopName: params.shopName,
      ownerName: params.ownerName,
      category: params.category,
      address: params.address,
      email: params.email,
    });
    return;
  }
  const ts = nowIso();
  await withDbTransaction(async (txn) => {
    const existing = await txn.getFirstAsync<ShopRecord>('SELECT * FROM shops WHERE id = ?', params.shopId);
    if (!existing) throw new Error('Shop not found.');

    await txn.runAsync(
      `UPDATE shops
       SET shop_name = ?, owner_name = ?, category = ?, address = ?, email = ?, updated_at = ?
       WHERE id = ?`,
      params.shopName.trim(),
      params.ownerName.trim(),
      params.category.trim(),
      params.address?.trim() || null,
      params.email?.trim() || null,
      ts,
      params.shopId,
    );

    await txn.runAsync(
      `INSERT INTO admin_activity_logs
        (id, action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason, created_at)
       VALUES (?, 'shop_updated', ?, ?, 'shop', ?, ?, ?, 'Permitted profile fields updated', ?)`,
      generateId(),
      params.actor.id,
      params.actor.label,
      existing.shop_code,
      existing.shop_name,
      params.shopName.trim(),
      ts,
    );
  });
}

export async function setShopAccountStatus(params: {
  actor: AdminActor;
  shopId: string;
  status: 'active' | 'suspended';
  reason: string;
}): Promise<void> {
  assertAdminAction(params.actor, 'suspend_shop');
  if (!params.reason.trim()) throw new Error('Reason is required.');
  if (await shouldUseCloudAdmin()) {
    await setCloudShopAccountStatus({
      shopId: params.shopId,
      status: params.status,
      reason: params.reason,
    });
    return;
  }
  const ts = nowIso();

  await withDbTransaction(async (txn) => {
    const shop = await txn.getFirstAsync<ShopRecord>('SELECT * FROM shops WHERE id = ?', params.shopId);
    if (!shop) throw new Error('Shop not found.');

    const loginStatus = params.status === 'suspended' ? 'locked' : 'active';
    await txn.runAsync(
      'UPDATE shops SET account_status = ?, login_status = ?, updated_at = ? WHERE id = ?',
      params.status,
      loginStatus,
      ts,
      shop.id,
    );

    if (params.status === 'suspended') {
      await txn.runAsync(
        "UPDATE licenses SET status = 'suspended', suspended_reason = ?, updated_at = ? WHERE shop_id = ? AND status IN ('active', 'expiring_soon', 'trial')",
        params.reason.trim(),
        ts,
        shop.id,
      );
    } else {
      await txn.runAsync(
        `UPDATE licenses
         SET status = CASE
               WHEN expiry_date <= ? THEN 'expired'
               WHEN UPPER(TRIM(COALESCE(payment_reference, ''))) = 'FREE_TRIAL' OR plan_name = '7-Day Free Trial' THEN 'trial'
               ELSE 'active'
             END,
             suspended_reason = NULL,
             updated_at = ?
         WHERE shop_id = ? AND status = 'suspended'`,
        ts,
        ts,
        shop.id,
      );
    }

    await txn.runAsync(
      `INSERT INTO admin_activity_logs
        (id, action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason, created_at)
       VALUES (?, ?, ?, ?, 'shop', ?, ?, ?, ?, ?)`,
      generateId(),
      params.status === 'suspended' ? 'shop_suspended' : 'shop_reactivated',
      params.actor.id,
      params.actor.label,
      shop.shop_code,
      shop.account_status,
      params.status,
      params.reason.trim(),
      ts,
    );
  });
}

// ============================================================================
// PAYMENT ORDERS, UNIQUE ORDER ID & MANUAL UPI VERIFICATION
// ============================================================================

export interface PricingRefreshResult {
  refreshed: boolean;
  online: boolean;
  plans: PricingPlanRecord[];
  serverVpa: string | null;
  error?: string | null;
}

export interface PaymentOrderSyncResult {
  status: 'synced' | 'offline' | 'unconfigured' | 'mismatch_confirmation_required' | 'partial';
  synced: number;
  mismatched: number;
  skipped: number;
  mismatchedOrders: PaymentOrderRecord[];
  error?: string | null;
}

function mapRawPaymentOrder(
  r: Omit<PaymentOrderRecord, 'is_renewal'> & { is_renewal: number | boolean },
): PaymentOrderRecord {
  return {
    ...r,
    is_renewal: Boolean(r.is_renewal),
    sync_validation_status:
      (r.sync_validation_status as PaymentOrderSyncValidationStatus | undefined) ?? 'validated',
    server_expected_amount:
      r.server_expected_amount !== undefined ? r.server_expected_amount : null,
    price_change_note: r.price_change_note ?? null,
    sync_status: r.sync_status ?? 'pending',
  };
}

export async function refreshPricingPlansFromSupabase(): Promise<PricingRefreshResult> {
  const cached = await listPricingPlans();
  if (!isSupabaseConfigured) {
    return { refreshed: false, online: false, plans: cached, serverVpa: null };
  }

  let online = false;
  try {
    const net = await Network.getNetworkStateAsync();
    online = Boolean(net.isConnected && net.isInternetReachable !== false);
  } catch {
    online = false;
  }
  if (!online) {
    return { refreshed: false, online: false, plans: cached, serverVpa: null };
  }

  const supabase = getSupabase();
  if (!supabase) {
    return { refreshed: false, online: false, plans: cached, serverVpa: null };
  }

  try {
    const [{ data: remotePlans, error: planErr }, { data: platformCfg }] = await Promise.all([
      supabase
        .from('pricing_plans')
        .select('id, code, name, duration_days, price_inr, is_active, sort_order, updated_by, created_at, updated_at')
        .eq('is_active', true)
        .order('sort_order', { ascending: true }),
      supabase
        .from('platform_payment_settings')
        .select('merchant_upi_id, is_active')
        .eq('id', 'default')
        .eq('is_active', true)
        .maybeSingle(),
    ]);

    if (planErr || !Array.isArray(remotePlans) || remotePlans.length === 0) {
      return {
        refreshed: false,
        online: true,
        plans: cached,
        serverVpa: null,
        error: planErr?.message || 'Unable to load active pricing plans from server.',
      };
    }

    await withDbTransaction(async (txn) => {
      for (const p of remotePlans as Record<string, unknown>[]) {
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
          String(p.id),
          String(p.code),
          String(p.name),
          Number(p.duration_days),
          Number(p.price_inr),
          p.is_active === false ? 0 : 1,
          Number(p.sort_order ?? 1),
          (p.updated_by as string | null) ?? null,
          String(p.created_at ?? nowIso()),
          String(p.updated_at ?? nowIso()),
        );
      }
    });

    const refreshedPlans = await listPricingPlans();
    const serverVpa =
      typeof platformCfg?.merchant_upi_id === 'string' && platformCfg.merchant_upi_id.trim().length > 0
        ? platformCfg.merchant_upi_id.trim()
        : null;

    return {
      refreshed: true,
      online: true,
      plans: refreshedPlans,
      serverVpa,
      error: null,
    };
  } catch (err) {
    return {
      refreshed: false,
      online: true,
      plans: cached,
      serverVpa: null,
      error: err instanceof Error ? err.message : 'Unable to reach server pricing plans.',
    };
  }
}

export async function createPaymentOrder(input: {
  shopId: string;
  planId: string;
  merchantUpiId: string;
  isRenewal?: boolean;
}): Promise<PaymentOrderRecord> {
  const rl = await consumeRateLimitAttempt('payment_order', input.shopId);
  if (!rl.allowed) {
    throw new Error(`Too many payment orders created. Please wait ${rl.retryAfterSeconds}s.`);
  }

  // Refresh pricing_plans from Supabase before creating an online order; falls back offline cleanly
  const refresh = await refreshPricingPlansFromSupabase();
  const validationStatus: PaymentOrderSyncValidationStatus = refresh.refreshed
    ? 'validated'
    : 'awaiting_server_validation';

  const ts = nowIso();
  const yr = new Date(ts).getUTCFullYear();

  return withDbTransaction(async (txn) => {
    const shop = await txn.getFirstAsync<ShopRecord>('SELECT * FROM shops WHERE id = ?', input.shopId);
    if (!shop) throw new Error('Shop record not found.');

    const plan = await txn.getFirstAsync<PricingPlanRecord>('SELECT * FROM pricing_plans WHERE id = ?', input.planId);
    if (!plan) throw new Error('Selected pricing plan not found.');

    const counterKey = `payment_order_${yr}`;
    const counterRow = await txn.getFirstAsync<{ next_value: number }>(
      'SELECT next_value FROM platform_counters WHERE counter_key = ?',
      counterKey,
    );
    const seq = counterRow?.next_value ?? 1;
    await txn.runAsync(
      `INSERT INTO platform_counters (counter_key, next_value) VALUES (?, ?)
       ON CONFLICT(counter_key) DO UPDATE SET next_value = excluded.next_value`,
      counterKey,
      seq + 1,
    );

    const recordId = generateId();
    const orderId = formatOrderId(yr, seq);
    const record: PaymentOrderRecord = {
      id: recordId,
      order_id: orderId,
      shop_id: shop.id,
      shop_name: shop.shop_name,
      customer_name: shop.owner_name,
      phone: shop.phone,
      plan_id: plan.id,
      plan_name: plan.name,
      plan_duration_days: plan.duration_days,
      expected_amount: plan.price_inr,
      submitted_amount: plan.price_inr,
      merchant_upi_id: refresh.serverVpa || input.merchantUpiId.trim(),
      utr_number: null,
      normalized_utr: null,
      payment_date: null,
      payment_time: null,
      payer_details: null,
      screenshot_uri: null,
      payment_status: 'pending',
      is_renewal: Boolean(input.isRenewal),
      verified_by: null,
      verified_at: null,
      rejection_reason: null,
      info_request_note: null,
      sync_validation_status: validationStatus,
      server_expected_amount: refresh.refreshed ? plan.price_inr : null,
      price_change_note:
        validationStatus === 'awaiting_server_validation'
          ? 'Created offline — awaiting server pricing validation before sync.'
          : null,
      sync_status: 'pending',
      created_at: ts,
      updated_at: ts,
    };

    await txn.runAsync(
      `INSERT INTO payment_orders (
        id, order_id, shop_id, shop_name, customer_name, phone, plan_id, plan_name,
        plan_duration_days, expected_amount, submitted_amount, merchant_upi_id,
        utr_number, normalized_utr, payment_date, payment_time, payer_details,
        screenshot_uri, payment_status, is_renewal, verified_by, verified_at,
        rejection_reason, info_request_note,
        sync_validation_status, server_expected_amount, price_change_note, sync_status,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.id,
      record.order_id,
      record.shop_id,
      record.shop_name,
      record.customer_name,
      record.phone,
      record.plan_id,
      record.plan_name,
      record.plan_duration_days,
      record.expected_amount,
      record.submitted_amount,
      record.merchant_upi_id,
      record.utr_number,
      record.normalized_utr,
      record.payment_date,
      record.payment_time,
      record.payer_details,
      record.screenshot_uri,
      record.payment_status,
      record.is_renewal ? 1 : 0,
      record.verified_by,
      record.verified_at,
      record.rejection_reason,
      record.info_request_note,
      record.sync_validation_status ?? 'awaiting_server_validation',
      record.server_expected_amount ?? null,
      record.price_change_note ?? null,
      record.sync_status ?? 'pending',
      record.created_at,
      record.updated_at,
    );

    return record;
  });
}

export async function confirmPaymentOrderPriceChange(params: {
  paymentOrderId: string;
  confirmedAmount: number;
}): Promise<PaymentOrderRecord> {
  if (!Number.isFinite(params.confirmedAmount) || params.confirmedAmount <= 0) {
    throw new Error('Confirmed amount must be greater than zero.');
  }

  const refresh = await refreshPricingPlansFromSupabase();
  const ts = nowIso();

  return withDbTransaction(async (txn) => {
    const raw = await txn.getFirstAsync<Omit<PaymentOrderRecord, 'is_renewal'> & { is_renewal: number }>(
      'SELECT * FROM payment_orders WHERE id = ?',
      params.paymentOrderId,
    );
    if (!raw) throw new Error('Payment order not found.');
    if (raw.payment_status === 'verified') {
      throw new Error('Verified payment orders cannot be modified.');
    }

    const plan = await txn.getFirstAsync<PricingPlanRecord>('SELECT * FROM pricing_plans WHERE id = ?', raw.plan_id);
    const authoritativeAmount =
      typeof raw.server_expected_amount === 'number' && raw.server_expected_amount > 0
        ? raw.server_expected_amount
        : plan?.price_inr ?? raw.expected_amount;

    if (Math.abs(params.confirmedAmount - authoritativeAmount) >= 0.01) {
      throw new Error(
        `Please confirm the exact updated plan price (₹${authoritativeAmount.toFixed(2)}).`,
      );
    }

    const nextVpa = refresh.serverVpa || raw.merchant_upi_id;
    const nextPlanName = plan?.name ?? raw.plan_name;
    const nextDurationDays = plan?.duration_days ?? raw.plan_duration_days;
    const hasStaleProof = Boolean(raw.utr_number) || raw.payment_status !== 'pending';

    // Never silently rewrite submitted_amount; clear any stale proof/UTR so old payment proof cannot be reused for a new price
    await txn.runAsync(
      `UPDATE payment_orders
       SET plan_name = ?,
           plan_duration_days = ?,
           expected_amount = ?,
           merchant_upi_id = ?,
           utr_number = CASE WHEN ? = 1 THEN NULL ELSE utr_number END,
           normalized_utr = CASE WHEN ? = 1 THEN NULL ELSE normalized_utr END,
           payment_date = CASE WHEN ? = 1 THEN NULL ELSE payment_date END,
           payment_time = CASE WHEN ? = 1 THEN NULL ELSE payment_time END,
           payer_details = CASE WHEN ? = 1 THEN NULL ELSE payer_details END,
           screenshot_uri = CASE WHEN ? = 1 THEN NULL ELSE screenshot_uri END,
           payment_status = CASE WHEN ? = 1 THEN 'pending' ELSE payment_status END,
           info_request_note = CASE WHEN ? = 1 THEN NULL ELSE info_request_note END,
           sync_validation_status = 'validated',
           server_expected_amount = ?,
           price_change_note = NULL,
           sync_status = 'pending',
           updated_at = ?
       WHERE id = ?`,
      nextPlanName,
      nextDurationDays,
      authoritativeAmount,
      nextVpa,
      hasStaleProof ? 1 : 0,
      hasStaleProof ? 1 : 0,
      hasStaleProof ? 1 : 0,
      hasStaleProof ? 1 : 0,
      hasStaleProof ? 1 : 0,
      hasStaleProof ? 1 : 0,
      hasStaleProof ? 1 : 0,
      hasStaleProof ? 1 : 0,
      authoritativeAmount,
      ts,
      raw.id,
    );

    return mapRawPaymentOrder({
      ...raw,
      plan_name: nextPlanName,
      plan_duration_days: nextDurationDays,
      expected_amount: authoritativeAmount,
      merchant_upi_id: nextVpa,
      utr_number: hasStaleProof ? null : raw.utr_number,
      normalized_utr: hasStaleProof ? null : raw.normalized_utr,
      payment_date: hasStaleProof ? null : raw.payment_date,
      payment_time: hasStaleProof ? null : raw.payment_time,
      payer_details: hasStaleProof ? null : raw.payer_details,
      screenshot_uri: hasStaleProof ? null : raw.screenshot_uri,
      payment_status: hasStaleProof ? 'pending' : raw.payment_status,
      info_request_note: hasStaleProof ? null : raw.info_request_note,
      sync_validation_status: 'validated',
      server_expected_amount: authoritativeAmount,
      price_change_note: null,
      sync_status: 'pending',
      updated_at: ts,
    });
  });
}

export interface ShopSyncResult {
  syncedShops: number;
  syncedRegistrations: number;
  blockedShopIds: Set<string>;
  shopErrors?: Map<string, string>;
}

interface CloudPaymentOrderSnapshot {
  id: string;
  order_id?: string;
  payment_status: PaymentOrderStatus;
  utr_number?: string | null;
  normalized_utr?: string | null;
  submitted_amount?: number;
  expected_amount?: number;
  payment_date?: string | null;
  payment_time?: string | null;
  payer_details?: string | null;
  screenshot_uri?: string | null;
  info_request_note?: string | null;
  rejection_reason?: string | null;
  verified_by?: string | null;
  verified_at?: string | null;
  updated_at?: string;
}

export async function syncPendingShopRegistrations(): Promise<ShopSyncResult> {
  const blockedShopIds = new Set<string>();
  const shopErrors = new Map<string, string>();
  if (!isSupabaseConfigured) {
    return { syncedShops: 0, syncedRegistrations: 0, blockedShopIds, shopErrors };
  }

  let online = false;
  try {
    const net = await Network.getNetworkStateAsync();
    online = Boolean(net.isConnected && net.isInternetReachable !== false);
  } catch {
    online = false;
  }
  if (!online) {
    return { syncedShops: 0, syncedRegistrations: 0, blockedShopIds, shopErrors };
  }

  const supabase = getSupabase();
  if (!supabase) {
    return { syncedShops: 0, syncedRegistrations: 0, blockedShopIds, shopErrors };
  }

  const { data: sessionData } = await supabase.auth.getSession();
  const userId = sessionData?.session?.user?.id;
  if (!userId) {
    return { syncedShops: 0, syncedRegistrations: 0, blockedShopIds, shopErrors };
  }

  const db = await getDatabase();
  const pendingShops = await db.getAllAsync<ShopRecord>(
    `SELECT * FROM shops WHERE COALESCE(sync_status, 'pending') IN ('pending', 'failed') ORDER BY created_at ASC`,
  );
  const pendingRegs = await db.getAllAsync<ShopRegistrationRecord>(
    `SELECT * FROM shop_registrations WHERE COALESCE(sync_status, 'pending') IN ('pending', 'failed') ORDER BY created_at ASC`,
  );

  let syncedShops = 0;
  let syncedRegistrations = 0;
  const ts = nowIso();

  for (const shop of pendingShops) {
    const effectiveOwnerId = shop.owner_user_id || (shop.registered_by_role === 'self' ? userId : null);
    const effectiveRegById = shop.registered_by_id || effectiveOwnerId || userId;

    try {
      // Prerequisite Step 0: Ensure referenced business exists on Supabase before syncing shop
      if (shop.business_id) {
        const { data: cloudBiz, error: bizFetchErr } = await supabase
          .from('businesses')
          .select('id, owner_id, deleted_at')
          .eq('id', shop.business_id)
          .maybeSingle();

        if (bizFetchErr) {
          throw new Error(bizFetchErr.message);
        }

        if (cloudBiz?.deleted_at) {
          throw new Error('Referenced business has been deleted on cloud; shop sync blocked.');
        }

        if (!cloudBiz?.id) {
          const localBiz = await db.getFirstAsync<Record<string, unknown>>(
            'SELECT * FROM businesses WHERE id = ? AND deleted_at IS NULL',
            shop.business_id,
          );
          if (!localBiz) {
            throw new Error(
              'Missing cloud business prerequisite: referenced business must sync before shop.',
            );
          }

          const bizPayload: Record<string, unknown> = { ...localBiz };
          delete bizPayload.sync_status;
          if (!bizPayload.owner_id && effectiveOwnerId) {
            bizPayload.owner_id = effectiveOwnerId;
          }
          if (bizPayload.owner_id && bizPayload.owner_id !== userId) {
            throw new Error(
              'Local business belongs to a different account. Sign in with the business owner account or create a new business.',
            );
          }

          let { error: bizUpsertErr } = await supabase
            .from('businesses')
            .upsert(bizPayload, { onConflict: 'id' });

          // Self-heal missing public.profiles row if an auth account existed without its profile record (FK 23503)
          if (bizUpsertErr?.code === '23503' && sessionData.session?.user) {
            const authUser = sessionData.session.user;
            const { error: profileErr } = await supabase
              .from('profiles')
              .upsert(
                {
                  id: userId,
                  full_name: String(
                    authUser.user_metadata?.full_name ?? bizPayload.owner_name ?? '',
                  ),
                  email: authUser.email ?? (bizPayload.email as string | null) ?? null,
                  phone: authUser.phone ?? (bizPayload.phone as string | null) ?? null,
                },
                { onConflict: 'id', ignoreDuplicates: true },
              );
            if (!profileErr) {
              const retryBiz = await supabase
                .from('businesses')
                .upsert(bizPayload, { onConflict: 'id' });
              bizUpsertErr = retryBiz.error;
            }
          }

          if (bizUpsertErr) {
            throw new Error(`Business sync prerequisite failed: ${bizUpsertErr.message}`);
          }

          await db.runAsync(
            `UPDATE businesses SET sync_status = 'synced', updated_at = ? WHERE id = ? AND updated_at = ?`,
            ts,
            shop.business_id,
            String(localBiz.updated_at ?? ''),
          );
          await db.runAsync(
            `DELETE FROM sync_outbox WHERE table_name = 'businesses' AND record_id = ?`,
            shop.business_id,
          );
        }
      }

      const { data: existingCloudShop, error: fetchErr } = await supabase
        .from('shops')
        .select('id, account_status')
        .eq('id', shop.id)
        .maybeSingle();

      if (fetchErr) {
        throw new Error(fetchErr.message);
      }

      if (existingCloudShop?.id) {
        if (existingCloudShop.account_status === 'suspended') {
          blockedShopIds.add(shop.id);
        }
        await db.runAsync(
          `UPDATE shops SET sync_status = 'synced', sync_error = NULL, updated_at = ? WHERE id = ?`,
          ts,
          shop.id,
        );
        syncedShops += 1;
        continue;
      }

      const shopPayload = {
        id: shop.id,
        shop_code: shop.shop_code,
        business_id: shop.business_id,
        owner_user_id: effectiveOwnerId,
        shop_name: shop.shop_name,
        owner_name: shop.owner_name,
        phone: shop.phone,
        email: shop.email,
        category: shop.category,
        address: shop.address,
        gstin: shop.gstin,
        registered_by_id: effectiveRegById,
        registered_by_name: shop.registered_by_name,
        registered_by_role: shop.registered_by_role,
        registration_date: shop.registration_date,
        account_status: 'active',
        login_status: 'active',
        trial_started_at: null,
        trial_expires_at: null,
        device_fingerprint: shop.device_fingerprint,
        created_at: shop.created_at,
        updated_at: shop.updated_at,
      };

      const { error: insErr } = await supabase.from('shops').insert(shopPayload);
      if (insErr) {
        if (insErr.code === '23505') {
          const { data: recheck } = await supabase
            .from('shops')
            .select('id, account_status')
            .eq('id', shop.id)
            .maybeSingle();
          if (recheck?.id) {
            if (recheck.account_status === 'suspended') blockedShopIds.add(shop.id);
            await db.runAsync(
              `UPDATE shops SET sync_status = 'synced', sync_error = NULL, updated_at = ? WHERE id = ?`,
              ts,
              shop.id,
            );
            syncedShops += 1;
            continue;
          }
          // Unique shop_code collision with another device -> regenerate collision-safe code & retry once
          if (insErr.message.includes('shop_code')) {
            const safeShopCode = `${shop.shop_code}-${shop.id.slice(0, 4).toUpperCase()}`;
            const { error: retryErr } = await supabase
              .from('shops')
              .insert({ ...shopPayload, shop_code: safeShopCode });
            if (!retryErr) {
              await db.runAsync(
                `UPDATE shops
                 SET shop_code = ?,
                     owner_user_id = COALESCE(owner_user_id, ?),
                     registered_by_id = COALESCE(registered_by_id, ?),
                     sync_status = 'synced',
                     sync_error = NULL,
                     updated_at = ?
                 WHERE id = ?`,
                safeShopCode,
                effectiveOwnerId,
                effectiveRegById,
                ts,
                shop.id,
              );
              syncedShops += 1;
              continue;
            }
          }
        }
        throw new Error(insErr.message);
      }

      await db.runAsync(
        `UPDATE shops
         SET owner_user_id = COALESCE(owner_user_id, ?),
             registered_by_id = COALESCE(registered_by_id, ?),
             sync_status = 'synced',
             sync_error = NULL,
             updated_at = ?
         WHERE id = ?`,
        effectiveOwnerId,
        effectiveRegById,
        ts,
        shop.id,
      );
      syncedShops += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Shop sync failed';
      blockedShopIds.add(shop.id);
      shopErrors.set(shop.id, msg);
      await db.runAsync(
        `UPDATE shops SET sync_status = 'failed', sync_error = ?, updated_at = ? WHERE id = ?`,
        msg,
        ts,
        shop.id,
      );
    }
  }

  for (const reg of pendingRegs) {
    if (blockedShopIds.has(reg.shop_id)) {
      continue;
    }
    const effectiveRegById = reg.registered_by_id || userId;
    try {
      const { data: existingCloudReg, error: regFetchErr } = await supabase
        .from('shop_registrations')
        .select('id, status')
        .eq('id', reg.id)
        .maybeSingle();

      if (regFetchErr) {
        throw new Error(regFetchErr.message);
      }

      if (existingCloudReg?.id) {
        await db.runAsync(
          `UPDATE shop_registrations SET sync_status = 'synced', sync_error = NULL, updated_at = ? WHERE id = ?`,
          ts,
          reg.id,
        );
        syncedRegistrations += 1;
        continue;
      }

      const regPayload = {
        id: reg.id,
        registration_code: reg.registration_code,
        shop_id: reg.shop_id,
        shop_name: reg.shop_name,
        owner_name: reg.owner_name,
        phone: reg.phone,
        email: reg.email,
        category: reg.category,
        address: reg.address,
        gstin: reg.gstin,
        registered_by_id: effectiveRegById,
        registered_by_name: reg.registered_by_name,
        registered_by_role: reg.registered_by_role,
        duplicate_check_status: reg.duplicate_check_status,
        duplicate_match_notes: reg.duplicate_match_notes,
        status: 'pending',
        info_request_message: reg.info_request_message,
        reviewed_by: null,
        reviewed_at: null,
        rejection_reason: null,
        created_at: reg.created_at,
        updated_at: reg.updated_at,
      };

      const { error: regInsErr } = await supabase.from('shop_registrations').insert(regPayload);
      if (regInsErr) {
        if (regInsErr.code === '23505' && regInsErr.message.includes('registration_code')) {
          const safeRegCode = `${reg.registration_code}-${reg.id.slice(0, 4).toUpperCase()}`;
          const { error: retryErr } = await supabase
            .from('shop_registrations')
            .insert({ ...regPayload, registration_code: safeRegCode });
          if (!retryErr) {
            await db.runAsync(
              `UPDATE shop_registrations
               SET registration_code = ?,
                   registered_by_id = COALESCE(registered_by_id, ?),
                   sync_status = 'synced',
                   sync_error = NULL,
                   updated_at = ?
               WHERE id = ?`,
              safeRegCode,
              effectiveRegById,
              ts,
              reg.id,
            );
            syncedRegistrations += 1;
            continue;
          }
        }
        throw new Error(regInsErr.message);
      }

      await db.runAsync(
        `UPDATE shop_registrations
         SET registered_by_id = COALESCE(registered_by_id, ?),
             sync_status = 'synced',
             sync_error = NULL,
             updated_at = ?
         WHERE id = ?`,
        effectiveRegById,
        ts,
        reg.id,
      );
      syncedRegistrations += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Registration sync failed';
      blockedShopIds.add(reg.shop_id);
      if (!shopErrors.has(reg.shop_id)) {
        shopErrors.set(reg.shop_id, msg);
      }
      await db.runAsync(
        `UPDATE shop_registrations SET sync_status = 'failed', sync_error = ?, updated_at = ? WHERE id = ?`,
        msg,
        ts,
        reg.id,
      );
    }
  }

  return { syncedShops, syncedRegistrations, blockedShopIds, shopErrors };
}

function doesCloudProofMatchLocal(cloud: CloudPaymentOrderSnapshot, local: PaymentOrderRecord): boolean {
  const cloudUtr = normalizeUtr(cloud.utr_number ?? cloud.normalized_utr);
  const localUtr = normalizeUtr(local.utr_number ?? local.normalized_utr);
  const sameAmount = Math.abs(Number(cloud.submitted_amount ?? 0) - local.submitted_amount) < 0.01;
  return cloudUtr === localUtr && sameAmount && cloud.payment_status === local.payment_status;
}

async function reconcileOrderWithCloudSnapshot(
  db: Awaited<ReturnType<typeof getDatabase>>,
  order: PaymentOrderRecord,
  cloudRow: CloudPaymentOrderSnapshot,
  ts: string,
): Promise<'synced' | 'conflict_preserved'> {
  if (cloudRow.payment_status === 'verified' || cloudRow.payment_status === 'rejected') {
    // Cloud Admin verification/rejection is authoritative
    await db.runAsync(
      `UPDATE payment_orders
       SET payment_status = ?,
           utr_number = COALESCE(?, utr_number),
           normalized_utr = COALESCE(?, normalized_utr),
           submitted_amount = COALESCE(?, submitted_amount),
           expected_amount = COALESCE(?, expected_amount),
           verified_by = COALESCE(?, verified_by),
           verified_at = COALESCE(?, verified_at),
           rejection_reason = COALESCE(?, rejection_reason),
           info_request_note = COALESCE(?, info_request_note),
           sync_validation_status = 'synced',
           price_change_note = NULL,
           sync_status = 'synced',
           updated_at = ?
       WHERE id = ? AND updated_at = ?`,
      cloudRow.payment_status,
      cloudRow.utr_number ?? null,
      cloudRow.normalized_utr ?? normalizeUtr(cloudRow.utr_number) ?? null,
      cloudRow.submitted_amount ?? null,
      cloudRow.expected_amount ?? null,
      cloudRow.verified_by ?? null,
      cloudRow.verified_at ?? null,
      cloudRow.rejection_reason ?? null,
      cloudRow.info_request_note ?? null,
      ts,
      order.id,
      order.updated_at,
    );
    return 'synced';
  }

  if (cloudRow.payment_status === 'under_review') {
    // Cloud row is locked under_review by RLS; NEVER send an UPDATE/upsert that RLS rejects.
    if (doesCloudProofMatchLocal(cloudRow, order)) {
      await db.runAsync(
        `UPDATE payment_orders
         SET sync_validation_status = 'synced',
             server_expected_amount = COALESCE(?, server_expected_amount),
             price_change_note = NULL,
             sync_status = 'synced',
             updated_at = ?
         WHERE id = ? AND updated_at = ?`,
        cloudRow.expected_amount ?? order.expected_amount,
        ts,
        order.id,
        order.updated_at,
      );
      return 'synced';
    }

    // Newer/conflicting local customer edit occurred during in-flight lock: preserve customer's local edit safely!
    const cloudUtrDisplay = cloudRow.utr_number ? ` (Cloud UTR: ${cloudRow.utr_number})` : '';
    await db.runAsync(
      `UPDATE payment_orders
       SET sync_status = 'failed',
           sync_validation_status = 'synced',
           price_change_note = ?,
           updated_at = ?
       WHERE id = ? AND updated_at = ?`,
      `Order is already under Admin review on server${cloudUtrDisplay}. Your local edit was preserved and was not overwritten; wait for Admin review or Info Requested before re-submitting.`,
      ts,
      order.id,
      order.updated_at,
    );
    return 'conflict_preserved';
  }

  return 'synced';
}

let activePaymentOrderSyncPromise: Promise<PaymentOrderSyncResult> | null = null;

export async function syncPendingPaymentOrders(): Promise<PaymentOrderSyncResult> {
  if (activePaymentOrderSyncPromise) {
    return activePaymentOrderSyncPromise;
  }

  activePaymentOrderSyncPromise = runSyncPendingPaymentOrdersInternal().finally(() => {
    activePaymentOrderSyncPromise = null;
  });

  return activePaymentOrderSyncPromise;
}

async function runSyncPendingPaymentOrdersInternal(): Promise<PaymentOrderSyncResult> {
  if (!isSupabaseConfigured) {
    return {
      status: 'unconfigured',
      synced: 0,
      mismatched: 0,
      skipped: 0,
      mismatchedOrders: [],
      error: 'Cloud sync is not configured.',
    };
  }

  let online = false;
  try {
    const net = await Network.getNetworkStateAsync();
    online = Boolean(net.isConnected && net.isInternetReachable !== false);
  } catch {
    online = false;
  }
  if (!online) {
    return {
      status: 'offline',
      synced: 0,
      mismatched: 0,
      skipped: 0,
      mismatchedOrders: [],
      error: 'Device is offline. Payment request is saved locally and will sync when online.',
    };
  }

  const supabase = getSupabase();
  if (!supabase) {
    return {
      status: 'unconfigured',
      synced: 0,
      mismatched: 0,
      skipped: 0,
      mismatchedOrders: [],
      error: 'Supabase client is unavailable.',
    };
  }

  const { data: sessionData } = await supabase.auth.getSession();
  if (!sessionData?.session) {
    return {
      status: 'unconfigured',
      synced: 0,
      mismatched: 0,
      skipped: 0,
      mismatchedOrders: [],
      error: 'Cloud sign-in session not active. Sign in online to sync payment requests to Super Admin.',
    };
  }

  // Prerequisite Step: sync pending shops & shop_registrations BEFORE any payment_orders
  const shopSync = await syncPendingShopRegistrations();
  await syncPendingSupportTickets().catch(() => undefined);

  const db = await getDatabase();
  const pendingRows = await db.getAllAsync<Omit<PaymentOrderRecord, 'is_renewal'> & { is_renewal: number }>(
    `SELECT * FROM payment_orders
     WHERE COALESCE(sync_status, 'pending') IN ('pending', 'failed')
       AND payment_status IN ('pending', 'under_review', 'info_requested')
     ORDER BY created_at ASC`,
  );

  if (pendingRows.length === 0) {
    return { status: 'synced', synced: 0, mismatched: 0, skipped: 0, mismatchedOrders: [], error: null };
  }

  const refresh = await refreshPricingPlansFromSupabase();
  if (!refresh.refreshed) {
    return {
      status: 'offline',
      synced: 0,
      mismatched: 0,
      skipped: pendingRows.length,
      mismatchedOrders: [],
      error: refresh.error || 'Unable to verify server pricing right now.',
    };
  }

  const planMap = new Map(refresh.plans.map((p) => [p.id, p]));
  const verifiedCloudShopIds = new Set<string>();
  let synced = 0;
  let mismatched = 0;
  let skipped = 0;
  let lastError: string | null = null;
  const mismatchedOrders: PaymentOrderRecord[] = [];
  const ts = nowIso();

  for (const raw of pendingRows) {
    const order = mapRawPaymentOrder(raw);
    const serverPlan = planMap.get(order.plan_id);

    if (!serverPlan) {
      lastError = 'Selected pricing plan is inactive or unavailable on server.';
      await db.runAsync(
        `UPDATE payment_orders
         SET sync_status = 'failed',
             price_change_note = ?,
             updated_at = ?
         WHERE id = ? AND updated_at = ?`,
        lastError,
        ts,
        order.id,
        order.updated_at,
      );
      skipped += 1;
      continue;
    }

    // Verify shop prerequisite is present & active in cloud before attempting payment_orders insert
    if (shopSync.blockedShopIds.has(order.shop_id)) {
      const shopErrDetail = shopSync.shopErrors?.get(order.shop_id);
      const nextNote = shopErrDetail
        ? `Waiting for shop registration to sync before uploading payment order: ${shopErrDetail}`
        : order.sync_validation_status === 'awaiting_server_validation' || !order.price_change_note
          ? 'Waiting for shop registration to sync before uploading payment order.'
          : order.price_change_note;
      lastError = nextNote;
      await db.runAsync(
        `UPDATE payment_orders
         SET sync_status = 'pending',
             price_change_note = ?,
             updated_at = ?
         WHERE id = ? AND updated_at = ?`,
        nextNote,
        ts,
        order.id,
        order.updated_at,
      );
      skipped += 1;
      continue;
    }

    if (!verifiedCloudShopIds.has(order.shop_id)) {
      try {
        const { data: cloudShop, error: shopCheckErr } = await supabase
          .from('shops')
          .select('id, account_status')
          .eq('id', order.shop_id)
          .maybeSingle();

        if (shopCheckErr || !cloudShop?.id || cloudShop.account_status === 'suspended') {
          shopSync.blockedShopIds.add(order.shop_id);
          lastError =
            shopCheckErr?.message ||
            (cloudShop?.account_status === 'suspended'
              ? 'Shop account is suspended on cloud.'
              : 'Cloud shop record missing or inactive; waiting for shop sync.');
          await db.runAsync(
            `UPDATE shops SET sync_status = 'pending', updated_at = ? WHERE id = ?`,
            ts,
            order.shop_id,
          );
          await db.runAsync(
            `UPDATE payment_orders
             SET sync_status = 'pending',
                 price_change_note = COALESCE(price_change_note, ?),
                 updated_at = ?
             WHERE id = ? AND updated_at = ?`,
            lastError,
            ts,
            order.id,
            order.updated_at,
          );
          skipped += 1;
          continue;
        }
        verifiedCloudShopIds.add(order.shop_id);
      } catch (err) {
        lastError = err instanceof Error ? err.message : 'Unable to verify cloud shop prerequisite.';
        skipped += 1;
        continue;
      }
    }

    const expectedDiffers =
      Math.abs(serverPlan.price_inr - order.expected_amount) >= 0.01 ||
      serverPlan.duration_days !== order.plan_duration_days;
    const paidSubmittedDiffers =
      Boolean(order.utr_number) && Math.abs(serverPlan.price_inr - order.submitted_amount) >= 0.01;

    if (
      order.sync_validation_status === 'price_mismatch_confirmation_required' ||
      expectedDiffers ||
      paidSubmittedDiffers
    ) {
      const note = paidSubmittedDiffers
        ? `Plan price on server is ₹${serverPlan.price_inr.toFixed(2)}, whereas your submitted amount is ₹${order.submitted_amount.toFixed(2)}. Please confirm the updated price and submit a valid payment/UTR.`
        : `Plan price changed on server from ₹${order.expected_amount.toFixed(2)} to ₹${serverPlan.price_inr.toFixed(2)}. Please confirm the updated price before paying or submitting UTR.`;

      await db.runAsync(
        `UPDATE payment_orders
         SET sync_validation_status = 'price_mismatch_confirmation_required',
             server_expected_amount = ?,
             price_change_note = ?,
             sync_status = 'pending',
             updated_at = ?
         WHERE id = ? AND updated_at = ?`,
        serverPlan.price_inr,
        note,
        ts,
        order.id,
        order.updated_at,
      );
      mismatched += 1;
      mismatchedOrders.push({
        ...order,
        sync_validation_status: 'price_mismatch_confirmation_required',
        server_expected_amount: serverPlan.price_inr,
        price_change_note: note,
        updated_at: ts,
      });
      continue;
    }

    // Fetch existing cloud order snapshot so retries reconcile cleanly without violating RLS on under_review/verified
    let existingCloud: CloudPaymentOrderSnapshot | null = null;
    try {
      const { data: cloudRow } = await supabase
        .from('payment_orders')
        .select(
          'id, order_id, payment_status, utr_number, normalized_utr, submitted_amount, expected_amount, payment_date, payment_time, payer_details, screenshot_uri, info_request_note, rejection_reason, verified_by, verified_at, updated_at',
        )
        .eq('id', order.id)
        .maybeSingle();
      existingCloud = (cloudRow as CloudPaymentOrderSnapshot | null) ?? null;
    } catch {
      existingCloud = null;
    }

    if (
      existingCloud &&
      (existingCloud.payment_status === 'verified' ||
        existingCloud.payment_status === 'rejected' ||
        existingCloud.payment_status === 'under_review')
    ) {
      const outcome = await reconcileOrderWithCloudSnapshot(db, order, existingCloud, ts);
      if (outcome === 'synced') synced += 1;
      else {
        lastError = 'Order is already under Admin review on server; local edit was preserved.';
        skipped += 1;
      }
      continue;
    }

    const effectiveVpa = refresh.serverVpa || order.merchant_upi_id;
    const cloudInsertPayload = {
      id: order.id,
      order_id: order.order_id,
      shop_id: order.shop_id,
      shop_name: order.shop_name,
      customer_name: order.customer_name,
      phone: order.phone,
      plan_id: order.plan_id,
      plan_name: serverPlan.name,
      plan_duration_days: serverPlan.duration_days,
      expected_amount: serverPlan.price_inr,
      submitted_amount: order.submitted_amount,
      merchant_upi_id: effectiveVpa,
      utr_number: order.utr_number,
      payment_date: order.payment_date,
      payment_time: order.payment_time,
      payer_details: order.payer_details,
      screenshot_uri: order.screenshot_uri,
      payment_status: order.payment_status,
      is_renewal: order.is_renewal,
      info_request_note: null,
      created_at: order.created_at,
      updated_at: order.updated_at,
    };

    let syncErr: { code?: string; message: string } | null = null;
    try {
      if (existingCloud) {
        // Cloud row is 'pending' or 'info_requested': safe UPDATE touching only allowed mutable proof fields
        // Do NOT send info_request_note; guard_payment_order_mutation forbids non-admins from altering it.
        const updatePayload = {
          utr_number: order.utr_number,
          submitted_amount: order.submitted_amount,
          payment_date: order.payment_date,
          payment_time: order.payment_time,
          payer_details: order.payer_details,
          screenshot_uri: order.screenshot_uri,
          payment_status: order.payment_status,
          updated_at: order.updated_at,
        };
        const res = await supabase
          .from('payment_orders')
          .update(updatePayload)
          .eq('id', order.id)
          .eq('shop_id', order.shop_id);
        syncErr = res.error;
      } else {
        const res = await supabase.from('payment_orders').insert(cloudInsertPayload);
        syncErr = res.error;

        // If duplicate primary key or order_id occurred, reconcile idempotently or re-allocate order_id
        if (syncErr?.code === '23505') {
          const { data: conflictRow } = await supabase
            .from('payment_orders')
            .select(
              'id, order_id, payment_status, utr_number, normalized_utr, submitted_amount, expected_amount, payment_date, payment_time, payer_details, screenshot_uri, info_request_note, rejection_reason, verified_by, verified_at, updated_at',
            )
            .eq('id', order.id)
            .maybeSingle();

          if (conflictRow) {
            const outcome = await reconcileOrderWithCloudSnapshot(
              db,
              order,
              conflictRow as CloudPaymentOrderSnapshot,
              ts,
            );
            if (outcome === 'synced') synced += 1;
            else skipped += 1;
            continue;
          }

          if (syncErr.message.includes('order_id') && !syncErr.message.includes('utr')) {
            const safeOrderId = `${order.order_id}-${order.id.slice(0, 4).toUpperCase()}`;
            const retryRes = await supabase
              .from('payment_orders')
              .insert({ ...cloudInsertPayload, order_id: safeOrderId });
            if (!retryRes.error) {
              await db.runAsync(
                `UPDATE payment_orders
                 SET order_id = ?,
                     merchant_upi_id = ?,
                     expected_amount = ?,
                     server_expected_amount = ?,
                     sync_validation_status = 'synced',
                     price_change_note = NULL,
                     sync_status = 'synced',
                     updated_at = ?
                 WHERE id = ? AND updated_at = ?`,
                safeOrderId,
                effectiveVpa,
                serverPlan.price_inr,
                serverPlan.price_inr,
                ts,
                order.id,
                order.updated_at,
              );
              synced += 1;
              continue;
            }
            syncErr = retryRes.error;
          }
        }
      }
    } catch (err) {
      syncErr = { message: err instanceof Error ? err.message : 'Network error during payment order sync.' };
    }

    if (syncErr) {
      const errMsg =
        syncErr.code === '23505'
          ? 'Duplicate UTR or order ID detected on server.'
          : syncErr.message;
      lastError = errMsg;
      await db.runAsync(
        `UPDATE payment_orders
         SET sync_status = 'failed',
             price_change_note = ?,
             updated_at = ?
         WHERE id = ? AND updated_at = ?`,
        errMsg,
        ts,
        order.id,
        order.updated_at,
      );
      skipped += 1;
      continue;
    }

    // Optimistic lock guard: do not mark synced if customer modified the local order while request was in flight
    await db.runAsync(
      `UPDATE payment_orders
       SET merchant_upi_id = ?,
           sync_validation_status = 'synced',
           server_expected_amount = ?,
           price_change_note = NULL,
           sync_status = 'synced',
           updated_at = ?
       WHERE id = ? AND updated_at = ?`,
      effectiveVpa,
      serverPlan.price_inr,
      ts,
      order.id,
      order.updated_at,
    );
    synced += 1;
  }

  return {
    status:
      mismatched > 0
        ? 'mismatch_confirmation_required'
        : skipped > 0
          ? 'partial'
          : 'synced',
    synced,
    mismatched,
    skipped,
    mismatchedOrders,
    error: lastError,
  };
}

export async function submitPaymentOrderProof(params: {
  paymentOrderId: string;
  utrNumber: string;
  submittedAmount: number;
  paymentDate: string;
  paymentTime: string;
  payerDetails?: string | null;
  screenshotUri?: string | null;
}): Promise<PaymentOrderRecord> {
  if (!isValidUtrFormat(params.utrNumber)) {
    throw new Error('Enter a valid 8-30 character alphanumeric UPI UTR / reference number.');
  }
  if (!Number.isFinite(params.submittedAmount) || params.submittedAmount <= 0) {
    throw new Error('Submitted payment amount must be positive.');
  }

  const normalized = normalizeUtr(params.utrNumber);
  const rl = await consumeRateLimitAttempt('utr_submission', params.paymentOrderId);
  if (!rl.allowed) {
    throw new Error(`Too many UTR submission attempts. Please wait ${rl.retryAfterSeconds}s.`);
  }

  // If online and this order was created offline, validate server pricing BEFORE accepting UTR submission
  const preCheckDb = await getDatabase();
  const preCheckOrder = await preCheckDb.getFirstAsync<
    Omit<PaymentOrderRecord, 'is_renewal'> & { is_renewal: number }
  >('SELECT * FROM payment_orders WHERE id = ?', params.paymentOrderId);

  if (preCheckOrder?.sync_validation_status === 'awaiting_server_validation') {
    await syncPendingPaymentOrders().catch(() => undefined);
  }

  const ts = nowIso();

  return withDbTransaction(async (txn) => {
    const order = await txn.getFirstAsync<Omit<PaymentOrderRecord, 'is_renewal'> & { is_renewal: number }>(
      'SELECT * FROM payment_orders WHERE id = ?',
      params.paymentOrderId,
    );
    if (!order) throw new Error('Payment order not found.');
    if (order.payment_status === 'verified') {
      throw new Error('This payment order is already verified.');
    }
    if (order.payment_status === 'rejected') {
      throw new Error('This payment order was rejected. Please create a new order.');
    }
    if (
      order.payment_status === 'under_review' &&
      (order.sync_status === 'synced' || order.sync_validation_status === 'synced')
    ) {
      throw new Error(
        'This payment proof is already under Super Admin review on the server and cannot be edited unless more info is requested.',
      );
    }
    if (order.sync_validation_status === 'price_mismatch_confirmation_required') {
      throw new Error(
        order.price_change_note ||
          `Plan price changed on server to ₹${Number(order.server_expected_amount ?? order.expected_amount).toFixed(2)}. Please confirm the updated price before submitting payment.`,
      );
    }

    await txn.runAsync(
      `UPDATE payment_orders
       SET utr_number = ?, normalized_utr = ?, submitted_amount = ?, payment_date = ?, payment_time = ?,
           payer_details = ?, screenshot_uri = ?, payment_status = 'under_review',
           sync_status = 'pending', updated_at = ?
       WHERE id = ?`,
      params.utrNumber.trim(),
      normalized,
      params.submittedAmount,
      params.paymentDate.trim(),
      params.paymentTime.trim(),
      params.payerDetails?.trim() || null,
      params.screenshotUri?.trim() || null,
      ts,
      order.id,
    );

    return mapRawPaymentOrder({
      ...order,
      utr_number: params.utrNumber.trim(),
      normalized_utr: normalized,
      submitted_amount: params.submittedAmount,
      payment_date: params.paymentDate.trim(),
      payment_time: params.paymentTime.trim(),
      payer_details: params.payerDetails?.trim() || null,
      screenshot_uri: params.screenshotUri?.trim() || null,
      payment_status: 'under_review',
      sync_status: 'pending',
      updated_at: ts,
    });
  });
}

export async function getPaymentOrderById(paymentOrderId: string): Promise<PaymentOrderRecord | null> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<Omit<PaymentOrderRecord, 'is_renewal'> & { is_renewal: number }>(
    'SELECT * FROM payment_orders WHERE id = ?',
    paymentOrderId,
  );
  return row ? mapRawPaymentOrder(row) : null;
}

export async function listPaymentOrdersPage(params: {
  page?: number;
  pageSize?: number;
  statusFilter?: PaymentOrderStatus | 'all';
  search?: string;
} = {}): Promise<PagedAdminResult<PaymentOrderRecord>> {
  const page = Math.max(0, params.page ?? 0);
  const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 25));

  if (await shouldUseCloudAdmin()) {
    try {
      return await fetchCloudPaymentOrdersPage({
        page,
        pageSize,
        statusFilter: params.statusFilter,
        search: params.search,
      });
    } catch (err) {
      if (!isCloudNetworkError(err) || !canServeOfflineAdminCache()) throw err;
    }
  }

  const db = await getDatabase();
  const rows =
    params.statusFilter && params.statusFilter !== 'all'
      ? await db.getAllAsync<Omit<PaymentOrderRecord, 'is_renewal'> & { is_renewal: number }>(
          'SELECT * FROM payment_orders WHERE payment_status = ? ORDER BY created_at DESC',
          params.statusFilter,
        )
      : await db.getAllAsync<Omit<PaymentOrderRecord, 'is_renewal'> & { is_renewal: number }>(
          'SELECT * FROM payment_orders ORDER BY created_at DESC',
        );

  const mapped = rows.map(mapRawPaymentOrder);
  const q = (params.search ?? '').trim().toLowerCase();
  const filtered = q
    ? mapped.filter(
        (o) =>
          o.order_id.toLowerCase().includes(q) ||
          (o.utr_number ?? '').toLowerCase().includes(q) ||
          o.shop_name.toLowerCase().includes(q) ||
          o.customer_name.toLowerCase().includes(q) ||
          o.phone.toLowerCase().includes(q),
      )
    : mapped;

  const items = filtered.slice(page * pageSize, page * pageSize + pageSize);
  return {
    items,
    totalCount: filtered.length,
    page,
    pageSize,
    hasMore: (page + 1) * pageSize < filtered.length,
    source: 'sqlite_cache',
    warning: (await shouldUseCloudAdmin())
      ? 'Offline — showing cached payment orders.'
      : undefined,
  };
}

export async function listPaymentOrders(statusFilter?: PaymentOrderStatus | 'all'): Promise<PaymentOrderRecord[]> {
  const res = await listPaymentOrdersPage({ page: 0, pageSize: 100, statusFilter });
  return res.items;
}

export async function findDuplicateUtrOrders(utrNumber: string | null | undefined, excludeOrderId?: string): Promise<PaymentOrderRecord[]> {
  const norm = normalizeUtr(utrNumber);
  if (!norm) return [];
  if (await shouldUseCloudAdmin()) {
    try {
      return await fetchCloudDuplicateUtrOrders(utrNumber, excludeOrderId);
    } catch (err) {
      if (!isCloudNetworkError(err) || !canServeOfflineAdminCache()) throw err;
    }
  }
  const db = await getDatabase();
  const rows = excludeOrderId
    ? await db.getAllAsync<Omit<PaymentOrderRecord, 'is_renewal'> & { is_renewal: number }>(
        'SELECT * FROM payment_orders WHERE normalized_utr = ? AND id <> ? ORDER BY created_at DESC',
        norm,
        excludeOrderId,
      )
    : await db.getAllAsync<Omit<PaymentOrderRecord, 'is_renewal'> & { is_renewal: number }>(
        'SELECT * FROM payment_orders WHERE normalized_utr = ? ORDER BY created_at DESC',
        norm,
      );
  return rows.map((r) => ({ ...r, is_renewal: Boolean(r.is_renewal) }));
}

export async function approveAndActivatePaymentOrder(params: {
  actor: AdminActor;
  paymentOrderId: string;
}): Promise<{ license: LicenseRecord; renewal: LicenseRenewalRecord }> {
  assertAdminAction(params.actor, 'approve_payment');
  assertAdminAction(params.actor, 'activate_license');
  if (await shouldUseCloudAdmin()) {
    return approveCloudPaymentOrderAndActivate(params.paymentOrderId);
  }
  const ts = nowIso();

  return withDbTransaction(async (txn) => {
    const rawOrder = await txn.getFirstAsync<Omit<PaymentOrderRecord, 'is_renewal'> & { is_renewal: number }>(
      'SELECT * FROM payment_orders WHERE id = ?',
      params.paymentOrderId,
    );
    if (!rawOrder) throw new Error('Payment order not found.');

    if (rawOrder.payment_status === 'verified') {
      throw new Error('Payment order has already been verified and activated.');
    }

    if (rawOrder.payment_status === 'rejected') {
      throw new Error('Rejected payment order cannot be activated without a new verified submission.');
    }

    if (!isValidUtrFormat(rawOrder.utr_number)) {
      throw new Error('A valid UTR / transaction reference is required before verification.');
    }

    const normUtr = normalizeUtr(rawOrder.utr_number);
    if (!normUtr) {
      throw new Error('Valid UTR number is required.');
    }

    if (Math.round(rawOrder.submitted_amount * 100) !== Math.round(rawOrder.expected_amount * 100)) {
      throw new Error(
        `Amount mismatch: submitted ₹${rawOrder.submitted_amount} does not match expected plan amount ₹${rawOrder.expected_amount}.`,
      );
    }

    const shop = await txn.getFirstAsync<ShopRecord>('SELECT * FROM shops WHERE id = ?', rawOrder.shop_id);
    if (!shop) throw new Error('Associated shop not found.');
    if (shop.account_status === 'suspended') {
      throw new Error('Shop account is suspended. Reactivate shop or review eligibility before activating a license.');
    }

    // Critical Duplicate UTR Check: cannot approve if already verified OR contested by another pending order without resolving
    const existingVerifiedWithUtr = await txn.getFirstAsync<{ id: string; order_id: string }>(
      "SELECT id, order_id FROM payment_orders WHERE normalized_utr = ? AND payment_status = 'verified' AND id <> ? LIMIT 1",
      normUtr,
      rawOrder.id,
    );

    if (existingVerifiedWithUtr) {
      await txn.runAsync(
        `INSERT INTO payment_verifications
          (id, payment_order_id, order_id, shop_id, utr_number, submitted_amount, expected_amount, outcome, notes, admin_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'duplicate_blocked', ?, ?, ?)`,
        generateId(),
        rawOrder.id,
        rawOrder.order_id,
        rawOrder.shop_id,
        rawOrder.utr_number,
        rawOrder.submitted_amount,
        rawOrder.expected_amount,
        `Blocked duplicate UTR already verified on ${existingVerifiedWithUtr.order_id}`,
        params.actor.id,
        ts,
      );
      throw new Error(
        `Duplicate UTR blocked: UTR ${rawOrder.utr_number} was already verified for Order ${existingVerifiedWithUtr.order_id}.`,
      );
    }

    // Atomic conditional update to prevent duplicate activation on double clicks/races
    const updateRes = await txn.runAsync(
      `UPDATE payment_orders
       SET payment_status = 'verified', verified_by = ?, verified_at = ?, updated_at = ?
       WHERE id = ? AND payment_status IN ('pending', 'under_review', 'info_requested')`,
      params.actor.id,
      ts,
      ts,
      rawOrder.id,
    );
    if (updateRes.changes === 0) {
      throw new Error('Order could not be verified because its status already changed.');
    }

    // Ensure non-trial active/expiring_soon license is checked for stacking
    const latestActiveLicense = await txn.getFirstAsync<LicenseRecord>(
      `SELECT * FROM licenses
       WHERE shop_id = ? AND status IN ('active', 'expiring_soon')
       ORDER BY expiry_date DESC LIMIT 1`,
      rawOrder.shop_id,
    );

    const { startDate, expiryDate, renewalMode } = computeRenewalDates({
      existingExpiryIso: latestActiveLicense?.expiry_date ?? null,
      existingStatus: latestActiveLicense?.status ?? null,
      durationDays: rawOrder.plan_duration_days,
      nowIso: ts,
      isRenewal: Boolean(rawOrder.is_renewal) || Boolean(latestActiveLicense),
    });

    const licenseId = generateId();
    const yr = new Date(ts).getUTCFullYear();
    const licenseCode = `LIC-${yr}-${licenseId.slice(0, 6).toUpperCase()}`;

    const license: LicenseRecord = {
      id: licenseId,
      license_code: licenseCode,
      shop_id: rawOrder.shop_id,
      plan_id: rawOrder.plan_id,
      plan_name: rawOrder.plan_name,
      duration_days: rawOrder.plan_duration_days,
      amount_paid: rawOrder.expected_amount,
      start_date: startDate,
      expiry_date: expiryDate,
      status: 'active',
      payment_order_id: rawOrder.id,
      payment_reference: rawOrder.utr_number,
      activated_by: params.actor.id,
      activated_at: ts,
      suspended_reason: null,
      created_at: ts,
      updated_at: ts,
    };

    await txn.runAsync(
      `INSERT INTO licenses (
        id, license_code, shop_id, plan_id, plan_name, duration_days, amount_paid,
        start_date, expiry_date, status, payment_order_id, payment_reference,
        activated_by, activated_at, suspended_reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      license.id,
      license.license_code,
      license.shop_id,
      license.plan_id,
      license.plan_name,
      license.duration_days,
      license.amount_paid,
      license.start_date,
      license.expiry_date,
      license.status,
      license.payment_order_id,
      license.payment_reference,
      license.activated_by,
      license.activated_at,
      license.created_at,
      license.updated_at,
    );

    const renewal: LicenseRenewalRecord = {
      id: generateId(),
      shop_id: rawOrder.shop_id,
      license_id: license.id,
      payment_order_id: rawOrder.id,
      plan_name: rawOrder.plan_name,
      duration_days: rawOrder.plan_duration_days,
      amount_paid: rawOrder.expected_amount,
      previous_expiry_date: latestActiveLicense?.expiry_date ?? null,
      new_start_date: startDate,
      new_expiry_date: expiryDate,
      renewal_mode: renewalMode,
      reason: `Verified UPI payment ${rawOrder.order_id}`,
      approved_by: params.actor.id,
      created_at: ts,
    };

    await txn.runAsync(
      `INSERT INTO license_renewals (
        id, shop_id, license_id, payment_order_id, plan_name, duration_days, amount_paid,
        previous_expiry_date, new_start_date, new_expiry_date, renewal_mode, reason, approved_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      renewal.id,
      renewal.shop_id,
      renewal.license_id,
      renewal.payment_order_id,
      renewal.plan_name,
      renewal.duration_days,
      renewal.amount_paid,
      renewal.previous_expiry_date,
      renewal.new_start_date,
      renewal.new_expiry_date,
      renewal.renewal_mode,
      renewal.reason,
      renewal.approved_by,
      renewal.created_at,
    );

    const verification: PaymentVerificationRecord = {
      id: generateId(),
      payment_order_id: rawOrder.id,
      order_id: rawOrder.order_id,
      shop_id: rawOrder.shop_id,
      utr_number: rawOrder.utr_number,
      submitted_amount: rawOrder.submitted_amount,
      expected_amount: rawOrder.expected_amount,
      outcome: 'verified',
      notes: 'Manual UPI payment verified by Super Admin',
      admin_id: params.actor.id,
      created_at: ts,
    };

    await txn.runAsync(
      `INSERT INTO payment_verifications
        (id, payment_order_id, order_id, shop_id, utr_number, submitted_amount, expected_amount, outcome, notes, admin_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      verification.id,
      verification.payment_order_id,
      verification.order_id,
      verification.shop_id,
      verification.utr_number,
      verification.submitted_amount,
      verification.expected_amount,
      verification.outcome,
      verification.notes,
      verification.admin_id,
      verification.created_at,
    );

    await txn.runAsync(
      `INSERT INTO admin_activity_logs
        (id, action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason, created_at)
       VALUES (?, 'license_activated', ?, ?, 'payment_order', ?, ?, ?, ?, ?)`,
      generateId(),
      params.actor.id,
      params.actor.label,
      rawOrder.order_id,
      rawOrder.payment_status,
      license.license_code,
      `UTR ${rawOrder.utr_number} | ${renewalMode}`,
      ts,
    );

    return { license, renewal };
  });
}

export async function rejectPaymentOrder(params: {
  actor: AdminActor;
  paymentOrderId: string;
  reason: string;
}): Promise<void> {
  assertAdminAction(params.actor, 'approve_payment');
  if (!params.reason.trim()) throw new Error('Rejection reason is required.');
  if (await shouldUseCloudAdmin()) {
    await rejectCloudPaymentOrder({
      paymentOrderId: params.paymentOrderId,
      reason: params.reason,
    });
    return;
  }
  const ts = nowIso();

  await withDbTransaction(async (txn) => {
    const order = await txn.getFirstAsync<PaymentOrderRecord>(
      'SELECT * FROM payment_orders WHERE id = ?',
      params.paymentOrderId,
    );
    if (!order) throw new Error('Payment order not found.');
    if (order.payment_status === 'verified') {
      throw new Error('Verified payment order cannot be rejected.');
    }

    await txn.runAsync(
      `UPDATE payment_orders
       SET payment_status = 'rejected', rejection_reason = ?, verified_by = ?, verified_at = ?, updated_at = ?
       WHERE id = ?`,
      params.reason.trim(),
      params.actor.id,
      ts,
      ts,
      order.id,
    );

    await txn.runAsync(
      `INSERT INTO payment_verifications
        (id, payment_order_id, order_id, shop_id, utr_number, submitted_amount, expected_amount, outcome, notes, admin_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'rejected', ?, ?, ?)`,
      generateId(),
      order.id,
      order.order_id,
      order.shop_id,
      order.utr_number,
      order.submitted_amount,
      order.expected_amount,
      params.reason.trim(),
      params.actor.id,
      ts,
    );

    await txn.runAsync(
      `INSERT INTO admin_activity_logs
        (id, action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason, created_at)
       VALUES (?, 'payment_rejected', ?, ?, 'payment_order', ?, ?, 'rejected', ?, ?)`,
      generateId(),
      params.actor.id,
      params.actor.label,
      order.order_id,
      order.payment_status,
      params.reason.trim(),
      ts,
    );
  });
}

export async function requestPaymentOrderInfo(params: {
  actor: AdminActor;
  paymentOrderId: string;
  note: string;
}): Promise<void> {
  assertAdminAction(params.actor, 'approve_payment');
  if (!params.note.trim()) throw new Error('Clarification note is required.');
  if (await shouldUseCloudAdmin()) {
    await requestCloudPaymentOrderInfo({
      paymentOrderId: params.paymentOrderId,
      note: params.note,
    });
    return;
  }
  const ts = nowIso();

  await withDbTransaction(async (txn) => {
    const order = await txn.getFirstAsync<PaymentOrderRecord>(
      'SELECT * FROM payment_orders WHERE id = ?',
      params.paymentOrderId,
    );
    if (!order) throw new Error('Payment order not found.');
    if (order.payment_status === 'verified') {
      throw new Error('Verified payment order does not require clarification.');
    }

    await txn.runAsync(
      `UPDATE payment_orders
       SET payment_status = 'info_requested', info_request_note = ?, updated_at = ?
       WHERE id = ?`,
      params.note.trim(),
      ts,
      order.id,
    );

    await txn.runAsync(
      `INSERT INTO payment_verifications
        (id, payment_order_id, order_id, shop_id, utr_number, submitted_amount, expected_amount, outcome, notes, admin_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'info_requested', ?, ?, ?)`,
      generateId(),
      order.id,
      order.order_id,
      order.shop_id,
      order.utr_number,
      order.submitted_amount,
      order.expected_amount,
      params.note.trim(),
      params.actor.id,
      ts,
    );

    await txn.runAsync(
      `INSERT INTO admin_activity_logs
        (id, action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason, created_at)
       VALUES (?, 'payment_info_requested', ?, ?, 'payment_order', ?, ?, 'info_requested', ?, ?)`,
      generateId(),
      params.actor.id,
      params.actor.label,
      order.order_id,
      order.payment_status,
      params.note.trim(),
      ts,
    );
  });
}

// ============================================================================
// LICENSES & RENEWAL DASHBOARD
// ============================================================================

export async function listLicensesWithShopPage(params: {
  page?: number;
  pageSize?: number;
  search?: string;
} = {}): Promise<
  PagedAdminResult<LicenseRecord & { shop_name: string; shop_code: string; effective_status: LicenseStatus; remaining_days: number }>
> {
  const page = Math.max(0, params.page ?? 0);
  const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 25));

  if (await shouldUseCloudAdmin()) {
    try {
      return await fetchCloudLicensesPage({ page, pageSize, search: params.search });
    } catch (err) {
      if (!isCloudNetworkError(err) || !canServeOfflineAdminCache()) throw err;
    }
  }

  const db = await getDatabase();
  const rows = await db.getAllAsync<LicenseRecord & { shop_name: string; shop_code: string }>(
    `SELECT l.*, s.shop_name, s.shop_code
     FROM licenses l
     LEFT JOIN shops s ON s.id = l.shop_id
     ORDER BY l.created_at DESC`,
  );
  const now = nowIso();
  const mapped = rows.map((r) => ({
    ...r,
    shop_name: r.shop_name || 'Shop',
    shop_code: r.shop_code || r.shop_id,
    effective_status: computeEffectiveLicenseStatus(r, now),
    remaining_days: computeRemainingDays(r.expiry_date, now),
  }));
  const q = (params.search ?? '').trim().toLowerCase();
  const filtered = q
    ? mapped.filter(
        (l) =>
          l.license_code.toLowerCase().includes(q) ||
          l.shop_name.toLowerCase().includes(q) ||
          l.plan_name.toLowerCase().includes(q) ||
          (l.payment_reference ?? '').toLowerCase().includes(q),
      )
    : mapped;

  const items = filtered.slice(page * pageSize, page * pageSize + pageSize);
  return {
    items,
    totalCount: filtered.length,
    page,
    pageSize,
    hasMore: (page + 1) * pageSize < filtered.length,
    source: 'sqlite_cache',
    warning: (await shouldUseCloudAdmin())
      ? 'Offline — showing cached licenses.'
      : undefined,
  };
}

export async function listLicensesWithShop(): Promise<(LicenseRecord & { shop_name: string; shop_code: string; effective_status: LicenseStatus; remaining_days: number })[]> {
  const res = await listLicensesWithShopPage({ page: 0, pageSize: 100 });
  return res.items;
}

export async function setLicenseSuspension(params: {
  actor: AdminActor;
  licenseId: string;
  suspend: boolean;
  reason: string;
}): Promise<void> {
  assertAdminAction(params.actor, 'activate_license');
  if (!params.reason.trim()) throw new Error('Reason is required.');
  if (await shouldUseCloudAdmin()) {
    await setCloudLicenseSuspension({
      licenseId: params.licenseId,
      suspend: params.suspend,
      reason: params.reason,
    });
    return;
  }
  const ts = nowIso();

  await withDbTransaction(async (txn) => {
    const lic = await txn.getFirstAsync<LicenseRecord>('SELECT * FROM licenses WHERE id = ?', params.licenseId);
    if (!lic) throw new Error('License not found.');

    const isFreeTrial =
      (lic.payment_reference ?? '').trim().toUpperCase() === 'FREE_TRIAL' ||
      lic.plan_name === '7-Day Free Trial';
    const nextStatus = params.suspend
      ? 'suspended'
      : Date.parse(lic.expiry_date) > Date.parse(ts)
        ? isFreeTrial
          ? 'trial'
          : 'active'
        : 'expired';

    await txn.runAsync(
      'UPDATE licenses SET status = ?, suspended_reason = ?, updated_at = ? WHERE id = ?',
      nextStatus,
      params.suspend ? params.reason.trim() : null,
      ts,
      lic.id,
    );

    await txn.runAsync(
      `INSERT INTO admin_activity_logs
        (id, action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason, created_at)
       VALUES (?, ?, ?, ?, 'license', ?, ?, ?, ?, ?)`,
      generateId(),
      params.suspend ? 'license_suspended' : 'license_reactivated',
      params.actor.id,
      params.actor.label,
      lic.license_code,
      lic.status,
      nextStatus,
      params.reason.trim(),
      ts,
    );
  });
}

export async function manuallyExtendLicense(params: {
  actor: AdminActor;
  licenseId: string;
  extraDays: number;
  reason: string;
}): Promise<LicenseRecord> {
  assertAdminAction(params.actor, 'activate_license');
  if (!Number.isFinite(params.extraDays) || params.extraDays <= 0 || params.extraDays > 365) {
    throw new Error('Extension days must be between 1 and 365.');
  }
  if (!params.reason.trim()) {
    throw new Error('An audit reason is required to extend validity.');
  }

  if (await shouldUseCloudAdmin()) {
    return manuallyExtendCloudLicense({
      licenseId: params.licenseId,
      extraDays: params.extraDays,
      reason: params.reason,
    });
  }

  const ts = nowIso();
  return withDbTransaction(async (txn) => {
    const lic = await txn.getFirstAsync<LicenseRecord>('SELECT * FROM licenses WHERE id = ?', params.licenseId);
    if (!lic) throw new Error('License not found.');

    const baseIso = Date.parse(lic.expiry_date) > Date.parse(ts) ? lic.expiry_date : ts;
    const newExpiry = addDaysIso(baseIso, params.extraDays);
    const nextStatus: LicenseStatus = lic.status === 'suspended' ? 'suspended' : 'active';

    await txn.runAsync(
      'UPDATE licenses SET expiry_date = ?, status = ?, updated_at = ? WHERE id = ?',
      newExpiry,
      nextStatus,
      ts,
      lic.id,
    );

    await txn.runAsync(
      `INSERT INTO license_renewals
        (id, shop_id, license_id, payment_order_id, plan_name, duration_days, amount_paid,
         previous_expiry_date, new_start_date, new_expiry_date, renewal_mode, reason, approved_by, created_at)
       VALUES (?, ?, ?, NULL, ?, ?, 0, ?, ?, ?, 'manual_extension', ?, ?, ?)`,
      generateId(),
      lic.shop_id,
      lic.id,
      `Manual Extension (+${params.extraDays}d)`,
      params.extraDays,
      lic.expiry_date,
      baseIso,
      newExpiry,
      params.reason.trim(),
      params.actor.id,
      ts,
    );

    await txn.runAsync(
      `INSERT INTO admin_activity_logs
        (id, action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason, created_at)
       VALUES (?, 'license_extended', ?, ?, 'license', ?, ?, ?, ?, ?)`,
      generateId(),
      params.actor.id,
      params.actor.label,
      lic.license_code,
      lic.expiry_date,
      newExpiry,
      params.reason.trim(),
      ts,
    );

    return {
      ...lic,
      expiry_date: newExpiry,
      status: nextStatus,
      updated_at: ts,
    };
  });
}

export interface RenewalDashboardSummary {
  renewalsPending: number;
  renewalsApproved: number;
  renewalsRejected: number;
  expiringIn7Days: number;
  expiringIn15Days: number;
  expiringIn30Days: number;
  recentlyExpired: number;
  renewals: (LicenseRenewalRecord & { shop_name: string })[];
}

export async function getRenewalDashboardSummary(): Promise<RenewalDashboardSummary> {
  if (await shouldUseCloudAdmin()) {
    try {
      return await fetchCloudRenewalDashboardSummary();
    } catch (err) {
      if (!isCloudNetworkError(err) || !canServeOfflineAdminCache()) throw err;
    }
  }
  const db = await getDatabase();
  const [orders, licenses, renewals] = await Promise.all([
    db.getAllAsync<{ payment_status: PaymentOrderStatus; is_renewal: number }>('SELECT payment_status, is_renewal FROM payment_orders'),
    db.getAllAsync<LicenseRecord>('SELECT * FROM licenses'),
    db.getAllAsync<LicenseRenewalRecord & { shop_name: string }>(
      'SELECT r.*, s.shop_name FROM license_renewals r LEFT JOIN shops s ON s.id = r.shop_id ORDER BY r.created_at DESC LIMIT 100',
    ),
  ]);

  const now = nowIso();
  const nowMs = Date.parse(now);
  let expiring7 = 0;
  let expiring15 = 0;
  let expiring30 = 0;
  let recentlyExpired = 0;

  for (const lic of licenses) {
    if (lic.status === 'suspended' || lic.status === 'rejected') continue;
    const rem = computeRemainingDays(lic.expiry_date, now);
    const expMs = Date.parse(lic.expiry_date);
    if (rem > 0 && rem <= 7) expiring7 += 1;
    if (rem > 0 && rem <= 15) expiring15 += 1;
    if (rem > 0 && rem <= 30) expiring30 += 1;
    if (rem === 0 && Number.isFinite(expMs) && nowMs - expMs <= 30 * 24 * 60 * 60 * 1000) {
      recentlyExpired += 1;
    }
  }

  return {
    renewalsPending: orders.filter((o) => Boolean(o.is_renewal) && ['pending', 'under_review', 'info_requested'].includes(o.payment_status)).length,
    renewalsApproved: orders.filter((o) => Boolean(o.is_renewal) && o.payment_status === 'verified').length,
    renewalsRejected: orders.filter((o) => Boolean(o.is_renewal) && o.payment_status === 'rejected').length,
    expiringIn7Days: expiring7,
    expiringIn15Days: expiring15,
    expiringIn30Days: expiring30,
    recentlyExpired,
    renewals: renewals.map((r) => ({ ...r, shop_name: r.shop_name || 'Shop' })),
  };
}

// ============================================================================
// CENTRALIZED APP UPDATES
// ============================================================================

export async function listAppReleases(): Promise<AppReleaseRecord[]> {
  if (await shouldUseCloudAdmin()) {
    try {
      return await fetchCloudAppReleases();
    } catch (err) {
      if (!isCloudNetworkError(err) || !canServeOfflineAdminCache()) throw err;
    }
  }
  const db = await getDatabase();
  const rows = await db.getAllAsync<
    Omit<AppReleaseRecord, 'requires_native_apk' | 'is_current_active'> & {
      requires_native_apk: number;
      is_current_active: number;
    }
  >('SELECT * FROM app_releases ORDER BY published_at DESC, created_at DESC');

  return rows.map((r) => ({
    ...r,
    requires_native_apk: Boolean(r.requires_native_apk),
    is_current_active: Boolean(r.is_current_active),
  }));
}

export async function getCurrentActiveAppRelease(): Promise<AppReleaseRecord | null> {
  const adminSession = useAdminStore.getState().session;
  if (isSupabaseConfigured && adminSession?.role === 'super_admin' && !adminSession.isSandboxMode) {
    try {
      const releases = await fetchCloudAppReleases();
      return releases.find((r) => r.status === 'published' && r.is_current_active) ?? null;
    } catch (err) {
      if (!isCloudNetworkError(err)) throw err;
    }
  }
  const db = await getDatabase();
  const row = await db.getFirstAsync<
    Omit<AppReleaseRecord, 'requires_native_apk' | 'is_current_active'> & {
      requires_native_apk: number;
      is_current_active: number;
    }
  >("SELECT * FROM app_releases WHERE status = 'published' AND is_current_active = 1 ORDER BY published_at DESC LIMIT 1");

  if (!row) return null;
  return {
    ...row,
    requires_native_apk: Boolean(row.requires_native_apk),
    is_current_active: Boolean(row.is_current_active),
  };
}

export async function publishAppRelease(params: {
  actor: AdminActor;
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
  assertAdminAction(params.actor, 'publish_update');

  const ver = params.version.trim();
  const minVer = params.minSupportedVersion.trim();
  if (!ver || !minVer) throw new Error('Version and minimum supported version are required.');
  if (!params.releaseNotes.trim()) throw new Error('Release notes are required.');

  const needsApk = params.releaseChannel === 'apk' || Boolean(params.requiresNativeApk);
  if (needsApk && !isValidApkDownloadUrl(params.apkUrl)) {
    throw new Error('A valid official HTTPS Android APK URL is required for APK releases.');
  }
  if (!isValidSha256Hex(params.apkSha256)) {
    throw new Error('APK SHA-256 checksum must be a 64-character hexadecimal digest.');
  }

  if (await shouldUseCloudAdmin()) {
    return publishCloudAppRelease({
      version: params.version,
      minSupportedVersion: params.minSupportedVersion,
      runtimeVersion: params.runtimeVersion,
      releaseChannel: params.releaseChannel,
      otaChannel: params.otaChannel,
      updateType: params.updateType,
      apkUrl: params.apkUrl,
      apkSizeLabel: params.apkSizeLabel,
      apkSha256: params.apkSha256,
      releaseNotes: params.releaseNotes,
      requiresNativeApk: params.requiresNativeApk,
    });
  }

  const ts = nowIso();
  return withDbTransaction(async (txn) => {
    await txn.runAsync('UPDATE app_releases SET is_current_active = 0, updated_at = ? WHERE is_current_active = 1', ts);

    const record: AppReleaseRecord = {
      id: generateId(),
      version: ver,
      min_supported_version: minVer,
      runtime_version: params.runtimeVersion.trim() || ver,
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
      published_by: params.actor.label,
      published_at: ts,
      disabled_at: null,
      rolled_back_from_id: null,
      created_at: ts,
      updated_at: ts,
    };

    await txn.runAsync(
      `INSERT INTO app_releases (
        id, version, min_supported_version, runtime_version, release_channel, ota_channel,
        update_type, apk_url, apk_size_label, apk_sha256, requires_native_apk, release_notes,
        status, is_current_active, published_by, published_at, disabled_at, rolled_back_from_id,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      record.id,
      record.version,
      record.min_supported_version,
      record.runtime_version,
      record.release_channel,
      record.ota_channel,
      record.update_type,
      record.apk_url,
      record.apk_size_label,
      record.apk_sha256,
      record.requires_native_apk ? 1 : 0,
      record.release_notes,
      record.status,
      1,
      record.published_by,
      record.published_at,
      record.created_at,
      record.updated_at,
    );

    await txn.runAsync(
      `INSERT INTO admin_activity_logs
        (id, action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason, created_at)
       VALUES (?, 'update_published', ?, ?, 'app_release', ?, NULL, ?, ?, ?)`,
      generateId(),
      params.actor.id,
      params.actor.label,
      record.version,
      `${record.update_type} (${record.release_channel})`,
      record.release_notes,
      ts,
    );

    return record;
  });
}

export async function updateReleaseStatus(params: {
  actor: AdminActor;
  releaseId: string;
  action: 'disable' | 'deprecate';
  reason: string;
}): Promise<void> {
  assertAdminAction(params.actor, 'publish_update');
  if (await shouldUseCloudAdmin()) {
    await updateCloudReleaseStatus({
      releaseId: params.releaseId,
      action: params.action,
      reason: params.reason,
    });
    return;
  }
  const ts = nowIso();

  await withDbTransaction(async (txn) => {
    const rel = await txn.getFirstAsync<AppReleaseRecord>('SELECT * FROM app_releases WHERE id = ?', params.releaseId);
    if (!rel) throw new Error('Release record not found.');

    const nextStatus = params.action === 'disable' ? 'disabled' : 'deprecated';
    await txn.runAsync(
      'UPDATE app_releases SET status = ?, is_current_active = 0, disabled_at = ?, updated_at = ? WHERE id = ?',
      nextStatus,
      ts,
      ts,
      rel.id,
    );

    await txn.runAsync(
      `INSERT INTO admin_activity_logs
        (id, action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason, created_at)
       VALUES (?, ?, ?, ?, 'app_release', ?, ?, ?, ?, ?)`,
      generateId(),
      params.action === 'disable' ? 'update_disabled' : 'update_deprecated',
      params.actor.id,
      params.actor.label,
      rel.version,
      rel.status,
      nextStatus,
      params.reason.trim() || 'Status updated by Super Admin',
      ts,
    );
  });
}

export async function rollbackToAppRelease(params: {
  actor: AdminActor;
  targetReleaseId: string;
  reason: string;
}): Promise<void> {
  assertAdminAction(params.actor, 'publish_update');
  if (!params.reason.trim()) throw new Error('Rollback reason is required.');
  if (await shouldUseCloudAdmin()) {
    await rollbackCloudToAppRelease({
      targetReleaseId: params.targetReleaseId,
      reason: params.reason,
    });
    return;
  }
  const ts = nowIso();

  await withDbTransaction(async (txn) => {
    const target = await txn.getFirstAsync<AppReleaseRecord>('SELECT * FROM app_releases WHERE id = ?', params.targetReleaseId);
    if (!target) throw new Error('Target release not found.');

    // Mark currently active release as rolled_back (does NOT downgrade already installed APKs)
    const currentActive = await txn.getFirstAsync<AppReleaseRecord>(
      'SELECT * FROM app_releases WHERE is_current_active = 1 LIMIT 1',
    );
    if (currentActive && currentActive.id !== target.id) {
      await txn.runAsync(
        "UPDATE app_releases SET status = 'rolled_back', is_current_active = 0, disabled_at = ?, updated_at = ? WHERE id = ?",
        ts,
        ts,
        currentActive.id,
      );
    }

    await txn.runAsync(
      "UPDATE app_releases SET status = 'published', is_current_active = 1, disabled_at = NULL, rolled_back_from_id = ?, updated_at = ? WHERE id = ?",
      currentActive?.id ?? null,
      ts,
      target.id,
    );

    await txn.runAsync(
      `INSERT INTO admin_activity_logs
        (id, action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason, created_at)
       VALUES (?, 'update_rolled_back', ?, ?, 'app_release', ?, ?, ?, ?, ?)`,
      generateId(),
      params.actor.id,
      params.actor.label,
      target.version,
      currentActive?.version ?? 'none',
      target.version,
      params.reason.trim(),
      ts,
    );
  });
}

// ============================================================================
// SUPPORT TICKETS, SALESMEN & DASHBOARD METRICS
// ============================================================================

const PENDING_SUPPORT_TICKETS_META_KEY = 'pending_support_tickets_v1';

async function readPendingTicketIds(
  conn: Pick<SQLite.SQLiteDatabase, 'getFirstAsync'>,
): Promise<string[]> {
  const row = await conn.getFirstAsync<{ value: string }>(
    'SELECT value FROM sync_metadata WHERE key = ?',
    PENDING_SUPPORT_TICKETS_META_KEY,
  );
  if (!row?.value) return [];
  try {
    const parsed = JSON.parse(row.value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

async function writePendingTicketIds(
  conn: Pick<SQLite.SQLiteDatabase, 'runAsync'>,
  ids: string[],
  ts: string,
): Promise<void> {
  const unique = Array.from(new Set(ids));
  await conn.runAsync(
    `INSERT OR REPLACE INTO sync_metadata (key, value, updated_at) VALUES (?, ?, ?)`,
    PENDING_SUPPORT_TICKETS_META_KEY,
    JSON.stringify(unique),
    ts,
  );
}

export async function syncPendingSupportTickets(): Promise<{ synced: number; failed: number }> {
  if (!isSupabaseConfigured) return { synced: 0, failed: 0 };
  let online = false;
  try {
    const net = await Network.getNetworkStateAsync();
    online = Boolean(net.isConnected && net.isInternetReachable !== false);
  } catch {
    online = false;
  }
  if (!online) return { synced: 0, failed: 0 };

  const supabase = getSupabase();
  if (!supabase) return { synced: 0, failed: 0 };
  const { data: sess } = await supabase.auth.getSession();
  if (!sess?.session) return { synced: 0, failed: 0 };

  const db = await getDatabase();
  const pendingIds = await readPendingTicketIds(db);
  if (pendingIds.length === 0) return { synced: 0, failed: 0 };

  const remaining: string[] = [];
  let synced = 0;
  let failed = 0;
  const ts = nowIso();

  for (const ticketId of pendingIds) {
    const ticket = await db.getFirstAsync<SupportTicketRecord>(
      'SELECT * FROM support_tickets WHERE id = ?',
      ticketId,
    );
    if (!ticket) continue;

    try {
      const payload = {
        id: ticket.id,
        ticket_code: ticket.ticket_code,
        shop_id: ticket.shop_id,
        shop_name: ticket.shop_name,
        customer_name: ticket.customer_name,
        phone: ticket.phone,
        category: ticket.category,
        message: ticket.message,
        status: 'pending' as const,
      };
      const { error } = await supabase.from('support_tickets').insert(payload);
      if (error) {
        if (error.code === '23505') {
          if (error.message.includes('ticket_code')) {
            const safeCode = `${ticket.ticket_code}-${ticket.id.slice(0, 4).toUpperCase()}`;
            const retry = await supabase
              .from('support_tickets')
              .insert({ ...payload, ticket_code: safeCode });
            if (!retry.error) {
              await db.runAsync(
                'UPDATE support_tickets SET ticket_code = ?, updated_at = ? WHERE id = ?',
                safeCode,
                ts,
                ticket.id,
              );
              synced += 1;
              continue;
            }
          } else {
            // Primary key id already exists on server
            synced += 1;
            continue;
          }
        }
        remaining.push(ticketId);
        failed += 1;
      } else {
        synced += 1;
      }
    } catch {
      remaining.push(ticketId);
      failed += 1;
    }
  }

  await writePendingTicketIds(db, remaining, ts);
  return { synced, failed };
}

export async function createSupportTicket(input: {
  shopId: string;
  shopName: string;
  customerName: string;
  phone: string;
  category: string;
  message: string;
}): Promise<SupportTicketRecord> {
  if (!input.message.trim()) throw new Error('Please describe your issue.');
  const ts = nowIso();
  const yr = new Date(ts).getUTCFullYear();

  const ticket = await withDbTransaction(async (txn) => {
    const counter = await txn.getFirstAsync<{ next_value: number }>(
      "SELECT next_value FROM platform_counters WHERE counter_key = 'ticket_code'",
    );
    const seq = counter?.next_value ?? 1;
    await txn.runAsync(
      `INSERT INTO platform_counters (counter_key, next_value) VALUES ('ticket_code', ?)
       ON CONFLICT(counter_key) DO UPDATE SET next_value = excluded.next_value`,
      seq + 1,
    );

    const id = generateId();
    const t: SupportTicketRecord = {
      id,
      ticket_code: `TKT-${yr}-${String(seq).padStart(4, '0')}-${id.slice(0, 4).toUpperCase()}`,
      shop_id: input.shopId,
      shop_name: input.shopName,
      customer_name: input.customerName,
      phone: input.phone,
      category: input.category,
      message: input.message.trim(),
      status: 'pending',
      admin_reply: null,
      replied_by: null,
      replied_at: null,
      created_at: ts,
      updated_at: ts,
    };

    await txn.runAsync(
      `INSERT INTO support_tickets
        (id, ticket_code, shop_id, shop_name, customer_name, phone, category, message, status, admin_reply, replied_by, replied_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, ?, ?)`,
      t.id,
      t.ticket_code,
      t.shop_id,
      t.shop_name,
      t.customer_name,
      t.phone,
      t.category,
      t.message,
      t.created_at,
      t.updated_at,
    );

    const pendingIds = await readPendingTicketIds(txn);
    pendingIds.push(t.id);
    await writePendingTicketIds(txn, pendingIds, ts);
    return t;
  });

  await syncPendingSupportTickets().catch(() => undefined);
  return ticket;
}

export async function listSupportTicketsPage(params: {
  page?: number;
  pageSize?: number;
  statusFilter?: SupportTicketStatus | 'all';
  search?: string;
} = {}): Promise<PagedAdminResult<SupportTicketRecord>> {
  const page = Math.max(0, params.page ?? 0);
  const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 25));

  if (await shouldUseCloudAdmin()) {
    try {
      return await fetchCloudSupportTicketsPage({
        page,
        pageSize,
        statusFilter: params.statusFilter,
        search: params.search,
      });
    } catch (err) {
      if (!isCloudNetworkError(err) || !canServeOfflineAdminCache()) throw err;
    }
  }

  const db = await getDatabase();
  const rows =
    params.statusFilter && params.statusFilter !== 'all'
      ? await db.getAllAsync<SupportTicketRecord>(
          'SELECT * FROM support_tickets WHERE status = ? ORDER BY created_at DESC',
          params.statusFilter,
        )
      : await db.getAllAsync<SupportTicketRecord>(
          'SELECT * FROM support_tickets ORDER BY created_at DESC',
        );

  const q = (params.search ?? '').trim().toLowerCase();
  const filtered = q
    ? rows.filter(
        (t) =>
          t.ticket_code.toLowerCase().includes(q) ||
          t.shop_name.toLowerCase().includes(q) ||
          t.customer_name.toLowerCase().includes(q) ||
          t.phone.toLowerCase().includes(q),
      )
    : rows;

  const items = filtered.slice(page * pageSize, page * pageSize + pageSize);
  return {
    items,
    totalCount: filtered.length,
    page,
    pageSize,
    hasMore: (page + 1) * pageSize < filtered.length,
    source: 'sqlite_cache',
    warning: (await shouldUseCloudAdmin())
      ? 'Offline — showing cached support tickets.'
      : undefined,
  };
}

export async function listSupportTickets(shopId?: string): Promise<SupportTicketRecord[]> {
  const adminSession = useAdminStore.getState().session;
  if (!shopId && isSupabaseConfigured && adminSession?.role === 'super_admin' && !adminSession.isSandboxMode) {
    try {
      const res = await listSupportTicketsPage({ page: 0, pageSize: 100 });
      return res.items;
    } catch (err) {
      if (!isCloudNetworkError(err)) throw err;
    }
  }
  const db = await getDatabase();
  if (shopId) {
    return db.getAllAsync<SupportTicketRecord>(
      'SELECT * FROM support_tickets WHERE shop_id = ? ORDER BY created_at DESC',
      shopId,
    );
  }
  return db.getAllAsync<SupportTicketRecord>('SELECT * FROM support_tickets ORDER BY created_at DESC');
}

export async function replySupportTicket(params: {
  actor: AdminActor;
  ticketId: string;
  reply: string;
  markResolved: boolean;
}): Promise<void> {
  assertAdminAction(params.actor, 'reply_support');
  if (!params.reply.trim()) throw new Error('Reply text cannot be empty.');
  if (await shouldUseCloudAdmin()) {
    await replyCloudSupportTicket({
      ticketId: params.ticketId,
      reply: params.reply,
      markResolved: params.markResolved,
    });
    return;
  }
  const ts = nowIso();

  await withDbTransaction(async (txn) => {
    const ticket = await txn.getFirstAsync<SupportTicketRecord>('SELECT * FROM support_tickets WHERE id = ?', params.ticketId);
    if (!ticket) throw new Error('Support ticket not found.');

    const nextStatus: SupportTicketStatus = params.markResolved ? 'resolved' : 'replied';
    await txn.runAsync(
      `UPDATE support_tickets
       SET admin_reply = ?, status = ?, replied_by = ?, replied_at = ?, updated_at = ?
       WHERE id = ?`,
      params.reply.trim(),
      nextStatus,
      params.actor.label,
      ts,
      ts,
      ticket.id,
    );

    await txn.runAsync(
      `INSERT INTO admin_activity_logs
        (id, action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason, created_at)
       VALUES (?, 'support_ticket_replied', ?, ?, 'support_ticket', ?, ?, ?, ?, ?)`,
      generateId(),
      params.actor.id,
      params.actor.label,
      ticket.ticket_code,
      ticket.status,
      nextStatus,
      params.reply.trim(),
      ts,
    );
  });
}

export async function createSalesman(params: {
  actor: AdminActor;
  name: string;
  phone: string;
  email?: string | null;
  territory?: string | null;
}): Promise<SalesmanRecord> {
  assertAdminAction(params.actor, 'manage_admins');
  if (!params.name.trim() || !params.phone.trim()) {
    throw new Error('Salesman name and mobile number are required.');
  }
  if (await shouldUseCloudAdmin()) {
    return createCloudSalesman({
      name: params.name,
      phone: params.phone,
      email: params.email,
      territory: params.territory,
    });
  }
  const ts = nowIso();
  const db = await getDatabase();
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

  await db.runAsync(
    `INSERT INTO salesmen (id, user_id, name, phone, email, territory, is_active, created_at, updated_at)
     VALUES (?, NULL, ?, ?, ?, ?, 1, ?, ?)`,
    record.id,
    record.name,
    record.phone,
    record.email,
    record.territory,
    record.created_at,
    record.updated_at,
  );

  await appendAuditLog({
    action: 'salesman_created',
    adminId: params.actor.id,
    adminLabel: params.actor.label,
    targetType: 'shop',
    targetId: record.id,
    newValue: `${record.name} (${record.phone})`,
  });

  return record;
}

export async function listSalesmen(): Promise<SalesmanRecord[]> {
  if (await shouldUseCloudAdmin()) {
    try {
      return await fetchCloudSalesmen();
    } catch (err) {
      if (!isCloudNetworkError(err) || !canServeOfflineAdminCache()) throw err;
    }
  }
  const db = await getDatabase();
  const rows = await db.getAllAsync<Omit<SalesmanRecord, 'is_active'> & { is_active: number }>(
    'SELECT * FROM salesmen ORDER BY created_at DESC',
  );
  return rows.map((r) => ({ ...r, is_active: Boolean(r.is_active) }));
}

export interface AdminDashboardResult {
  metrics: AdminDashboardMetrics;
  activeRelease: AppReleaseRecord | null;
  source: 'supabase' | 'sqlite_cache';
  warning?: string;
}

export async function getAdminDashboardData(filter: AdminDateFilter): Promise<AdminDashboardResult> {
  const { fromIso, toIso } = resolveDateFilterWindow(filter);
  const monthWindow = resolveDateFilterWindow({ preset: 'this_month' });

  if (await shouldUseCloudAdmin()) {
    try {
      const cloud = await fetchCloudDashboardData({
        fromIso,
        toIso,
        monthFromIso: monthWindow.fromIso,
        monthToIso: monthWindow.toIso,
      });
      return {
        metrics: cloud.metrics,
        activeRelease: cloud.activeRelease,
        source: 'supabase',
      };
    } catch (err) {
      if (!isCloudNetworkError(err) || !canServeOfflineAdminCache()) throw err;
    }
  }

  const [metrics, activeRelease] = await Promise.all([
    computeLocalDashboardMetrics(filter),
    getCurrentActiveAppRelease(),
  ]);
  return {
    metrics,
    activeRelease,
    source: 'sqlite_cache',
    warning: (await shouldUseCloudAdmin())
      ? 'Offline — showing cached local Admin metrics.'
      : undefined,
  };
}

export async function getAdminDashboardMetrics(filter: AdminDateFilter): Promise<AdminDashboardMetrics> {
  const res = await getAdminDashboardData(filter);
  return res.metrics;
}

async function computeLocalDashboardMetrics(filter: AdminDateFilter): Promise<AdminDashboardMetrics> {
  const db = await getDatabase();
  const { fromIso, toIso } = resolveDateFilterWindow(filter);
  const monthWindow = resolveDateFilterWindow({ preset: 'this_month' });

  const [shopsSummaries, regs, orders, tickets] = await Promise.all([
    listShopsWithLicenseStatus(),
    db.getAllAsync<{ status: ShopRegistrationStatus; created_at: string }>('SELECT status, created_at FROM shop_registrations'),
    db.getAllAsync<{ payment_status: PaymentOrderStatus; expected_amount: number; verified_at: string | null; created_at: string }>(
      'SELECT payment_status, expected_amount, verified_at, created_at FROM payment_orders',
    ),
    db.getAllAsync<{ status: SupportTicketStatus }>('SELECT status FROM support_tickets'),
  ]);

  let activeShops = 0;
  let trialShops = 0;
  let expiredShops = 0;
  let suspendedShops = 0;
  let activeLicenses = 0;
  let expiringSoonLicenses = 0;

  for (const s of shopsSummaries) {
    if (s.shop.account_status === 'suspended' || s.effectiveLicenseStatus === 'suspended') {
      suspendedShops += 1;
    } else if (s.effectiveLicenseStatus === 'trial') {
      trialShops += 1;
      activeShops += 1;
    } else if (s.effectiveLicenseStatus === 'expired') {
      expiredShops += 1;
    } else if (s.effectiveLicenseStatus === 'active' || s.effectiveLicenseStatus === 'expiring_soon') {
      activeShops += 1;
      activeLicenses += 1;
      if (s.effectiveLicenseStatus === 'expiring_soon') expiringSoonLicenses += 1;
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
      totalRevenue += o.expected_amount;
      const revTs = o.verified_at || o.created_at;
      if (revTs >= fromIso && revTs <= toIso) periodRevenue += o.expected_amount;
      if (revTs >= monthWindow.fromIso && revTs <= monthWindow.toIso) monthlyRevenue += o.expected_amount;
    }
  }

  const newRegistrations = regs.filter((r) => r.created_at >= fromIso && r.created_at <= toIso).length;
  const pendingRegistrations = regs.filter((r) => r.status === 'pending' || r.status === 'info_requested').length;
  const openSupportTickets = tickets.filter((t) => t.status !== 'resolved').length;

  return {
    totalShops: shopsSummaries.length,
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
  };
}

/**
 * Resolves the active shopkeeper's local cached shop, latest license, registration status,
 * and entitlement state from SQLite (preserving offline access until real expiry or suspension).
 */
export async function resolveLocalShopEntitlement(params: {
  ownerUserId?: string | null;
  businessId?: string | null;
  businessPhone?: string | null;
  allowOfflineWorkspaceFallback?: boolean;
}): Promise<{
  shop: ShopRecord | null;
  latestLicense: LicenseRecord | null;
  registrationStatus: ShopRegistrationStatus | null;
  hasLockedShop: boolean;
  entitlement: ShopEntitlementState;
}> {
  const db = await getDatabase();
  const shops = await db.getAllAsync<ShopRecord>(
    'SELECT * FROM shops ORDER BY created_at DESC',
  );

  const matchingUserShops = shops.filter(
    (s) =>
      (params.businessId && s.business_id === params.businessId) ||
      (params.ownerUserId && s.owner_user_id === params.ownerUserId) ||
      (params.businessPhone && s.phone === params.businessPhone),
  );

  const hasLockedShop = matchingUserShops.some((s) => s.login_status === 'locked');
  const matchedShop =
    matchingUserShops.find((s) => s.account_status === 'suspended' || s.login_status === 'locked') ??
    matchingUserShops[0] ??
    null;

  if (!matchedShop) {
    return {
      shop: null,
      latestLicense: null,
      registrationStatus: null,
      hasLockedShop,
      entitlement: evaluateShopEntitlement(null, null, nowIso(), {
        allowOfflineWorkspaceFallback: params.allowOfflineWorkspaceFallback,
      }),
    };
  }

  const [latestLicense, latestReg] = await Promise.all([
    db.getFirstAsync<LicenseRecord>(
      'SELECT * FROM licenses WHERE shop_id = ? ORDER BY expiry_date DESC, created_at DESC LIMIT 1',
      matchedShop.id,
    ),
    db.getFirstAsync<{ status: ShopRegistrationStatus }>(
      'SELECT status FROM shop_registrations WHERE shop_id = ? ORDER BY created_at DESC LIMIT 1',
      matchedShop.id,
    ),
  ]);

  const entitlement = evaluateShopEntitlement(matchedShop, latestLicense ?? null, nowIso(), {
    registrationStatus: latestReg?.status ?? null,
    allowOfflineWorkspaceFallback: params.allowOfflineWorkspaceFallback,
  });

  return {
    shop: matchedShop,
    latestLicense: latestLicense ?? null,
    registrationStatus: latestReg?.status ?? null,
    hasLockedShop,
    entitlement,
  };
}
