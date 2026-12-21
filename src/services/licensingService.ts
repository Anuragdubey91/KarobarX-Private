import type {
  DuplicateCheckStatus,
  LicenseRecord,
  LicenseRenewalRecord,
  LicenseStatus,
  PlatformRole,
  PricingPlanRecord,
  ShopRecord,
  ShopRegistrationStatus,
} from '@/types/database';

export const FREE_TRIAL_DAYS = 7;
export const EXPIRING_SOON_DAYS = 7;

export const OFFICIAL_PRIVATE_PLANS: readonly Pick<
  PricingPlanRecord,
  'id' | 'code' | 'name' | 'duration_days' | 'price_inr' | 'sort_order'
>[] = [
  { id: 'plan_1m', code: '1m', name: '1 Month', duration_days: 30, price_inr: 99, sort_order: 1 },
  { id: 'plan_3m', code: '3m', name: '3 Months', duration_days: 90, price_inr: 199, sort_order: 2 },
  { id: 'plan_6m', code: '6m', name: '6 Months', duration_days: 180, price_inr: 299, sort_order: 3 },
  { id: 'plan_1y', code: '1y', name: '1 Year', duration_days: 365, price_inr: 499, sort_order: 4 },
] as const;

export type AdminPermissionAction =
  | 'view_admin_dashboard'
  | 'view_all_shops'
  | 'suspend_shop'
  | 'approve_registration'
  | 'submit_registration'
  | 'view_own_registrations'
  | 'approve_payment'
  | 'activate_license'
  | 'change_pricing'
  | 'publish_update'
  | 'reply_support'
  | 'view_audit_logs'
  | 'manage_admins';

const SALESMAN_ALLOWED_ACTIONS = new Set<AdminPermissionAction>([
  'submit_registration',
  'view_own_registrations',
]);

export function canRolePerform(role: PlatformRole | null | undefined, action: AdminPermissionAction): boolean {
  if (!role) return false;
  if (role === 'super_admin') return true;
  if (role === 'salesman') return SALESMAN_ALLOWED_ACTIONS.has(action);
  return false;
}

export function normalizeUtr(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  return cleaned.length > 0 ? cleaned : null;
}

export function isValidUtrFormat(raw: string | null | undefined): boolean {
  const norm = normalizeUtr(raw);
  return Boolean(norm && norm.length >= 8 && norm.length <= 30);
}

export function formatOrderId(year: number, sequenceNumber: number): string {
  const safeSeq = Math.max(1, Math.floor(sequenceNumber));
  return `KX-${year}-${String(safeSeq).padStart(6, '0')}`;
}

export function addDaysIso(baseIso: string, days: number): string {
  const baseMs = Date.parse(baseIso);
  const startMs = Number.isFinite(baseMs) ? baseMs : Date.now();
  return new Date(startMs + days * 24 * 60 * 60 * 1000).toISOString();
}

export function computeTrialWindow(startedAtIso: string, trialDays = FREE_TRIAL_DAYS): {
  trialStartedAt: string;
  trialExpiresAt: string;
} {
  return {
    trialStartedAt: startedAtIso,
    trialExpiresAt: addDaysIso(startedAtIso, trialDays),
  };
}

export function computeRemainingDays(expiryIso: string | null | undefined, nowIso = new Date().toISOString()): number {
  if (!expiryIso) return 0;
  const expMs = Date.parse(expiryIso);
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(expMs) || !Number.isFinite(nowMs) || expMs <= nowMs) return 0;
  return Math.ceil((expMs - nowMs) / (24 * 60 * 60 * 1000));
}

export function computeRenewalDates(params: {
  existingExpiryIso?: string | null;
  existingStatus?: LicenseStatus | null;
  durationDays: number;
  nowIso: string;
  isRenewal: boolean;
}): {
  startDate: string;
  expiryDate: string;
  renewalMode: LicenseRenewalRecord['renewal_mode'];
} {
  const existingMs = params.existingExpiryIso ? Date.parse(params.existingExpiryIso) : NaN;
  const nowMs = Date.parse(params.nowIso);

  const isExistingActive =
    Number.isFinite(existingMs) &&
    Number.isFinite(nowMs) &&
    existingMs > nowMs &&
    params.existingStatus !== 'suspended' &&
    params.existingStatus !== 'rejected';

  // Case A & C: Active existing license (and chained renewals) stack strictly after existing expiry
  if (isExistingActive && params.existingExpiryIso) {
    return {
      startDate: params.existingExpiryIso,
      expiryDate: addDaysIso(params.existingExpiryIso, params.durationDays),
      renewalMode: 'active_stack',
    };
  }

  // Case B: Expired or first-time activation starts from Admin approval timestamp
  return {
    startDate: params.nowIso,
    expiryDate: addDaysIso(params.nowIso, params.durationDays),
    renewalMode: params.isRenewal ? 'expired_restart' : 'initial_activation',
  };
}

