import { Platform } from 'react-native';
import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import { resolveShopkeeperRouteAccess } from '@/features/auth/authRouting';
import { __setTestDatabase } from '@/database/sqlite';
import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';

describe('Android & Web Supabase Email Confirmation Deep-Link Redirects', () => {
  const originalOs = Platform.OS;
  const originalWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    createInMemoryTestDb();
  });

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOs, configurable: true });
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
    teardownTestDb();
    __setTestDatabase(null);
    jest.resetModules();
    jest.restoreAllMocks();
  });

  it('generates karobarx:// deep links on Android/iOS (never localhost:3000) and origin URLs on Web', () => {
    jest.isolateModules(() => {
      const rn = require('react-native');
      Object.defineProperty(rn.Platform, 'OS', { value: 'android', configurable: true });
      jest.doMock('expo-linking', () => ({
        createURL: jest.fn(() => 'http://localhost:3000/(auth)/login'),
        getInitialURL: jest.fn(async () => null),
        addEventListener: jest.fn(() => ({ remove: jest.fn() })),
      }));

      const { getAuthRedirectUrl } = require('@/services/authService') as typeof import('@/services/authService');
      const androidConfirm = getAuthRedirectUrl('email_confirmation');
      const androidReset = getAuthRedirectUrl('password_reset');

      expect(androidConfirm).toBe('karobarx://auth/callback');
      expect(androidReset).toBe('karobarx://reset-password');
      expect(androidConfirm).not.toContain('localhost');
      expect(androidConfirm).not.toContain('127.0.0.1');
    });

    jest.isolateModules(() => {
      const rn = require('react-native');
      Object.defineProperty(rn.Platform, 'OS', { value: 'web', configurable: true });
      (globalThis as { window?: unknown }).window = {
        location: { origin: 'https://staging.karobarx.in', href: 'https://staging.karobarx.in/signup' },
      };

      const { getAuthRedirectUrl } = require('@/services/authService') as typeof import('@/services/authService');
      expect(getAuthRedirectUrl('email_confirmation')).toBe('https://staging.karobarx.in/auth/callback');
      expect(getAuthRedirectUrl('password_reset')).toBe('https://staging.karobarx.in/reset-password');
    });
  });

  it('signUpWithEmail passes karobarx://auth/callback on Android and never localhost:3000', async () => {
    let capturedEmailRedirectTo = '';
    await new Promise<void>((resolve, reject) => {
      jest.isolateModules(() => {
        void (async () => {
          try {
            const rn = require('react-native');
            Object.defineProperty(rn.Platform, 'OS', { value: 'android', configurable: true });
            jest.doMock('expo-linking', () => ({
              createURL: jest.fn(() => 'karobarx://auth/callback'),
              getInitialURL: jest.fn(async () => null),
              addEventListener: jest.fn(() => ({ remove: jest.fn() })),
            }));
            jest.doMock('@/services/supabase', () => ({
              isSupabaseConfigured: true,
              getSupabaseProjectRef: () => 'mjpzmfzceobihpisaaym',
              getSupabase: () => ({
                auth: {
                  signUp: async (arg: { options?: { emailRedirectTo?: string } }) => {
                    capturedEmailRedirectTo = arg.options?.emailRedirectTo ?? '';
                    return {
                      data: { user: { id: 'new-u1', email: 'shop@test.in' }, session: null },
                      error: null,
                    };
                  },
                },
              }),
            }));
            const { signUpWithEmail } = require('@/services/authService') as typeof import('@/services/authService');
            const res = await signUpWithEmail({
              fullName: 'Ramesh',
              email: 'shop@test.in',
              password: 'StrongPassword1',
            });
            expect(res.needsEmailVerification).toBe(true);
            resolve();
          } catch (err) {
            reject(err);
          }
        })();
      });
    });

    expect(capturedEmailRedirectTo).toBe('karobarx://auth/callback');
  });

  it('parses token_hash, PKCE code, implicit #access_token/#refresh_token, and error callbacks accurately', () => {
    const { parseSupabaseAuthCallbackUrl } = require('@/services/authService') as typeof import('@/services/authService');

    const pToken = parseSupabaseAuthCallbackUrl(
      'karobarx://auth/callback?token_hash=th_123&type=signup',
    );
    expect(pToken).toMatchObject({ tokenHash: 'th_123', type: 'signup', code: null });

    const pCode = parseSupabaseAuthCallbackUrl('karobarx://auth/callback?code=pkce_abc_456');
    expect(pCode).toMatchObject({ code: 'pkce_abc_456', tokenHash: null });

    const pHash = parseSupabaseAuthCallbackUrl(
      'karobarx://auth/callback#access_token=jwt_acc&refresh_token=jwt_ref&type=signup',
    );
    expect(pHash).toMatchObject({
      accessToken: 'jwt_acc',
      refreshToken: 'jwt_ref',
      type: 'signup',
    });

    const pErr = parseSupabaseAuthCallbackUrl(
      'karobarx://auth/callback#error=access_denied&error_description=Email+link+is+invalid+or+has+expired',
    );
    expect(pErr.error).toBe('access_denied');
    expect(pErr.errorDescription).toContain('expired');
  });

  it('handles Android cold-start getInitialURL PKCE code & warm implicit hash callbacks and restores user + business', async () => {
    const db = createInMemoryTestDb();
    await saveBusinessAndSettings({
      owner_id: 'android-owner-1',
      name: 'Android Confirmation Mart',
      owner_name: 'Vikram',
      category: 'Kirana',
      phone: '9876543210',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'AC',
      gst_enabled: true,
      default_gst_rate: 5,
      allow_negative_stock: false,
    });

    let activeSession: { user: Record<string, unknown> } | null = null;
    let urlListener: ((event: { url: string }) => void) | null = null;
    const exchangeCalls: string[] = [];
    const setSessionCalls: { access_token: string; refresh_token: string }[] = [];

    const mockSupabase = {
      auth: {
        exchangeCodeForSession: jest.fn(async (code: string) => {
          exchangeCalls.push(code);
          activeSession = {
            user: {
              id: 'android-owner-1',
              email: 'vikram@mart.in',
              email_confirmed_at: '2026-12-21T10:00:00.000Z',
              user_metadata: { full_name: 'Vikram' },
            },
          };
          return { data: { session: activeSession }, error: null };
        }),
        setSession: jest.fn(async (tokens: { access_token: string; refresh_token: string }) => {
          setSessionCalls.push(tokens);
          activeSession = {
            user: {
              id: 'android-owner-1',
              email: 'vikram@mart.in',
              email_confirmed_at: '2026-12-21T10:05:00.000Z',
              user_metadata: { full_name: 'Vikram' },
            },
          };
          return { data: { session: activeSession }, error: null };
        }),
        getSession: jest.fn(async () => ({ data: { session: activeSession }, error: null })),
        getUser: jest.fn(async () => ({ data: { user: activeSession?.user ?? null }, error: null })),
        onAuthStateChange: jest.fn(() => ({ data: { subscription: { unsubscribe: jest.fn() } } })),
      },
      from: (table: string) => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: null, error: null }),
              }),
              maybeSingle: async () => ({ data: null, error: null }),
            }),
            maybeSingle: async () => {
              if (table === 'admin_profiles') return { data: null, error: null };
              return { data: null, error: null };
            },
            order: () => ({
              limit: async () => ({ data: [], error: null }),
            }),
          }),
        }),
      }),
    };

    await new Promise<void>((resolve, reject) => {
      jest.isolateModules(() => {
        void (async () => {
          try {
            const rn = require('react-native');
            Object.defineProperty(rn.Platform, 'OS', { value: 'android', configurable: true });
            const isolatedSqlite = require('@/database/sqlite');
            isolatedSqlite.__setTestDatabase(db);

            jest.doMock('expo-linking', () => ({
              createURL: jest.fn(() => 'karobarx://auth/callback'),
              getInitialURL: jest.fn(async () => 'karobarx://auth/callback?code=pkce_android_999'),
              addEventListener: jest.fn((_ev: string, cb: (e: { url: string }) => void) => {
                urlListener = cb;
                return { remove: jest.fn() };
              }),
            }));
            jest.doMock('@/services/supabase', () => ({
              isSupabaseConfigured: true,
              getSupabaseProjectRef: () => 'mjpzmfzceobihpisaaym',
              getSupabase: () => mockSupabase,
              SUPABASE_URL: 'https://mjpzmfzceobihpisaaym.supabase.co',
              SUPABASE_ANON_KEY: 'staging-anon-key-placeholder',
            }));

            const authService = require('@/services/authService') as typeof import('@/services/authService');
            const { useAuthStore } = require('@/stores/authStore') as typeof import('@/stores/authStore');

            // Cold start restore processes Linking.getInitialURL()
            await authService.restoreAuthSession();
            expect(exchangeCalls).toEqual(['pkce_android_999']);
            expect(useAuthStore.getState().user).toMatchObject({
              id: 'android-owner-1',
              emailConfirmed: true,
            });
            expect(useAuthStore.getState().business?.name).toBe('Android Confirmation Mart');

            // Warm deep-link listener processes implicit #access_token / #refresh_token
            expect(urlListener).not.toBeNull();
            urlListener?.({
              url: 'karobarx://auth/callback#access_token=imp_acc_1&refresh_token=imp_ref_1&type=signup',
            });
            await new Promise((r) => setTimeout(r, 30));
            expect(setSessionCalls).toEqual([{ access_token: 'imp_acc_1', refresh_token: 'imp_ref_1' }]);

            resolve();
          } catch (err) {
            reject(err);
          }
        })();
      });
    });
  });

  it('allows /auth/callback route access before authentication completes', () => {
    const res = resolveShopkeeperRouteAccess({
      pathname: '/auth/callback',
      settingsHydrated: true,
      hasSeenOnboarding: true,
      authInitialized: true,
      adminInitialized: true,
      adminVerifying: false,
      adminServerVerified: false,
      adminSession: null,
      adminSessionExpired: false,
      user: null,
      business: null,
      activeStaff: null,
    });
    expect(res.redirectHref).toBeNull();
    expect(res.deniedPermission).toBeNull();
  });
});
