import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';
import type { LicenseRecord, ShopRecord } from '@/types/database';

function makeShop(overrides: Partial<ShopRecord> = {}): ShopRecord {
  const now = '2026-12-01T00:00:00.000Z';
  return {
    id: 'shop-ent-1',
    shop_code: 'KX-SHP-2026-0001',
    business_id: 'biz-ent-1',
    owner_user_id: 'user-ent-1',
    shop_name: 'Verma General Store',
    owner_name: 'Rohan Verma',
    phone: '9876543210',
    email: 'rohan@verma.in',
    category: 'Kirana',
    address: 'Jaipur',
    gstin: null,
    registered_by_id: 'user-ent-1',
    registered_by_name: 'Self',
    registered_by_role: 'self',
    registration_date: now,
    account_status: 'active',
    login_status: 'active',
    trial_started_at: null,
    trial_expires_at: null,
    device_fingerprint: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function makeLicense(overrides: Partial<LicenseRecord> = {}): LicenseRecord {
  return {
    id: 'lic-ent-1',
    license_code: 'KX-LIC-2026-0001',
    shop_id: 'shop-ent-1',
    plan_id: 'plan_1m',
    plan_name: '1 Month',
    duration_days: 30,
    amount_paid: 99,
    status: 'active',
    start_date: '2026-12-01T00:00:00.000Z',
    expiry_date: '2027-01-01T00:00:00.000Z',
    activated_by: 'admin-1',
    activated_at: '2026-12-01T00:00:00.000Z',
    payment_reference: 'UTR123456789',
    payment_order_id: 'ord-1',
    suspended_reason: null,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('KarobarX Batch B — Subscription, Trial & Suspension Enforcement', () => {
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

  it('enforces unapproved pending status, 7-day trial expiry, active/expired subscription, and preserved business data', async () => {
    const {
      evaluateShopEntitlement,
      OFFICIAL_PRIVATE_PLANS,
    } = require('@/services/licensingService') as typeof import('@/services/licensingService');

    // Existing pricing invariants must remain intact
    expect(OFFICIAL_PRIVATE_PLANS.map((p) => [p.price_inr, p.duration_days])).toEqual([
      [99, 30],
      [199, 90],
      [299, 180],
      [499, 365],
    ]);

    // 1. Unapproved shop (no approved trial & no license) does NOT auto-receive a 7-day trial in cloud mode
    const unapproved = evaluateShopEntitlement(makeShop(), null, '2026-12-10T00:00:00.000Z');
    expect(unapproved.effectiveStatus).toBe('pending_payment');
    expect(unapproved.canUsePaidModules).toBe(false);
    expect(unapproved.preservesData).toBe(true);
    expect(unapproved.canAccessBillingAndSupport).toBe(true);

    // Unlinked shop (fresh reinstall offline) does NOT receive a free 7-day trial without fallback flag
    const freshReinstall = evaluateShopEntitlement(null, null, '2026-12-10T00:00:00.000Z');
    expect(freshReinstall.canUsePaidModules).toBe(false);

    // 2. Approved 7-day trial: active within window, blocked after expiry
    const trialShop = makeShop({
      trial_started_at: '2026-12-01T00:00:00.000Z',
      trial_expires_at: '2026-12-08T00:00:00.000Z',
    });
    const activeTrial = evaluateShopEntitlement(trialShop, null, '2026-12-05T00:00:00.000Z');
    expect(activeTrial.effectiveStatus).toBe('trial');
    expect(activeTrial.canUsePaidModules).toBe(true);
    expect(activeTrial.remainingDays).toBe(3);

    const expiredTrial = evaluateShopEntitlement(trialShop, null, '2026-12-09T00:00:00.000Z');
    expect(expiredTrial.effectiveStatus).toBe('expired');
    expect(expiredTrial.canUsePaidModules).toBe(false);
    expect(expiredTrial.preservesData).toBe(true);

    // 3. Active paid subscription works until expiry; once expired, paid writes are blocked while data stays intact
    const activePaid = evaluateShopEntitlement(
      trialShop,
      makeLicense({ expiry_date: '2027-01-15T00:00:00.000Z' }),
      '2026-12-20T00:00:00.000Z',
    );
    expect(activePaid.effectiveStatus).toBe('active');
    expect(activePaid.canUsePaidModules).toBe(true);

    const expiredPaid = evaluateShopEntitlement(
      trialShop,
      makeLicense({ expiry_date: '2026-12-10T00:00:00.000Z' }),
      '2026-12-20T00:00:00.000Z',
    );
    expect(expiredPaid.effectiveStatus).toBe('expired');
    expect(expiredPaid.canUsePaidModules).toBe(false);
    expect(expiredPaid.preservesData).toBe(true);

    // 4. Repository-layer enforcement: expired/suspended blocks paid writes, preserves reads & backup export
    const db = createInMemoryTestDb();
    require('@/database/sqlite').__setTestDatabase(db);
    const { saveBusinessAndSettings } = require('@/database/repositories/businessRepo');
    const { saveProduct, listProducts } = require('@/database/repositories/productRepo');
    const { exportBusinessBackup } = require('@/database/repositories/backupRepo');
    const { useAuthStore } = require('@/stores/authStore');

    const { business } = await saveBusinessAndSettings({
      id: 'biz-ent-1',
      owner_id: 'user-ent-1',
      name: 'Verma General Store',
      owner_name: 'Rohan Verma',
      category: 'Kirana',
      phone: '9876543210',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'VS',
      gst_enabled: true,
      default_gst_rate: 18,
      allow_negative_stock: false,
    });

    // While active, product creation works
    useAuthStore.getState().setShopEntitlement(trialShop, makeLicense(), activePaid, true);
    const prod = await saveProduct({
      business_id: business.id,
      category_name: 'Grocery',
      name: 'Toor Dal 1kg',
      unit: 'Kg',
      purchase_price: 110,
      selling_price: 135,
      gst_rate: 5,
      opening_stock: 20,
      min_stock_level: 5,
    });
    expect(prod.name).toBe('Toor Dal 1kg');

    // Once expired, writes throw cleanly while read-only queries and backup export preserve existing data
    useAuthStore.getState().setShopEntitlement(trialShop, makeLicense(), expiredPaid, true);
    await expect(
      saveProduct({
        business_id: business.id,
        category_name: 'Grocery',
        name: 'Blocked Product',
        unit: 'Kg',
        purchase_price: 50,
        selling_price: 60,
        gst_rate: 0,
        opening_stock: 5,
        min_stock_level: 1,
      }),
    ).rejects.toThrow(/Active KarobarX plan or approved trial required/i);

    const preservedProducts = await listProducts(business.id);
    expect(preservedProducts).toHaveLength(1);
    const backup = await exportBusinessBackup(business.id);
    expect(backup.tables.products).toHaveLength(1);
  });

  it('blocks suspended and locked shops across login, session restoration, offline mode, and keeps valid offline caches active', async () => {
    const db = createInMemoryTestDb();
    let cloudShop: ShopRecord | null = null;
    let cloudLicenses: LicenseRecord[] = [];
    let isOnline = true;
    let signOutCount = 0;

    const shopUser = {
      id: 'user-ent-1',
      email: 'rohan@verma.in',
      email_confirmed_at: '2026-12-01T00:00:00Z',
      user_metadata: { full_name: 'Rohan Verma' },
    };

    const mockSupabase = {
      auth: {
        signInWithPassword: async () => ({
          data: { user: shopUser, session: { user: shopUser } },
          error: null,
        }),
        getSession: async () => ({
          data: { session: isOnline ? { user: shopUser } : null },
          error: isOnline ? null : new Error('Network unavailable'),
        }),
        getUser: async () => ({
          data: { user: isOnline ? shopUser : null },
          error: isOnline ? null : new Error('Network unavailable'),
        }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe: jest.fn() } } }),
        signOut: async () => {
          signOutCount += 1;
          return { error: null };
        },
      },
      from: (table: string) => {
        const filters = new Map<string, unknown>();
        const builder = {
          select: () => builder,
          eq: (col: string, val: unknown) => {
            filters.set(col, val);
            return builder;
          },
          order: async () => {
            if (!isOnline) throw new Error('Network unavailable');
            if (table === 'shops') {
              return {
                data: cloudShop && filters.get('owner_user_id') === cloudShop.owner_user_id ? [cloudShop] : [],
                error: null,
              };
            }
            if (table === 'licenses') {
              return { data: cloudLicenses, error: null };
            }
            return { data: [], error: null };
          },
          maybeSingle: async () => {
            if (!isOnline) throw new Error('Network unavailable');
            if (table === 'shops' && cloudShop && filters.get('id') === cloudShop.id) {
              return { data: cloudShop, error: null };
            }
            return { data: null, error: null };
          },
        };
        return builder;
      },
    };

    let authService!: typeof import('@/services/authService');
    let useAuthStore!: typeof import('@/stores/authStore').useAuthStore;
    let resolvePostAuthRoute!: typeof import('@/features/auth/authRouting').resolvePostAuthRoute;
    let useAdminStore!: typeof import('@/stores/adminStore').useAdminStore;
    let saveBusinessAndSettings!: typeof import('@/database/repositories/businessRepo').saveBusinessAndSettings;

    jest.resetModules();
    await jest.isolateModulesAsync(async () => {
      require('@/database/sqlite').__setTestDatabase(db);
      jest.doMock('expo-network', () => ({
        getNetworkStateAsync: jest.fn(async () => ({
          isConnected: isOnline,
          isInternetReachable: isOnline,
        })),
      }));
      jest.doMock('@/services/supabase', () => ({
        SUPABASE_URL: 'https://mjpzmfzceobihpisaaym.supabase.co',
        SUPABASE_ANON_KEY: 'sb_publishable_staging_test_placeholder_key',
        isSupabaseConfigured: true,
        getSupabaseProjectRef: () => 'mjpzmfzceobihpisaaym',
        getSupabase: () => mockSupabase,
      }));
      authService = require('@/services/authService');
      useAuthStore = require('@/stores/authStore').useAuthStore;
      useAdminStore = require('@/stores/adminStore').useAdminStore;
      resolvePostAuthRoute = require('@/features/auth/authRouting').resolvePostAuthRoute;
      saveBusinessAndSettings = require('@/database/repositories/businessRepo').saveBusinessAndSettings;
    });

    await saveBusinessAndSettings({
      id: 'biz-ent-1',
      owner_id: 'user-ent-1',
      name: 'Verma General Store',
      owner_name: 'Rohan Verma',
      category: 'Kirana',
      phone: '9876543210',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'VS',
      gst_enabled: true,
      default_gst_rate: 18,
      allow_negative_stock: false,
    });

    // 1. Active cloud license -> login succeeds, entitlement active, routes to /(tabs), works offline too
    const futureExpiry = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString();
    cloudShop = makeShop();
    cloudLicenses = [makeLicense({ expiry_date: futureExpiry, status: 'active' })];

    await authService.loginWithEmail({ email: 'rohan@verma.in', password: 'Password@123' });
    expect(useAuthStore.getState().entitlement?.canUsePaidModules).toBe(true);
    expect(
      resolvePostAuthRoute({
        settingsHydrated: true,
        hasSeenOnboarding: true,
        authInitialized: true,
        adminInitialized: useAdminStore.getState().initialized,
        adminVerifying: useAdminStore.getState().verifying,
        adminServerVerified: useAdminStore.getState().serverVerified,
        adminSession: useAdminStore.getState().session,
        adminSessionExpired: useAdminStore.getState().isSessionExpired(),
        user: useAuthStore.getState().user,
        business: useAuthStore.getState().business,
        activeShop: useAuthStore.getState().activeShop,
        entitlement: useAuthStore.getState().entitlement,
        isOfflineSession: useAuthStore.getState().isOfflineSession,
      }),
    ).toBe('/(tabs)');

    // Temporary network loss keeps cached active subscription valid offline
    isOnline = false;
    useAuthStore.getState().clearSession();
    await authService.restoreAuthSession();
    expect(useAuthStore.getState().isOfflineSession).toBe(true);
    expect(useAuthStore.getState().entitlement?.canUsePaidModules).toBe(true);

    // 2. Super Admin suspends shop (account_status='suspended', login_status='active') -> routed to /subscription, paid modules blocked
    isOnline = true;
    cloudShop = makeShop({ account_status: 'suspended', login_status: 'active' });
    await authService.loginWithEmail({ email: 'rohan@verma.in', password: 'Password@123' });
    expect(useAuthStore.getState().entitlement?.effectiveStatus).toBe('suspended');
    expect(useAuthStore.getState().entitlement?.canUsePaidModules).toBe(false);
    expect(
      resolvePostAuthRoute({
        settingsHydrated: true,
        hasSeenOnboarding: true,
        authInitialized: true,
        adminInitialized: useAdminStore.getState().initialized,
        adminVerifying: useAdminStore.getState().verifying,
        adminServerVerified: useAdminStore.getState().serverVerified,
        adminSession: useAdminStore.getState().session,
        adminSessionExpired: useAdminStore.getState().isSessionExpired(),
        user: useAuthStore.getState().user,
        business: useAuthStore.getState().business,
        activeShop: useAuthStore.getState().activeShop,
        entitlement: useAuthStore.getState().entitlement,
        isOfflineSession: useAuthStore.getState().isOfflineSession,
      }),
    ).toBe('/subscription');

    // 3. Super Admin locks login (login_status='locked') -> login is rejected and signed out; offline restore also blocks!
    cloudShop = makeShop({ account_status: 'suspended', login_status: 'locked' });
    await expect(
      authService.loginWithEmail({ email: 'rohan@verma.in', password: 'Password@123' }),
    ).rejects.toThrow(/locked/i);
    expect(signOutCount).toBeGreaterThanOrEqual(1);
    expect(useAuthStore.getState().user).toBeNull();

    // Even if device goes offline after local DB was updated to locked, restoreAuthSession clears cached login
    isOnline = false;
    await authService.restoreAuthSession();
    expect(useAuthStore.getState().user).toBeNull();
  }, 15000);

  it('guards PaidModuleGate and TabsLayout cleanly on expired and suspended accounts', async () => {
    const redirects: string[] = [];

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
        const TabsComp = ({ children }: { children: React.ReactNode }) =>
          ReactMod.createElement('Tabs', null, children);
        TabsComp.Screen = () => null;
        return {
          Redirect: ({ href }: { href: string }) => {
            redirects.push(href);
            return ReactMod.createElement('Redirect', { href });
          },
          Tabs: TabsComp,
          router: { push: jest.fn(), replace: jest.fn(), back: jest.fn() },
        };
      });
      jest.doMock('react-native-safe-area-context', () => ({
        SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
        useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
      }));
      jest.doMock('@/components/ui/KeyboardAwareScrollView', () => ({
        KeyboardAwareScrollView: ({ children }: { children: React.ReactNode }) => children,
        KeyboardCoordinatorProvider: ({ children }: { children: React.ReactNode }) => children,
        useAndroidKeyboardOverlap: () => 0,
        useKeyboardCoordinator: () => null,
      }));

      const IsolatedReact = require('react') as typeof import('react');
      const IsolatedRenderer = require('react-test-renderer') as typeof import('react-test-renderer');
      const { act } = IsolatedRenderer;
      const { useAuthStore } = require('@/stores/authStore');
      const { useAdminStore } = require('@/stores/adminStore');
      const { PaidModuleGate } = require('@/components/ui/PaidModuleGate');
      const TabsLayout = require('@/app/(tabs)/_layout').default;

      await act(async () => {
        useAdminStore.setState({ initialized: true, verifying: false, serverVerified: false, session: null });
        useAuthStore.setState({
          initialized: true,
          user: { id: 'user-ent-1', email: 'rohan@verma.in', fullName: 'Rohan', emailConfirmed: true },
          business: { id: 'biz-ent-1', owner_id: 'user-ent-1', name: 'Verma Store' } as never,
          isOfflineSession: false,
        });

        // Expired license blocks PaidModuleGate & offers renew + backup
        useAuthStore.getState().setShopEntitlement(
          makeShop(),
          makeLicense({ expiry_date: '2026-12-01T00:00:00.000Z' }),
          {
            effectiveStatus: 'expired',
            canUsePaidModules: false,
            preservesData: true,
            canAccessBillingAndSupport: true,
            remainingDays: 0,
            statusMessage: 'Plan expired.',
          },
          true,
        );
      });

      let gateTree!: import('react-test-renderer').ReactTestRenderer;
      await act(async () => {
        gateTree = IsolatedRenderer.create(
          IsolatedReact.createElement(
            PaidModuleGate,
            { moduleTitle: 'POS Billing' },
            IsolatedReact.createElement('Text', null, 'POS_CONTENT'),
          ),
        );
      });
      const gateJson = JSON.stringify(gateTree.toJSON());
      expect(gateJson).toContain('Subscription Required for ');
      expect(gateJson).toContain('POS Billing');
      expect(gateJson).toContain('Export Data Backup');
      expect(gateJson).not.toContain('POS_CONTENT');
      await act(async () => {
        gateTree.unmount();
      });

      // Suspended shop redirects TabsLayout & PaidModuleGate straight to /subscription
      redirects.length = 0;
      let tabsTree!: import('react-test-renderer').ReactTestRenderer;
      await act(async () => {
        useAuthStore.getState().setShopEntitlement(
          makeShop({ account_status: 'suspended' }),
          null,
          {
            effectiveStatus: 'suspended',
            canUsePaidModules: false,
            preservesData: true,
            canAccessBillingAndSupport: true,
            remainingDays: 0,
            statusMessage: 'Suspended.',
          },
          true,
        );
        tabsTree = IsolatedRenderer.create(IsolatedReact.createElement(TabsLayout));
      });
      expect(redirects).toEqual(['/subscription']);
      await act(async () => {
        tabsTree.unmount();
      });
    });
  }, 20000);
});