export function computeEffectiveLicenseStatus(
  license: Pick<LicenseRecord, 'status' | 'expiry_date'> | null | undefined,
  nowIso = new Date().toISOString(),
): LicenseStatus {
  if (!license) return 'trial';
  if (license.status === 'suspended' || license.status === 'rejected' || license.status === 'pending_payment') {
    return license.status;
  }
  const rem = computeRemainingDays(license.expiry_date, nowIso);
  if (rem <= 0) return 'expired';
  if (rem <= EXPIRING_SOON_DAYS) return 'expiring_soon';
  return license.status === 'trial' ? 'trial' : 'active';
}

export interface ShopEntitlementState {
  effectiveStatus: LicenseStatus;
  canUsePaidModules: boolean;
  preservesData: boolean;
  canAccessBillingAndSupport: boolean;
  remainingDays: number;
  statusMessage: string;
}

export interface ShopEntitlementOptions {
  registrationStatus?: ShopRegistrationStatus | null;
  allowOfflineWorkspaceFallback?: boolean;
}

export function evaluateShopEntitlement(
  shop:
    | (Pick<ShopRecord, 'account_status' | 'trial_expires_at'> & {
        login_status?: ShopRecord['login_status'];
      })
    | null
    | undefined,
  latestLicense: LicenseRecord | null | undefined,
  nowIso = new Date().toISOString(),
  options?: ShopEntitlementOptions,
): ShopEntitlementState {
  if (
    shop?.account_status === 'suspended' ||
    shop?.login_status === 'locked' ||
    latestLicense?.status === 'suspended'
  ) {
    return {
      effectiveStatus: 'suspended',
      canUsePaidModules: false,
      preservesData: true,
      canAccessBillingAndSupport: true,
      remainingDays: 0,
      statusMessage:
        shop?.login_status === 'locked'
          ? 'Your shop login has been locked by administrator. Existing business data is preserved; contact KarobarX support.'
          : 'Shop account is suspended. Existing business data is preserved; contact KarobarX support.',
    };
  }

  if (latestLicense) {
    const effectiveStatus = computeEffectiveLicenseStatus(latestLicense, nowIso);
    const remainingDays = computeRemainingDays(latestLicense.expiry_date, nowIso);
    const isValid =
      effectiveStatus === 'active' ||
      effectiveStatus === 'expiring_soon' ||
      effectiveStatus === 'trial';
    return {
      effectiveStatus,
      canUsePaidModules: isValid,
      preservesData: true,
      canAccessBillingAndSupport: true,
      remainingDays,
      statusMessage:
        effectiveStatus === 'expired'
          ? 'Your KarobarX plan has expired. Your business data is safe; renew a plan to unlock full operations.'
          : effectiveStatus === 'expiring_soon'
            ? `License expires in ${remainingDays} day(s). Renew early without losing remaining days.`
            : `License active (${remainingDays} day(s) remaining).`,
    };
  }

  if (shop?.trial_expires_at) {
    const trialRemaining = computeRemainingDays(shop.trial_expires_at, nowIso);
    if (trialRemaining > 0) {
      return {
        effectiveStatus: 'trial',
        canUsePaidModules: true,
        preservesData: true,
        canAccessBillingAndSupport: true,
        remainingDays: trialRemaining,
        statusMessage: `7-Day Free Trial active (${trialRemaining} day(s) left).`,
      };
    }
    return {
      effectiveStatus: 'expired',
      canUsePaidModules: false,
      preservesData: true,
      canAccessBillingAndSupport: true,
      remainingDays: 0,
      statusMessage: 'Free trial ended. Existing data is preserved; choose a plan to continue.',
    };
  }

  if (options?.registrationStatus === 'rejected') {
    return {
      effectiveStatus: 'rejected',
      canUsePaidModules: false,
      preservesData: true,
      canAccessBillingAndSupport: true,
      remainingDays: 0,
      statusMessage: 'Shop registration was rejected or requires review. Existing data is preserved; check Subscription & Support.',
    };
  }

  if (shop) {
    return {
      effectiveStatus: 'pending_payment',
      canUsePaidModules: false,
      preservesData: true,
      canAccessBillingAndSupport: true,
      remainingDays: 0,
      statusMessage:
        'Your shop registration is pending verification or plan activation. Existing data is safe; activate a plan or await trial approval.',
    };
  }

  if (options?.allowOfflineWorkspaceFallback) {
    return {
      effectiveStatus: 'trial',
      canUsePaidModules: true,
      preservesData: true,
      canAccessBillingAndSupport: true,
      remainingDays: FREE_TRIAL_DAYS,
      statusMessage: 'Local offline preview workspace active.',
    };
  }

  return {
    effectiveStatus: 'pending_payment',
    canUsePaidModules: false,
    preservesData: true,
    canAccessBillingAndSupport: true,
    remainingDays: 0,
    statusMessage:
      'Complete shop registration or activate a KarobarX plan in Subscription & Plans to unlock billing and paid modules.',
  };
}

