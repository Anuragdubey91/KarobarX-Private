import { create } from 'zustand';
import type { ShopEntitlementState } from '@/services/licensingService';
import type {
  Business,
  BusinessSettings,
  LicenseRecord,
  ShopRecord,
  StaffPermissions,
  StaffRole,
} from '@/types/database';

export interface AuthUserSummary {
  id: string;
  email: string;
  fullName: string;
  phone?: string | null;
  emailConfirmed?: boolean;
}

export interface ActiveStaffOperator {
  id: string | null;
  name: string;
  role: StaffRole;
  permissions: StaffPermissions;
}

export const OWNER_PERMISSIONS: StaffPermissions = {
  pos: true,
  inventory: true,
  purchases: true,
  khata: true,
  reports: true,
  settings: true,
  cancel_bill: true,
  edit_invoice: true,
  discounts: true,
  quotations: true,
  deliveries: true,
};

export const DEFAULT_ROLE_PERMISSIONS: Record<'manager' | 'cashier', StaffPermissions> = {
  manager: {
    pos: true,
    inventory: true,
    purchases: true,
    khata: true,
    reports: true,
    settings: false,
    cancel_bill: true,
    edit_invoice: true,
    discounts: true,
    quotations: true,
    deliveries: true,
  },
  cashier: {
    pos: true,
    inventory: false,
    purchases: false,
    khata: true,
    reports: false,
    settings: false,
    cancel_bill: false,
    edit_invoice: false,
    discounts: true,
    quotations: true,
    deliveries: true,
  },
};

export type SyncStateKind = 'idle' | 'syncing' | 'offline' | 'error';

interface AuthState {
  initialized: boolean;
  user: AuthUserSummary | null;
  business: Business | null;
  businessSettings: BusinessSettings | null;
  activeShop: ShopRecord | null;
  latestLicense: LicenseRecord | null;
  entitlement: ShopEntitlementState | null;
  entitlementChecked: boolean;
  activeStaff: ActiveStaffOperator | null;
  isOfflineSession: boolean;
  syncState: SyncStateKind;
  pendingSyncCount: number;
  failedSyncCount: number;
  lastSyncedAt: string | null;
  setInitialized: (val: boolean) => void;
  setUser: (user: AuthUserSummary | null, isOffline?: boolean) => void;
  setBusinessContext: (business: Business | null, settings: BusinessSettings | null) => void;
  setShopEntitlement: (
    shop: ShopRecord | null,
    license: LicenseRecord | null,
    entitlement: ShopEntitlementState | null,
    checked?: boolean,
  ) => void;
  setActiveStaff: (staff: ActiveStaffOperator | null) => void;
  exitStaffMode: () => void;
  hasPermission: (key: keyof StaffPermissions) => boolean;
  setSyncStats: (stats: {
    syncState?: SyncStateKind;
    pendingCount?: number;
    failedCount?: number;
    lastSyncedAt?: string | null;
  }) => void;
  clearSession: () => void;
}

export const useAuthStore = create<AuthState>((set, get) => ({
  initialized: false,
  user: null,
  business: null,
  businessSettings: null,
  activeShop: null,
  latestLicense: null,
  entitlement: null,
  entitlementChecked: false,
  activeStaff: null,
  isOfflineSession: false,
  syncState: 'idle',
  pendingSyncCount: 0,
  failedSyncCount: 0,
  lastSyncedAt: null,

  setInitialized: (initialized) => set({ initialized }),
  setUser: (user, isOffline = false) => set({ user, isOfflineSession: isOffline }),
  setBusinessContext: (business, businessSettings) => set({ business, businessSettings }),
  setShopEntitlement: (activeShop, latestLicense, entitlement, checked = true) =>
    set({ activeShop, latestLicense, entitlement, entitlementChecked: checked }),
  setActiveStaff: (activeStaff) => set({ activeStaff }),
  exitStaffMode: () => set({ activeStaff: null }),
  hasPermission: (key) => {
    const active = get().activeStaff;
    if (!active || active.role === 'owner') return true;
    return Boolean(active.permissions[key]);
  },
  setSyncStats: (stats) =>
    set((prev) => ({
      syncState: stats.syncState ?? prev.syncState,
      pendingSyncCount: stats.pendingCount ?? prev.pendingSyncCount,
      failedSyncCount: stats.failedCount ?? prev.failedSyncCount,
      lastSyncedAt: stats.lastSyncedAt !== undefined ? stats.lastSyncedAt : prev.lastSyncedAt,
    })),
  clearSession: () =>
    set({
      user: null,
      business: null,
      businessSettings: null,
      activeShop: null,
      latestLicense: null,
      entitlement: null,
      entitlementChecked: false,
      activeStaff: null,
      isOfflineSession: false,
      syncState: 'idle',
      pendingSyncCount: 0,
      failedSyncCount: 0,
      lastSyncedAt: null,
    }),
}));
