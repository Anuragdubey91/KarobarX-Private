import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';
import type { ShopRecord } from '@/types/database';

function makeActiveShop(overrides: Partial<ShopRecord> = {}): ShopRecord {
  const now = '2026-12-01T00:00:00.000Z';
  return {
    id: 'shop-rbac-1',
    shop_code: 'KX-SHP-2026-0101',
    business_id: 'biz-rbac-1',
    owner_user_id: 'owner-rbac-1',
    shop_name: 'Gupta General Store',
    owner_name: 'Vikas Gupta',
    phone: '9876543210',
    email: 'owner@gupta.in',
    category: 'Kirana',
    address: 'Indore',
    gstin: null,
    registered_by_id: 'owner-rbac-1',
    registered_by_name: 'Self',
    registered_by_role: 'self',
    registration_date: now,
    account_status: 'active',
    login_status: 'active',
    trial_started_at: '2026-12-01T00:00:00.000Z',
    trial_expires_at: '2026-12-31T00:00:00.000Z',
    device_fingerprint: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

describe('KarobarX Batch C — Owner Auth, Staff RBAC & Stack Route Guards', () => {
  afterEach(() => {
    try {
      const { useAuthStore } = require('@/stores/authStore') as typeof import('@/stores/authStore');
      useAuthStore.getState().clearSession();
    } catch {
      // ignore if isolated
    }
    teardownTestDb();
    jest.restoreAllMocks();
  });

  it('requires real Owner Password or Owner Security PIN to exit staff mode and enforces rate limiting (AUD-C3)', async () => {
    const db = createInMemoryTestDb();
    let cloudOnline = true;
    let passwordMatches = false;

    let authService!: typeof import('@/services/authService');
    let staffRepo!: typeof import('@/database/repositories/staffRepo');
    let businessRepo!: typeof import('@/database/repositories/businessRepo');
    let useAuthStore!: typeof import('@/stores/authStore').useAuthStore;

    jest.resetModules();
    await jest.isolateModulesAsync(async () => {
      require('@/database/sqlite').__setTestDatabase(db);
      jest.doMock('expo-network', () => ({
        getNetworkStateAsync: jest.fn(async () => ({
          isConnected: cloudOnline,
          isInternetReachable: cloudOnline,
        })),
      }));
      jest.doMock('@/services/supabase', () => ({
        SUPABASE_URL: 'https://mjpzmfzceobihpisaaym.supabase.co',
        SUPABASE_ANON_KEY: 'sb_publishable_staging_test_placeholder_key',
        isSupabaseConfigured: true,
        getSupabaseProjectRef: () => 'mjpzmfzceobihpisaaym',
        getSupabase: () => ({
          auth: {
            signInWithPassword: async ({ password }: { email: string; password: string }) => {
              if (password === 'OwnerSecret@123' && passwordMatches) {
                return {
                  data: { user: { id: 'owner-rbac-1', email: 'owner@gupta.in' } },
                  error: null,
                };
              }
              return { data: { user: null }, error: new Error('Invalid login credentials') };
            },
            getSession: async () => ({ data: { session: null }, error: null }),
            getUser: async () => ({ data: { user: null }, error: null }),
            onAuthStateChange: () => ({ data: { subscription: { unsubscribe: jest.fn() } } }),
            signOut: async () => ({ error: null }),
          },
        }),
      }));

      authService = require('@/services/authService');
      staffRepo = require('@/database/repositories/staffRepo');
      businessRepo = require('@/database/repositories/businessRepo');
      useAuthStore = require('@/stores/authStore').useAuthStore;
    });

    const { business, settings } = await businessRepo.saveBusinessAndSettings({
      id: 'biz-rbac-1',
      owner_id: 'owner-rbac-1',
      name: 'Gupta General Store',
      owner_name: 'Vikas Gupta',
      category: 'Kirana',
      phone: '9876543210',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'KG',
      gst_enabled: true,
      default_gst_rate: 18,
      allow_negative_stock: false,
    });

    useAuthStore.setState({
      initialized: true,
      user: { id: 'owner-rbac-1', email: 'owner@gupta.in', fullName: 'Vikas Gupta', emailConfirmed: true },
      business,
      businessSettings: settings,
      isOfflineSession: false,
      entitlementChecked: true,
      entitlement: {
        effectiveStatus: 'trial',
        canUsePaidModules: true,
        preservesData: true,
        canAccessBillingAndSupport: true,
        remainingDays: 7,
        statusMessage: 'Active trial',
      },
    });

    const { DEFAULT_ROLE_PERMISSIONS } = require('@/stores/authStore');
    const cashier = await staffRepo.saveStaffMember({
      businessId: business.id,
      name: 'Sunil Cashier',
      role: 'cashier',
      pin: '4321',
      permissions: { ...DEFAULT_ROLE_PERMISSIONS.cashier },
    });

    // Owner configures an Owner Security PIN while in Owner mode
    await authService.setOwnerUnlockPin('9988');
    expect(await authService.hasOwnerUnlockPin(business.id, 'owner-rbac-1')).toBe(true);

    // Switch into Cashier operator mode
    const authed = await staffRepo.authenticateStaffPin(business.id, '4321');
    useAuthStore.getState().setActiveStaff(staffRepo.toActiveStaffOperator(authed));
    expect(useAuthStore.getState().activeStaff?.role).toBe('cashier');

    // Cashier CANNOT overwrite Owner Security PIN or create/edit staff
    await expect(authService.setOwnerUnlockPin('1111')).rejects.toThrow(/Owner authentication required/i);
    await expect(
      staffRepo.saveStaffMember({
        businessId: business.id,
        name: 'Rogue Admin',
        role: 'manager',
        pin: '7777',
        permissions: { ...DEFAULT_ROLE_PERMISSIONS.manager },
      }),
    ).rejects.toThrow(/Owner authentication required/i);

    // Wrong password & wrong PIN fail cleanly without exiting staff mode
    await expect(authService.verifyOwnerAndExitStaffMode({ password: 'wrong' })).rejects.toThrow(
      /Invalid Owner account password/i,
    );
    expect(useAuthStore.getState().activeStaff?.id).toBe(cashier.id);

    // Empty credentials rejected
    await expect(authService.verifyOwnerAndExitStaffMode({})).rejects.toThrow(/Enter your Owner/i);

    // Offline PIN verification works with correct Owner Security PIN
    cloudOnline = false;
    await expect(authService.verifyOwnerAndExitStaffMode({ password: 'OwnerSecret@123' })).rejects.toThrow(
      /offline/i,
    );
    await authService.verifyOwnerAndExitStaffMode({ ownerPin: '9988' });
    expect(useAuthStore.getState().activeStaff).toBeNull();

    // Switch back to Cashier & test online Owner password unlock
    useAuthStore.getState().setActiveStaff(staffRepo.toActiveStaffOperator(authed));
    cloudOnline = true;
    passwordMatches = true;
    await authService.verifyOwnerAndExitStaffMode({ password: 'OwnerSecret@123' });
    expect(useAuthStore.getState().activeStaff).toBeNull();

    // Audit log recorded the verified owner unlock events
    const logs = await staffRepo.listStaffActivityLogs(business.id);
    expect(logs.some((l) => l.action === 'owner_unlocked')).toBe(true);

    // Rate-limit locks out after exhausting attempts
    useAuthStore.getState().setActiveStaff(staffRepo.toActiveStaffOperator(authed));
    for (let i = 0; i < 6; i += 1) {
      await expect(authService.verifyOwnerAndExitStaffMode({ ownerPin: '0000' })).rejects.toThrow();
    }
    await expect(authService.verifyOwnerAndExitStaffMode({ ownerPin: '9988' })).rejects.toThrow(/locked|wait/i);
  }, 15000);

  it('enforces staff RBAC across repositories while preserving allowed cashier workflows (AUD-H11)', async () => {
    const db = createInMemoryTestDb();
    require('@/database/sqlite').__setTestDatabase(db);

    const { saveBusinessAndSettings } = require('@/database/repositories/businessRepo');
    const { saveProduct, adjustProductStock } = require('@/database/repositories/productRepo');
    const { saveCustomer } = require('@/database/repositories/customerRepo');
    const { saveSupplier } = require('@/database/repositories/supplierRepo');
    const { createPurchase } = require('@/database/repositories/purchaseRepo');
    const { saveExpense } = require('@/database/repositories/expenseRepo');
    const { addSupplierKhataEntry, recordCustomerUdhaarJama } = require('@/database/repositories/khataRepo');
    const { createSale, editSale, reverseSale } = require('@/database/repositories/salesRepo');
    const { createQuotation } = require('@/database/repositories/quotationRepo');
    const { exportBusinessBackup } = require('@/database/repositories/backupRepo');
    const { DEFAULT_ROLE_PERMISSIONS, useAuthStore } = require('@/stores/authStore');

    const { business, settings } = await saveBusinessAndSettings({
      id: 'biz-rbac-2',
      owner_id: 'owner-rbac-2',
      name: 'Sharma Kirana',
      owner_name: 'Ramesh Sharma',
      category: 'Kirana',
      phone: '9876543211',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'SK',
      gst_enabled: true,
      default_gst_rate: 5,
      allow_negative_stock: false,
    });

    const prod = await saveProduct({
      business_id: business.id,
      category_name: 'Grocery',
      name: 'Atta 5kg',
      unit: 'bag',
      purchase_price: 200,
      selling_price: 240,
      gst_rate: 5,
      opening_stock: 10,
      min_stock_level: 2,
    });
    const cust = await saveCustomer({
      business_id: business.id,
      name: 'Mohit Customer',
      phone: '9988776655',
    });
    const sup = await saveSupplier({
      business_id: business.id,
      name: 'Wholesale Co',
      phone: '9988776600',
    });

    // Switch to restricted Cashier (pos, khata, discounts, quotations, deliveries = true; inventory, purchases, reports, settings, edit_invoice, cancel_bill = false)
    useAuthStore.setState({
      initialized: true,
      user: { id: 'owner-rbac-2', email: 'ramesh@kirana.in', fullName: 'Ramesh Sharma', emailConfirmed: true },
      business,
      businessSettings: settings,
      entitlementChecked: true,
      entitlement: {
        effectiveStatus: 'trial',
        canUsePaidModules: true,
        preservesData: true,
        canAccessBillingAndSupport: true,
        remainingDays: 7,
        statusMessage: 'Active trial',
      },
      activeStaff: {
        id: 'cashier-1',
        name: 'Mohan Cashier',
        role: 'cashier',
        permissions: { ...DEFAULT_ROLE_PERMISSIONS.cashier },
      },
    });

    // Allowed Cashier operations succeed
    const sale = await createSale({
      businessId: business.id,
      customerId: cust.id,
      customerName: cust.name,
      items: [
        {
          productId: prod.id,
          productName: prod.name,
          unit: prod.unit,
          quantity: 1,
          unitPrice: prod.selling_price,
          purchaseCost: prod.purchase_price,
          discountAmount: 0,
          taxRate: 5,
        },
      ],
      gstEnabled: true,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paymentMethod: 'credit',
      paidAmount: 0,
      staffId: 'cashier-1',
      staffName: 'Mohan Cashier',
    });
    expect(sale.sale.total_amount).toBeGreaterThan(0);

    await expect(
      recordCustomerUdhaarJama({
        businessId: business.id,
        customerId: cust.id,
        amount: 50,
        paymentMethod: 'cash',
        staffId: 'cashier-1',
        staffName: 'Mohan Cashier',
      }),
    ).resolves.toBeTruthy();

    await expect(
      createQuotation({
        businessId: business.id,
        customerId: cust.id,
        customerName: cust.name,
        items: [
          {
            productId: prod.id,
            productName: prod.name,
            unit: prod.unit,
            quantity: 1,
            unitPrice: prod.selling_price,
            purchaseCost: prod.purchase_price,
            discountAmount: 0,
            taxRate: 5,
          },
        ],
        gstEnabled: true,
        billDiscountType: 'flat',
        billDiscountValue: 0,
        staffId: 'cashier-1',
        staffName: 'Mohan Cashier',
      }),
    ).resolves.toBeTruthy();

    // Disallowed Cashier operations fail at the repository layer
    await expect(
      saveProduct({
        business_id: business.id,
        category_name: 'Grocery',
        name: 'Unauthorized Item',
        unit: 'pcs',
        purchase_price: 10,
        selling_price: 15,
        gst_rate: 0,
        opening_stock: 5,
        min_stock_level: 1,
      }),
    ).rejects.toThrow(/Inventory & Products/i);

    await expect(
      adjustProductStock({
        businessId: business.id,
        productId: prod.id,
        type: 'adjustment_in',
        quantity: 5,
        allowNegativeStock: false,
      }),
    ).rejects.toThrow(/Inventory & Products/i);

    await expect(
      createPurchase({
        businessId: business.id,
        supplierId: sup.id,
        invoiceNumber: 'P-1',
        purchaseDate: new Date().toISOString(),
        items: [{ productId: prod.id, productName: prod.name, unit: 'bag', quantity: 1, unitCost: 200 }],
        additionalCosts: 0,
        paidAmount: 200,
        paymentMethod: 'cash',
      }),
    ).rejects.toThrow(/Purchases & Suppliers/i);

    await expect(
      saveSupplier({ business_id: business.id, name: 'Rogue Supplier' }),
    ).rejects.toThrow(/Purchases & Suppliers/i);

    await expect(
      addSupplierKhataEntry({
        businessId: business.id,
        supplierId: sup.id,
        entryType: 'jama',
        amount: 100,
      }),
    ).rejects.toThrow(/Purchases & Suppliers/i);

    await expect(
      saveExpense({
        business_id: business.id,
        category_name: 'Rent',
        description: 'Unauthorized Expense',
        amount: 500,
        payment_method: 'cash',
        expense_date: new Date().toISOString(),
      }),
    ).rejects.toThrow(/Profit, Expenses & Reports/i);

    await expect(
      editSale({
        businessId: business.id,
        saleId: sale.sale.id,
        items: sale.items.map((i: typeof sale.items[number]) => ({
          productId: i.product_id,
          productName: i.product_name,
          unit: i.unit,
          quantity: i.quantity,
          unitPrice: i.unit_price,
          purchaseCost: i.purchase_cost,
          discountAmount: 0,
          taxRate: i.tax_rate,
        })),
        gstEnabled: true,
        billDiscountType: 'flat',
        billDiscountValue: 0,
        reason: 'Test',
      }),
    ).rejects.toThrow(/Edit Invoices/i);

    await expect(
      reverseSale({
        businessId: business.id,
        saleId: sale.sale.id,
        targetStatus: 'cancelled',
      }),
    ).rejects.toThrow(/Cancel \/ Return Bills/i);

    await expect(
      saveBusinessAndSettings({
        id: business.id,
        owner_id: business.owner_id,
        name: 'Hijacked Shop',
        owner_name: business.owner_name,
        category: business.category,
        phone: business.phone,
        currency: 'INR',
        financial_year: '2026-2027',
        invoice_prefix: 'HK',
        gst_enabled: true,
        default_gst_rate: 18,
        allow_negative_stock: false,
      }),
    ).rejects.toThrow(/Business Settings/i);

    await expect(exportBusinessBackup(business.id)).rejects.toThrow(/Owner authentication required/i);
  });

  it('guards all non-tab stack routes for auth, platform isolation, lock/suspension, and staff RBAC (AUD-H12)', () => {
    const { resolveShopkeeperRouteAccess } = require('@/features/auth/authRouting');
    const { DEFAULT_ROLE_PERMISSIONS } = require('@/stores/authStore');

    const baseState = {
      settingsHydrated: true,
      hasSeenOnboarding: true,
      authInitialized: true,
      adminInitialized: true,
      adminVerifying: false,
      adminServerVerified: false,
      adminSession: null,
      adminSessionExpired: false,
      user: { id: 'owner-rbac-1', email: 'owner@gupta.in', fullName: 'Vikas Gupta', emailConfirmed: true },
      business: { id: 'biz-rbac-1', owner_id: 'owner-rbac-1', name: 'Gupta General Store' } as never,
      activeShop: makeActiveShop(),
      entitlement: { effectiveStatus: 'trial', canUsePaidModules: true } as never,
      activeStaff: null,
      isOfflineSession: false,
    };

    // Unauthenticated direct URL visits redirect to /(auth)/login
    for (const path of [
      '/customers/form',
      '/purchases/create',
      '/settings/payment-settings',
      '/reports',
      '/sales/123',
    ]) {
      expect(
        resolveShopkeeperRouteAccess({ ...baseState, user: null, business: null, pathname: path }),
      ).toEqual({ redirectHref: '/(auth)/login', deniedPermission: null });
    }

    // Verified Super Admin or Salesman cannot browse shopkeeper stack routes directly
    expect(
      resolveShopkeeperRouteAccess({
        ...baseState,
        adminServerVerified: true,
        adminSession: {
          userId: 'owner-rbac-1',
          email: 'admin@karobarx.in',
          fullName: 'Founder',
          role: 'super_admin',
          isSandboxMode: false,
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
        pathname: '/customers/form',
      }),
    ).toEqual({ redirectHref: '/admin', deniedPermission: null });

    // User without business redirects to /business-setup
    expect(
      resolveShopkeeperRouteAccess({ ...baseState, business: null, pathname: '/purchases/create' }),
    ).toEqual({ redirectHref: '/business-setup', deniedPermission: null });

    // Locked shop redirects to /(auth)/login; suspended shop redirects to /subscription
    expect(
      resolveShopkeeperRouteAccess({
        ...baseState,
        activeShop: makeActiveShop({ login_status: 'locked' }),
        pathname: '/customers/123',
      }),
    ).toEqual({ redirectHref: '/(auth)/login', deniedPermission: null });
    expect(
      resolveShopkeeperRouteAccess({
        ...baseState,
        activeShop: makeActiveShop({ account_status: 'suspended' }),
        entitlement: { effectiveStatus: 'suspended', canUsePaidModules: false } as never,
        pathname: '/customers/123',
      }),
    ).toEqual({ redirectHref: '/subscription', deniedPermission: null });

    // Cashier direct URL checks
    const cashierState = {
      ...baseState,
      activeStaff: {
        id: 'cashier-1',
        name: 'Mohan Cashier',
        role: 'cashier' as const,
        permissions: { ...DEFAULT_ROLE_PERMISSIONS.cashier },
      },
    };

    expect(resolveShopkeeperRouteAccess({ ...cashierState, pathname: '/purchases/create' }).deniedPermission).toBe('purchases');
    expect(resolveShopkeeperRouteAccess({ ...cashierState, pathname: '/suppliers/form' }).deniedPermission).toBe('purchases');
    expect(resolveShopkeeperRouteAccess({ ...cashierState, pathname: '/reports' }).deniedPermission).toBe('reports');
    expect(resolveShopkeeperRouteAccess({ ...cashierState, pathname: '/expenses/form' }).deniedPermission).toBe('reports');
    expect(resolveShopkeeperRouteAccess({ ...cashierState, pathname: '/products/form' }).deniedPermission).toBe('inventory');
    expect(
      resolveShopkeeperRouteAccess({ ...cashierState, pathname: '/products/scanner', searchParams: { mode: 'fill' } }).deniedPermission,
    ).toBe('inventory');
    expect(resolveShopkeeperRouteAccess({ ...cashierState, pathname: '/settings/payment-settings' }).deniedPermission).toBe('settings');
    expect(resolveShopkeeperRouteAccess({ ...cashierState, pathname: '/staff' }).deniedPermission).toBe('owner_only');
    expect(resolveShopkeeperRouteAccess({ ...cashierState, pathname: '/business-setup' }).deniedPermission).toBe('owner_only');
    expect(resolveShopkeeperRouteAccess({ ...cashierState, pathname: '/subscription' }).deniedPermission).toBe('owner_only');

    // Allowed Cashier direct routes pass cleanly
    expect(resolveShopkeeperRouteAccess({ ...cashierState, pathname: '/sales' })).toEqual({
      redirectHref: null,
      deniedPermission: null,
    });
    expect(resolveShopkeeperRouteAccess({ ...cashierState, pathname: '/customers' })).toEqual({
      redirectHref: null,
      deniedPermission: null,
    });
    expect(
      resolveShopkeeperRouteAccess({ ...cashierState, pathname: '/products/scanner', searchParams: { mode: 'pos' } }),
    ).toEqual({
      redirectHref: null,
      deniedPermission: null,
    });
    expect(resolveShopkeeperRouteAccess({ ...cashierState, pathname: '/staff/login' })).toEqual({
      redirectHref: null,
      deniedPermission: null,
    });
  });

  it('hides monthlyProfit, blocks unauthorized dashboard quick actions / voice navigation, disables POS QuickAddProduct for Cashier, and removes unauthenticated Switch Back to Owner buttons', async () => {
    const pushedRoutes: string[] = [];
    const redirects: string[] = [];
    const toasts: Array<[string, string]> = [];

    jest.resetModules();
    await jest.isolateModulesAsync(async () => {
      jest.doMock('lucide-react-native', () => {
        const ReactLib = require('react');
        const { View } = require('react-native');
        return new Proxy(
          {},
          {
            get: (_target, prop) => {
              if (prop === '__esModule') return true;
              return (props: Record<string, unknown>) => ReactLib.createElement(View, props);
            },
          },
        );
      });
      jest.doMock('expo-router', () => {
        const ReactMod = require('react');
        return {
          Redirect: ({ href }: { href: string }) => {
            redirects.push(href);
            return ReactMod.createElement('Redirect', { href });
          },
          router: {
            push: (href: string) => pushedRoutes.push(href),
            replace: jest.fn(),
            back: jest.fn(),
          },
          useLocalSearchParams: () => ({}),
        };
      });
      jest.doMock('react-native-safe-area-context', () => ({
        SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
        useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
      }));
      jest.doMock('@/components/charts/SalesChart', () => ({
        SalesChart: () => null,
      }));
      jest.doMock('@/components/ui/SyncStatusPill', () => ({
        SyncStatusPill: () => null,
      }));
      jest.doMock('@/components/ui/Skeleton', () => ({
        Skeleton: () => null,
        ListSkeleton: () => null,
      }));
      jest.doMock('@/components/pos/QuickAddProductModal', () => ({
        QuickAddProductModal: () => {
          const ReactMod = require('react');
          return ReactMod.createElement('QuickAddProductMock', null);
        },
      }));
      jest.doMock('@/components/pos/QuickAddCustomerModal', () => ({
        QuickAddCustomerModal: () => null,
      }));
      jest.doMock('@/components/payments/UpiQrCard', () => ({
        UpiQrCard: () => null,
      }));
      jest.doMock('@/components/ui/VoiceModal', () => ({
        VoiceModal: ({ visible, onConfirm }: { visible: boolean; onConfirm: (r: { rawTranscript: string; navTarget: { route: string; label: string } }) => void }) => {
          const ReactMod = require('react');
          return ReactMod.createElement('VoiceModalMock', {
            visible,
            onTriggerReports: () =>
              onConfirm({ rawTranscript: 'open reports', navTarget: { route: '/reports', label: 'Reports & Profit' } }),
          });
        },
      }));
      jest.doMock('@/components/ui/KeyboardAwareScrollView', () => ({
        KeyboardAwareScrollView: ({ children }: { children: React.ReactNode }) => children,
        KeyboardCoordinatorProvider: ({ children }: { children: React.ReactNode }) => children,
        useAndroidKeyboardOverlap: () => 0,
        useKeyboardCoordinator: () => null,
      }));
      jest.doMock('@tanstack/react-query', () => ({
        useQuery: ({ queryKey }: { queryKey: string[] }) => {
          if (queryKey[0] === 'dashboard') {
            return {
              data: {
                todaySales: 5000,
                todayInvoices: 4,
                todayProfit: 950,
                todayGrossProfit: 1200,
                todayCashCollection: 3000,
                todayUpiCollection: 2000,
                todayCardCollection: 0,
                todayBankCollection: 0,
                todayCreditSales: 0,
                todayCreditCollected: 0,
                pendingCustomerPayments: 1000,
                pendingSupplierPayments: 4500,
                totalExpenses: 7500,
                totalPurchases: 25000,
                totalProducts: 40,
                lowStockProducts: 2,
                outOfStockProducts: 1,
                salesSeries: [],
                monthlySales: 42000,
                monthlyExpenses: 11111,
                monthlyProfit: 22222,
                recentTransactions: [],
              },
              isLoading: false,
              refetch: jest.fn(),
              isRefetching: false,
            };
          }
          return { data: [], isLoading: false, refetch: jest.fn(), isRefetching: false };
        },
        useQueryClient: () => ({ invalidateQueries: jest.fn(), setQueryData: jest.fn() }),
      }));

      const IsolatedReact = require('react') as typeof import('react');
      const IsolatedRenderer = require('react-test-renderer') as typeof import('react-test-renderer');
      const { act } = IsolatedRenderer;
      const { DEFAULT_ROLE_PERMISSIONS, useAuthStore } = require('@/stores/authStore');
      const { useAdminStore } = require('@/stores/adminStore');
      const { useToastStore } = require('@/stores/toastStore');
      useToastStore.setState({
        show: (type: string, msg: string) => toasts.push([type, msg]),
      } as never);
      useAdminStore.setState({
        initialized: true,
        verifying: false,
        serverVerified: false,
        session: null,
      });

      useAuthStore.setState({
        initialized: true,
        user: { id: 'owner-rbac-1', email: 'owner@gupta.in', fullName: 'Vikas', emailConfirmed: true },
        business: { id: 'biz-rbac-1', owner_id: 'owner-rbac-1', name: 'Gupta Store', currency: 'INR', category: 'Kirana', financial_year: '2026-2027' } as never,
        activeShop: makeActiveShop(),
        entitlement: { effectiveStatus: 'trial', canUsePaidModules: true, preservesData: true, canAccessBillingAndSupport: true, remainingDays: 7, statusMessage: 'Trial active' },
        entitlementChecked: true,
        activeStaff: {
          id: 'cashier-1',
          name: 'Mohan Cashier',
          role: 'cashier',
          permissions: { ...DEFAULT_ROLE_PERMISSIONS.cashier },
        },
      });

      const extractRenderedText = (node: unknown): string => {
        if (typeof node === 'string' || typeof node === 'number') return String(node);
        if (Array.isArray(node)) return node.map(extractRenderedText).join(' ');
        if (node && typeof node === 'object') {
          const obj = node as {
            type?: string;
            props?: { title?: unknown; label?: unknown; href?: unknown };
            children?: unknown[];
          };
          const parts: string[] = [];
          if (obj.type) parts.push(`[${obj.type}]`);
          if (typeof obj.props?.title === 'string') parts.push(obj.props.title);
          if (typeof obj.props?.label === 'string') parts.push(obj.props.label);
          if (typeof obj.props?.href === 'string') parts.push(obj.props.href);
          if (Array.isArray(obj.children)) parts.push(obj.children.map(extractRenderedText).join(' '));
          return parts.join(' ').trim();
        }
        return '';
      };

      const DashboardScreen = require('@/app/(tabs)/index').default;
      const PosScreen = require('@/app/(tabs)/pos').default;
      const StaffLoginScreen = require('@/app/staff/login').default;
      const StaffListScreen = require('@/app/staff/index').default;
      const PurchasesListScreen = require('@/app/purchases/index').default;

      let dashTree!: import('react-test-renderer').ReactTestRenderer;
      await act(async () => {
        dashTree = IsolatedRenderer.create(IsolatedReact.createElement(DashboardScreen));
      });
      const dashText = extractRenderedText(dashTree.toJSON());
      expect(dashText).not.toContain('22,222');
      expect(dashText).not.toContain('11,111');
      expect(dashText).toContain('Restricted');

      // Voice navigation to /reports must be rejected for Cashier
      const voiceMock = dashTree.root.findByType('VoiceModalMock' as never);
      await act(async () => {
        voiceMock.props.onTriggerReports();
      });
      expect(pushedRoutes).not.toContain('/reports');
      expect(toasts.some(([type]) => type === 'error')).toBe(true);
      await act(async () => {
        dashTree.unmount();
      });

      // StaffLoginScreen must NOT expose unauthenticated "Switch Back to Owner" button
      let staffLoginTree!: import('react-test-renderer').ReactTestRenderer;
      await act(async () => {
        staffLoginTree = IsolatedRenderer.create(IsolatedReact.createElement(StaffLoginScreen));
      });
      const loginText = extractRenderedText(staffLoginTree.toJSON());
      expect(loginText).not.toContain('Switch Back to Owner');
      expect(loginText).toContain('Verify & Switch to Owner');
      await act(async () => {
        staffLoginTree.unmount();
      });

      // StaffListScreen & PurchasesListScreen block Cashier with Owner/Permission verification
      let staffListTree!: import('react-test-renderer').ReactTestRenderer;
      let purTree!: import('react-test-renderer').ReactTestRenderer;
      await act(async () => {
        staffListTree = IsolatedRenderer.create(IsolatedReact.createElement(StaffListScreen));
        purTree = IsolatedRenderer.create(IsolatedReact.createElement(PurchasesListScreen));
      });
      expect(extractRenderedText(staffListTree.toJSON())).toContain('Verify & Switch to Owner');
      expect(extractRenderedText(purTree.toJSON())).toContain('Purchases & Suppliers Restricted');
      await act(async () => {
        staffListTree.unmount();
        purTree.unmount();
      });

      // PosScreen hides QuickAddProductModal when Cashier lacks inventory permission
      let posTree!: import('react-test-renderer').ReactTestRenderer;
      await act(async () => {
        posTree = IsolatedRenderer.create(IsolatedReact.createElement(PosScreen));
      });
      const posText = extractRenderedText(posTree.toJSON());
      expect(posText).not.toContain('QuickAddProductMock');
      expect(posText).toContain('Ask your Manager or Owner to add');
      await act(async () => {
        posTree.unmount();
      });

      // If pos permission is revoked, PosScreen blocks billing completely
      let deniedPosTree!: import('react-test-renderer').ReactTestRenderer;
      await act(async () => {
        useAuthStore.getState().setActiveStaff({
          id: 'cashier-1',
          name: 'Mohan Cashier',
          role: 'cashier',
          permissions: { ...DEFAULT_ROLE_PERMISSIONS.cashier, pos: false },
        });
        deniedPosTree = IsolatedRenderer.create(IsolatedReact.createElement(PosScreen));
      });
      expect(extractRenderedText(deniedPosTree.toJSON())).toContain('POS Billing Restricted');
      await act(async () => {
        deniedPosTree.unmount();
      });
    });
  }, 20000);
});
