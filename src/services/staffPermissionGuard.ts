import { useAuthStore } from '@/stores/authStore';
import type { StaffPermissions } from '@/types/database';

export type RequiredStaffPermission = keyof StaffPermissions | 'owner_only';

export const PERMISSION_DESCRIPTIONS: Record<RequiredStaffPermission, string> = {
  pos: 'POS Billing',
  inventory: 'Inventory & Products',
  purchases: 'Purchases & Suppliers',
  khata: 'Udhaar / Khata & Customers',
  reports: 'Profit, Expenses & Reports',
  settings: 'Business Settings & Backups',
  cancel_bill: 'Cancel / Return Bills',
  edit_invoice: 'Edit Invoices',
  discounts: 'Apply Discounts',
  quotations: 'Quotations / Estimates',
  deliveries: 'Home Deliveries',
  owner_only: 'Owner Access',
};

export function isOwnerMode(): boolean {
  return useAuthStore.getState().activeStaff === null;
}

export function checkStaffPermission(required: RequiredStaffPermission): boolean {
  const active = useAuthStore.getState().activeStaff;
  if (!active) return true;
  if (required === 'owner_only') return false;
  if (active.role === 'owner') return true;
  return Boolean(active.permissions[required]);
}

export function assertStaffPermission(
  required: RequiredStaffPermission,
  actionLabel: string,
): void {
  if (checkStaffPermission(required)) return;
  const active = useAuthStore.getState().activeStaff;
  if (required === 'owner_only') {
    throw new Error(
      `Owner authentication required for ${actionLabel}. Current operator: ${active?.name ?? 'staff'} (${active?.role ?? 'staff'}).`,
    );
  }
  throw new Error(
    `Access restricted: "${PERMISSION_DESCRIPTIONS[required]}" permission is required for ${actionLabel}.`,
  );
}

/**
 * Normalizes a pathname (e.g. from Expo Router `usePathname()`) into its leading path segments
 * and returns the staff RBAC permission required to access that route, or `null` if open to any
 * authenticated shop operator.
 */
export function getRequiredPermissionForRoute(
  pathname: string,
  searchParams?: { mode?: string | string[] },
): RequiredStaffPermission | null {
  const clean = pathname.split('?')[0].replace(/\/+$/, '') || '/';

  if (
    clean === '/staff/login' ||
    clean === '/settings/legal' ||
    clean === '/notifications' ||
    clean === '/business-insights' ||
    clean === '/ai-assistant' ||
    clean === '/(tabs)' ||
    clean === '/(tabs)/index' ||
    clean === '/(tabs)/inventory' ||
    clean === '/(tabs)/more'
  ) {
    return null;
  }

  if (clean === '/staff' || clean.startsWith('/staff/')) {
    return 'owner_only';
  }
  if (clean === '/subscription' || clean === '/business-setup') {
    return 'owner_only';
  }
  if (clean === '/settings' || clean.startsWith('/settings/')) {
    return 'settings';
  }
  if (clean === '/reports' || clean.startsWith('/reports/')) {
    return 'reports';
  }
  if (clean === '/expenses' || clean.startsWith('/expenses/')) {
    return 'reports';
  }
  if (
    clean === '/purchases' ||
    clean.startsWith('/purchases/') ||
    clean === '/suppliers' ||
    clean.startsWith('/suppliers/')
  ) {
    return 'purchases';
  }
  if (clean === '/products/form') {
    return 'inventory';
  }
  if (clean === '/products/scanner') {
    const rawMode = Array.isArray(searchParams?.mode)
      ? searchParams?.mode[0]
      : searchParams?.mode;
    if (rawMode === 'fill') return 'inventory';
    if (rawMode === 'pos') return 'pos';
    return null;
  }
  if (clean === '/quotations' || clean.startsWith('/quotations/')) {
    return 'quotations';
  }
  if (clean === '/deliveries' || clean.startsWith('/deliveries/')) {
    return 'deliveries';
  }
  if (
    clean === '/(tabs)/khata' ||
    clean === '/khata' ||
    clean === '/customers' ||
    clean.startsWith('/customers/')
  ) {
    return 'khata';
  }
  if (
    clean === '/(tabs)/pos' ||
    clean === '/pos' ||
    clean === '/sales' ||
    clean.startsWith('/sales/')
  ) {
    return 'pos';
  }

  return null;
}
