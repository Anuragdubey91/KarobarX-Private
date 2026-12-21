import fs from 'node:fs';
import path from 'node:path';
import { __setTestDatabase } from '@/database/sqlite';
import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';

describe('KarobarX Supabase Client Configuration, Admin Profile Verification & delete_my_account RPC', () => {
  const origUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
  const origKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;

  afterEach(() => {
    process.env.EXPO_PUBLIC_SUPABASE_URL = origUrl;
    process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY = origKey;
    teardownTestDb();
    __setTestDatabase(null);
    jest.restoreAllMocks();
  });

  it('contains zero hardcoded production project URLs or keys in source/config files', () => {
    const filesToScan = [
      'src/services/supabase.ts',
      'src/services/adminAuthService.ts',
      'src/services/authService.ts',
      'app.json',
      'eas.json',
      'metro.config.js',
    ];
    for (const rel of filesToScan) {
      const content = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
      expect(content).not.toContain('exqamnsfcssinjewovyp');
    }
  });

  it('configures Supabase client with explicit db.schema="public", validates placeholders, and recreates client on URL/key switch', () => {
    const createClientSpy = jest.fn((url: string, key: string, opts: Record<string, unknown>) => ({
      url,
      key,
      opts,
      auth: {},
    }));

    let supaMod!: typeof import('@/services/supabase');
    jest.isolateModules(() => {
      process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://mjpzmfzceobihpisaaym.supabase.co';
      process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY = 'sb_publishable_staging_test_placeholder_key';
      jest.doMock('@supabase/supabase-js', () => ({
        createClient: createClientSpy,
      }));
      supaMod = require('@/services/supabase');
    });

    expect(supaMod.isSupabaseConfigured).toBe(true);
    expect(supaMod.getSupabaseProjectRef()).toBe('mjpzmfzceobihpisaaym');

    const c1 = supaMod.getSupabase() as unknown as {
      url: string;
      opts: { db?: { schema?: string } };
    };
    expect(c1.url).toBe('https://mjpzmfzceobihpisaaym.supabase.co');
    expect(c1.opts.db?.schema).toBe('public');
    expect(createClientSpy).toHaveBeenCalledTimes(1);

    // Same config returns memoized client; changed env URL/key creates fresh client cleanly
    expect(supaMod.getSupabase()).toBe(c1);
    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://other-staging-ref.supabase.co';
    const c2 = supaMod.getSupabase() as unknown as { url: string };
    expect(c2).not.toBe(c1);
    expect(c2.url).toBe('https://other-staging-ref.supabase.co');

    // Placeholder config is rejected cleanly
    expect(supaMod.isValidSupabaseConfig('https://your-project-ref.supabase.co', '123456789012345678901')).toBe(false);
    expect(supaMod.isValidSupabaseConfig('https://mjpzmfzceobihpisaaym.supabase.co', 'your-supabase-anon-key-123')).toBe(false);
  });

  it('verifies Super Admin profile cleanly on public.admin_profiles and discards stale cross-project cached sessions', async () => {
    const db = createInMemoryTestDb();
    let queriedTable: string | null = null;
    const eqCalls: Array<[string, unknown]> = [];
    let currentRef = 'mjpzmfzceobihpisaaym';

    const mockSupabase = {
      auth: {
        getSession: async () => ({
          data: { session: { user: { id: 'admin-uid-1', email: 'admin@karobarx.in' } } },
          error: null,
        }),
        getUser: async () => ({
          data: { user: null },
          error: { message: 'Failed to fetch: network offline' },
        }),
        signInWithPassword: async () => ({
          data: { user: { id: 'admin-uid-1', email: 'admin@karobarx.in' } },
          error: null,
        }),
        signOut: async () => ({ error: null }),
      },
      from: (table: string) => {
        queriedTable = table;
        const b = {
          select: () => b,
          eq: (col: string, val: unknown) => {
            eqCalls.push([col, val]);
            return b;
          },
          maybeSingle: async () => ({
            data:
              table === 'admin_profiles'
                ? { id: 'ap-1', full_name: 'Staging Founder', role: 'super_admin', is_active: true }
                : null,
            error: null,
          }),
        };
        return b;
      },
    };

    let adminAuth!: typeof import('@/services/adminAuthService');
    jest.isolateModules(() => {
      require('@/database/sqlite').__setTestDatabase(db);
      jest.doMock('expo-network', () => ({
        NetworkStateType: { WIFI: 'WIFI' },
        getNetworkStateAsync: jest.fn(async () => ({
          isConnected: true,
          isInternetReachable: true,
          type: 'WIFI',
        })),
      }));
      jest.doMock('@/services/supabase', () => ({
        SUPABASE_URL: 'https://mjpzmfzceobihpisaaym.supabase.co',
        SUPABASE_ANON_KEY: 'sb_publishable_staging_test_placeholder_key',
        isSupabaseConfigured: true,
        getSupabaseProjectRef: () => currentRef,
        getSupabase: () => mockSupabase,
      }));
      adminAuth = require('@/services/adminAuthService');
    });

    const profile = await adminAuth.resolveCloudPlatformRole('admin-uid-1', 'admin@karobarx.in');
    expect(queriedTable).toBe('admin_profiles');
    expect(eqCalls).toEqual([
      ['user_id', 'admin-uid-1'],
      ['role', 'super_admin'],
      ['is_active', true],
    ]);
    expect(profile?.role).toBe('super_admin');
    expect(profile?.fullName).toBe('Staging Founder');

    // Simulate a cached admin session saved under old project ref, then switched to Staging
    const { setSecureItem } = require('@/utils/secureStorage');
    await setSecureItem(
      'karobarx_admin_session_v1',
      JSON.stringify({
        userId: 'admin-uid-1',
        email: 'admin@karobarx.in',
        fullName: 'Old Prod Admin',
        role: 'super_admin',
        isSandboxMode: false,
        projectRef: 'exqamnsfcssinjewovyp',
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    );

    const restored = await adminAuth.restoreAdminSession();
    expect(restored).toBeNull();
  });

  it('invokes delete_my_account RPC with zero arguments, requires active session, and propagates RPC errors', async () => {
    const db = createInMemoryTestDb();
    const rpcCalls: Array<{ fn: string; args: unknown[] }> = [];
    let hasSession = false;
    let rpcError: { message: string } | null = null;

    const mockSupabase = {
      auth: {
        getSession: async () => ({
          data: { session: hasSession ? { user: { id: 'user-1' } } : null },
          error: null,
        }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe: jest.fn() } } }),
        signOut: async () => ({ error: null }),
      },
      rpc: async (fn: string, ...args: unknown[]) => {
        rpcCalls.push({ fn, args });
        return { error: rpcError };
      },
    };

    let authMod!: typeof import('@/services/authService');
    jest.isolateModules(() => {
      require('@/database/sqlite').__setTestDatabase(db);
      jest.doMock('@/services/supabase', () => ({
        SUPABASE_URL: 'https://mjpzmfzceobihpisaaym.supabase.co',
        SUPABASE_ANON_KEY: 'sb_publishable_staging_test_placeholder_key',
        isSupabaseConfigured: true,
        getSupabaseProjectRef: () => 'mjpzmfzceobihpisaaym',
        getSupabase: () => mockSupabase,
      }));
      authMod = require('@/services/authService');
    });

    // Missing session fails cleanly before RPC
    await expect(authMod.deleteAccountAndLocalData()).rejects.toThrow(/session has expired/i);
    expect(rpcCalls).toHaveLength(0);

    // Schema cache / RPC error surfaces cleanly
    hasSession = true;
    rpcError = { message: 'Could not find the function public.delete_my_account without parameters in the schema cache' };
    await expect(authMod.deleteAccountAndLocalData()).rejects.toThrow(/delete_my_account/i);
    expect(rpcCalls).toEqual([{ fn: 'delete_my_account', args: [] }]);

    // Valid authenticated call passes 0 parameters and cleans local DB
    rpcError = null;
    await authMod.deleteAccountAndLocalData();
    expect(rpcCalls).toHaveLength(2);
    expect(rpcCalls[1]).toEqual({ fn: 'delete_my_account', args: [] });
  });
});
