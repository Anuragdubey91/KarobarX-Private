import { getDatabase, withDbTransaction } from '@/database/sqlite';
import {
  addDaysIso,
  canRolePerform,
  computeEffectiveLicenseStatus,
  computeRemainingDays,
  computeRenewalDates,
  computeTrialWindow,
  evaluateRegistrationDuplicates,
  formatOrderId,
  FREE_TRIAL_DAYS,
  isValidUtrFormat,
  normalizeUtr,
  type AdminPermissionAction,
} from '@/services/licensingService';
import { isValidApkDownloadUrl, isValidSha256Hex } from '@/services/appUpdateService';
import { consumeRateLimitAttempt, recordSecurityEvent } from '@/services/rateLimitService';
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
  return row;
}

export async function listAuditLogs(limit = 150): Promise<AdminActivityLogRecord[]> {
  const db = await getDatabase();
  return db.getAllAsync<AdminActivityLogRecord>(
    'SELECT * FROM admin_activity_logs ORDER BY created_at DESC LIMIT ?',
    limit,
  );
}

// ============================================================================
// PRICING PLANS
// ============================================================================

export async function listPricingPlans(): Promise<PricingPlanRecord[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<Omit<PricingPlanRecord, 'is_active'> & { is_active: number }>(
    'SELECT * FROM pricing_plans ORDER BY sort_order ASC',
  );
  return rows.map((r) => ({ ...r, is_active: Boolean(r.is_active) }));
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
    const shopCode = `KX-SHP-${yr}-${String(shopSeq).padStart(4, '0')}`;
    const regCode = `KX-REG-${yr}-${String(regSeq).padStart(5, '0')}`;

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
      registered_by_id: input.registeredById ?? null,
      registered_by_name: input.registeredByName ?? (input.registeredByRole === 'salesman' ? 'Salesman' : 'Self Registered'),
      registered_by_role: input.registeredByRole ?? 'self',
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

export async function listRegistrations(statusFilter?: ShopRegistrationStatus | 'all'): Promise<ShopRegistrationRecord[]> {
  const db = await getDatabase();
  if (statusFilter && statusFilter !== 'all') {
    return db.getAllAsync<ShopRegistrationRecord>(
      'SELECT * FROM shop_registrations WHERE status = ? ORDER BY created_at DESC',
      statusFilter,
    );
  }
  return db.getAllAsync<ShopRegistrationRecord>(
    'SELECT * FROM shop_registrations ORDER BY created_at DESC',
  );
}

export async function listRegistrationsBySalesman(salesmanUserId: string): Promise<ShopRegistrationRecord[]> {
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

    // Anti-trial-reset check across prior shops/devices/GSTIN/phone
    const priorTrial = await txn.getFirstAsync<{ id: string }>(
      `SELECT id FROM shops
       WHERE id <> ?
         AND trial_started_at IS NOT NULL
         AND (
           (phone = ? AND ? <> '')
           OR (gstin = ? AND ? IS NOT NULL AND ? <> '')
           OR (device_fingerprint = ? AND ? IS NOT NULL AND ? <> '')
         )
       LIMIT 1`,
      shop.id,
      shop.phone,
      shop.phone,
      shop.gstin ?? '',
      shop.gstin ?? null,
      shop.gstin ?? '',
      shop.device_fingerprint ?? '',
      shop.device_fingerprint ?? null,
      shop.device_fingerprint ?? '',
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

export async function listShopsWithLicenseStatus(): Promise<ShopWithLicenseSummary[]> {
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
        "UPDATE licenses SET status = CASE WHEN expiry_date > ? THEN 'active' ELSE 'expired' END, suspended_reason = NULL, updated_at = ? WHERE shop_id = ? AND status = 'suspended'",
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

    const orderId = formatOrderId(yr, seq);
    const record: PaymentOrderRecord = {
      id: generateId(),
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
      merchant_upi_id: input.merchantUpiId.trim(),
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
      created_at: ts,
      updated_at: ts,
    };

    await txn.runAsync(
      `INSERT INTO payment_orders (
        id, order_id, shop_id, shop_name, customer_name, phone, plan_id, plan_name,
        plan_duration_days, expected_amount, submitted_amount, merchant_upi_id,
        utr_number, normalized_utr, payment_date, payment_time, payer_details,
        screenshot_uri, payment_status, is_renewal, verified_by, verified_at,
        rejection_reason, info_request_note, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      record.created_at,
      record.updated_at,
    );

    return record;
  });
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

    await txn.runAsync(
      `UPDATE payment_orders
       SET utr_number = ?, normalized_utr = ?, submitted_amount = ?, payment_date = ?, payment_time = ?,
           payer_details = ?, screenshot_uri = ?, payment_status = 'under_review', info_request_note = NULL,
           updated_at = ?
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

    return {
      ...order,
      utr_number: params.utrNumber.trim(),
      normalized_utr: normalized,
      submitted_amount: params.submittedAmount,
      payment_date: params.paymentDate.trim(),
      payment_time: params.paymentTime.trim(),
      payer_details: params.payerDetails?.trim() || null,
      screenshot_uri: params.screenshotUri?.trim() || null,
      payment_status: 'under_review',
      info_request_note: null,
      is_renewal: Boolean(order.is_renewal),
      updated_at: ts,
    };
  });
}

export async function listPaymentOrders(statusFilter?: PaymentOrderStatus | 'all'): Promise<PaymentOrderRecord[]> {
  const db = await getDatabase();
  const rows = statusFilter && statusFilter !== 'all'
    ? await db.getAllAsync<Omit<PaymentOrderRecord, 'is_renewal'> & { is_renewal: number }>(
        'SELECT * FROM payment_orders WHERE payment_status = ? ORDER BY created_at DESC',
        statusFilter,
      )
    : await db.getAllAsync<Omit<PaymentOrderRecord, 'is_renewal'> & { is_renewal: number }>(
        'SELECT * FROM payment_orders ORDER BY created_at DESC',
      );
  return rows.map((r) => ({ ...r, is_renewal: Boolean(r.is_renewal) }));
}

export async function findDuplicateUtrOrders(utrNumber: string | null | undefined, excludeOrderId?: string): Promise<PaymentOrderRecord[]> {
  const norm = normalizeUtr(utrNumber);
  if (!norm) return [];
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

export async function listLicensesWithShop(): Promise<(LicenseRecord & { shop_name: string; shop_code: string; effective_status: LicenseStatus; remaining_days: number })[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<LicenseRecord & { shop_name: string; shop_code: string }>(
    `SELECT l.*, s.shop_name, s.shop_code
     FROM licenses l
     LEFT JOIN shops s ON s.id = l.shop_id
     ORDER BY l.created_at DESC`,
  );
  const now = nowIso();
  return rows.map((r) => ({
    ...r,
    shop_name: r.shop_name || 'Shop',
    shop_code: r.shop_code || r.shop_id,
    effective_status: computeEffectiveLicenseStatus(r, now),
    remaining_days: computeRemainingDays(r.expiry_date, now),
  }));
}

export async function setLicenseSuspension(params: {
  actor: AdminActor;
  licenseId: string;
  suspend: boolean;
  reason: string;
}): Promise<void> {
  assertAdminAction(params.actor, 'activate_license');
  if (!params.reason.trim()) throw new Error('Reason is required.');
  const ts = nowIso();

  await withDbTransaction(async (txn) => {
    const lic = await txn.getFirstAsync<LicenseRecord>('SELECT * FROM licenses WHERE id = ?', params.licenseId);
    if (!lic) throw new Error('License not found.');

    const nextStatus = params.suspend
      ? 'suspended'
      : Date.parse(lic.expiry_date) > Date.parse(ts)
        ? 'active'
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

  return withDbTransaction(async (txn) => {
    const counter = await txn.getFirstAsync<{ next_value: number }>(
      "SELECT next_value FROM platform_counters WHERE counter_key = 'ticket_code'",
    );
    const seq = counter?.next_value ?? 1;
    await txn.runAsync(
      `INSERT INTO platform_counters (counter_key, next_value) VALUES ('ticket_code', ?)
       ON CONFLICT(counter_key) DO UPDATE SET next_value = excluded.next_value`,
      seq + 1,
    );

    const ticket: SupportTicketRecord = {
      id: generateId(),
      ticket_code: `TKT-${yr}-${String(seq).padStart(4, '0')}`,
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
      ticket.id,
      ticket.ticket_code,
      ticket.shop_id,
      ticket.shop_name,
      ticket.customer_name,
      ticket.phone,
      ticket.category,
      ticket.message,
      ticket.created_at,
      ticket.updated_at,
    );
    return ticket;
  });
}

export async function listSupportTickets(shopId?: string): Promise<SupportTicketRecord[]> {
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
  const db = await getDatabase();
  const rows = await db.getAllAsync<Omit<SalesmanRecord, 'is_active'> & { is_active: number }>(
    'SELECT * FROM salesmen ORDER BY created_at DESC',
  );
  return rows.map((r) => ({ ...r, is_active: Boolean(r.is_active) }));
}

export async function getAdminDashboardMetrics(filter: AdminDateFilter): Promise<AdminDashboardMetrics> {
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
