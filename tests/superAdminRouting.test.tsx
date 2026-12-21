import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makeMockBusiness() {
  return {
    id: 'biz-1',
    owner_id: 'shop-uid-1',
    name: 'Sharma Kirana',
    owner_name: 'Ramesh Sharma',
    category: 'Kirana',
    phone: '9876543210',
    email: 'shop@karobarx.in',
    address: 'Jaipur',
    gstin: '',
    currency: 'INR',
    financial_year: '2026-2027',
    invoice_prefix: 'KX',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    sync_status: 'synced' as const,
  };
}

describe('KarobarX Super Admin vs Shopkeeper Login & Routing', () => {
  afterEach(() => {
    teardownTestDb();
    jest.restoreAllMocks();
  });

  it('routes verified Super Admin to /admin without a shop, prevents Shop Setup flash while verifying, and rejects untrusted local roles', () => {
    const {
      isVerifiedSuperAdminSession,
      resolvePostAuthRoute,
    } = require('@/features/auth/authRouting') as typeof import('@/features/auth/authRouting');

    const validAdminSession = {
      userId: 'admin-uid-1',
      email: 'admin@karobarx.in',
      fullName: 'Founder Admin',
      role: 'super_admin' as const,
      isSandboxMode: false,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };

    const baseUser = {
      id: 'admin-uid-1',
      email: 'admin@karobarx.in',
      fullName: 'Founder Admin',
      emailConfirmed: true,
    };

    // 1. While Admin role verification is in flight, NEVER redirect to /business-setup
    expect(
      resolvePostAuthRoute({
        settingsHydrated: true,
        hasSeenOnboarding: true,
        authInitialized: true,
        adminInitialized: false,
        adminVerifying: true,
        adminServerVerified: false,
        adminSession: null,
        adminSessionExpired: true,
        user: baseUser,
        business: null,
        isOfflineSession: false,
      }),
    ).toBeNull();

    // 2. Verified Super Admin without a shop routes straight to /admin
    expect(
      resolvePostAuthRoute({
        settingsHydrated: true,
        hasSeenOnboarding: true,
        authInitialized: true,
        adminInitialized: true,
        adminVerifying: false,
        adminServerVerified: true,
        adminSession: validAdminSession,
        adminSessionExpired: false,
        user: baseUser,
        business: null,
        isOfflineSession: false,
      }),
    ).toBe('/admin');

    // 3. Locally spoofed / unverified cached Super Admin role is REJECTED (never routes to /admin)
    expect(
      isVerifiedSuperAdminSession({
        adminSession: validAdminSession,
        adminServerVerified: false,
        adminSessionExpired: false,
        userId: 'admin-uid-1',
        isOfflineSession: false,
      }),
    ).toBe(false);
    expect(
      resolvePostAuthRoute({
        settingsHydrated: true,
        hasSeenOnboarding: true,
        authInitialized: true,
        adminInitialized: true,
        adminVerifying: false,
        adminServerVerified: false,
        adminSession: validAdminSession,
        adminSessionExpired: false,
        user: baseUser,
        business: null,
        isOfflineSession: false,
      }),
    ).toBe('/business-setup');

    // 4. Mismatched userId or offline/sandbox session is rejected
    expect(
      isVerifiedSuperAdminSession({
        adminSession: validAdminSession,
        adminServerVerified: true,
        adminSessionExpired: false,
        userId: 'other-user-id',
        isOfflineSession: false,
      }),
    ).toBe(false);
    expect(
      isVerifiedSuperAdminSession({
        adminSession: { ...validAdminSession, isSandboxMode: true },
        adminServerVerified: true,
        adminSessionExpired: false,
        userId: 'admin-uid-1',
        isOfflineSession: false,
      }),
    ).toBe(false);

    // 5. Normal shopkeeper with no shop still routes to /business-setup
    expect(
      resolvePostAuthRoute({
        settingsHydrated: true,
        hasSeenOnboarding: true,
        authInitialized: true,
        adminInitialized: true,
        adminVerifying: false,
        adminServerVerified: false,
        adminSession: null,
        adminSessionExpired: true,
        user: { ...baseUser, id: 'shop-uid-1', email: 'shop@karobarx.in' },
        business: null,
        isOfflineSession: false,
      }),
    ).toBe('/business-setup');

    // 6. Normal shopkeeper with a shop routes to /(tabs)
    expect(
      resolvePostAuthRoute({
        settingsHydrated: true,
        hasSeenOnboarding: true,
        authInitialized: true,
        adminInitialized: true,
        adminVerifying: false,
        adminServerVerified: false,
        adminSession: null,
        adminSessionExpired: true,
        user: { ...baseUser, id: 'shop-uid-1', email: 'shop@karobarx.in' },
        business: makeMockBusiness(),
        isOfflineSession: false,
      }),
    ).toBe('/(tabs)');
  });

  it('verifies admin_profiles by auth.uid() during loginWithEmail & restoreAuthSession before resolving route', async () => {
    const db = createInMemoryTestDb();
    let currentUser: {
      id: string;
      email: string;
      email_confirmed_at: string;
      user_metadata: { full_name: string };
    } | null = null;
    let adminProfileRow: Record<string, unknown> | null = null;
    let adminQueryDelayMs = 0;
    const eqHistory: Array<[string, unknown]> = [];

    const mockSupabase = {
      auth: {
        signInWithPassword: async ({ email }: { email: string; password: string }) => {
          if (email === 'admin@karobarx.in') {
            currentUser = {
              id: 'admin-uid-1',
              email: 'admin@karobarx.in',
              email_confirmed_at: '2026-12-20T00:00:00Z',
              user_metadata: { full_name: 'Staging Founder' },
            };
          } else {
            currentUser = {
              id: 'shop-uid-1',
              email,
              email_confirmed_at: '2026-12-20T00:00:00Z',
              user_metadata: { full_name: 'Shopkeeper' },
            };
          }
          return { data: { user: currentUser, session: { user: currentUser } }, error: null };
        },
        getSession: async () => ({
          data: { session: currentUser ? { user: currentUser } : null },
          error: null,
        }),
        getUser: async () => ({
          data: { user: currentUser },
          error: null,
        }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe: jest.fn() } } }),
        signOut: async () => {
          currentUser = null;
          return { error: null };
        },
      },
      from: (table: string) => {
        const filters = new Map<string, unknown>();
        const builder = {
          select: () => builder,
          eq: (col: string, val: unknown) => {
            filters.set(col, val);
            if (table === 'admin_profiles') eqHistory.push([col, val]);
            return builder;
          },
          maybeSingle: async () => {
            if (adminQueryDelayMs > 0) {
              await new Promise((r) => setTimeout(r, adminQueryDelayMs));
            }
            if (
              table === 'admin_profiles' &&
              adminProfileRow &&
              filters.get('user_id') === adminProfileRow.user_id &&
              filters.get('role') === adminProfileRow.role &&
              filters.get('is_active') === adminProfileRow.is_active
            ) {
              return { data: adminProfileRow, error: null };
            }
            return { data: null, error: null };
          },
        };
        return builder;
      },
    };

    let authService!: typeof import('@/services/authService');
    let useAuthStore!: typeof import('@/stores/authStore').useAuthStore;
    let useAdminStore!: typeof import('@/stores/adminStore').useAdminStore;
    let resolvePostAuthRoute!: typeof import('@/features/auth/authRouting').resolvePostAuthRoute;

    await jest.isolateModulesAsync(async () => {
      require('@/database/sqlite').__setTestDatabase(db);
      jest.doMock('expo-network', () => ({
        getNetworkStateAsync: jest.fn(async () => ({
          isConnected: true,
          isInternetReachable: true,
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
    });

    // A. Spoofed local SecureStore admin role without server admin_profiles row must NOT elevate shopkeeper
    const { setSecureItem } = require('@/utils/secureStorage');
    await setSecureItem(
      'karobarx_admin_session_v1',
      JSON.stringify({
        userId: 'shop-uid-1',
        email: 'shop@karobarx.in',
        fullName: 'Tampered Role',
        role: 'super_admin',
        isSandboxMode: false,
        projectRef: 'mjpzmfzceobihpisaaym',
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    );

    adminProfileRow = null;
    await authService.loginWithEmail({ email: 'shop@karobarx.in', password: 'password123' });

    expect(useAdminStore.getState().session).toBeNull();
    expect(useAdminStore.getState().serverVerified).toBe(false);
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
        isOfflineSession: useAuthStore.getState().isOfflineSession,
      }),
    ).toBe('/business-setup');

    // B. Active Super Admin login fetches admin_profiles with auth.uid(), sets serverVerified=true, routes to /admin
    await authService.logoutUser();
    eqHistory.length = 0;
    adminProfileRow = {
      id: 'ap-1',
      user_id: 'admin-uid-1',
      full_name: 'Staging Founder',
      role: 'super_admin',
      is_active: true,
    };
    adminQueryDelayMs = 20;

    const loginPromise = authService.loginWithEmail({
      email: 'admin@karobarx.in',
      password: 'admin-password',
    });

    // While server verification is pending, user is NOT exposed to trigger Shop Setup redirect
    const verifyingDuringLogin = useAdminStore.getState().verifying;
    const userDuringLogin = useAuthStore.getState().user;

    await loginPromise;
    expect(verifyingDuringLogin).toBe(true);
    expect(userDuringLogin).toBeNull();
    expect(eqHistory).toEqual([
      ['user_id', 'admin-uid-1'],
      ['role', 'super_admin'],
      ['is_active', true],
    ]);
    expect(useAdminStore.getState().session?.role).toBe('super_admin');
    expect(useAdminStore.getState().serverVerified).toBe(true);
    expect(useAuthStore.getState().business).toBeNull();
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
        isOfflineSession: useAuthStore.getState().isOfflineSession,
      }),
    ).toBe('/admin');

    // C. Inactive Super Admin (is_active = false) must NOT route to /admin
    adminProfileRow = {
      id: 'ap-1',
      user_id: 'admin-uid-1',
      full_name: 'Disabled Admin',
      role: 'super_admin',
      is_active: false,
    };
    await authService.restoreAuthSession();
    expect(useAdminStore.getState().session).toBeNull();
    expect(useAdminStore.getState().serverVerified).toBe(false);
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
        isOfflineSession: useAuthStore.getState().isOfflineSession,
      }),
    ).toBe('/business-setup');
  }, 15000);

  it('prevents Shop Setup flash and routes verified Super Admin directly to /admin across IndexGate, Login, and BusinessSetup screens', async () => {
    const redirects: string[] = [];
    const replaces: string[] = [];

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
          Link: ({ children }: { children: React.ReactNode }) => children,
          router: {
            replace: (href: string) => replaces.push(href),
            push: jest.fn(),
          },
          useLocalSearchParams: () => ({}),
        };
      });
      jest.doMock('react-native-safe-area-context', () => ({
        SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
        useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
      }));
      jest.doMock('@/components/ui/LogoMark', () => ({
        LogoMark: () => null,
      }));
      jest.doMock('@/components/ui/KeyboardAwareScrollView', () => ({
        KeyboardAwareScrollView: ({ children }: { children: React.ReactNode }) => children,
        KeyboardCoordinatorProvider: ({ children }: { children: React.ReactNode }) => children,
        useAndroidKeyboardOverlap: () => 0,
        useKeyboardCoordinator: () => null,
      }));
      jest.doMock('@/services/authService', () => ({
        enterLocalOfflineSession: jest.fn(),
        loginWithEmail: jest.fn(async () => {
          const { useAdminStore } = require('@/stores/adminStore');
          const { useAuthStore } = require('@/stores/authStore');
          useAdminStore.getState().setSession(
            {
              userId: 'admin-uid-1',
              email: 'admin@karobarx.in',
              fullName: 'Founder Admin',
              role: 'super_admin',
              isSandboxMode: false,
              issuedAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            },
            { serverVerified: true },
          );
          useAdminStore.getState().setVerifying(false);
          useAdminStore.getState().setInitialized(true);
          useAuthStore.getState().setBusinessContext(null, null);
          useAuthStore.getState().setUser(
            {
              id: 'admin-uid-1',
              email: 'admin@karobarx.in',
              fullName: 'Founder Admin',
              emailConfirmed: true,
            },
            false,
          );
        }),
        setActiveBusinessId: jest.fn(),
      }));

      const IsolatedReact = require('react') as typeof import('react');
      const IsolatedTestRenderer = require('react-test-renderer') as typeof import('react-test-renderer');
      const { act: isolatedAct } = IsolatedTestRenderer;
      const { useSettingsStore } = require('@/stores/settingsStore');
      const { useAuthStore } = require('@/stores/authStore');
      const { useAdminStore } = require('@/stores/adminStore');
      const IndexGateScreen = require('@/app/index').default;
      const BusinessSetupScreen = require('@/app/business-setup').default;
      const LoginScreen = require('@/app/(auth)/login').default;

      useSettingsStore.setState({ hydrated: true, hasSeenOnboarding: true });
      useAuthStore.setState({
        initialized: true,
        user: {
          id: 'admin-uid-1',
          email: 'admin@karobarx.in',
          fullName: 'Founder Admin',
          emailConfirmed: true,
        },
        business: null,
        isOfflineSession: false,
      });

      // 1. While admin verification is pending, IndexGateScreen and BusinessSetupScreen MUST NOT redirect/render Shop Setup
      useAdminStore.setState({
        initialized: false,
        verifying: true,
        serverVerified: false,
        session: null,
      });

      let idxTree!: import('react-test-renderer').ReactTestRenderer;
      let bizTree!: import('react-test-renderer').ReactTestRenderer;
      await isolatedAct(async () => {
        idxTree = IsolatedTestRenderer.create(IsolatedReact.createElement(IndexGateScreen));
        bizTree = IsolatedTestRenderer.create(IsolatedReact.createElement(BusinessSetupScreen));
      });
      expect(redirects).toEqual([]);
      expect(JSON.stringify(idxTree.toJSON())).toContain('KarobarX');
      expect(JSON.stringify(bizTree.toJSON())).toContain('Verifying account access...');
      expect(JSON.stringify(bizTree.toJSON())).not.toContain('Business Profile');

      // 2. Once server verification confirms Super Admin, IndexGateScreen & BusinessSetupScreen redirect to /admin
      await isolatedAct(async () => {
        useAdminStore.getState().setSession(
          {
            userId: 'admin-uid-1',
            email: 'admin@karobarx.in',
            fullName: 'Founder Admin',
            role: 'super_admin',
            isSandboxMode: false,
            issuedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          },
          { serverVerified: true },
        );
        useAdminStore.setState({ initialized: true, verifying: false });
      });
      const loginTree = await (async () => {
        let lt!: import('react-test-renderer').ReactTestRenderer;
        await isolatedAct(async () => {
          lt = IsolatedTestRenderer.create(IsolatedReact.createElement(LoginScreen));
        });
        return lt;
      })();

      expect(redirects).toEqual(['/admin', '/admin']);
      expect(replaces).toEqual(['/admin']);

      await isolatedAct(async () => {
        idxTree.unmount();
        bizTree.unmount();
        loginTree.unmount();
      });

      // 3. Normal shopkeeper without a shop renders Shop Setup normally and IndexGate redirects to /business-setup
      redirects.length = 0;
      replaces.length = 0;

      let shopBizTree!: import('react-test-renderer').ReactTestRenderer;
      let shopIdxTree!: import('react-test-renderer').ReactTestRenderer;
      let shopLoginTree!: import('react-test-renderer').ReactTestRenderer;
      await isolatedAct(async () => {
        useAdminStore.getState().clearAdminSession();
        useAdminStore.setState({ initialized: true, verifying: false });
        useAuthStore.setState({
          initialized: true,
          user: {
            id: 'shop-uid-1',
            email: 'shop@karobarx.in',
            fullName: 'Shopkeeper',
            emailConfirmed: true,
          },
          business: null,
          isOfflineSession: false,
        });
        shopIdxTree = IsolatedTestRenderer.create(IsolatedReact.createElement(IndexGateScreen));
        shopBizTree = IsolatedTestRenderer.create(IsolatedReact.createElement(BusinessSetupScreen));
        shopLoginTree = IsolatedTestRenderer.create(IsolatedReact.createElement(LoginScreen));
      });

      expect(redirects).toEqual(['/business-setup']);
      expect(replaces).toEqual(['/business-setup']);
      expect(JSON.stringify(shopBizTree.toJSON())).toContain('Set Up Your Shop');

      await isolatedAct(async () => {
        shopIdxTree.unmount();
        shopBizTree.unmount();
        shopLoginTree.unmount();
      });

      // 4. Verification error renders error + Retry + Sign Out instead of infinite spinner or Shop Setup
      redirects.length = 0;
      replaces.length = 0;
      let errIdxTree!: import('react-test-renderer').ReactTestRenderer;
      let errBizTree!: import('react-test-renderer').ReactTestRenderer;
      await isolatedAct(async () => {
        useAdminStore.getState().clearAdminSession();
        useAdminStore.setState({
          initialized: true,
          verifying: false,
          verificationError: 'Failed to verify Super Admin profile: permission denied',
        });
        useAuthStore.setState({
          initialized: true,
          user: {
            id: 'admin-uid-1',
            email: 'admin@karobarx.in',
            fullName: 'Founder Admin',
            emailConfirmed: true,
          },
          business: null,
          isOfflineSession: false,
        });
        errIdxTree = IsolatedTestRenderer.create(IsolatedReact.createElement(IndexGateScreen));
        errBizTree = IsolatedTestRenderer.create(IsolatedReact.createElement(BusinessSetupScreen));
      });

      expect(redirects).toEqual([]);
      expect(JSON.stringify(errIdxTree.toJSON())).toContain('Unable to Verify Account Access');
      expect(JSON.stringify(errBizTree.toJSON())).toContain('Retry Verification');
      expect(JSON.stringify(errBizTree.toJSON())).toContain('Sign Out');
      expect(JSON.stringify(errBizTree.toJSON())).not.toContain('Set Up Your Shop');

      await isolatedAct(async () => {
        errIdxTree.unmount();
        errBizTree.unmount();
      });
    });
  }, 20000);

  it('handles Supabase query errors, verification timeouts, and cross-tab BroadcastChannel sync without infinite loops', async () => {
    const db = createInMemoryTestDb();
    let bcPostedCount = 0;
    const bcListeners: Array<(msg: { data: unknown }) => void> = [];
    let bcConstructed = 0;
    class TrackingBroadcastChannel {
      name: string;
      private _onmessage: ((msg: { data: unknown }) => void) | null = null;
      constructor(name: string) {
        this.name = name;
        bcConstructed += 1;
      }
      get onmessage() {
        return this._onmessage;
      }
      set onmessage(fn: ((msg: { data: unknown }) => void) | null) {
        this._onmessage = fn;
        if (fn) bcListeners.push(fn);
      }
      postMessage() {
        bcPostedCount += 1;
      }
      close() {}
    }
    const origBC = (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
    (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = TrackingBroadcastChannel;

    let failQueryWith: { message: string } | null = null;
    let hangGetUser = false;
    const activeUser = {
      id: 'admin-uid-1',
      email: 'admin@karobarx.in',
      email_confirmed_at: '2026-12-20T00:00:00Z',
      user_metadata: { full_name: 'Staging Founder' },
    };

    const mockSupabase = {
      auth: {
        getSession: async () => ({
          data: { session: { user: activeUser } },
          error: null,
        }),
        getUser: async () => {
          if (hangGetUser) {
            return await new Promise<never>(() => {});
          }
          return { data: { user: activeUser }, error: null };
        },
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe: jest.fn() } } }),
        signOut: async () => ({ error: null }),
      },
      from: (table: string) => {
        const filters = new Map<string, unknown>();
        const builder = {
          select: () => builder,
          eq: (col: string, val: unknown) => {
            filters.set(col, val);
            return builder;
          },
          maybeSingle: async () => {
            if (failQueryWith) {
              return { data: null, error: failQueryWith };
            }
            if (
              table === 'admin_profiles' &&
              filters.get('user_id') === 'admin-uid-1' &&
              filters.get('role') === 'super_admin' &&
              filters.get('is_active') === true
            ) {
              return {
                data: {
                  id: 'ap-1',
                  user_id: 'admin-uid-1',
                  full_name: 'Staging Founder',
                  role: 'super_admin',
                  is_active: true,
                },
                error: null,
              };
            }
            return { data: null, error: null };
          },
        };
        return builder;
      },
    };

    try {
      let authService!: typeof import('@/services/authService');
      let adminAuthService!: typeof import('@/services/adminAuthService');
      let useAdminStore!: typeof import('@/stores/adminStore').useAdminStore;
      let useAuthStore!: typeof import('@/stores/authStore').useAuthStore;

      jest.resetModules();
      jest.unmock('@/services/authService');
      jest.unmock('expo-router');
      jest.unmock('react-native-safe-area-context');
      jest.unmock('lucide-react-native');

      await jest.isolateModulesAsync(async () => {
        jest.doMock('react-native/Libraries/Utilities/Platform', () => {
          const platformObj = {
            OS: 'web',
            Version: 1,
            isTesting: true,
            select: (spec: Record<string, unknown>) => spec.web ?? spec.default,
          };
          return {
            __esModule: true,
            default: platformObj,
            ...platformObj,
          };
        });
        const rn = require('react-native');
        expect(rn.Platform.OS).toBe('web');
        require('@/database/sqlite').__setTestDatabase(db);
        jest.doMock('expo-network', () => ({
          getNetworkStateAsync: jest.fn(async () => ({
            isConnected: true,
            isInternetReachable: true,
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
        adminAuthService = require('@/services/adminAuthService');
        useAdminStore = require('@/stores/adminStore').useAdminStore;
        useAuthStore = require('@/stores/authStore').useAuthStore;
      });

      // 1. Supabase query failure sets meaningful error, stops verifying, and never trusts cached local roles
      failQueryWith = { message: 'Could not find table public.admin_profiles' };
      await authService.restoreAuthSession({ skipBusinessLoad: true });
      expect(useAdminStore.getState().verifying).toBe(false);
      expect(useAdminStore.getState().initialized).toBe(true);
      expect(useAdminStore.getState().serverVerified).toBe(false);
      expect(useAdminStore.getState().session).toBeNull();
      expect(useAdminStore.getState().verificationError).toContain('Could not find table');

      // 2. BroadcastChannel update from another tab restores session WITHOUT re-broadcasting back (prevents infinite ping-pong)
      failQueryWith = null;
      bcPostedCount = 0;
      expect(bcConstructed).toBeGreaterThan(0);
      expect(bcListeners.length).toBeGreaterThan(0);
      for (const listener of bcListeners) {
        listener({ data: { type: 'KAROBARX_AUTH_UPDATED', at: Date.now() } });
      }
      for (let i = 0; i < 40; i += 1) {
        if (
          useAdminStore.getState().session?.role === 'super_admin' &&
          !useAdminStore.getState().verifying &&
          useAuthStore.getState().user?.id === 'admin-uid-1'
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(bcPostedCount).toBe(0);
      expect(useAdminStore.getState().session?.role).toBe('super_admin');
      expect(useAdminStore.getState().serverVerified).toBe(true);
      expect(useAdminStore.getState().verificationError).toBeNull();

      // 3. Stalled Supabase call hits verification timeout cleanly instead of hanging forever
      jest.useFakeTimers();
      hangGetUser = true;
      useAdminStore.getState().clearAdminSession();
      const pendingSync = adminAuthService.syncCloudPlatformRoleForSession();
      expect(useAdminStore.getState().verifying).toBe(true);
      await jest.advanceTimersByTimeAsync(adminAuthService.ADMIN_VERIFICATION_TIMEOUT_MS + 50);
      await pendingSync;
      jest.useRealTimers();

      expect(useAdminStore.getState().verifying).toBe(false);
      expect(useAdminStore.getState().initialized).toBe(true);
      expect(useAdminStore.getState().serverVerified).toBe(false);
      expect(useAdminStore.getState().verificationError).toMatch(/timed out/i);
    } finally {
      jest.useRealTimers();
      (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = origBC;
    }
  }, 15000);

  it('routes verified Salesman to /admin, avoids valid-login rate lockout, clears offline cache on cloud migration, and purges platform tables on deleteAccountAndLocalData', async () => {
    const {
      isVerifiedPlatformRoleSession,
      resolvePostAuthRoute,
    } = require('@/features/auth/authRouting') as typeof import('@/features/auth/authRouting');

    // 1. Verified Salesman routes directly to /admin (Salesman Portal) without a shop
    const salesmanSession = {
      userId: 'sales-uid-1',
      email: 'sales@karobarx.in',
      fullName: 'Field Salesman',
      role: 'salesman' as const,
      isSandboxMode: false,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };
    expect(
      isVerifiedPlatformRoleSession({
        adminSession: salesmanSession,
        adminServerVerified: true,
        adminSessionExpired: false,
        userId: 'sales-uid-1',
        isOfflineSession: false,
      }),
    ).toBe(true);
    expect(
      resolvePostAuthRoute({
        settingsHydrated: true,
        hasSeenOnboarding: true,
        authInitialized: true,
        adminInitialized: true,
        adminVerifying: false,
        adminServerVerified: true,
        adminSession: salesmanSession,
        adminSessionExpired: false,
        user: {
          id: 'sales-uid-1',
          email: 'sales@karobarx.in',
          fullName: 'Field Salesman',
          emailConfirmed: true,
        },
        business: null,
        isOfflineSession: false,
      }),
    ).toBe('/admin');

    // 2. Integration checks: rate limit only on failed login, offline-only cache rejected in cloud mode, complete SQLite purge
    const db = createInMemoryTestDb();
    let rateGuardCalls = 0;
    const origFetch = (globalThis as { fetch?: unknown }).fetch;
    const origBC = (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
    (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = undefined;
    (globalThis as { fetch?: unknown }).fetch = jest.fn(async () => {
      rateGuardCalls += 1;
      return { status: 200, json: async () => ({ allowed: true }) };
    });

    const mockUser = {
      id: 'admin-uid-2',
      email: 'founder@karobarx.in',
      email_confirmed_at: '2026-12-20T00:00:00Z',
      user_metadata: { full_name: 'Founder' },
    };
    let signInShouldFail = false;
    const mockSupabase = {
      auth: {
        signInWithPassword: async () =>
          signInShouldFail
            ? { data: { user: null, session: null }, error: { message: 'Invalid login credentials' } }
            : { data: { user: mockUser, session: { user: mockUser } }, error: null },
        getSession: async () => ({ data: { session: { user: mockUser } }, error: null }),
        getUser: async () => ({ data: { user: mockUser }, error: null }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe: jest.fn() } } }),
        signOut: async () => ({ error: null }),
      },
      rpc: jest.fn(async () => ({ error: null })),
      from: (table: string) => {
        const builder = {
          select: () => builder,
          eq: () => builder,
          maybeSingle: async () =>
            table === 'admin_profiles'
              ? {
                  data: { id: 'ap-2', user_id: 'admin-uid-2', full_name: 'Founder', role: 'super_admin', is_active: true },
                  error: null,
                }
              : { data: null, error: null },
        };
        return builder;
      },
    };

    try {
      let authService!: typeof import('@/services/authService');
      let adminAuthService!: typeof import('@/services/adminAuthService');
      let useAuthStore!: typeof import('@/stores/authStore').useAuthStore;

      jest.resetModules();
      jest.unmock('@/services/authService');
      await jest.isolateModulesAsync(async () => {
        require('@/database/sqlite').__setTestDatabase(db);
        jest.doMock('expo-network', () => ({
          getNetworkStateAsync: jest.fn(async () => ({ isConnected: true, isInternetReachable: true })),
        }));
        jest.doMock('@/services/supabase', () => ({
          SUPABASE_URL: 'https://mjpzmfzceobihpisaaym.supabase.co',
          SUPABASE_ANON_KEY: 'sb_publishable_staging_test_placeholder_key',
          isSupabaseConfigured: true,
          getSupabaseProjectRef: () => 'mjpzmfzceobihpisaaym',
          getSupabase: () => mockSupabase,
        }));
        authService = require('@/services/authService');
        adminAuthService = require('@/services/adminAuthService');
        useAuthStore = require('@/stores/authStore').useAuthStore;
      });

      // Valid Admin login does NOT consume auth-rate-guard server bucket
      await adminAuthService.signInAdminWithSupabase({
        email: 'founder@karobarx.in',
        password: 'good-password',
      });
      expect(rateGuardCalls).toBe(0);

      // Failed Admin login DOES consume auth-rate-guard server bucket
      signInShouldFail = true;
      await expect(
        adminAuthService.signInAdminWithSupabase({
          email: 'founder@karobarx.in',
          password: 'wrong-password',
        }),
      ).rejects.toThrow(/Invalid login/i);
      expect(rateGuardCalls).toBe(1);

      // Explicit local-offline cached user is discarded once Supabase is configured
      const { setSecureItem } = require('@/utils/secureStorage');
      await setSecureItem(
        'karobarx_cached_user_v1',
        JSON.stringify({
          user: { id: 'offline-1', email: 'offline@karobarx.local', fullName: 'Offline', emailConfirmed: true },
          projectRef: null,
          isLocalOfflineOnly: true,
        }),
      );
      mockSupabase.auth.getSession = async () => ({ data: { session: null }, error: null }) as never;
      useAuthStore.getState().setSyncStats({ syncState: 'synced' as never, lastSyncedAt: '2026-12-20T00:00:00Z' });
      useAuthStore.getState().clearSession();
      expect(useAuthStore.getState().syncState).toBe('idle');
      expect(useAuthStore.getState().lastSyncedAt).toBeNull();

      await authService.restoreAuthSession({ skipBusinessLoad: true });
      expect(useAuthStore.getState().user).toBeNull();

      // Seed local platform/security tables, then verify deleteAccountAndLocalData purges ALL of them
      mockSupabase.auth.getSession = async () => ({ data: { session: { user: mockUser } }, error: null });
      await db.runAsync(
        `INSERT INTO shops (id, shop_code, shop_name, owner_name, phone, registered_by_role, registration_date, account_status, login_status, created_at, updated_at)
         VALUES ('s1', 'KX-SHP-1', 'Test', 'Owner', '9876543210', 'self', '2026-01-01', 'active', 'active', '2026-01-01', '2026-01-01')`,
      );
      await db.runAsync(
        `INSERT INTO support_tickets (id, ticket_code, shop_id, shop_name, customer_name, phone, category, message, status, created_at, updated_at)
         VALUES ('t1', 'TKT-1', 's1', 'Test', 'Owner', '9876543210', 'billing', 'Help', 'pending', '2026-01-01', '2026-01-01')`,
      );
      await db.runAsync(
        `INSERT INTO security_events (id, event_type, severity, actor_key, details, created_at)
         VALUES ('e1', 'test', 'low', 'k', 'd', '2026-01-01')`,
      );

      await authService.deleteAccountAndLocalData();
      expect(await db.getFirstAsync<{ c: number }>('SELECT COUNT(*) as c FROM shops')).toEqual({ c: 0 });
      expect(await db.getFirstAsync<{ c: number }>('SELECT COUNT(*) as c FROM support_tickets')).toEqual({ c: 0 });
      expect(await db.getFirstAsync<{ c: number }>('SELECT COUNT(*) as c FROM security_events')).toEqual({ c: 0 });
    } finally {
      (globalThis as { fetch?: unknown }).fetch = origFetch;
      (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = origBC;
    }
  }, 15000);
});
