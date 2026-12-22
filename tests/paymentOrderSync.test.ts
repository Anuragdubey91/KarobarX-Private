import fs from 'node:fs';
import path from 'node:path';
import { __setTestDatabase, getDatabase } from '@/database/sqlite';
import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';

describe('Offline-to-Online Payment Order Sync & Pricing Mismatch Handling', () => {
  afterEach(() => {
    teardownTestDb();
    __setTestDatabase(null);
    jest.restoreAllMocks();
  });

  function setupIsolatedDeps(opts: {
    online: boolean;
    serverPlans?: Array<{
      id: string;
      code: string;
      name: string;
      duration_days: number;
      price_inr: number;
      is_active: boolean;
      sort_order: number;
    }>;
    serverVpa?: string;
    cloudOrderRow?: Record<string, unknown> | null;
    failShopSync?: boolean;
    failRegSync?: boolean;
    onOrderUpsert?: (
      payload: Record<string, unknown>,
      op: 'insert' | 'update',
    ) => Promise<{ error: { code?: string; message: string } | null }> | { error: { code?: string; message: string } | null };
  }) {
    const db = createInMemoryTestDb();
    let capturedUpserts: Record<string, unknown>[] = [];
    let capturedUpdates: Record<string, unknown>[] = [];
    const syncOrderLog: string[] = [];
    const cloudShops = new Map<string, Record<string, unknown>>();
    const cloudRegs = new Map<string, Record<string, unknown>>();
    const cloudOrders = new Map<string, Record<string, unknown>>();
    if (opts.cloudOrderRow?.id) {
      cloudOrders.set(String(opts.cloudOrderRow.id), opts.cloudOrderRow);
    }
    let repo!: typeof import('@/database/repositories/adminRepo');

    const defaultPlans = opts.serverPlans ?? [
      { id: 'plan_1m', code: '1m', name: '1 Month', duration_days: 30, price_inr: 99, is_active: true, sort_order: 1 },
      { id: 'plan_3m', code: '3m', name: '3 Months', duration_days: 90, price_inr: 199, is_active: true, sort_order: 2 },
      { id: 'plan_6m', code: '6m', name: '6 Months', duration_days: 180, price_inr: 299, is_active: true, sort_order: 3 },
      { id: 'plan_1y', code: '1y', name: '1 Year', duration_days: 365, price_inr: 499, is_active: true, sort_order: 4 },
    ];

    const mockSupabase = {
      auth: {
        getSession: async () => ({ data: { session: { user: { id: 'owner-1' } } } }),
      },
      from: (table: string) => {
        if (table === 'pricing_plans') {
          return {
            select: () => ({
              eq: () => ({
                order: async () => ({ data: defaultPlans, error: null }),
              }),
            }),
          };
        }
        if (table === 'platform_payment_settings') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      merchant_upi_id: opts.serverVpa ?? 'karobarx.official@upi',
                      is_active: true,
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'shops') {
          return {
            select: () => ({
              eq: (_col: string, id: string) => ({
                maybeSingle: async () => ({
                  data: cloudShops.get(id) ?? null,
                  error: null,
                }),
              }),
            }),
            insert: async (payload: Record<string, unknown>) => {
              syncOrderLog.push(`shops.insert:${String(payload.id)}`);
              if (opts.failShopSync) {
                return { error: { message: 'Temporary shop sync failure' } };
              }
              cloudShops.set(String(payload.id), payload);
              return { error: null };
            },
          };
        }
        if (table === 'shop_registrations') {
          return {
            select: () => ({
              eq: (_col: string, id: string) => ({
                maybeSingle: async () => ({
                  data: cloudRegs.get(id) ?? null,
                  error: null,
                }),
              }),
            }),
            insert: async (payload: Record<string, unknown>) => {
              syncOrderLog.push(`shop_registrations.insert:${String(payload.id)}`);
              if (opts.failRegSync) {
                return { error: { message: 'Temporary registration failure' } };
              }
              cloudRegs.set(String(payload.id), payload);
              return { error: null };
            },
          };
        }
        if (table === 'payment_orders') {
          return {
            select: () => ({
              eq: (_col: string, id: string) => ({
                maybeSingle: async () => ({
                  data: opts.cloudOrderRow ?? cloudOrders.get(id) ?? null,
                  error: null,
                }),
              }),
            }),
            insert: async (payload: Record<string, unknown>) => {
              syncOrderLog.push(`payment_orders.insert:${String(payload.id)}`);
              capturedUpserts.push(payload);
              const res = opts.onOrderUpsert
                ? await opts.onOrderUpsert(payload, 'insert')
                : { error: null };
              if (!res.error) {
                cloudOrders.set(String(payload.id), payload);
              }
              return res;
            },
            update: (payload: Record<string, unknown>) => ({
              eq: (_c1: string, id: string) => ({
                eq: async () => {
                  syncOrderLog.push(`payment_orders.update:${id}`);
                  capturedUpdates.push(payload);
                  const existing = cloudOrders.get(id);
                  if (existing && existing.payment_status === 'under_review') {
                    return { error: { message: 'Forbidden: payment order is locked after submission/verification.' } };
                  }
                  const res = opts.onOrderUpsert
                    ? await opts.onOrderUpsert(payload, 'update')
                    : { error: null };
                  if (!res.error) {
                    cloudOrders.set(id, { ...(existing ?? {}), ...payload });
                  }
                  return res;
                },
              }),
            }),
          };
        }
        return {};
      },
    };

    jest.isolateModules(() => {
      const isolatedSqlite = require('@/database/sqlite');
      isolatedSqlite.__setTestDatabase(db);
      jest.doMock('expo-network', () => ({
        NetworkStateType: { WIFI: 'WIFI', NONE: 'NONE' },
        getNetworkStateAsync: jest.fn(async () => ({
          isConnected: opts.online,
          isInternetReachable: opts.online,
          type: opts.online ? 'WIFI' : 'NONE',
        })),
      }));
      jest.doMock('@/services/supabase', () => ({
        isSupabaseConfigured: true,
        getSupabase: () => mockSupabase,
      }));
      repo = require('@/database/repositories/adminRepo');
    });

    return {
      db,
      repo,
      setOnline: (next: boolean) => {
        opts.online = next;
      },
      setServerPlans: (plans: typeof defaultPlans) => {
        defaultPlans.splice(0, defaultPlans.length, ...plans);
      },
      getCapturedUpserts: () => capturedUpserts,
      getCapturedUpdates: () => capturedUpdates,
      getSyncOrderLog: () => syncOrderLog,
      setFailShopSync: (fail: boolean) => {
        opts.failShopSync = fail;
      },
      setFailRegSync: (fail: boolean) => {
        opts.failRegSync = fail;
      },
      setCloudOrder: (id: string, row: Record<string, unknown>) => {
        cloudOrders.set(id, row);
      },
      clearCapturedUpserts: () => {
        capturedUpserts = [];
        capturedUpdates = [];
      },
    };
  }

  it('refreshes server pricing before creating an online payment order and uses server VPA', async () => {
    const ctx = setupIsolatedDeps({
      online: true,
      serverVpa: 'karobarx.merchant@okicici',
      serverPlans: [
        { id: 'plan_1m', code: '1m', name: '1 Month', duration_days: 30, price_inr: 129, is_active: true, sort_order: 1 },
        { id: 'plan_1y', code: '1y', name: '1 Year', duration_days: 365, price_inr: 599, is_active: true, sort_order: 4 },
      ],
    });

    const { shop } = await ctx.repo.submitShopRegistration({
      shopName: 'Online Shop',
      ownerName: 'Owner',
      phone: '9888877777',
    });

    const order = await ctx.repo.createPaymentOrder({
      shopId: shop.id,
      planId: 'plan_1y',
      merchantUpiId: 'karobarx.official@upi',
    });

    expect(order.expected_amount).toBe(599);
    expect(order.submitted_amount).toBe(599);
    expect(order.merchant_upi_id).toBe('karobarx.merchant@okicici');
    expect(order.sync_validation_status).toBe('validated');
  });

  it('marks offline orders awaiting validation, detects changed server prices without rewriting submitted_amount, and requires confirmation before sync', async () => {
    const ctx = setupIsolatedDeps({
      online: false,
      serverVpa: 'karobarx.official@upi',
    });

    const { shop } = await ctx.repo.submitShopRegistration({
      shopName: 'Offline Kirana',
      ownerName: 'Ramesh',
      phone: '9777766666',
    });

    // 1. Offline order created from cached ₹499 plan
    const offlineOrder = await ctx.repo.createPaymentOrder({
      shopId: shop.id,
      planId: 'plan_1y',
      merchantUpiId: 'karobarx.official@upi',
    });
    expect(offlineOrder.expected_amount).toBe(499);
    expect(offlineOrder.submitted_amount).toBe(499);
    expect(offlineOrder.sync_validation_status).toBe('awaiting_server_validation');
    const originalOrderCode = offlineOrder.order_id;

    // 2. Connectivity returns, and server pricing for plan_1y was raised from ₹499 -> ₹599
    ctx.setOnline(true);
    ctx.setServerPlans([
      { id: 'plan_1m', code: '1m', name: '1 Month', duration_days: 30, price_inr: 99, is_active: true, sort_order: 1 },
      { id: 'plan_1y', code: '1y', name: '1 Year', duration_days: 365, price_inr: 599, is_active: true, sort_order: 4 },
    ]);

    const syncAttempt1 = await ctx.repo.syncPendingPaymentOrders();
    expect(syncAttempt1.status).toBe('mismatch_confirmation_required');
    expect(syncAttempt1.mismatched).toBe(1);
    expect(syncAttempt1.synced).toBe(0);
    expect(ctx.getCapturedUpserts()).toHaveLength(0);

    // Must NOT silently rewrite submitted_amount or expected_amount
    const dbRow = await (await getDatabase()).getFirstAsync<{
      expected_amount: number;
      submitted_amount: number;
      server_expected_amount: number;
      sync_validation_status: string;
      price_change_note: string;
    }>('SELECT * FROM payment_orders WHERE id = ?', offlineOrder.id);

    expect(dbRow?.expected_amount).toBe(499);
    expect(dbRow?.submitted_amount).toBe(499);
    expect(dbRow?.server_expected_amount).toBe(599);
    expect(dbRow?.sync_validation_status).toBe('price_mismatch_confirmation_required');
    expect(dbRow?.price_change_note).toContain('₹499.00');
    expect(dbRow?.price_change_note).toContain('₹599.00');

    // 3. Submitting UTR before confirming updated price is blocked
    await expect(
      ctx.repo.submitPaymentOrderProof({
        paymentOrderId: offlineOrder.id,
        utrNumber: 'UTR9988112233',
        submittedAmount: 499,
        paymentDate: '2026-12-20',
        paymentTime: '19:30',
      }),
    ).rejects.toThrow('₹599.00');

    // 4. Customer confirming wrong amount is rejected; confirming exact ₹599 unlocks order
    await expect(
      ctx.repo.confirmPaymentOrderPriceChange({
        paymentOrderId: offlineOrder.id,
        confirmedAmount: 499,
      }),
    ).rejects.toThrow('₹599.00');

    const confirmed = await ctx.repo.confirmPaymentOrderPriceChange({
      paymentOrderId: offlineOrder.id,
      confirmedAmount: 599,
    });
    expect(confirmed.expected_amount).toBe(599);
    // submitted_amount is still never silently rewritten during confirmation
    expect(confirmed.submitted_amount).toBe(499);
    expect(confirmed.sync_validation_status).toBe('validated');

    // 5. Customer submits UTR with explicit confirmed ₹599 amount and syncs cleanly
    const submitted = await ctx.repo.submitPaymentOrderProof({
      paymentOrderId: offlineOrder.id,
      utrNumber: 'UTR9988112233',
      submittedAmount: 599,
      paymentDate: '2026-12-20',
      paymentTime: '19:32',
    });
    expect(submitted.order_id).toBe(originalOrderCode);
    expect(submitted.submitted_amount).toBe(599);
    expect(submitted.payment_status).toBe('under_review');

    const syncAttempt2 = await ctx.repo.syncPendingPaymentOrders();
    expect(syncAttempt2.status).toBe('synced');
    expect(syncAttempt2.synced).toBe(1);
    expect(ctx.getCapturedUpserts()).toHaveLength(1);
    expect(ctx.getCapturedUpserts()[0]).toMatchObject({
      id: offlineOrder.id,
      order_id: originalOrderCode,
      expected_amount: 599,
      submitted_amount: 599,
      utr_number: 'UTR9988112233',
      payment_status: 'under_review',
    });
  });

  it('syncs unchanged-price offline order cleanly and handles duplicate UTR rejection safely', async () => {
    const ctx = setupIsolatedDeps({
      online: false,
      onOrderUpsert: () => ({
        error: { code: '23505', message: 'duplicate key value violates unique constraint' },
      }),
    });

    const { shop } = await ctx.repo.submitShopRegistration({
      shopName: 'Duplicate Guard Shop',
      ownerName: 'Sita',
      phone: '9555544444',
    });

    const ord = await ctx.repo.createPaymentOrder({
      shopId: shop.id,
      planId: 'plan_1m',
      merchantUpiId: 'karobarx.official@upi',
    });
    await ctx.repo.submitPaymentOrderProof({
      paymentOrderId: ord.id,
      utrNumber: 'UTRDUP000011',
      submittedAmount: 99,
      paymentDate: '2026-12-20',
      paymentTime: '19:35',
    });

    ctx.setOnline(true);
    const res = await ctx.repo.syncPendingPaymentOrders();
    expect(res.status).toBe('partial');
    expect(res.skipped).toBe(1);

    const row = await (await getDatabase()).getFirstAsync<{
      sync_status: string;
      price_change_note: string;
      payment_status: string;
    }>('SELECT sync_status, price_change_note, payment_status FROM payment_orders WHERE id = ?', ord.id);
    expect(row?.sync_status).toBe('failed');
    expect(row?.payment_status).toBe('under_review');
    expect(row?.price_change_note).toContain('Duplicate UTR');
  });

  it('clears stale UTR/proof upon price confirmation, prevents concurrent/repeated sync overwrites, and gates QR on subscription screen', async () => {
    // 1. Verify subscription UI never computes or renders UPI QR while awaiting server validation or mismatch confirmation
    const subscriptionSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/app/subscription.tsx'),
      'utf8',
    );
    expect(subscriptionSrc).toContain("activeOrder.sync_validation_status === 'awaiting_server_validation'");
    expect(subscriptionSrc).toContain("activeOrder.sync_validation_status === 'price_mismatch_confirmation_required'");

    // 2. Stale UTR attached before server price change MUST be cleared when customer confirms new price
    const ctx = setupIsolatedDeps({ online: false });
    const { shop } = await ctx.repo.submitShopRegistration({
      shopName: 'Proof Clear Shop',
      ownerName: 'Vikram',
      phone: '9444433333',
    });

    const staleOrd = await ctx.repo.createPaymentOrder({
      shopId: shop.id,
      planId: 'plan_1y',
      merchantUpiId: 'karobarx.official@upi',
    });
    await ctx.repo.submitPaymentOrderProof({
      paymentOrderId: staleOrd.id,
      utrNumber: 'UTROLD4990001',
      submittedAmount: 499,
      paymentDate: '2026-12-20',
      paymentTime: '19:40',
    });

    ctx.setOnline(true);
    ctx.setServerPlans([
      { id: 'plan_1m', code: '1m', name: '1 Month', duration_days: 30, price_inr: 99, is_active: true, sort_order: 1 },
      { id: 'plan_1y', code: '1y', name: '1 Year', duration_days: 365, price_inr: 599, is_active: true, sort_order: 4 },
    ]);

    const mismatchRes = await ctx.repo.syncPendingPaymentOrders();
    expect(mismatchRes.status).toBe('mismatch_confirmation_required');

    const cleared = await ctx.repo.confirmPaymentOrderPriceChange({
      paymentOrderId: staleOrd.id,
      confirmedAmount: 599,
    });
    expect(cleared.expected_amount).toBe(599);
    expect(cleared.submitted_amount).toBe(499); // never silently rewritten
    expect(cleared.utr_number).toBeNull();
    expect(cleared.normalized_utr).toBeNull();
    expect(cleared.payment_status).toBe('pending');

    // Submit fresh proof for ₹599, then verify concurrent syncs coalesce and are idempotent
    await ctx.repo.submitPaymentOrderProof({
      paymentOrderId: staleOrd.id,
      utrNumber: 'UTRNEW5990002',
      submittedAmount: 599,
      paymentDate: '2026-12-20',
      paymentTime: '19:45',
    });

    const [r1, r2] = await Promise.all([
      ctx.repo.syncPendingPaymentOrders(),
      ctx.repo.syncPendingPaymentOrders(),
    ]);
    expect(r1).toEqual(r2);
    expect(r1.synced).toBe(1);
    expect(ctx.getCapturedUpserts()).toHaveLength(1);
    expect(ctx.getCapturedUpserts()[0]).not.toHaveProperty('normalized_utr');
    expect(ctx.getCapturedUpserts()[0]).not.toHaveProperty('verified_by');

    // Repeated sync after already synced does zero extra upserts
    ctx.clearCapturedUpserts();
    const r3 = await ctx.repo.syncPendingPaymentOrders();
    expect(r3.synced).toBe(0);
    expect(ctx.getCapturedUpserts()).toHaveLength(0);
  });

  it('preserves local order when network fails during upsert and protects in-flight user edits via optimistic lock', async () => {
    let resolveUpsert!: (val: { error: { message: string } | null }) => void;
    let firstCall = true;
    const ctx = setupIsolatedDeps({
      online: true,
      onOrderUpsert: () => {
        if (firstCall) {
          firstCall = false;
          throw new Error('Connection reset');
        }
        return new Promise((resolve) => {
          resolveUpsert = resolve;
        });
      },
    });

    const { shop } = await ctx.repo.submitShopRegistration({
      shopName: 'Race Safe Shop',
      ownerName: 'Neha',
      phone: '9333322222',
    });
    const ord = await ctx.repo.createPaymentOrder({
      shopId: shop.id,
      planId: 'plan_1m',
      merchantUpiId: 'karobarx.official@upi',
    });

    // 1. Network interruption during sync keeps local order intact with sync_status='failed'
    const failedRes = await ctx.repo.syncPendingPaymentOrders();
    expect(failedRes.status).toBe('partial');
    const afterFail = await (await getDatabase()).getFirstAsync<{
      order_id: string;
      sync_status: string;
      expected_amount: number;
    }>('SELECT order_id, sync_status, expected_amount FROM payment_orders WHERE id = ?', ord.id);
    expect(afterFail?.order_id).toBe(ord.order_id);
    expect(afterFail?.sync_status).toBe('failed');
    expect(afterFail?.expected_amount).toBe(99);

    // 2. While a second sync is in flight, customer submits a UTR; optimistic lock must NOT overwrite sync_status to 'synced'
    const inflightSync = ctx.repo.syncPendingPaymentOrders();
    await new Promise((r) => setTimeout(r, 30));
    await ctx.repo.submitPaymentOrderProof({
      paymentOrderId: ord.id,
      utrNumber: 'UTRRACE123456',
      submittedAmount: 99,
      paymentDate: '2026-12-20',
      paymentTime: '19:50',
    });
    resolveUpsert({ error: null });
    await inflightSync;

    const afterRace = await (await getDatabase()).getFirstAsync<{
      sync_status: string;
      utr_number: string;
      payment_status: string;
    }>('SELECT sync_status, utr_number, payment_status FROM payment_orders WHERE id = ?', ord.id);
    expect(afterRace?.utr_number).toBe('UTRRACE123456');
    expect(afterRace?.payment_status).toBe('under_review');
    expect(afterRace?.sync_status).toBe('pending');
  });

  it('reconciles under_review retries idempotently without RLS-blocked updates and blocks edits after synced under_review', async () => {
    const ctx = setupIsolatedDeps({ online: true });
    const { shop } = await ctx.repo.submitShopRegistration({
      ownerUserId: 'owner-1',
      shopName: 'Retry Reconcile Shop',
      ownerName: 'Amit',
      phone: '9222211111',
    });

    const ord = await ctx.repo.createPaymentOrder({
      shopId: shop.id,
      planId: 'plan_3m',
      merchantUpiId: 'karobarx.official@upi',
    });
    await ctx.repo.submitPaymentOrderProof({
      paymentOrderId: ord.id,
      utrNumber: 'UTR3M19900001',
      submittedAmount: 199,
      paymentDate: '2026-12-20',
      paymentTime: '20:30',
    });

    // Simulate cloud already holding payment_status='under_review' (e.g., Sync #1 succeeded on cloud, local still pending)
    ctx.setCloudOrder(ord.id, {
      id: ord.id,
      order_id: ord.order_id,
      payment_status: 'under_review',
      utr_number: 'UTR3M19900001',
      submitted_amount: 199,
      expected_amount: 199,
      updated_at: ord.updated_at,
    });

    ctx.clearCapturedUpserts();
    const retryRes = await ctx.repo.syncPendingPaymentOrders();
    expect(retryRes.status).toBe('synced');
    expect(retryRes.synced).toBe(1);
    expect(ctx.getCapturedUpserts()).toHaveLength(0);
    expect(ctx.getCapturedUpdates()).toHaveLength(0);

    // Local edit after synced under_review is safely rejected without losing existing proof
    await expect(
      ctx.repo.submitPaymentOrderProof({
        paymentOrderId: ord.id,
        utrNumber: 'UTREDIT999999',
        submittedAmount: 199,
        paymentDate: '2026-12-20',
        paymentTime: '20:35',
      }),
    ).rejects.toThrow('under Super Admin review');

    const dbRow = await (await getDatabase()).getFirstAsync<{
      utr_number: string;
      payment_status: string;
      sync_status: string;
    }>('SELECT utr_number, payment_status, sync_status FROM payment_orders WHERE id = ?', ord.id);
    expect(dbRow).toEqual({
      utr_number: 'UTR3M19900001',
      payment_status: 'under_review',
      sync_status: 'synced',
    });
  });

  it('preserves both cloud under_review and conflicting newer local edits without RLS update failure', async () => {
    const ctx = setupIsolatedDeps({ online: true });
    const { shop } = await ctx.repo.submitShopRegistration({
      ownerUserId: 'owner-1',
      shopName: 'Conflict Preserve Shop',
      ownerName: 'Pooja',
      phone: '9111122222',
    });

    const ord = await ctx.repo.createPaymentOrder({
      shopId: shop.id,
      planId: 'plan_1m',
      merchantUpiId: 'karobarx.official@upi',
    });
    await ctx.repo.submitPaymentOrderProof({
      paymentOrderId: ord.id,
      utrNumber: 'UTRLOCALNEW02',
      submittedAmount: 99,
      paymentDate: '2026-12-20',
      paymentTime: '20:40',
    });

    // Cloud already holds UTRCLOUDOLD01 locked under_review from an earlier in-flight sync
    ctx.setCloudOrder(ord.id, {
      id: ord.id,
      order_id: ord.order_id,
      payment_status: 'under_review',
      utr_number: 'UTRCLOUDOLD01',
      submitted_amount: 99,
      expected_amount: 99,
      updated_at: new Date(Date.now() - 1000).toISOString(),
    });

    const res = await ctx.repo.syncPendingPaymentOrders();
    expect(res.status).toBe('partial');
    expect(res.skipped).toBe(1);
    expect(ctx.getCapturedUpdates()).toHaveLength(0);

    // Local customer edit was preserved safely (not wiped), and flagged clearly
    const localRow = await (await getDatabase()).getFirstAsync<{
      utr_number: string;
      sync_status: string;
      price_change_note: string;
    }>('SELECT utr_number, sync_status, price_change_note FROM payment_orders WHERE id = ?', ord.id);
    expect(localRow?.utr_number).toBe('UTRLOCALNEW02');
    expect(localRow?.sync_status).toBe('failed');
    expect(localRow?.price_change_note).toContain('UTRCLOUDOLD01');
  });

  it('syncs offline shops and registrations before payment_orders, preserves orders on shop failure, and succeeds on retry', async () => {
    const ctx = setupIsolatedDeps({
      online: false,
      failShopSync: true,
    });

    const { shop, registration } = await ctx.repo.submitShopRegistration({
      ownerUserId: 'owner-1',
      shopName: 'Offline Delayed Shop',
      ownerName: 'Suresh',
      phone: '9000011111',
    });

    const ord = await ctx.repo.createPaymentOrder({
      shopId: shop.id,
      planId: 'plan_6m',
      merchantUpiId: 'karobarx.official@upi',
    });

    // Confirm and submit offline? First come online with shop sync still failing
    ctx.setOnline(true);
    const attempt1 = await ctx.repo.syncPendingPaymentOrders();
    expect(attempt1.status).toBe('partial');
    expect(attempt1.skipped).toBe(1);
    expect(attempt1.synced).toBe(0);
    // Payment order must NOT be pushed to cloud while shop registration failed
    expect(ctx.getCapturedUpserts()).toHaveLength(0);

    const preservedOrder = await (await getDatabase()).getFirstAsync<{
      order_id: string;
      sync_status: string;
      price_change_note: string;
    }>('SELECT order_id, sync_status, price_change_note FROM payment_orders WHERE id = ?', ord.id);
    expect(preservedOrder?.order_id).toBe(ord.order_id);
    expect(preservedOrder?.sync_status).toBe('pending');
    expect(preservedOrder?.price_change_note).toContain('shop registration');

    // Now test registration sync failing even after shop insert succeeds
    ctx.setFailShopSync(false);
    ctx.setFailRegSync(true);
    const attempt2 = await ctx.repo.syncPendingPaymentOrders();
    expect(attempt2.skipped).toBe(1);
    expect(ctx.getCapturedUpserts()).toHaveLength(0);

    // Retry once registration succeeds: shops -> shop_registrations -> payment_orders in exact order
    ctx.setFailRegSync(false);
    const attempt3 = await ctx.repo.syncPendingPaymentOrders();
    expect(attempt3.status).toBe('synced');
    expect(attempt3.synced).toBe(1);

    const log = ctx.getSyncOrderLog();
    const shopIdx = log.indexOf(`shops.insert:${shop.id}`);
    const regIdx = log.indexOf(`shop_registrations.insert:${registration.id}`);
    const ordIdx = log.indexOf(`payment_orders.insert:${ord.id}`);
    expect(shopIdx).toBeGreaterThan(-1);
    expect(regIdx).toBeGreaterThan(shopIdx);
    expect(ordIdx).toBeGreaterThan(regIdx);
  });

  it('re-submits info_requested payment proof without altering info_request_note in updatePayload (0013 trigger safe)', async () => {
    const ctx = setupIsolatedDeps({ online: true });
    const { shop } = await ctx.repo.submitShopRegistration({
      ownerUserId: 'owner-1',
      shopName: 'Info Resubmit Kirana',
      ownerName: 'Mahesh',
      phone: '9887766554',
    });

    const ord = await ctx.repo.createPaymentOrder({
      shopId: shop.id,
      planId: 'plan_1m',
      merchantUpiId: '9149155095@ibl',
    });
    expect((await ctx.repo.syncPendingPaymentOrders()).status).toBe('synced');

    // Simulate Super Admin marking the cloud order as info_requested with a note
    await (await getDatabase()).runAsync(
      `UPDATE payment_orders
       SET payment_status = 'info_requested',
           info_request_note = 'Please enter 12-digit UTR from GPay history',
           sync_status = 'synced'
       WHERE id = ?`,
      ord.id,
    );
    ctx.setCloudOrder(ord.id, {
      id: ord.id,
      order_id: ord.order_id,
      shop_id: shop.id,
      payment_status: 'info_requested',
      info_request_note: 'Please enter 12-digit UTR from GPay history',
      submitted_amount: 99,
      expected_amount: 99,
    });

    const resubmitted = await ctx.repo.submitPaymentOrderProof({
      paymentOrderId: ord.id,
      utrNumber: '635412890999',
      submittedAmount: 99,
      paymentDate: '2026-12-21',
      paymentTime: '19:30',
      payerDetails: 'Mahesh',
    });
    expect(resubmitted.payment_status).toBe('under_review');
    // Must preserve info_request_note locally so guard_payment_order_mutation never sees a distinct change
    expect(resubmitted.info_request_note).toBe('Please enter 12-digit UTR from GPay history');

    ctx.clearCapturedUpserts();
    const syncRes = await ctx.repo.syncPendingPaymentOrders();
    expect(syncRes.status).toBe('synced');
    expect(syncRes.synced).toBe(1);

    const updates = ctx.getCapturedUpdates();
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      utr_number: '635412890999',
      submitted_amount: 99,
      payment_status: 'under_review',
    });
    expect(updates[0]).not.toHaveProperty('info_request_note');
  });

  it('surfaces shop sync errors accurately and blocks fake cloud-success UI feedback when sync fails', async () => {
    const ctx = setupIsolatedDeps({
      online: true,
      failShopSync: true,
    });
    const { shop } = await ctx.repo.submitShopRegistration({
      ownerUserId: 'owner-1',
      shopName: 'Broken Shop',
      ownerName: 'Raju',
      phone: '9776655443',
    });
    const ord = await ctx.repo.createPaymentOrder({
      shopId: shop.id,
      planId: 'plan_1m',
      merchantUpiId: '9149155095@ibl',
    });
    await ctx.repo.submitPaymentOrderProof({
      paymentOrderId: ord.id,
      utrNumber: 'UTRFAIL123456',
      submittedAmount: 99,
      paymentDate: '2026-12-21',
      paymentTime: '19:35',
    });

    const syncRes = await ctx.repo.syncPendingPaymentOrders();
    expect(syncRes.status).toBe('partial');
    expect(syncRes.synced).toBe(0);
    expect(syncRes.error).toContain('Temporary shop sync failure');

    const localAfter = await ctx.repo.getPaymentOrderById(ord.id);
    expect(localAfter?.sync_status).not.toBe('synced');

    // UI guards: subscription.tsx checks sync_status === 'synced' before showing cloud success,
    // and admin/payments.tsx refreshes on focus via useFocusEffect
    const subSrc = fs.readFileSync(path.resolve(__dirname, '../src/app/subscription.tsx'), 'utf8');
    expect(subSrc).toContain("latestOrder?.sync_status === 'synced'");
    expect(subSrc).toContain('handleRetryCloudSync');

    const adminPaymentsSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/app/admin/payments.tsx'),
      'utf8',
    );
    expect(adminPaymentsSrc).toContain('useFocusEffect');
  });

  it('verifies Migration 0015 restores authenticated grants on businesses & business tables while preserving staff_members.pin_hash and no client DELETE', () => {
    const m15Sql = fs.readFileSync(
      path.resolve(__dirname, '../supabase/migrations/0015_grant_core_business_tables_to_authenticated.sql'),
      'utf8',
    );

    expect(m15Sql).toContain('revoke all on public.businesses from public, anon;');
    expect(m15Sql).toContain('grant select, insert, update on public.businesses to authenticated;');
    expect(m15Sql).not.toContain('grant select, insert, update, delete on public.businesses');
    expect(m15Sql).toContain('grant select, insert, update on public.profiles to authenticated;');
    expect(m15Sql).toContain('revoke select on public.staff_members from public, anon, authenticated;');
    expect(m15Sql).toMatch(/grant select \(\s*id, business_id, name, phone, email, role, permissions_json, is_active, created_at, updated_at, deleted_at\s*\) on public\.staff_members to authenticated;/);
    expect(m15Sql).toContain('grant insert, update, delete on public.staff_members to authenticated;');
    expect(m15Sql).toContain("'business_settings'");
    expect(m15Sql).toContain("'sales'");
  });

  it('syncs new business + shop registration + payment order, self-heals missing profile on 23503, and isolates cross-owner local businesses', async () => {
    const db = createInMemoryTestDb();
    const ops: string[] = [];
    const cloudProfiles = new Set<string>();
    const cloudBusinesses = new Map<string, Record<string, unknown>>();
    const cloudShops = new Map<string, Record<string, unknown>>();
    const cloudRegs = new Map<string, Record<string, unknown>>();
    const cloudOrders = new Map<string, Record<string, unknown>>();
    let currentUserId = 'owner-new-1';

    let repo!: typeof import('@/database/repositories/adminRepo');
    let bizRepo!: typeof import('@/database/repositories/businessRepo');

    const mockSupabase = {
      auth: {
        getSession: async () => ({
          data: {
            session: {
              user: {
                id: currentUserId,
                email: 'shop@example.com',
                phone: '9876501234',
                user_metadata: { full_name: 'Shop Owner' },
              },
            },
          },
        }),
      },
      from: (table: string) => {
        if (table === 'profiles') {
          return {
            upsert: async (payload: Record<string, unknown>) => {
              ops.push(`profiles.upsert:${String(payload.id)}`);
              cloudProfiles.add(String(payload.id));
              return { error: null };
            },
          };
        }
        if (table === 'businesses') {
          return {
            select: () => ({
              eq: (_col: string, id: string) => ({
                maybeSingle: async () => {
                  ops.push(`businesses.select:${id}`);
                  return { data: cloudBusinesses.get(id) ?? null, error: null };
                },
              }),
            }),
            upsert: async (payload: Record<string, unknown>) => {
              ops.push(`businesses.upsert:${String(payload.id)}`);
              if (!cloudProfiles.has(String(payload.owner_id))) {
                return {
                  error: {
                    code: '23503',
                    message: 'insert or update on table "businesses" violates foreign key constraint "businesses_owner_id_fkey"',
                  },
                };
              }
              cloudBusinesses.set(String(payload.id), payload);
              return { error: null };
            },
          };
        }
        if (table === 'pricing_plans') {
          return {
            select: () => ({
              eq: () => ({
                order: async () => ({
                  data: [
                    { id: 'plan_1m', code: '1m', name: '1 Month', duration_days: 30, price_inr: 99, is_active: true, sort_order: 1 },
                  ],
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === 'platform_payment_settings') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: { merchant_upi_id: '9149155095@ibl', is_active: true },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'shops') {
          return {
            select: () => ({
              eq: (_col: string, id: string) => ({
                maybeSingle: async () => ({ data: cloudShops.get(id) ?? null, error: null }),
              }),
            }),
            insert: async (payload: Record<string, unknown>) => {
              ops.push(`shops.insert:${String(payload.id)}`);
              cloudShops.set(String(payload.id), payload);
              return { error: null };
            },
          };
        }
        if (table === 'shop_registrations') {
          return {
            select: () => ({
              eq: (_col: string, id: string) => ({
                maybeSingle: async () => ({ data: cloudRegs.get(id) ?? null, error: null }),
              }),
            }),
            insert: async (payload: Record<string, unknown>) => {
              ops.push(`shop_registrations.insert:${String(payload.id)}`);
              cloudRegs.set(String(payload.id), payload);
              return { error: null };
            },
          };
        }
        if (table === 'payment_orders') {
          return {
            select: () => ({
              eq: (_col: string, id: string) => ({
                maybeSingle: async () => ({ data: cloudOrders.get(id) ?? null, error: null }),
              }),
            }),
            insert: async (payload: Record<string, unknown>) => {
              ops.push(`payment_orders.insert:${String(payload.id)}`);
              cloudOrders.set(String(payload.id), payload);
              return { error: null };
            },
          };
        }
        return {};
      },
    };

    jest.isolateModules(() => {
      const isolatedSqlite = require('@/database/sqlite');
      isolatedSqlite.__setTestDatabase(db);
      jest.doMock('expo-network', () => ({
        NetworkStateType: { WIFI: 'WIFI', NONE: 'NONE' },
        getNetworkStateAsync: jest.fn(async () => ({
          isConnected: true,
          isInternetReachable: true,
          type: 'WIFI',
        })),
      }));
      jest.doMock('@/services/supabase', () => ({
        isSupabaseConfigured: true,
        getSupabase: () => mockSupabase,
      }));
      repo = require('@/database/repositories/adminRepo');
      bizRepo = require('@/database/repositories/businessRepo');
    });

    // 1. New business + shop + payment order where profile had not been created yet (23503 self-heal)
    const { business } = await bizRepo.saveBusinessAndSettings({
      owner_id: currentUserId,
      name: 'Shanti Kirana',
      owner_name: 'Shop Owner',
      category: 'Grocery / Kirana',
      phone: '9876501234',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'SK',
      gst_enabled: true,
      default_gst_rate: 5,
      allow_negative_stock: false,
    });
    const { shop } = await repo.submitShopRegistration({
      businessId: business.id,
      ownerUserId: currentUserId,
      shopName: business.name,
      ownerName: business.owner_name,
      phone: business.phone,
    });
    const ord = await repo.createPaymentOrder({
      shopId: shop.id,
      planId: 'plan_1m',
      merchantUpiId: '9149155095@ibl',
    });
    await repo.submitPaymentOrderProof({
      paymentOrderId: ord.id,
      utrNumber: 'UTR635412890123',
      submittedAmount: 99,
      paymentDate: '2026-12-22',
      paymentTime: '22:00',
    });

    const res1 = await repo.syncPendingPaymentOrders();
    expect(res1.status).toBe('synced');
    expect(res1.synced).toBe(1);
    expect(ops).toContain(`profiles.upsert:${currentUserId}`);
    expect(cloudBusinesses.has(business.id)).toBe(true);
    expect(cloudShops.has(shop.id)).toBe(true);
    expect(cloudOrders.has(ord.id)).toBe(true);

    // 2. Existing shop login on a different account must NOT sync another owner's local business
    currentUserId = 'other-recreated-owner';
    const otherRes = await bizRepo.saveBusinessAndSettings({
      owner_id: 'deleted-owner-old',
      name: 'Old Account Shop',
      owner_name: 'Old Owner',
      category: 'Retail',
      phone: '9811122233',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'OL',
      gst_enabled: true,
      default_gst_rate: 18,
      allow_negative_stock: false,
    });
    const { shop: oldShop } = await repo.submitShopRegistration({
      businessId: otherRes.business.id,
      ownerUserId: 'deleted-owner-old',
      shopName: otherRes.business.name,
      ownerName: otherRes.business.owner_name,
      phone: otherRes.business.phone,
    });
    const blockedOrd = await repo.createPaymentOrder({
      shopId: oldShop.id,
      planId: 'plan_1m',
      merchantUpiId: '9149155095@ibl',
    });
    const res2 = await repo.syncPendingPaymentOrders();
    expect(res2.status).toBe('partial');
    expect(res2.error).toContain('belongs to a different account');
    expect(cloudOrders.has(blockedOrd.id)).toBe(false);
  });
});
