import * as SQLite from 'expo-sqlite';
import { Platform } from 'react-native';
import {
  __setTestDatabase,
  getDatabase,
  isDatabaseInitialized,
  isOpfsLockError,
  OpfsMultiTabLockError,
} from '@/database/sqlite';
import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';

class MockBroadcastChannel {
  static instances: MockBroadcastChannel[] = [];
  readonly name: string;
  private listeners = new Set<(ev: { data: unknown }) => void>();
  closed = false;

  constructor(name: string) {
    this.name = name;
    MockBroadcastChannel.instances.push(this);
  }

  addEventListener(type: string, cb: (ev: { data: unknown }) => void) {
    if (type === 'message') {
      this.listeners.add(cb);
    }
  }

  postMessage(data: unknown) {
    for (const inst of MockBroadcastChannel.instances) {
      if (inst !== this && !inst.closed && inst.name === this.name) {
        for (const cb of inst.listeners) {
          cb({ data });
        }
      }
    }
  }

  close() {
    this.closed = true;
    this.listeners.clear();
  }
}

describe('Web OPFS createSyncAccessHandle & Supabase Email Auth Regression Tests', () => {
  const originalOs = Platform.OS;
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalBroadcastChannel = (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
  const originalSupabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
  const originalSupabaseKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOs, configurable: true });
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
    if (originalBroadcastChannel === undefined) {
      delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
    } else {
      (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = originalBroadcastChannel;
    }
    if (originalSupabaseUrl === undefined) {
      delete process.env.EXPO_PUBLIC_SUPABASE_URL;
    } else {
      process.env.EXPO_PUBLIC_SUPABASE_URL = originalSupabaseUrl;
    }
    if (originalSupabaseKey === undefined) {
      delete process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;
    } else {
      process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY = originalSupabaseKey;
    }
    MockBroadcastChannel.instances = [];
    teardownTestDb();
    jest.restoreAllMocks();
  });

  it('prevents duplicate SQLite initialization across concurrent Web calls', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    const rawDb = createInMemoryTestDb({ skipMigrations: true });
    const openSpy = jest.fn(async () => rawDb);
    (SQLite as unknown as { openDatabaseAsync?: jest.Mock }).openDatabaseAsync = openSpy;
    __setTestDatabase(null);
    expect(isDatabaseInitialized()).toBe(false);

    const [db1, db2, db3] = await Promise.all([
      getDatabase(),
      getDatabase(),
      getDatabase(),
    ]);
    const db4 = await getDatabase();

    expect(db1).toBe(rawDb);
    expect(db2).toBe(rawDb);
    expect(db3).toBe(rawDb);
    expect(db4).toBe(rawDb);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(isDatabaseInitialized()).toBe(true);
  });

  it('recovers cleanly from transient Web OPFS createSyncAccessHandle lock contention', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    const rawDb = createInMemoryTestDb({ skipMigrations: true });
    const opfsErr = new Error(
      "Failed to execute 'createSyncAccessHandle' on 'FileSystemFileHandle': Access Handles cannot be created if there is another open Access Handle or Writable stream associated with the same file.",
    );
    expect(isOpfsLockError(opfsErr)).toBe(true);

    let attempts = 0;
    const openSpy = jest.fn(async () => {
      attempts += 1;
      if (attempts <= 2) {
        throw opfsErr;
      }
      return rawDb;
    });
    (SQLite as unknown as { openDatabaseAsync?: jest.Mock }).openDatabaseAsync = openSpy;
    __setTestDatabase(null);

    const db = await getDatabase();
    expect(db).toBe(rawDb);
    expect(openSpy).toHaveBeenCalledTimes(3);
    expect(isDatabaseInitialized()).toBe(true);
  });

  it('raises typed OpfsMultiTabLockError with isAuthCallback=true when email verification tab hits persistent lock', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    (globalThis as { window?: unknown }).window = {
      location: {
        href: 'https://localhost:8081/(auth)/login?code=pkce-email-verify-123',
        search: '?code=pkce-email-verify-123',
        hash: '',
      },
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    };

    const opfsErr = new Error(
      "Failed to execute 'createSyncAccessHandle' on 'FileSystemFileHandle': Access Handles cannot be created if there is another open Access Handle or Writable stream associated with the same file.",
    );
    const openSpy = jest.fn(async () => {
      throw opfsErr;
    });
    (SQLite as unknown as { openDatabaseAsync?: jest.Mock }).openDatabaseAsync = openSpy;
    __setTestDatabase(null);

    let caught: unknown;
    try {
      await getDatabase();
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OpfsMultiTabLockError);
    expect((caught as OpfsMultiTabLockError).isOpfsMultiTabLock).toBe(true);
    expect((caught as OpfsMultiTabLockError).isAuthCallback).toBe(true);
    expect(isDatabaseInitialized()).toBe(false);
    expect(openSpy).toHaveBeenCalledTimes(5); // 1 initial attempt + 4 retries
  });

  it('detects #access_token callback and non-auth multi-tab lock accurately', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    (globalThis as { window?: unknown }).window = {
      location: {
        href: 'https://localhost:8081/(auth)/login#access_token=abc&type=signup',
        search: '',
        hash: '#access_token=abc&type=signup',
      },
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    };

    (SQLite as unknown as { openDatabaseAsync?: jest.Mock }).openDatabaseAsync = jest.fn(async () => {
      throw new Error('createSyncAccessHandle: NoModificationAllowedError');
    });
    __setTestDatabase(null);

    await expect(getDatabase()).rejects.toMatchObject({
      isOpfsMultiTabLock: true,
      isAuthCallback: true,
    });

    (globalThis as { window?: unknown }).window = {
      location: {
        href: 'https://localhost:8081/(tabs)',
        search: '',
        hash: '',
      },
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    };

    await expect(getDatabase()).rejects.toMatchObject({
      isOpfsMultiTabLock: true,
      isAuthCallback: false,
    });
  });

  it('does NOT use OPFS retry loop on Android/iOS native platforms', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    const nativeErr = new Error('Native SQLite open failure');
    const openSpy = jest.fn(async () => {
      throw nativeErr;
    });
    (SQLite as unknown as { openDatabaseAsync?: jest.Mock }).openDatabaseAsync = openSpy;
    __setTestDatabase(null);

    await expect(getDatabase()).rejects.toThrow('Native SQLite open failure');
    expect(openSpy).toHaveBeenCalledTimes(1);
  });

  it('enables detectSessionInUrl ONLY on Web and disables it on Android/iOS', () => {
    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://test-project.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key-placeholder';

    const checkDetectSessionInUrl = (os: 'web' | 'android' | 'ios'): boolean => {
      let capturedDetect: boolean | undefined;
      jest.isolateModules(() => {
        const rn = require('react-native');
        Object.defineProperty(rn.Platform, 'OS', { value: os, configurable: true });
        jest.doMock('@supabase/supabase-js', () => ({
          createClient: jest.fn((_url: string, _key: string, opts: { auth: { detectSessionInUrl: boolean } }) => {
            capturedDetect = opts.auth.detectSessionInUrl;
            return { auth: {} };
          }),
        }));
        const { getSupabase } = require('@/services/supabase');
        getSupabase();
      });
      return Boolean(capturedDetect);
    };

    expect(checkDetectSessionInUrl('web')).toBe(true);
    expect(checkDetectSessionInUrl('android')).toBe(false);
    expect(checkDetectSessionInUrl('ios')).toBe(false);
  });

  it('completes Web email verification, cross-tab BroadcastChannel sync, login, refresh, logout, and offline fallback safely', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = MockBroadcastChannel;
    const replaceStateSpy = jest.fn();
    const storage = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      location: {
        href: 'https://localhost:8081/(auth)/login?token_hash=hash-xyz&type=signup',
        search: '?token_hash=hash-xyz&type=signup',
        hash: '',
      },
      history: { replaceState: replaceStateSpy },
      localStorage: {
        getItem: (k: string) => (storage.has(k) ? (storage.get(k) ?? null) : null),
        setItem: (k: string, v: string) => {
          storage.set(k, v);
        },
        removeItem: (k: string) => {
          storage.delete(k);
        },
      },
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    };

    // Prepare in-memory SQLite with a saved business for the verified user
    const rawDb = createInMemoryTestDb();
    (SQLite as unknown as { openDatabaseAsync?: jest.Mock }).openDatabaseAsync = jest.fn(async () => rawDb);
    await saveBusinessAndSettings({
      owner_id: 'user-verified-1',
      name: 'Verified Kirana Store',
      owner_name: 'Aarav',
      category: 'Kirana & Grocery',
      phone: '9988776655',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'VK',
      gst_enabled: true,
      default_gst_rate: 5,
      allow_negative_stock: false,
    });

    let authStateCallback: ((event: string, session: unknown) => void) | null = null;
    let activeSession: { user: Record<string, unknown> } | null = null;

    const mockSupabase = {
      auth: {
        verifyOtp: jest.fn(async () => {
          activeSession = {
            user: {
              id: 'user-verified-1',
              email: 'aarav@karobarx.test',
              email_confirmed_at: '2026-12-20T12:00:00Z',
              user_metadata: { full_name: 'Aarav' },
            },
          };
          return { data: { session: activeSession }, error: null };
        }),
        getSession: jest.fn(async () => ({
          data: { session: activeSession },
          error: null,
        })),
        onAuthStateChange: jest.fn((cb: (event: string, session: unknown) => void) => {
          authStateCallback = cb;
          return { data: { subscription: { unsubscribe: jest.fn() } } };
        }),
        signInWithPassword: jest.fn(async () => ({
          data: {
            user: {
              id: 'user-verified-1',
              email: 'aarav@karobarx.test',
              email_confirmed_at: '2026-12-20T12:00:00Z',
              user_metadata: { full_name: 'Aarav' },
            },
          },
          error: null,
        })),
        signOut: jest.fn(async () => {
          activeSession = null;
          return { error: null };
        }),
      },
    };

    await new Promise<void>((resolve, reject) => {
      jest.isolateModules(() => {
        void (async () => {
          try {
            const rn = require('react-native');
            Object.defineProperty(rn.Platform, 'OS', { value: 'web', configurable: true });
            const isolatedSqlite = require('@/database/sqlite');
            isolatedSqlite.__setTestDatabase(rawDb);

            jest.doMock('@/services/supabase', () => ({
              isSupabaseConfigured: true,
              getSupabase: () => mockSupabase,
            }));

            const authService = require('@/services/authService');
            const { useAuthStore } = require('@/stores/authStore');

            // 1. Concurrent restoreAuthSession BEFORE DB init (email verification URL return)
            await Promise.all([
              authService.restoreAuthSession({ skipBusinessLoad: true }),
              authService.restoreAuthSession({ skipBusinessLoad: true }),
            ]);

            expect(mockSupabase.auth.verifyOtp).toHaveBeenCalledTimes(1);
            expect(mockSupabase.auth.verifyOtp).toHaveBeenCalledWith({
              token_hash: 'hash-xyz',
              type: 'signup',
            });
            expect(replaceStateSpy).toHaveBeenCalledTimes(1);
            expect(mockSupabase.auth.getSession).toHaveBeenCalledTimes(1);
            expect(useAuthStore.getState().user).toMatchObject({
              id: 'user-verified-1',
              email: 'aarav@karobarx.test',
              emailConfirmed: true,
            });

            // 2. Load business context once DB is initialized
            await authService.loadActiveUserBusinessContext();
            expect(useAuthStore.getState().business?.name).toBe('Verified Kirana Store');

            // 3. Simulate another tab broadcasting SIGNED_IN / auth update
            authStateCallback?.('SIGNED_IN', activeSession);
            await new Promise((r) => setTimeout(r, 20));
            const sender = new MockBroadcastChannel('karobarx_web_auth_v1');
            sender.postMessage({ type: 'KAROBARX_AUTH_UPDATED', at: Date.now() });
            sender.close();
            await new Promise((r) => setTimeout(r, 20));
            expect(useAuthStore.getState().user?.emailConfirmed).toBe(true);

            // 4. Logout clears store & broadcasts even if network signOut later fails
            await authService.logoutUser();
            expect(useAuthStore.getState().user).toBeNull();
            expect(useAuthStore.getState().business).toBeNull();

            // 5. Fresh login restores user & business
            await authService.loginWithEmail({
              email: 'aarav@karobarx.test',
              password: 'StrongPassword#123',
            });
            activeSession = {
              user: {
                id: 'user-verified-1',
                email: 'aarav@karobarx.test',
                email_confirmed_at: '2026-12-20T12:00:00Z',
                user_metadata: { full_name: 'Aarav' },
              },
            };
            expect(useAuthStore.getState().user?.id).toBe('user-verified-1');
            expect(useAuthStore.getState().business?.name).toBe('Verified Kirana Store');

            // 6. Page refresh: store wiped in new runtime, restoreAuthSession restores user & business
            useAuthStore.getState().clearSession();
            expect(useAuthStore.getState().user).toBeNull();
            await authService.restoreAuthSession();
            expect(useAuthStore.getState().user?.id).toBe('user-verified-1');
            expect(useAuthStore.getState().business?.name).toBe('Verified Kirana Store');

            // 7. Offline fallback when getSession throws network error
            useAuthStore.getState().clearSession();
            mockSupabase.auth.getSession.mockRejectedValueOnce(new Error('Network unavailable'));
            await authService.restoreAuthSession();
            expect(useAuthStore.getState().user?.id).toBe('user-verified-1');
            expect(useAuthStore.getState().isOfflineSession).toBe(true);
            expect(useAuthStore.getState().business?.name).toBe('Verified Kirana Store');

            resolve();
          } catch (err) {
            reject(err);
          }
        })();
      });
    });
  }, 15000);
});