function normalizeText(raw: string | null | undefined): string {
  return (raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizePhone(raw: string | null | undefined): string {
  const digits = (raw ?? '').replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

export function normalizeTrialPhone(raw: string | null | undefined): string | null {
  const digits = (raw ?? '').replace(/\D/g, '');
  if (digits.length < 8) return null;
  if (/^(\d)\1+$/.test(digits)) return null;
  const tail = digits.length >= 10 ? digits.slice(-10) : digits;
  if (/^(\d)\1+$/.test(tail)) return null;
  return tail;
}

export function normalizeTrialEmail(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

export function evaluateRegistrationDuplicates(
  candidate: {
    phone: string;
    gstin?: string | null;
    shopName: string;
    address?: string | null;
  },
  existingShops: Pick<ShopRecord, 'id' | 'shop_code' | 'shop_name' | 'phone' | 'gstin' | 'address'>[],
): {
  status: DuplicateCheckStatus;
  notes: string;
  matchedShopIds: string[];
} {
  const candPhone = normalizePhone(candidate.phone);
  const candGstin = (candidate.gstin ?? '').trim().toUpperCase();
  const candName = normalizeText(candidate.shopName);
  const candAddr = normalizeText(candidate.address);

  const matchedIds = new Set<string>();
  const reasons: string[] = [];
  let hasExactGstinOrShop = false;

  for (const shop of existingShops) {
    const shopPhone = normalizePhone(shop.phone);
    const shopGstin = (shop.gstin ?? '').trim().toUpperCase();
    const shopName = normalizeText(shop.shop_name);
    const shopAddr = normalizeText(shop.address);

    if (candGstin && shopGstin && candGstin === shopGstin) {
      hasExactGstinOrShop = true;
      matchedIds.add(shop.id);
      reasons.push(`Exact GSTIN match with ${shop.shop_name} (${shop.shop_code})`);
    }

    const phoneMatches = Boolean(candPhone && shopPhone && candPhone === shopPhone);
    const nameMatches = Boolean(candName && shopName && (shopName === candName || shopName.includes(candName) || candName.includes(shopName)));
    const addrMatches = Boolean(candAddr && shopAddr && (shopAddr.includes(candAddr) || candAddr.includes(shopAddr)));

    if (phoneMatches && nameMatches) {
      hasExactGstinOrShop = true;
      matchedIds.add(shop.id);
      reasons.push(`Mobile + Shop name match with ${shop.shop_name} (${shop.shop_code})`);
    } else if (phoneMatches) {
      // Do NOT auto-reject shared mobile numbers; route for manual Super Admin review
      matchedIds.add(shop.id);
      reasons.push(`Shared mobile number with ${shop.shop_name} (${shop.shop_code}) — review manually`);
    } else if (nameMatches && addrMatches) {
      matchedIds.add(shop.id);
      reasons.push(`Similar shop name & address with ${shop.shop_name} (${shop.shop_code})`);
    }
  }

  if (matchedIds.size === 0) {
    return {
      status: 'clear',
      notes: 'No matching phone, GSTIN, or shop identity found.',
      matchedShopIds: [],
    };
  }

  return {
    status: hasExactGstinOrShop ? 'exact_match' : 'possible_match',
    notes: reasons.join(' | '),
    matchedShopIds: Array.from(matchedIds),
  };
}
