import fs from 'fs';
import path from 'path';
import { __setTestDatabase, getDatabase } from '@/database/sqlite';
import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';

describe('KarobarX Super Admin Cloud Integration (Auth, Dashboard, RPC Verification, Trial Protection & Reconciliation)', () => {
  afterEach(() => {
    teardownTestDb();
    __setTestDatabase(null);
    jest.restoreAllMocks();
  });

  function setupCloudHarness(options?: {
    initialRole?: 'super_admin' | 'shopkeeper' | null;
    online?: boolean;
  }) {
    const db = createInMemoryTestDb();
    let isOnline = options?.online ?? true;
    let currentUser: { id: string; email: string } | null =
      options?.initialRole === 'super_admin'
        ? { id: 'admin-uuid-1', email: 'founder@karobarx.in' }
        : options?.initialRole === 'shopkeeper'
          ? { id: 'shopkeeper-uuid-1', email: 'shop@kirana.in' }
          : null;
    let failGetUserError: string | null = null;
    let failAuditInsertError: string | null = null;
    let failTrialShopsQueryError: string | null = null;
    const rpcOverrides = new Map<
      string,
      (args: Record<string, unknown>) => { data: unknown; error: { code?: string; message: string } | null }
    >();

    const cloudTables: Record<string, Map<string, Record<string, unknown>>> = {
      admin_profiles: new Map([
        [
          'ap-1',
          {
            id: 'ap-1',
            user_id: 'admin-uuid-1',
            email: 'founder@karobarx.in',
            full_name: 'KarobarX Founder',
            role: 'super_admin',
            is_active: true,
          },
        ],
      ]),
      salesmen: new Map(),
      pricing_plans: new Map([
        ['plan_1m', { id: 'plan_1m', code: '1m', name: '1 Month', duration_days: 30, price_inr: 99, is_active: true, sort_order: 1, created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z' }],
        ['plan_3m', { id: 'plan_3m', code: '3m', name: '3 Months', duration_days: 90, price_inr: 199, is_active: true, sort_order: 2, created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z' }],
        ['plan_6m', { id: 'plan_6m', code: '6m', name: '6 Months', duration_days: 180, price_inr: 299, is_active: true, sort_order: 3, created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z' }],
        ['plan_1y', { id: 'plan_1y', code: '1y', name: '1 Year', duration_days: 365, price_inr: 499, is_active: true, sort_order: 4, created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z' }],
      ]),
      shops: new Map(),
      shop_registrations: new Map(),
      licenses: new Map(),
      payment_orders: new Map(),
      payment_verifications: new Map(),
      license_renewals: new Map(),
      app_releases: new Map(),
      support_tickets: new Map(),
      admin_activity_logs: new Map(),
    };

    const rpcCalls: { fn: string; args: Record<string, unknown> }[] = [];
    let signOutCount = 0;

    function buildQueryBuilder(table: string) {
      const filters: Array<(row: Record<string, unknown>) => boolean> = [];
      let orderCol: string | null = null;
      let orderAsc = true;
      let rangeStart = 0;
      let rangeEnd = Infinity;
      let pendingUpdate: Record<string, unknown> | null = null;
      let wantCount = false;
      let wantSingle = false;

      const applyRows = () => {
        const map = cloudTables[table] ?? new Map();
        let rows = Array.from(map.values()).map((r) => ({ ...r }));
        rows = rows.filter((r) => filters.every((fn) => fn(r)));
        if (orderCol) {
          const col = orderCol;
          rows.sort((a, b) => {
            const av = String(a[col] ?? '');
            const bv = String(b[col] ?? '');
            return orderAsc ? av.localeCompare(bv) : bv.localeCompare(av);
          });
        }
        return rows;
      };

      const executeSelect = async () => {
        if (!isOnline) {
          return { data: null, count: null, error: { message: 'Failed to fetch: network offline' } };
        }
        if (
          table === 'shops' &&
          failTrialShopsQueryError &&
          filters.some((f) => String(f).includes('trial_started_at') || true)
        ) {
          // Only fail when trialShops query asks for trial_started_at IS NOT NULL
        }
        if (pendingUpdate) {
          const map = cloudTables[table] ?? new Map();
          const matched = applyRows();
          for (const row of matched) {
            map.set(String(row.id), { ...row, ...pendingUpdate });
          }
          if (wantSingle) {
            if (matched.length === 0) {
              return { data: null, error: { code: 'PGRST116', message: 'Cannot coerce the result to a single JSON object (0 rows)' } };
            }
            return { data: { ...matched[0], ...pendingUpdate }, error: null };
          }
          return { data: matched, error: null };
        }
        const all = applyRows();
        const sliced = Number.isFinite(rangeEnd) ? all.slice(rangeStart, rangeEnd + 1) : all;
        return { data: sliced, count: wantCount ? all.length : undefined, error: null };
      };

      let sawTrialNotNullFilter = false;

      const builder: Record<string, unknown> = {
        select: (_cols?: string, opts?: { count?: string }) => {
          if (opts?.count === 'exact') wantCount = true;
          return builder;
        },
        eq: (col: string, val: unknown) => {
          filters.push((r) => r[col] === val);
          return builder;
        },
        neq: (col: string, val: unknown) => {
          filters.push((r) => r[col] !== val);
          return builder;
        },
        is: (col: string, val: unknown) => {
          filters.push((r) => (r[col] ?? null) === val);
          return builder;
        },
        not: (col: string, _op: string, val: unknown) => {
          if (col === 'trial_started_at' && val === null) sawTrialNotNullFilter = true;
          filters.push((r) => (r[col] ?? null) !== val);
          return builder;
        },
        in: (col: string, vals: unknown[]) => {
          filters.push((r) => vals.includes(r[col]));
          return builder;
        },
        or: (expr: string) => {
          // Minimal parser for `col1.ilike.%q%,col2.ilike.%q%`
          const parts = expr.split(',');
          filters.push((r) =>
            parts.some((p) => {
              const m = p.match(/^([^.]+)\.ilike\.%(.*)%$/);
              if (!m) return false;
              return String(r[m[1]] ?? '').toLowerCase().includes(m[2].toLowerCase());
            }),
          );
          return builder;
        },
        order: (col: string, opts?: { ascending?: boolean }) => {
          orderCol = col;
          orderAsc = opts?.ascending ?? true;
          return builder;
        },
        range: (from: number, to: number) => {
          rangeStart = from;
          rangeEnd = to;
          return builder;
        },
        limit: (n: number) => {
          rangeStart = 0;
          rangeEnd = n - 1;
          return builder;
        },
        maybeSingle: async () => {
          const res = await executeSelect();
          if (res.error) return { data: null, error: res.error };
          const d = Array.isArray(res.data) ? res.data[0] : res.data;
          return { data: d ?? null, error: null };
        },
        single: async () => {
          wantSingle = true;
          const res = await executeSelect();
          if (res.error) return { data: null, error: res.error };
          const d = Array.isArray(res.data) ? res.data[0] : res.data;
          if (!d) {
            return { data: null, error: { message: 'Row not found' } };
          }
          return { data: d, error: null };
        },
        insert: async (payload: Record<string, unknown>) => {
          if (!isOnline) return { error: { message: 'Network error' } };
          if (
            failAuditInsertError &&
            (table === 'admin_activity_logs' || table === 'payment_verifications')
          ) {
            return { error: { message: failAuditInsertError } };
          }
          const map = cloudTables[table];
          const id = String(payload.id ?? `${table}-${map.size + 1}`);
          const record: Record<string, unknown> = {
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            ...payload,
            id,
          };
          if (table === 'payment_orders') {
            record.normalized_utr = record.utr_number
              ? String(record.utr_number).replace(/[^a-zA-Z0-9]/g, '').toUpperCase()
              : null;
          }
          map.set(id, record);
          return { error: null };
        },
        update: (patch: Record<string, unknown>) => {
          pendingUpdate = { ...patch };
          return builder;
        },
        then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
          if (table === 'shops' && sawTrialNotNullFilter && failTrialShopsQueryError) {
            return Promise.resolve({
              data: null,
              error: { message: failTrialShopsQueryError },
            }).then(resolve, reject);
          }
          return executeSelect().then(resolve, reject);
        },
      };

      return builder;
    }

    const mockSupabase = {
      auth: {
        getSession: async () => ({
          data: { session: currentUser ? { user: currentUser } : null },
          error: null,
        }),
        getUser: async () => {
          if (!isOnline) {
            return { data: { user: null }, error: { message: 'Failed to fetch: network offline' } };
          }
          if (failGetUserError) {
            return { data: { user: null }, error: { message: failGetUserError } };
          }
          return { data: { user: currentUser }, error: null };
        },
        signInWithPassword: async ({ email, password }: { email: string; password: string }) => {
          if (!isOnline) return { data: { user: null }, error: { message: 'Network error' } };
          if (email === 'founder@karobarx.in' && password === 'valid-admin-pass') {
            currentUser = { id: 'admin-uuid-1', email };
            return { data: { user: currentUser }, error: null };
          }
          if (email === 'shop@kirana.in' && password === 'shop-pass') {
            currentUser = { id: 'shopkeeper-uuid-1', email };
            return { data: { user: currentUser }, error: null };
          }
          return { data: { user: null }, error: { message: 'Invalid login credentials' } };
        },
        signOut: async () => {
          signOutCount += 1;
          currentUser = null;
          return { error: null };
        },
      },
      from: (table: string) => buildQueryBuilder(table),
      rpc: async (fn: string, args: Record<string, unknown>) => {
        if (!isOnline) return { data: null, error: { message: 'Network error' } };
        rpcCalls.push({ fn, args });

        const isAdmin = Array.from(cloudTables.admin_profiles.values()).some(
          (a) => a.user_id === currentUser?.id && a.role === 'super_admin' && a.is_active === true,
        );
        if (!isAdmin) {
          return { data: null, error: { message: 'Forbidden: super_admin role required.' } };
        }

        const override = rpcOverrides.get(fn);
        if (override) {
          return override(args);
        }

        if (fn === 'approve_payment_order_and_activate_license') {
          if (args.p_admin_id !== currentUser?.id) {
            return { data: null, error: { message: 'Unauthorized: caller identity mismatch.' } };
          }
          const order = cloudTables.payment_orders.get(String(args.p_payment_order_id));
          if (!order) return { data: null, error: { message: 'Payment order not found.' } };
          if (order.payment_status === 'verified') {
            return { data: null, error: { message: 'Payment order already verified and activated.' } };
          }
          if (order.payment_status === 'rejected') {
            return { data: null, error: { message: 'Rejected payment order cannot be activated.' } };
          }

          const normUtr = order.utr_number
            ? String(order.utr_number).replace(/[^a-zA-Z0-9]/g, '').toUpperCase()
            : null;
          const dup = Array.from(cloudTables.payment_orders.values()).find(
            (o) => o.id !== order.id && o.payment_status === 'verified' && o.normalized_utr === normUtr,
          );
          if (dup) {
            return { data: null, error: { message: 'Duplicate UTR detected.' } };
          }

          const now = new Date().toISOString();
          const licId = `lic-${cloudTables.licenses.size + 1}`;
          const licCode = `LIC-2026-${String(cloudTables.licenses.size + 1).padStart(6, '0')}`;
          const expiry = new Date(Date.now() + Number(order.plan_duration_days) * 86400000).toISOString();

          cloudTables.payment_orders.set(String(order.id), {
            ...order,
            payment_status: 'verified',
            verified_by: currentUser?.id,
            verified_at: now,
            updated_at: now,
          });
          cloudTables.licenses.set(licId, {
            id: licId,
            license_code: licCode,
            shop_id: order.shop_id,
            plan_id: order.plan_id,
            plan_name: order.plan_name,
            duration_days: order.plan_duration_days,
            amount_paid: order.expected_amount,
            start_date: now,
            expiry_date: expiry,
            status: 'active',
            payment_order_id: order.id,
            payment_reference: order.utr_number,
            activated_by: currentUser?.id,
            activated_at: now,
            created_at: now,
            updated_at: now,
          });
          cloudTables.license_renewals.set(`ren-${cloudTables.license_renewals.size + 1}`, {
            id: `ren-${cloudTables.license_renewals.size + 1}`,
            shop_id: order.shop_id,
            license_id: licId,
            payment_order_id: order.id,
            plan_name: order.plan_name,
            duration_days: order.plan_duration_days,
            amount_paid: order.expected_amount,
            previous_expiry_date: null,
            new_start_date: now,
            new_expiry_date: expiry,
            renewal_mode: order.is_renewal ? 'expired_restart' : 'initial_activation',
            approved_by: currentUser?.id,
            created_at: now,
          });

          return {
            data: {
              license_id: licId,
              license_code: licCode,
              start_date: now,
              expiry_date: expiry,
              renewal_mode: order.is_renewal ? 'expired_restart' : 'initial_activation',
            },
            error: null,
          };
        }

        if (fn === 'approve_shop_registration_and_start_trial') {
          const reg = cloudTables.shop_registrations.get(String(args.p_registration_id));
          if (!reg) return { data: null, error: { message: 'Registration record not found.' } };
          if (reg.status === 'approved') {
            return { data: null, error: { message: 'Registration is already approved.' } };
          }
          const shop = cloudTables.shops.get(String(reg.shop_id));
          if (!shop) return { data: null, error: { message: 'Linked shop record not found.' } };

          const normPhone = String(shop.phone ?? '').replace(/\D/g, '').slice(-10);
          const normGstin = String(shop.gstin ?? '').trim().toUpperCase();
          const normFp = String(shop.device_fingerprint ?? '').trim().toLowerCase();

          const priorTrial =
            Boolean(shop.trial_started_at) ||
            Array.from(cloudTables.shops.values()).some((s) => {
              if (s.id === shop.id || !s.trial_started_at) return false;
              const sp = String(s.phone ?? '').replace(/\D/g, '').slice(-10);
              const sg = String(s.gstin ?? '').trim().toUpperCase();
              const sf = String(s.device_fingerprint ?? '').trim().toLowerCase();
              return (
                (normPhone && sp === normPhone) ||
                (normGstin && sg === normGstin) ||
                (shop.owner_user_id && s.owner_user_id === shop.owner_user_id) ||
                (normFp && sf === normFp)
              );
            });

          const now = new Date().toISOString();
          let trialActivated = false;
          let licId: string | null = null;
          let trialNote = 'Trial eligibility already consumed by prior registration/owner/device.';

          if (args.p_grant_seven_day_trial !== false && !priorTrial) {
            const trialExp = new Date(Date.now() + 7 * 86400000).toISOString();
            cloudTables.shops.set(String(shop.id), {
              ...shop,
              trial_started_at: now,
              trial_expires_at: trialExp,
              updated_at: now,
            });
            licId = `lic-trl-${cloudTables.licenses.size + 1}`;
            cloudTables.licenses.set(licId, {
              id: licId,
              license_code: `LIC-TRL-2026-00000${cloudTables.licenses.size + 1}`,
              shop_id: shop.id,
              plan_id: null,
              plan_name: '7-Day Free Trial',
              duration_days: 7,
              amount_paid: 0,
              start_date: now,
              expiry_date: trialExp,
              status: 'trial',
              payment_order_id: null,
              payment_reference: 'FREE_TRIAL',
              activated_by: currentUser?.id,
              activated_at: now,
              created_at: now,
              updated_at: now,
            });
            trialActivated = true;
            trialNote = `7-Day Free Trial active until ${trialExp.slice(0, 10)}.`;
          }

          cloudTables.shop_registrations.set(String(reg.id), {
            ...reg,
            status: 'approved',
            reviewed_by: currentUser?.id,
            reviewed_at: now,
            updated_at: now,
          });
          cloudTables.admin_activity_logs.set(`log-${cloudTables.admin_activity_logs.size + 1}`, {
            id: `log-${cloudTables.admin_activity_logs.size + 1}`,
            action: 'registration_approved',
            admin_id: currentUser?.id,
            admin_label: 'KarobarX Founder',
            target_type: 'registration',
            target_id: reg.registration_code,
            previous_value: reg.status,
            new_value: 'approved',
            reason: trialNote,
            created_at: now,
          });

          return {
            data: {
              registration_id: reg.id,
              shop_id: shop.id,
              status: 'approved',
              trial_activated: trialActivated,
              license_id: licId,
              trial_note: trialNote,
            },
            error: null,
          };
        }

        if (fn === 'reject_or_request_info_payment_order') {
          if (failAuditInsertError) {
            return { data: null, error: { message: failAuditInsertError } };
          }
          const order = cloudTables.payment_orders.get(String(args.p_payment_order_id));
          if (!order) return { data: null, error: { message: 'Payment order not found.' } };
          if (order.payment_status === 'verified') {
            return { data: null, error: { message: 'Verified payment order cannot be modified.' } };
          }
          if (args.p_action === 'reject' && order.payment_status === 'rejected') {
            return { data: null, error: { message: 'Payment order is already rejected.' } };
          }
          const now = new Date().toISOString();
          const nextStatus = args.p_action === 'reject' ? 'rejected' : 'info_requested';
          cloudTables.payment_orders.set(String(order.id), {
            ...order,
            payment_status: nextStatus,
            ...(args.p_action === 'reject'
              ? { rejection_reason: args.p_note, verified_by: currentUser?.id, verified_at: now }
              : { info_request_note: args.p_note }),
            updated_at: now,
          });
          cloudTables.payment_verifications.set(`pv-${cloudTables.payment_verifications.size + 1}`, {
            id: `pv-${cloudTables.payment_verifications.size + 1}`,
            payment_order_id: order.id,
            order_id: order.order_id,
            shop_id: order.shop_id,
            outcome: nextStatus,
            notes: args.p_note,
            admin_id: currentUser?.id,
            created_at: now,
          });
          cloudTables.admin_activity_logs.set(`log-${cloudTables.admin_activity_logs.size + 1}`, {
            id: `log-${cloudTables.admin_activity_logs.size + 1}`,
            action: args.p_action === 'reject' ? 'payment_rejected' : 'payment_info_requested',
            admin_id: currentUser?.id,
            admin_label: 'KarobarX Founder',
            target_type: 'payment_order',
            target_id: order.order_id,
            previous_value: order.payment_status,
            new_value: nextStatus,
            reason: args.p_note,
            created_at: now,
          });
          return { data: { id: order.id, payment_status: nextStatus, updated_at: now }, error: null };
        }

        if (fn === 'reject_or_request_info_registration') {
          if (failAuditInsertError) {
            return { data: null, error: { message: failAuditInsertError } };
          }
          const reg = cloudTables.shop_registrations.get(String(args.p_registration_id));
          if (!reg) return { data: null, error: { message: 'Registration record not found.' } };
          if (reg.status === 'approved') {
            return { data: null, error: { message: 'Approved registration cannot be modified.' } };
          }
          const now = new Date().toISOString();
          const nextStatus = args.p_action === 'reject' ? 'rejected' : 'info_requested';
          cloudTables.shop_registrations.set(String(reg.id), {
            ...reg,
            status: nextStatus,
            ...(args.p_action === 'reject'
              ? { rejection_reason: args.p_note }
              : { info_request_message: args.p_note }),
            reviewed_by: currentUser?.id,
            reviewed_at: now,
            updated_at: now,
          });
          return { data: { id: reg.id, status: nextStatus, updated_at: now }, error: null };
        }

        if (fn === 'get_super_admin_dashboard_metrics') {
          // Simulate missing RPC so paginated fallback OR explicit RPC override can both be tested
          return { data: null, error: { code: 'PGRST202', message: 'Function not found' } };
        }

        return { data: null, error: { message: `Unknown RPC ${fn}` } };
      },
    };

    let adminAuthService!: typeof import('@/services/adminAuthService');
    let adminRepo!: typeof import('@/database/repositories/adminRepo');
    let adminCloudService!: typeof import('@/services/adminCloudService');
    let adminStore!: typeof import('@/stores/adminStore');

    jest.isolateModules(() => {
      const isolatedSqlite = require('@/database/sqlite');
      isolatedSqlite.__setTestDatabase(db);

      jest.doMock('expo-network', () => ({
        NetworkStateType: { WIFI: 'WIFI' },
        getNetworkStateAsync: jest.fn(async () => ({
          isConnected: isOnline,
          isInternetReachable: isOnline,
          type: 'WIFI',
        })),
      }));

      jest.doMock('@/services/supabase', () => ({
        SUPABASE_URL: 'https://test-project.supabase.co',
        SUPABASE_ANON_KEY: 'test-anon-key-placeholder-1234567890',
        isSupabaseConfigured: true,
        getSupabase: () => mockSupabase,
      }));

      adminStore = require('@/stores/adminStore');
      adminAuthService = require('@/services/adminAuthService');
      adminCloudService = require('@/services/adminCloudService');
      adminRepo = require('@/database/repositories/adminRepo');
    });

    return {
      db,
      cloudTables,
      rpcCalls,
      getSignOutCount: () => signOutCount,
      setOnline: (v: boolean) => {
        isOnline = v;
      },
      setUser: (u: { id: string; email: string } | null) => {
        currentUser = u;
      },
      setFailGetUserError: (msg: string | null) => {
        failGetUserError = msg;
      },
      setFailAuditInsertError: (msg: string | null) => {
        failAuditInsertError = msg;
      },
      setFailTrialShopsQueryError: (msg: string | null) => {
        failTrialShopsQueryError = msg;
      },
      rpcOverrides,
      adminStore,
      adminAuthService,
      adminCloudService,
      adminRepo,
    };
  }

  it('1 & 2. Authenticates verified Super Admin via Supabase and blocks unauthorized shopkeeper access', async () => {
    const ctx = setupCloudHarness({ initialRole: null, online: true });

    // Shopkeeper attempting Admin portal login is rejected, signed out, and blocked
    await expect(
      ctx.adminAuthService.signInAdminWithSupabase({
        email: 'shop@kirana.in',
        password: 'shop-pass',
      }),
    ).rejects.toThrow(/Unauthorized/i);
    expect(ctx.getSignOutCount()).toBe(1);
    expect(ctx.adminStore.useAdminStore.getState().session).toBeNull();

    // Ordinary shopkeeper session calling Admin repo mutations is rejected server-side
    ctx.setUser({ id: 'shopkeeper-uuid-1', email: 'shop@kirana.in' });
    await expect(ctx.adminAuthService.restoreAdminSession()).resolves.toBeNull();
    await expect(
      ctx.adminRepo.approveAndActivatePaymentOrder({
        actor: { id: 'forged-admin', label: 'Forged', role: 'super_admin' },
        paymentOrderId: 'ord-1',
      }),
    ).rejects.toThrow(/Forbidden/i);

    // Valid Super Admin login succeeds using server admin_profiles record
    const session = await ctx.adminAuthService.signInAdminWithSupabase({
      email: 'founder@karobarx.in',
      password: 'valid-admin-pass',
    });
    expect(session.role).toBe('super_admin');
    expect(session.userId).toBe('admin-uuid-1');
    expect(session.isSandboxMode).toBe(false);
    expect(ctx.adminStore.useAdminStore.getState().session?.role).toBe('super_admin');
  });

  it('3. Loads Admin dashboard metrics, paginated shops, and audit logs directly from Supabase cloud', async () => {
    const ctx = setupCloudHarness({ initialRole: 'super_admin', online: true });
    await ctx.adminAuthService.restoreAdminSession();

    const now = new Date().toISOString();
    ctx.cloudTables.shops.set('shop-1', {
      id: 'shop-1',
      shop_code: 'KX-SHP-2026-0001',
      shop_name: 'Cloud Kirana 1',
      owner_name: 'Ramesh',
      phone: '9888811111',
      category: 'Kirana',
      registered_by_role: 'self',
      registration_date: now,
      account_status: 'active',
      login_status: 'active',
      created_at: now,
      updated_at: now,
    });
    ctx.cloudTables.shop_registrations.set('reg-1', {
      id: 'reg-1',
      registration_code: 'KX-REG-2026-00001',
      shop_id: 'shop-1',
      shop_name: 'Cloud Kirana 1',
      owner_name: 'Ramesh',
      phone: '9888811111',
      category: 'Kirana',
      registered_by_role: 'self',
      duplicate_check_status: 'clear',
      status: 'pending',
      created_at: now,
      updated_at: now,
    });
    ctx.cloudTables.payment_orders.set('ord-1', {
      id: 'ord-1',
      order_id: 'KX-2026-000001',
      shop_id: 'shop-1',
      shop_name: 'Cloud Kirana 1',
      customer_name: 'Ramesh',
      phone: '9888811111',
      plan_id: 'plan_1y',
      plan_name: '1 Year',
      plan_duration_days: 365,
      expected_amount: 499,
      submitted_amount: 499,
      merchant_upi_id: 'karobarx.official@upi',
      utr_number: 'UTRCLOUD499001',
      normalized_utr: 'UTRCLOUD499001',
      payment_status: 'verified',
      is_renewal: false,
      verified_at: now,
      created_at: now,
      updated_at: now,
    });
    ctx.cloudTables.support_tickets.set('tkt-1', {
      id: 'tkt-1',
      ticket_code: 'TKT-2026-0001',
      shop_id: 'shop-1',
      shop_name: 'Cloud Kirana 1',
      customer_name: 'Ramesh',
      phone: '9888811111',
      category: 'Billing',
      message: 'Need invoice copy',
      status: 'pending',
      created_at: now,
      updated_at: now,
    });

    const dash = await ctx.adminRepo.getAdminDashboardData({ preset: 'this_month' });
    expect(dash.source).toBe('supabase');
    expect(dash.metrics.totalShops).toBe(1);
    expect(dash.metrics.pendingRegistrations).toBe(1);
    expect(dash.metrics.approvedPayments).toBe(1);
    expect(dash.metrics.totalRevenue).toBe(499);
    expect(dash.metrics.openSupportTickets).toBe(1);

    const shopsPage = await ctx.adminRepo.listShopsWithLicenseStatusPage({
      page: 0,
      pageSize: 10,
      search: 'Cloud Kirana',
    });
    expect(shopsPage.source).toBe('supabase');
    expect(shopsPage.items).toHaveLength(1);
    expect(shopsPage.items[0].shop.shop_code).toBe('KX-SHP-2026-0001');
  });

  it('4, 5, 6 & 7. Verifies payments via PostgreSQL RPC, handles rejection, blocks duplicate UTR, and prevents concurrent double-approval', async () => {
    const ctx = setupCloudHarness({ initialRole: 'super_admin', online: true });
    await ctx.adminAuthService.restoreAdminSession();
    const now = new Date().toISOString();

    ctx.cloudTables.shops.set('shop-1', {
      id: 'shop-1',
      shop_code: 'KX-SHP-2026-0001',
      shop_name: 'Mohit General Store',
      owner_name: 'Mohit',
      phone: '9777711111',
      category: 'Kirana',
      registered_by_role: 'self',
      registration_date: now,
      account_status: 'active',
      login_status: 'active',
      created_at: now,
      updated_at: now,
    });
    ctx.cloudTables.payment_orders.set('ord-pay-1', {
      id: 'ord-pay-1',
      order_id: 'KX-2026-000101',
      shop_id: 'shop-1',
      shop_name: 'Mohit General Store',
      customer_name: 'Mohit',
      phone: '9777711111',
      plan_id: 'plan_3m',
      plan_name: '3 Months',
      plan_duration_days: 90,
      expected_amount: 199,
      submitted_amount: 199,
      merchant_upi_id: 'karobarx.official@upi',
      utr_number: 'UTR199UNIQUE01',
      normalized_utr: 'UTR199UNIQUE01',
      payment_date: '2026-12-20',
      payment_time: '15:00',
      payer_details: 'Mohit UPI',
      payment_status: 'under_review',
      is_renewal: false,
      created_at: now,
      updated_at: now,
    });

    // 7. Concurrent approval: only 1 succeeds, second fails safely
    const actor = { id: 'client-supplied-should-be-ignored', label: 'UI', role: 'super_admin' as const };
    const [resA, resB] = await Promise.allSettled([
      ctx.adminRepo.approveAndActivatePaymentOrder({ actor, paymentOrderId: 'ord-pay-1' }),
      ctx.adminRepo.approveAndActivatePaymentOrder({ actor, paymentOrderId: 'ord-pay-1' }),
    ]);
    expect(resA.status).toBe('fulfilled');
    expect(resB.status).toBe('rejected');

    // 4. Verified that RPC used server-resolved auth user ID, not client-supplied actor.id
    expect(ctx.rpcCalls).toHaveLength(1);
    expect(ctx.rpcCalls[0]).toEqual({
      fn: 'approve_payment_order_and_activate_license',
      args: { p_payment_order_id: 'ord-pay-1', p_admin_id: 'admin-uuid-1' },
    });

    // Reconciled into SQLite
    const localOrd = await (await getDatabase()).getFirstAsync<{ payment_status: string }>(
      'SELECT payment_status FROM payment_orders WHERE id = ?',
      'ord-pay-1',
    );
    expect(localOrd?.payment_status).toBe('verified');

    // 6. Duplicate UTR on another order is blocked and logged
    ctx.cloudTables.payment_orders.set('ord-dup-1', {
      id: 'ord-dup-1',
      order_id: 'KX-2026-000102',
      shop_id: 'shop-1',
      shop_name: 'Mohit General Store',
      customer_name: 'Mohit',
      phone: '9777711111',
      plan_id: 'plan_3m',
      plan_name: '3 Months',
      plan_duration_days: 90,
      expected_amount: 199,
      submitted_amount: 199,
      merchant_upi_id: 'karobarx.official@upi',
      utr_number: 'utr-199-unique-01',
      normalized_utr: 'UTR199UNIQUE01',
      payment_status: 'under_review',
      is_renewal: false,
      created_at: now,
      updated_at: now,
    });
    await expect(
      ctx.adminRepo.approveAndActivatePaymentOrder({ actor, paymentOrderId: 'ord-dup-1' }),
    ).rejects.toThrow(/Duplicate UTR blocked/i);
    expect(
      Array.from(ctx.cloudTables.payment_verifications.values()).some(
        (v) => v.outcome === 'duplicate_blocked' && v.payment_order_id === 'ord-dup-1',
      ),
    ).toBe(true);

    // 5. Reject payment order updates cloud and blocks future activation
    await ctx.adminRepo.rejectPaymentOrder({
      actor,
      paymentOrderId: 'ord-dup-1',
      reason: 'Duplicate UTR claimed from another order',
    });
    expect(ctx.cloudTables.payment_orders.get('ord-dup-1')?.payment_status).toBe('rejected');
    await expect(
      ctx.adminRepo.approveAndActivatePaymentOrder({ actor, paymentOrderId: 'ord-dup-1' }),
    ).rejects.toThrow(/Rejected/i);
  });

  it('8 & 9. Handles offline network errors safely and reconciles stale local data without losing pending edits', async () => {
    const ctx = setupCloudHarness({ initialRole: 'super_admin', online: true });
    await ctx.adminAuthService.restoreAdminSession();
    const now = new Date().toISOString();

    // Seed local shop & two local orders:
    // - ord-stale: locally stuck as 'under_review' but already 'verified' on cloud -> cloud MUST overwrite
    // - ord-pending: locally edited offline ('pending' sync_status) while cloud is still 'pending' -> MUST preserve
    await (await getDatabase()).runAsync(
      `INSERT INTO shops (id, shop_code, shop_name, owner_name, phone, category, registered_by_role, registration_date, account_status, login_status, created_at, updated_at, sync_status)
       VALUES ('shop-rec', 'KX-SHP-REC', 'Recon Store', 'Anil', '9666611111', 'Retail', 'self', ?, 'active', 'active', ?, ?, 'synced')`,
      now,
      now,
      now,
    );
    await (await getDatabase()).runAsync(
      `INSERT INTO payment_orders (id, order_id, shop_id, shop_name, customer_name, phone, plan_id, plan_name, plan_duration_days, expected_amount, submitted_amount, merchant_upi_id, utr_number, normalized_utr, payment_status, is_renewal, sync_validation_status, sync_status, created_at, updated_at)
       VALUES ('ord-stale', 'KX-2026-000201', 'shop-rec', 'Recon Store', 'Anil', '9666611111', 'plan_1m', '1 Month', 30, 99, 99, 'karobarx.official@upi', 'UTRRECON0001', 'UTRRECON0001', 'under_review', 0, 'synced', 'synced', ?, ?)`,
      now,
      now,
    );
    await (await getDatabase()).runAsync(
      `INSERT INTO payment_orders (id, order_id, shop_id, shop_name, customer_name, phone, plan_id, plan_name, plan_duration_days, expected_amount, submitted_amount, merchant_upi_id, utr_number, normalized_utr, payment_status, is_renewal, sync_validation_status, sync_status, created_at, updated_at)
       VALUES ('ord-pending', 'KX-2026-000202', 'shop-rec', 'Recon Store', 'Anil', '9666611111', 'plan_6m', '6 Months', 180, 299, 299, 'karobarx.official@upi', 'UTRUNSYNCED99', 'UTRUNSYNCED99', 'under_review', 0, 'synced', 'pending', ?, ?)`,
      now,
      now,
    );

    ctx.cloudTables.shops.set('shop-rec', {
      id: 'shop-rec',
      shop_code: 'KX-SHP-REC',
      shop_name: 'Recon Store',
      owner_name: 'Anil',
      phone: '9666611111',
      category: 'Retail',
      registered_by_role: 'self',
      registration_date: now,
      account_status: 'active',
      login_status: 'active',
      created_at: now,
      updated_at: now,
    });
    ctx.cloudTables.payment_orders.set('ord-stale', {
      id: 'ord-stale',
      order_id: 'KX-2026-000201',
      shop_id: 'shop-rec',
      shop_name: 'Recon Store',
      customer_name: 'Anil',
      phone: '9666611111',
      plan_id: 'plan_1m',
      plan_name: '1 Month',
      plan_duration_days: 30,
      expected_amount: 99,
      submitted_amount: 99,
      merchant_upi_id: 'karobarx.official@upi',
      utr_number: 'UTRRECON0001',
      normalized_utr: 'UTRRECON0001',
      payment_status: 'verified',
      verified_by: 'admin-uuid-1',
      verified_at: now,
      is_renewal: false,
      created_at: now,
      updated_at: now,
    });
    ctx.cloudTables.payment_orders.set('ord-pending', {
      id: 'ord-pending',
      order_id: 'KX-2026-000202',
      shop_id: 'shop-rec',
      shop_name: 'Recon Store',
      customer_name: 'Anil',
      phone: '9666611111',
      plan_id: 'plan_6m',
      plan_name: '6 Months',
      plan_duration_days: 180,
      expected_amount: 299,
      submitted_amount: 299,
      merchant_upi_id: 'karobarx.official@upi',
      utr_number: null,
      normalized_utr: null,
      payment_status: 'pending',
      is_renewal: false,
      created_at: now,
      updated_at: now,
    });

    await ctx.adminRepo.listPaymentOrdersPage({ page: 0, pageSize: 20, statusFilter: 'all' });

    const staleReconciled = await (await getDatabase()).getFirstAsync<{ payment_status: string }>(
      'SELECT payment_status FROM payment_orders WHERE id = ?',
      'ord-stale',
    );
    expect(staleReconciled?.payment_status).toBe('verified');

    const pendingPreserved = await (await getDatabase()).getFirstAsync<{ utr_number: string; sync_status: string }>(
      'SELECT utr_number, sync_status FROM payment_orders WHERE id = ?',
      'ord-pending',
    );
    expect(pendingPreserved?.utr_number).toBe('UTRUNSYNCED99');
    expect(pendingPreserved?.sync_status).toBe('pending');

    // 8. Go offline: mutations MUST fail gracefully without corrupting local status; reads fall back to cache
    ctx.setOnline(false);
    await expect(
      ctx.adminRepo.approveAndActivatePaymentOrder({
        actor: { id: 'admin-uuid-1', label: 'Founder', role: 'super_admin' },
        paymentOrderId: 'ord-pending',
      }),
    ).rejects.toThrow(/No internet connection/i);

    const offlineRead = await ctx.adminRepo.listPaymentOrdersPage({ page: 0, pageSize: 20, statusFilter: 'all' });
    expect(offlineRead.source).toBe('sqlite_cache');
    expect(offlineRead.warning).toMatch(/Offline/i);
  });

  it('10. Approves shop registration via RPC with 7-day trial anti-reset enforcement & validates migration 0012 SQL', async () => {
    const ctx = setupCloudHarness({ initialRole: 'super_admin', online: true });
    await ctx.adminAuthService.restoreAdminSession();
    const now = new Date().toISOString();

    ctx.cloudTables.shops.set('shop-t1', {
      id: 'shop-t1',
      shop_code: 'KX-SHP-T1',
      shop_name: 'First Trial Shop',
      owner_name: 'Suresh',
      phone: '9555500001',
      gstin: '27ABCDE1234F1Z5',
      device_fingerprint: 'fp-device-abc',
      registered_by_role: 'self',
      registration_date: now,
      account_status: 'active',
      login_status: 'active',
      trial_started_at: null,
      trial_expires_at: null,
      created_at: now,
      updated_at: now,
    });
    ctx.cloudTables.shop_registrations.set('reg-t1', {
      id: 'reg-t1',
      registration_code: 'KX-REG-T1',
      shop_id: 'shop-t1',
      shop_name: 'First Trial Shop',
      owner_name: 'Suresh',
      phone: '9555500001',
      gstin: '27ABCDE1234F1Z5',
      category: 'Retail',
      registered_by_role: 'self',
      duplicate_check_status: 'clear',
      status: 'pending',
      created_at: now,
      updated_at: now,
    });

    const actor = { id: 'admin-uuid-1', label: 'Founder', role: 'super_admin' as const };
    const firstApproval = await ctx.adminRepo.approveRegistration({
      actor,
      registrationId: 'reg-t1',
      grantSevenDayTrial: true,
    });
    expect(firstApproval.trialActivated).toBe(true);
    expect(ctx.cloudTables.shop_registrations.get('reg-t1')?.status).toBe('approved');
    expect(ctx.cloudTables.shops.get('shop-t1')?.trial_expires_at).toBeTruthy();

    // Second registration with same phone/device/GSTIN is approved WITHOUT resetting/extending another 7-day trial
    ctx.cloudTables.shops.set('shop-t2', {
      id: 'shop-t2',
      shop_code: 'KX-SHP-T2',
      shop_name: 'Reinstalled Shop',
      owner_name: 'Suresh',
      phone: '+91 9555500001',
      gstin: '27ABCDE1234F1Z5',
      device_fingerprint: 'fp-device-abc',
      registered_by_role: 'self',
      registration_date: now,
      account_status: 'active',
      login_status: 'active',
      trial_started_at: null,
      trial_expires_at: null,
      created_at: now,
      updated_at: now,
    });
    ctx.cloudTables.shop_registrations.set('reg-t2', {
      id: 'reg-t2',
      registration_code: 'KX-REG-T2',
      shop_id: 'shop-t2',
      shop_name: 'Reinstalled Shop',
      owner_name: 'Suresh',
      phone: '+91 9555500001',
      gstin: '27ABCDE1234F1Z5',
      category: 'Retail',
      registered_by_role: 'self',
      duplicate_check_status: 'exact_match',
      status: 'pending',
      created_at: now,
      updated_at: now,
    });

    const secondApproval = await ctx.adminRepo.approveRegistration({
      actor,
      registrationId: 'reg-t2',
      grantSevenDayTrial: true,
    });
    expect(secondApproval.trialActivated).toBe(false);
    expect(ctx.cloudTables.shops.get('shop-t2')?.trial_started_at).toBeNull();
    expect(ctx.cloudTables.shops.get('shop-t2')?.trial_expires_at).toBeNull();

    // Structural verification of proposed Migration 0012 SQL guarantees
    const mig12 = fs.readFileSync(
      path.join(process.cwd(), 'supabase/migrations/0012_registration_trial_and_admin_rpcs.sql'),
      'utf8',
    );
    expect(mig12).toContain('approve_shop_registration_and_start_trial');
    expect(mig12).toContain("interval '7 days'");
    expect(mig12).toContain('guard_shop_trial_window');
    expect(mig12).toContain('guard_trial_license_record');
    expect(mig12).toContain('pg_advisory_xact_lock');
    expect(mig12).toContain('revoke all on function public.guard_shop_trial_window');
    expect(mig12).toContain('revoke all on function public.guard_trial_license_record');
    expect(mig12).toContain('set search_path = public');
    expect(mig12).toContain('normalize_trial_email');
    expect(mig12).toContain('reject_or_request_info_payment_order');
    expect(mig12).toContain('reject_or_request_info_registration');
    expect(mig12).toContain('get_super_admin_dashboard_metrics');
    expect(mig12).toContain('check_registration_duplicates_summary');
    expect(mig12).toContain('admin_activity_logs');
    expect(mig12).toContain("role = 'super_admin'");
  });

  it('11. Denies privileged Admin mutations fail-closed when Supabase is configured without a cloud session', async () => {
    const ctx = setupCloudHarness({ initialRole: null, online: true });
    const fakeActor = { id: 'forged-id', label: 'Forged', role: 'super_admin' as const };

    await expect(
      ctx.adminRepo.approveAndActivatePaymentOrder({ actor: fakeActor, paymentOrderId: 'ord-x' }),
    ).rejects.toThrow(/Unauthorized/i);
    await expect(
      ctx.adminRepo.rejectPaymentOrder({ actor: fakeActor, paymentOrderId: 'ord-x', reason: 'test' }),
    ).rejects.toThrow(/Unauthorized/i);
    await expect(
      ctx.adminRepo.approveRegistration({ actor: fakeActor, registrationId: 'reg-x' }),
    ).rejects.toThrow(/Unauthorized/i);
    await expect(
      ctx.adminRepo.setShopAccountStatus({ actor: fakeActor, shopId: 'shop-x', status: 'suspended', reason: 'test' }),
    ).rejects.toThrow(/Unauthorized/i);
    await expect(
      ctx.adminRepo.updatePricingPlanPrice({ actor: fakeActor, planId: 'plan_1m', newPriceInr: 120 }),
    ).rejects.toThrow(/Unauthorized/i);
    await expect(
      ctx.adminRepo.publishAppRelease({
        actor: fakeActor,
        version: '2.0.0',
        minSupportedVersion: '1.0.0',
        runtimeVersion: '1.0.0',
        releaseChannel: 'apk',
        updateType: 'optional',
        apkUrl: 'https://releases.karobarx.in/app.apk',
        releaseNotes: 'test',
      }),
    ).rejects.toThrow(/Unauthorized/i);
    await expect(
      ctx.adminRepo.createSalesman({ actor: fakeActor, name: 'Test', phone: '9876543210' }),
    ).rejects.toThrow(/Unauthorized/i);
  });

  it('12. Fails closed on duplicate-trial query errors, rejects fallback on non-missing RPC errors, and blocks concurrent trial/payment/reg races', async () => {
    const ctx = setupCloudHarness({ initialRole: 'super_admin', online: true });
    await ctx.adminAuthService.restoreAdminSession();
    const now = new Date().toISOString();
    const actor = { id: 'admin-uuid-1', label: 'Founder', role: 'super_admin' as const };

    ctx.cloudTables.shops.set('shop-r1', {
      id: 'shop-r1',
      shop_code: 'KX-SHP-R1',
      shop_name: 'Race Shop 1',
      owner_name: 'Manoj',
      phone: '9777700001',
      email: 'manoj@shop.in',
      category: 'Retail',
      registered_by_role: 'self',
      registration_date: now,
      account_status: 'active',
      login_status: 'active',
      trial_started_at: null,
      trial_expires_at: null,
      created_at: now,
      updated_at: now,
    });
    ctx.cloudTables.shop_registrations.set('reg-r1', {
      id: 'reg-r1',
      registration_code: 'KX-REG-R1',
      shop_id: 'shop-r1',
      shop_name: 'Race Shop 1',
      owner_name: 'Manoj',
      phone: '9777700001',
      email: 'manoj@shop.in',
      category: 'Retail',
      registered_by_role: 'self',
      duplicate_check_status: 'clear',
      status: 'pending',
      created_at: now,
      updated_at: now,
    });

    // Non-missing-function RPC error (e.g. 42501 / business exception containing "does not exist") MUST NOT fall back
    ctx.rpcOverrides.set('approve_shop_registration_and_start_trial', () => ({
      data: null,
      error: { code: '42501', message: 'Permission does not exist for actor' },
    }));
    await expect(
      ctx.adminRepo.approveRegistration({ actor, registrationId: 'reg-r1' }),
    ).rejects.toThrow(/Permission does not exist/i);
    expect(ctx.cloudTables.shop_registrations.get('reg-r1')?.status).toBe('pending');

    // Exact PGRST202 fallback with failed trialShops SELECT query MUST fail closed (never grant trial)
    ctx.rpcOverrides.set('approve_shop_registration_and_start_trial', () => ({
      data: null,
      error: { code: 'PGRST202', message: 'Function missing' },
    }));
    ctx.setFailTrialShopsQueryError('Statement timeout reading shops');
    await expect(
      ctx.adminRepo.approveRegistration({ actor, registrationId: 'reg-r1' }),
    ).rejects.toThrow(/Statement timeout/i);
    expect(ctx.cloudTables.shops.get('shop-r1')?.trial_started_at).toBeNull();
    ctx.setFailTrialShopsQueryError(null);

    // Concurrent registration approval vs rejection yields single consistent winner
    ctx.rpcOverrides.delete('approve_shop_registration_and_start_trial');
    const [regResA, regResB] = await Promise.allSettled([
      ctx.adminRepo.approveRegistration({ actor, registrationId: 'reg-r1', grantSevenDayTrial: true }),
      ctx.adminRepo.rejectRegistration({ actor, registrationId: 'reg-r1', reason: 'Concurrent reject' }),
    ]);
    expect([regResA.status, regResB.status].sort()).toEqual(['fulfilled', 'rejected']);
    expect(ctx.cloudTables.shop_registrations.get('reg-r1')?.status).toBe('approved');

    // Concurrent payment approval vs rejection yields single consistent winner
    ctx.cloudTables.payment_orders.set('ord-race-2', {
      id: 'ord-race-2',
      order_id: 'KX-2026-000888',
      shop_id: 'shop-r1',
      shop_name: 'Race Shop 1',
      customer_name: 'Manoj',
      phone: '9777700001',
      plan_id: 'plan_1m',
      plan_name: '1 Month',
      plan_duration_days: 30,
      expected_amount: 99,
      submitted_amount: 99,
      merchant_upi_id: 'karobarx.official@upi',
      utr_number: 'UTRRACE000888',
      normalized_utr: 'UTRRACE000888',
      payment_status: 'under_review',
      is_renewal: false,
      created_at: now,
      updated_at: now,
    });
    const [payResA, payResB] = await Promise.allSettled([
      ctx.adminRepo.approveAndActivatePaymentOrder({ actor, paymentOrderId: 'ord-race-2' }),
      ctx.adminRepo.rejectPaymentOrder({ actor, paymentOrderId: 'ord-race-2', reason: 'Concurrent reject' }),
    ]);
    expect([payResA.status, payResB.status].sort()).toEqual(['fulfilled', 'rejected']);
    const cloudPayStatus = ctx.cloudTables.payment_orders.get('ord-race-2')?.payment_status;
    expect(cloudPayStatus).toBe(payResA.status === 'fulfilled' ? 'verified' : 'rejected');
    const localRacePay = await (await getDatabase()).getFirstAsync<{ payment_status: string }>(
      'SELECT payment_status FROM payment_orders WHERE id = ?',
      'ord-race-2',
    );
    expect(localRacePay?.payment_status).toBe(cloudPayStatus);
    const createdLic = Array.from(ctx.cloudTables.licenses.values()).filter(
      (l) => l.payment_order_id === 'ord-race-2',
    );
    expect(createdLic).toHaveLength(cloudPayStatus === 'verified' ? 1 : 0);
  });

  it('13. Fails when audit log insert fails, enforces authoritative cloud suspension, preserves FREE_TRIAL on reactivation, rejects failed getUser, and handles >1000 dashboard rows', async () => {
    const ctx = setupCloudHarness({ initialRole: 'super_admin', online: true });
    await ctx.adminAuthService.restoreAdminSession();
    const now = new Date().toISOString();
    const future = new Date(Date.now() + 5 * 86400000).toISOString();
    const actor = { id: 'admin-uuid-1', label: 'Founder', role: 'super_admin' as const };

    // 8. Audit insert failure MUST fail the operation and not silently succeed
    ctx.cloudTables.shops.set('shop-aud', {
      id: 'shop-aud',
      shop_code: 'KX-SHP-AUD',
      shop_name: 'Audit Shop',
      owner_name: 'Ravi',
      phone: '9444400001',
      category: 'Retail',
      registered_by_role: 'self',
      registration_date: now,
      account_status: 'active',
      login_status: 'active',
      trial_started_at: now,
      trial_expires_at: future,
      created_at: now,
      updated_at: now,
    });
    ctx.cloudTables.licenses.set('lic-trl-aud', {
      id: 'lic-trl-aud',
      license_code: 'LIC-TRL-2026-AUD001',
      shop_id: 'shop-aud',
      plan_id: null,
      plan_name: '7-Day Free Trial',
      duration_days: 7,
      amount_paid: 0,
      start_date: now,
      expiry_date: future,
      status: 'trial',
      payment_order_id: null,
      payment_reference: 'FREE_TRIAL',
      activated_by: 'admin-uuid-1',
      activated_at: now,
      created_at: now,
      updated_at: now,
    });
    ctx.cloudTables.payment_orders.set('ord-aud-1', {
      id: 'ord-aud-1',
      order_id: 'KX-2026-000901',
      shop_id: 'shop-aud',
      shop_name: 'Audit Shop',
      customer_name: 'Ravi',
      phone: '9444400001',
      plan_id: 'plan_1m',
      plan_name: '1 Month',
      plan_duration_days: 30,
      expected_amount: 99,
      submitted_amount: 99,
      merchant_upi_id: 'karobarx.official@upi',
      utr_number: 'UTRAUDIT001',
      normalized_utr: 'UTRAUDIT001',
      payment_status: 'under_review',
      is_renewal: false,
      created_at: now,
      updated_at: now,
    });

    ctx.setFailAuditInsertError('admin_activity_logs insert denied');
    await expect(
      ctx.adminRepo.rejectPaymentOrder({ actor, paymentOrderId: 'ord-aud-1', reason: 'Bad UTR' }),
    ).rejects.toThrow(/admin_activity_logs insert denied/i);
    ctx.setFailAuditInsertError(null);

    // 10. Free-trial suspend & reactivation preserves status='trial' and original expiry (never converted to paid 'active')
    await ctx.adminRepo.setShopAccountStatus({
      actor,
      shopId: 'shop-aud',
      status: 'suspended',
      reason: 'Temp hold',
    });
    expect(ctx.cloudTables.licenses.get('lic-trl-aud')?.status).toBe('suspended');

    await ctx.adminRepo.setShopAccountStatus({
      actor,
      shopId: 'shop-aud',
      status: 'active',
      reason: 'Resolved',
    });
    expect(ctx.cloudTables.licenses.get('lic-trl-aud')?.status).toBe('trial');
    expect(ctx.cloudTables.licenses.get('lic-trl-aud')?.expiry_date).toBe(future);

    // 9. Cloud suspended/locked status overrides stale local 'pending' shop row
    const newerLocalTs = new Date(Date.now() + 60_000).toISOString();
    await (await getDatabase()).runAsync(
      `INSERT INTO shops (id, shop_code, shop_name, owner_name, phone, category, registered_by_role, registration_date, account_status, login_status, created_at, updated_at, sync_status)
       VALUES ('shop-susp', 'KX-SHP-SUSP', 'Local Pending Name', 'Karan', '9333300001', 'Retail', 'self', ?, 'active', 'active', ?, ?, 'pending')`,
      now,
      now,
      newerLocalTs,
    );
    ctx.cloudTables.shops.set('shop-susp', {
      id: 'shop-susp',
      shop_code: 'KX-SHP-SUSP',
      shop_name: 'Cloud Name',
      owner_name: 'Karan',
      phone: '9333300001',
      category: 'Retail',
      registered_by_role: 'self',
      registration_date: now,
      account_status: 'suspended',
      login_status: 'locked',
      trial_started_at: null,
      trial_expires_at: null,
      created_at: now,
      updated_at: now,
    });
    await ctx.adminCloudService.reconcileShopsIntoSqlite([
      ctx.cloudTables.shops.get('shop-susp') as unknown as import('@/types/database').ShopRecord,
    ]);
    const localSusp = await (await getDatabase()).getFirstAsync<{
      account_status: string;
      login_status: string;
      shop_name: string;
    }>('SELECT account_status, login_status, shop_name FROM shops WHERE id = ?', 'shop-susp');
    expect(localSusp?.account_status).toBe('suspended');
    expect(localSusp?.login_status).toBe('locked');
    expect(localSusp?.shop_name).toBe('Local Pending Name');

    // 12. Dashboard paginated fallback handles > 1,000 shops without truncation
    for (let i = 1; i <= 1050; i += 1) {
      ctx.cloudTables.shops.set(`shop-bulk-${i}`, {
        id: `shop-bulk-${i}`,
        shop_code: `KX-BULK-${i}`,
        shop_name: `Bulk Shop ${i}`,
        owner_name: 'Owner',
        phone: `98000${String(i).padStart(5, '0')}`,
        category: 'Retail',
        registered_by_role: 'self',
        registration_date: now,
        account_status: 'active',
        login_status: 'active',
        created_at: now,
        updated_at: now,
      });
    }
    const dash = await ctx.adminRepo.getAdminDashboardData({ preset: 'this_month' });
    expect(dash.metrics.totalShops).toBe(1052);

    // Reject placeholder phone numbers
    await expect(
      ctx.adminRepo.submitShopRegistration({
        shopName: 'Fake Phone Shop',
        ownerName: 'Fake',
        phone: '0000000000',
      }),
    ).rejects.toThrow(/non-placeholder mobile number/i);

    // 11. Failed auth.getUser() verification denies Admin login even when signInWithPassword succeeded
    ctx.setFailGetUserError('JWT revoked or invalidated on server');
    await expect(
      ctx.adminAuthService.signInAdminWithSupabase({
        email: 'founder@karobarx.in',
        password: 'valid-admin-pass',
      }),
    ).rejects.toThrow(/JWT revoked/i);
    expect(ctx.adminStore.useAdminStore.getState().session).toBeNull();
  });
});
