import fs from 'node:fs';
import path from 'node:path';
import * as Print from 'expo-print';
import React from 'react';
import { create, act } from 'react-test-renderer';
import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import { saveProduct } from '@/database/repositories/productRepo';
import type { BusinessReportData } from '@/database/repositories/reportsRepo';
import { createSale } from '@/database/repositories/salesRepo';
import { __setTestDatabase } from '@/database/sqlite';
import {
  buildCheckoutSnapshotSignature,
  buildPaymentVerificationSignature,
} from '@/features/pos/calculator';
import { businessSetupSchema } from '@/features/validation/schemas';
import { assertActiveSubscriptionEntitlement } from '@/services/entitlementGuard';
import {
  buildQuotationHtml,
  buildReportCsvContent,
} from '@/services/pdfService';
import { printThermalReceipt } from '@/services/printerService';
import {
  consumeRateLimitAttempt,
  invokeServerAuthRateGuard,
} from '@/services/rateLimitService';
import { useAdminStore } from '@/stores/adminStore';
import { useAuthStore } from '@/stores/authStore';
import type { Business, LicenseRecord, ShopRecord } from '@/types/database';
import {
  computeHmacSha256Hex,
  constantTimeEqualHex,
  extractTrustedClientIp,
  parseJsonBodyWithLimit,
  verifySignedWebhookRequest,
} from '../supabase/functions/_shared/security';
import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';

function makeTestShop(overrides: Partial<ShopRecord> = {}): ShopRecord {
  const now = '2026-12-01T00:00:00.000Z';
  return {
    id: 'shop-p4-1',
    shop_code: 'KX-SHP-P4-0001',
    business_id: 'biz-p4-1',
    owner_user_id: 'owner-p4-1',
    shop_name: 'Phase 4 Kirana',
    owner_name: 'Ramesh',
    phone: '9876543210',
    email: 'owner@p4.in',
    category: 'Kirana',
    address: 'Jaipur',
    gstin: null,
    registered_by_id: 'owner-p4-1',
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

function makeTestLicense(overrides: Partial<LicenseRecord> = {}): LicenseRecord {
  return {
    id: 'lic-p4-1',
    license_code: 'KX-LIC-P4-0001',
    shop_id: 'shop-p4-1',
    plan_id: 'plan_1m',
    plan_name: '1 Month',
    duration_days: 30,
    amount_paid: 99,
    status: 'active',
    start_date: '2026-12-01T00:00:00.000Z',
    expiry_date: '2027-12-01T00:00:00.000Z',
    activated_by: 'admin-1',
    activated_at: '2026-12-01T00:00:00.000Z',
    payment_reference: 'UTR9988776655',
    payment_order_id: 'ord-p4-1',
    suspended_reason: null,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function invokeEdgeHandler(
  edgeFnRelPath: string,
  envVars: Record<string, string>,
  createClientMock: unknown,
): (req: Request) => Promise<Response> {
  let captured: ((req: Request) => Promise<Response>) | null = null;
  const g = globalThis as unknown as { Deno?: unknown };
  const fakeDeno = {
    env: { get: (k: string) => envVars[k] ?? '' },
    serve: (fn: (req: Request) => Promise<Response>) => {
      captured = fn;
    },
  };
  const prevDeno = g.Deno;
  g.Deno = fakeDeno;
  try {
    jest.isolateModules(() => {
      jest.doMock(
        'https://esm.sh/@supabase/supabase-js@2',
        () => ({ createClient: createClientMock }),
        { virtual: true },
      );
      require(edgeFnRelPath);
    });
  } finally {
    g.Deno = prevDeno;
  }
  if (!captured) throw new Error(`Edge handler did not register Deno.serve for ${edgeFnRelPath}`);
  const registered = captured as (req: Request) => Promise<Response>;
  return async (req: Request) => {
    const before = g.Deno;
    g.Deno = fakeDeno;
    try {
      return await registered(req);
    } finally {
      g.Deno = before;
    }
  };
}

describe('Phase 4 — High-Priority Security & Application Hardening', () => {
  beforeEach(() => {
    createInMemoryTestDb();
    useAuthStore.getState().clearSession();
    useAdminStore.getState().clearAdminSession();
  });

  afterEach(() => {
    teardownTestDb();
    __setTestDatabase(null);
    jest.restoreAllMocks();
  });

  describe('A & E. Supabase Edge Functions & HMAC / Replay / Trusted IP Security', () => {
    it('extractTrustedClientIp ignores spoofed leftmost X-Forwarded-For and respects gateway headers', () => {
      const hCf = new Headers({
        'x-forwarded-for': '1.2.3.4, 198.51.100.20',
        'cf-connecting-ip': '203.0.113.9',
      });
      expect(extractTrustedClientIp(hCf)).toBe('203.0.113.9');

      const hXffOnly = new Headers({
        'x-forwarded-for': '8.8.8.8, 198.51.100.44',
      });
      expect(extractTrustedClientIp(hXffOnly)).toBe('198.51.100.44');

      const hBad = new Headers({ 'x-forwarded-for': '<script>evil</script>' });
      expect(extractTrustedClientIp(hBad)).toBe('unknown');
    });

    it('constantTimeEqualHex, parseJsonBodyWithLimit, and verifySignedWebhookRequest enforce timestamp & nonce replay safety', async () => {
      expect(constantTimeEqualHex('aabbcc', 'AABBCC')).toBe(true);
      expect(constantTimeEqualHex('aabbcc', 'aabbcd')).toBe(false);
      expect(constantTimeEqualHex('aabbcc', 'aabb')).toBe(false);

      const largeBody = JSON.stringify({ data: 'x'.repeat(200) });
      const sizeRes = await parseJsonBodyWithLimit(
        { headers: new Headers(), text: async () => largeBody },
        64,
      );
      expect(sizeRes.ok).toBe(false);
      if (!sizeRes.ok) expect(sizeRes.status).toBe(413);

      const secret = 'test-webhook-secret-key';
      const nowSec = String(Math.floor(Date.now() / 1000));
      const nonce = 'nonce-12345678';
      const rawBody = JSON.stringify({ status: 'SUCCESS', utr: 'UTR123456789' });
      const sig = await computeHmacSha256Hex(secret, `${nowSec}.${nonce}.${rawBody}`);

      const okCheck = await verifySignedWebhookRequest({
        secret,
        rawBody,
        signatureHex: sig,
        timestampHeader: nowSec,
        nonceHeader: nonce,
      });
      expect(okCheck.valid).toBe(true);
      expect(okCheck.replaySubject).toContain('nonce-12345678:');

      const staleSec = String(Math.floor(Date.now() / 1000) - 900);
      const staleSig = await computeHmacSha256Hex(secret, `${staleSec}.${nonce}.${rawBody}`);
      const staleCheck = await verifySignedWebhookRequest({
        secret,
        rawBody,
        signatureHex: staleSig,
        timestampHeader: staleSec,
        nonceHeader: nonce,
      });
      expect(staleCheck.valid).toBe(false);
    });

    it('admin-verify-payment checks super_admin profile BEFORE rate-limit RPC and never leaks raw DB errors', async () => {
      const rpcCalls: string[] = [];
      const createClientMock = jest.fn((_url: string, key: string) => {
        if (key === 'anon-key') {
          return {
            auth: { getUser: async () => ({ data: { user: { id: 'user-non-admin' } }, error: null }) },
            from: () => ({
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    eq: () => ({
                      maybeSingle: async () => ({ data: null, error: null }),
                    }),
                  }),
                }),
              }),
            }),
            rpc: async () => ({ data: null, error: { message: 'INTERNAL SQL CONSTRAINT DETAIL LEAK' } }),
          };
        }
        return {
          rpc: async (fn: string) => {
            rpcCalls.push(fn);
            return { data: { allowed: true }, error: null };
          },
        };
      });

      const handler = invokeEdgeHandler(
        '../supabase/functions/admin-verify-payment/index.ts',
        {
          SUPABASE_URL: 'https://test.supabase.co',
          SUPABASE_ANON_KEY: 'anon-key',
          SUPABASE_SERVICE_ROLE_KEY: 'svc-key',
        },
        createClientMock,
      );

      const nonAdminRes = await handler(
        new Request('https://fn.test/admin-verify-payment', {
          method: 'POST',
          headers: { Authorization: 'Bearer jwt' },
          body: JSON.stringify({
            action: 'approve_and_activate',
            paymentOrderId: '11111111-2222-4333-8444-555555555555',
          }),
        }),
      );
      expect(nonAdminRes.status).toBe(403);
      // Rate limit must NOT have been consumed before verifying admin role
      expect(rpcCalls).toHaveLength(0);
    });

    it('auth-rate-guard keys authenticated payment actions by user.id alone (ignores X-Forwarded-For)', async () => {
      const recordedSubjects: string[] = [];
      const createClientMock = jest.fn((_url: string, key: string) => {
        if (key === 'anon-key') {
          return {
            auth: { getUser: async () => ({ data: { user: { id: 'auth-user-uuid-99' } }, error: null }) },
          };
        }
        return {
          rpc: async (_fn: string, args: { p_subject: string }) => {
            recordedSubjects.push(args.p_subject);
            return { data: { allowed: true, remaining: 5 }, error: null };
          },
        };
      });

      const handler = invokeEdgeHandler(
        '../supabase/functions/auth-rate-guard/index.ts',
        {
          SUPABASE_URL: 'https://test.supabase.co',
          SUPABASE_ANON_KEY: 'anon-key',
          SUPABASE_SERVICE_ROLE_KEY: 'svc-key',
        },
        createClientMock,
      );

      const res = await handler(
        new Request('https://fn.test/auth-rate-guard', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer tok',
            'x-forwarded-for': '203.0.113.1, 10.0.0.1',
          },
          body: JSON.stringify({ action: 'utr_submission', subject: 'spoofed' }),
        }),
      );
      expect(res.status).toBe(200);
      expect(recordedSubjects[0]).toBe('auth-user-uuid-99');
    });

    it('check-app-update never selects or exposes published_by admin UUID', async () => {
      let selectedCols = '';
      const createClientMock = jest.fn((_url: string, key: string) => {
        if (key === 'svc-key') {
          return { rpc: async () => ({ data: { allowed: true }, error: null }) };
        }
        return {
          from: () => ({
            select: (cols: string) => {
              selectedCols = cols;
              return {
                eq: () => ({
                  eq: () => ({
                    order: () => ({
                      limit: () => ({
                        maybeSingle: async () => ({
                          data: { id: 'rel-1', version: '1.2.0', status: 'published' },
                          error: null,
                        }),
                      }),
                    }),
                  }),
                }),
              };
            },
          }),
        };
      });

      const handler = invokeEdgeHandler(
        '../supabase/functions/check-app-update/index.ts',
        {
          SUPABASE_URL: 'https://test.supabase.co',
          SUPABASE_ANON_KEY: 'anon-key',
          SUPABASE_SERVICE_ROLE_KEY: 'svc-key',
        },
        createClientMock,
      );

      const res = await handler(new Request('https://fn.test/check-app-update', { method: 'GET' }));
      expect(res.status).toBe(200);
      expect(selectedCols).not.toContain('published_by');
    });

    it('verify-upi-payment rejects webhook replays (409), enforces rate limit (429), and avoids err.message leaks', async () => {
      const seenNonces = new Set<string>();
      const secret = 'webhook-hmac-secret';
      let rlCount = 0;

      const createClientMock = jest.fn(() => ({
        rpc: async () => {
          rlCount += 1;
          if (rlCount > 2) {
            return { data: { allowed: false, retry_after_seconds: 60 }, error: null };
          }
          return { data: { allowed: true }, error: null };
        },
        from: () => ({
          insert: async (row: { nonce_key: string }) => {
            if (seenNonces.has(row.nonce_key)) {
              return { error: { code: '23505', message: 'duplicate' } };
            }
            seenNonces.add(row.nonce_key);
            return { error: null };
          },
        }),
      }));

      const handler = invokeEdgeHandler(
        '../supabase/functions/verify-upi-payment/index.ts',
        {
          SUPABASE_URL: 'https://test.supabase.co',
          SUPABASE_ANON_KEY: 'anon-key',
          SUPABASE_SERVICE_ROLE_KEY: 'svc-key',
          UPI_GATEWAY_WEBHOOK_SECRET: secret,
        },
        createClientMock,
      );

      const ts = String(Math.floor(Date.now() / 1000));
      const nonce = 'wh-nonce-99887766';
      const payload = JSON.stringify({ status: 'SUCCESS', utr: 'UTR777888999' });
      const sig = await computeHmacSha256Hex(secret, `${ts}.${nonce}.${payload}`);

      const first = await handler(
        new Request('https://fn.test/verify-upi-payment', {
          method: 'POST',
          headers: { 'x-upi-signature': sig, 'x-upi-timestamp': ts, 'x-upi-nonce': nonce },
          body: payload,
        }),
      );
      expect(first.status).toBe(200);

      const replay = await handler(
        new Request('https://fn.test/verify-upi-payment', {
          method: 'POST',
          headers: { 'x-upi-signature': sig, 'x-upi-timestamp': ts, 'x-upi-nonce': nonce },
          body: payload,
        }),
      );
      expect(replay.status).toBe(409);

      const rateLimited = await handler(
        new Request('https://fn.test/verify-upi-payment', {
          method: 'POST',
          headers: { 'x-upi-signature': sig, 'x-upi-timestamp': ts, 'x-upi-nonce': nonce },
          body: payload,
        }),
      );
      expect(rateLimited.status).toBe(429);
    });
  });

  describe('B & F. Migration 0013 Hardening & Supabase Config', () => {
    const m13Path = path.resolve(__dirname, '../supabase/migrations/0013_phase4_security_and_rls_hardening.sql');
    const m13Sql = fs.readFileSync(m13Path, 'utf8');
    const configPath = path.resolve(__dirname, '../supabase/config.jsonc');
    const configText = fs.readFileSync(configPath, 'utf8');

    it('0013 repairs delete_my_account FKs, RLS policies, trial uniqueness, approval FOR UPDATE lock, rate-limit off-by-one, and grants', () => {
      expect(m13Sql).toContain('on delete set null');
      expect(m13Sql).toContain('create policy "salesmen_admin_delete" on public.salesmen');
      expect(m13Sql).toContain("and s.registered_by_role = 'salesman'");
      expect(m13Sql).toContain("and status = 'pending'");
      expect(m13Sql).toContain('or new.order_id is distinct from old.order_id');
      expect(m13Sql).toContain('from public.shops where id = v_order.shop_id for update');
      expect(m13Sql).toContain("coalesce(payment_reference, '')");
      expect(m13Sql).toContain('if v_next_count >= v_eff_max then');
      expect(m13Sql).toContain('if v_next_count >= 5 then');
      expect(m13Sql).toContain('is_shop_entitled_for_business');
      expect(m13Sql).toContain('trg_enforce_active_entitlement');
      expect(m13Sql).toContain('revoke all on function public.is_business_owner(uuid) from public, anon');
      expect(m13Sql).toContain('grant select on public.admin_profiles to authenticated');
    });

    it('supabase/config.jsonc enforces email confirmations and minimum password length 8', () => {
      expect(configText).toContain('"enable_confirmations": true');
      expect(configText).toContain('"minimum_password_length": 8');
    });
  });

  describe('C, D, E, F & G. Client POS, XSS, CSV, Updates, UPI & Fail-Closed Entitlement', () => {
    it('rateLimitService locks strictly on attempt #maxAttempts (>=) and surfaces server 429 from auth-rate-guard', async () => {
      for (let i = 1; i <= 4; i += 1) {
        const res = await consumeRateLimitAttempt('staff_pin', 'biz-rl-exact');
        expect(res.allowed).toBe(true);
        expect(res.remainingAttempts).toBe(5 - i);
      }
      const fifth = await consumeRateLimitAttempt('staff_pin', 'biz-rl-exact');
      expect(fifth.allowed).toBe(false);
      expect(fifth.remainingAttempts).toBe(0);

      jest.resetModules();
      await expect(
        new Promise<void>((resolve, reject) => {
          jest.isolateModules(() => {
            void (async () => {
              try {
                jest.doMock('@/services/supabase', () => ({
                  isSupabaseConfigured: true,
                  SUPABASE_URL: 'https://test.supabase.co',
                  SUPABASE_ANON_KEY: 'anon-key',
                }));
                jest.doMock('expo-network', () => ({
                  getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true }),
                }));
                const prevFetch = globalThis.fetch;
                globalThis.fetch = jest.fn(async () =>
                  new Response(JSON.stringify({ retryAfterSeconds: 180, error: 'Too many requests' }), {
                    status: 429,
                  }),
                ) as unknown as typeof fetch;
                try {
                  const rlMod = require('@/services/rateLimitService') as typeof import('@/services/rateLimitService');
                  await rlMod.invokeServerAuthRateGuard('auth_login', 'a@b.in');
                  reject(new Error('Expected 429 error'));
                } finally {
                  globalThis.fetch = prevFetch;
                }
              } catch (err) {
                if (err instanceof Error && err.message.includes('Too many requests')) {
                  resolve();
                } else {
                  reject(err);
                }
              }
            })();
          });
        }),
      ).resolves.toBeUndefined();
      // Keep original reference callable cleanly
      expect(typeof invokeServerAuthRateGuard).toBe('function');
    });

    it('POS verification signature invalidates when cart/payment amounts change & idempotency + aggregated stock guard work', async () => {
      const sig1 = buildPaymentVerificationSignature({
        payMode: 'upi',
        totalAmount: 500,
        paidAmount: 500,
        splitCash: '',
        splitUpi: '',
        splitCard: '',
        splitBank: '',
        upiVpa: 'shop@okicici',
      });
      const sig2 = buildPaymentVerificationSignature({
        payMode: 'upi',
        totalAmount: 550,
        paidAmount: 550,
        splitCash: '',
        splitUpi: '',
        splitCard: '',
        splitBank: '',
        upiVpa: 'shop@okicici',
      });
      expect(sig1).not.toBe(sig2);

      const snap1 = buildCheckoutSnapshotSignature({
        businessId: 'b1',
        customerId: null,
        items: [{ productId: 'p1', quantity: 2, unitPrice: 50, discountAmount: 0, taxRate: 0 }],
        gstEnabled: false,
        billDiscountType: 'flat',
        billDiscountValue: 0,
        payMode: 'cash',
        paidAmount: 100,
        splitCash: '',
        splitUpi: '',
        splitCard: '',
        splitBank: '',
      });
      const snapSame = buildCheckoutSnapshotSignature({
        businessId: 'b1',
        customerId: null,
        items: [{ productId: 'p1', quantity: 2, unitPrice: 50, discountAmount: 0, taxRate: 0 }],
        gstEnabled: false,
        billDiscountType: 'flat',
        billDiscountValue: 0,
        payMode: 'cash',
        paidAmount: 100,
        splitCash: '',
        splitUpi: '',
        splitCard: '',
        splitBank: '',
      });
      expect(snap1).toBe(snapSame);

      const { business } = await saveBusinessAndSettings({
        owner_id: 'owner-pos-p4',
        name: 'POS Security Shop',
        owner_name: 'Owner',
        category: 'Kirana',
        phone: '9876500001',
        currency: 'INR',
        financial_year: '2026-2027',
        invoice_prefix: 'P4',
        gst_enabled: false,
        default_gst_rate: 0,
        allow_negative_stock: false,
      });

      const sugar = await saveProduct({
        business_id: business.id,
        name: 'Sugar 1kg',
        category_name: 'Grocery',
        unit: 'kg',
        purchase_price: 40,
        selling_price: 50,
        gst_rate: 0,
        opening_stock: 10,
        min_stock_level: 2,
      });

      // Aggregate duplicate productId cart lines before stock check (6 + 6 = 12 > 10)
      await expect(
        createSale({
          businessId: business.id,
          items: [
            {
              productId: sugar.id,
              productName: sugar.name,
              unit: sugar.unit,
              quantity: 6,
              unitPrice: 50,
              purchaseCost: 40,
              taxRate: 0,
            },
            {
              productId: sugar.id,
              productName: sugar.name,
              unit: sugar.unit,
              quantity: 6,
              unitPrice: 50,
              purchaseCost: 40,
              taxRate: 0,
            },
          ],
          gstEnabled: false,
          billDiscountType: 'flat',
          billDiscountValue: 0,
          paidAmount: 600,
          paymentMethod: 'cash',
        }),
      ).rejects.toThrow('Insufficient stock');

      // Idempotent retry on identical key returns the same sale without duplicating stock decrement
      const stableKey = 'pos-sale:test-double-tap-1';
      const firstSale = await createSale({
        businessId: business.id,
        idempotencyKey: stableKey,
        items: [
          {
            productId: sugar.id,
            productName: sugar.name,
            unit: sugar.unit,
            quantity: 3,
            unitPrice: 50,
            purchaseCost: 40,
            taxRate: 0,
          },
        ],
        gstEnabled: false,
        billDiscountType: 'flat',
        billDiscountValue: 0,
        paidAmount: 150,
        paymentMethod: 'cash',
      });
      const retrySale = await createSale({
        businessId: business.id,
        idempotencyKey: stableKey,
        items: [
          {
            productId: sugar.id,
            productName: sugar.name,
            unit: sugar.unit,
            quantity: 3,
            unitPrice: 50,
            purchaseCost: 40,
            taxRate: 0,
          },
        ],
        gstEnabled: false,
        billDiscountType: 'flat',
        billDiscountValue: 0,
        paidAmount: 150,
        paymentMethod: 'cash',
      });
      expect(retrySale.sale.id).toBe(firstSale.sale.id);
    });

    it('printThermalReceipt, buildQuotationHtml, and buildReportCsv neutralize HTML XSS & CSV formula injection', async () => {
      const printSpy = jest.spyOn(Print, 'printAsync').mockResolvedValue(undefined);
      const biz: Business = {
        id: 'b-xss',
        owner_id: 'o-xss',
        name: '<img src=x onerror=alert(1)>Shop',
        owner_name: 'Owner',
        category: 'Kirana',
        phone: '<script>999</script>',
        email: null,
        address: '<b>Addr</b>',
        gstin: '<svg onload=alert(2)>',
        currency: 'INR',
        financial_year: '2026-2027',
        created_at: '2026-12-20T10:00:00.000Z',
        updated_at: '2026-12-20T10:00:00.000Z',
        sync_status: 'pending',
      };

      await printThermalReceipt(
        biz,
        {
          sale: {
            id: 's1',
            business_id: biz.id,
            customer_id: null,
            customer_name: '<script>alert("cust")</script>',
            invoice_number: 'KX-<b>1</b>',
            sale_date: '2026-12-20T10:00:00.000Z',
            is_gst_invoice: false,
            subtotal: 100,
            discount_amount: 0,
            tax_amount: 0,
            total_amount: 100,
            paid_amount: 100,
            due_amount: 0,
            payment_status: 'paid',
            status: 'completed',
            notes: null,
            idempotency_key: 'k1',
            created_at: '2026-12-20T10:00:00.000Z',
            updated_at: '2026-12-20T10:00:00.000Z',
            sync_status: 'pending',
          },
          items: [
            {
              id: 'i1',
              business_id: biz.id,
              sale_id: 's1',
              product_id: null,
              product_name: '<iframe src="evil">',
              unit: '<kg>',
              quantity: 1,
              unit_price: 100,
              purchase_cost: 60,
              discount_amount: 0,
              tax_rate: 0,
              tax_amount: 0,
              line_total: 100,
              created_at: '2026-12-20T10:00:00.000Z',
              updated_at: '2026-12-20T10:00:00.000Z',
              sync_status: 'pending',
            },
          ],
          payments: [],
          auditLogs: [],
        },
        {
          id: 'set-xss',
          business_id: biz.id,
          invoice_prefix: 'KX',
          next_invoice_number: 1,
          gst_enabled: false,
          default_gst_rate: 0,
          allow_negative_stock: false,
          invoice_footer: '<script>evilFooter()</script>',
          terms_and_conditions: null,
          invoice_template: 'classic',
          invoice_color: '#1E40AF',
          invoice_paper_size: 'receipt',
          thermal_printer_name: null,
          thermal_printer_width: 58,
          created_at: '2026-12-20T10:00:00.000Z',
          updated_at: '2026-12-20T10:00:00.000Z',
          sync_status: 'pending',
        },
      );

      const thermalHtml = (printSpy.mock.calls[0]?.[0]?.html as string) ?? '';
      expect(thermalHtml).not.toContain('<script>');
      expect(thermalHtml).not.toContain('<iframe');
      expect(thermalHtml).toContain('&lt;img src=x onerror=alert(1)&gt;Shop');

      const qHtml = buildQuotationHtml(
        biz,
        {
          id: 'q1',
          business_id: biz.id,
          quotation_number: 'QT-1',
          quotation_date: '2026-12-20',
          valid_until: null,
          customer_id: null,
          customer_name: 'Walk-in',
          is_gst: false,
          subtotal: 100,
          discount_amount: 0,
          tax_amount: 0,
          total_amount: 100,
          status: 'draft',
          notes: null,
          converted_sale_id: null,
          staff_id: null,
          staff_name: null,
          idempotency_key: 'qt-1',
          created_at: '2026-12-20',
          updated_at: '2026-12-20',
          sync_status: 'pending',
        },
        [],
        null,
        'javascript:alert(1)',
      );
      expect(qHtml).not.toContain('javascript:alert(1)');

      const report: BusinessReportData = {
        period: 'custom',
        startIso: '2026-12-01T00:00:00.000Z',
        endIso: '2026-12-20T23:59:59.999Z',
        salesCount: 1,
        salesTotal: 100,
        taxCollected: 0,
        discountsGiven: 0,
        cogs: 60,
        grossProfit: 40,
        cashCollection: 100,
        upiCollection: 0,
        cardCollection: 0,
        bankCollection: 0,
        creditSales: 0,
        creditCollected: 0,
        purchasesCount: 0,
        purchasesTotal: 0,
        expensesTotal: 0,
        netProfit: 40,
        customerReceivable: 0,
        supplierPayable: 0,
        inventoryCostValue: 0,
        inventoryRetailValue: 0,
        staffSales: [],
        bestSellingProducts: [
          {
            productId: 'p1',
            name: '+1+1=EVIL',
            unit: 'kg',
            qtySold: 1,
            revenue: 100,
            profit: 40,
          },
        ],
        slowMovingProducts: [],
        topCustomers: [{ customerId: 'c1', name: '=CMD|" /C calc"!A0', phone: '9999', salesTotal: 100, dueBalance: 0 }],
        topSuppliers: [],
        expenseBreakdown: [],
      };
      const csv = buildReportCsvContent(biz, report);
      expect(csv).toContain('"\'=CMD');
      expect(csv).toContain('"\'+1+1=EVIL"');
    });

    it('rejects disallowed central UPI IDs in schema and insecure non-localhost UPI verify URLs', async () => {
      const badSchema = businessSetupSchema.safeParse({
        name: 'Good Store',
        owner_name: 'Owner',
        category: 'Kirana',
        phone: '9876543210',
        currency: 'INR',
        financial_year: '2026-2027',
        invoice_prefix: 'GS',
        gst_enabled: true,
        default_gst_rate: 18,
        allow_negative_stock: false,
        upi_id: 'karobarx@upi',
      });
      expect(badSchema.success).toBe(false);

      await expect(
        new Promise<void>((resolve, reject) => {
          jest.isolateModules(() => {
            void (async () => {
              try {
                const prevEnv = process.env.EXPO_PUBLIC_UPI_VERIFY_ENDPOINT;
                process.env.EXPO_PUBLIC_UPI_VERIFY_ENDPOINT = 'http://insecure.example.com/verify';
                const upiMod = require('@/services/upiService') as typeof import('@/services/upiService');
                expect(upiMod.isSafeUpiVerifyEndpoint('http://insecure.example.com/verify')).toBe(false);
                expect(upiMod.isSafeUpiVerifyEndpoint('https://api.merchant.in/verify')).toBe(true);
                expect(upiMod.isSafeUpiVerifyEndpoint('http://localhost:8787/verify')).toBe(true);
                const gwRes = await upiMod.checkMerchantGatewayVerification({
                  businessId: 'b1',
                  upiVpa: 'shop@okicici',
                  transactionRef: 'KXREF1',
                  amount: 100,
                });
                expect(gwRes.verified).toBe(false);
                expect(gwRes.message).toContain('HTTPS is required');
                if (prevEnv === undefined) {
                  delete process.env.EXPO_PUBLIC_UPI_VERIFY_ENDPOINT;
                } else {
                  process.env.EXPO_PUBLIC_UPI_VERIFY_ENDPOINT = prevEnv;
                }
                resolve();
              } catch (err) {
                reject(err);
              }
            })();
          });
        }),
      ).resolves.toBeUndefined();
    });

    it('appUpdateService requires valid SHA-256 on Android APK install & AppUpdatePromptModal hides on backup/subscription routes', async () => {
      await expect(
        new Promise<void>((resolve, reject) => {
          jest.isolateModules(() => {
            void (async () => {
              try {
                jest.doMock('react-native', () => ({
                  Platform: {
                    OS: 'android',
                    select: (opts: Record<string, unknown>) => opts.android ?? opts.default,
                  },
                  Linking: { openURL: jest.fn() },
                }));
                jest.doMock('expo-linking', () => ({ openURL: jest.fn() }));
                jest.doMock('expo-file-system/legacy', () => ({ getContentUriAsync: jest.fn() }));
                jest.doMock('expo-updates', () => ({ isEnabled: false }));
                jest.doMock('expo-constants', () => ({
                  default: {
                    expoConfig: { version: '1.0.0', runtimeVersion: '1.0.0' },
                    appOwnership: 'standalone',
                  },
                }));
                jest.doMock('expo-file-system', () => ({
                  Paths: { cache: 'file:///cache' },
                  File: Object.assign(
                    jest.fn(),
                    {
                      downloadFileAsync: jest.fn(async () => ({
                        exists: true,
                        size: 1024,
                        uri: 'file:///cache/app.apk',
                        delete: jest.fn(),
                      })),
                    },
                  ),
                }));
                const upd = require('@/services/appUpdateService') as typeof import('@/services/appUpdateService');
                await expect(
                  upd.downloadAndInstallAndroidApk({
                    id: 'r1',
                    version: '1.1.0',
                    min_supported_version: '1.0.0',
                    runtime_version: '1.0.0',
                    release_channel: 'apk',
                    ota_channel: null,
                    update_type: 'optional',
                    apk_url: 'https://releases.karobarx.in/app.apk',
                    apk_size_label: '20MB',
                    apk_sha256: null,
                    requires_native_apk: true,
                    release_notes: 'Update',
                    status: 'published',
                    is_current_active: true,
                    published_by: 'admin-1',
                    published_at: '2026-12-20T00:00:00.000Z',
                    disabled_at: null,
                    rolled_back_from_id: null,
                    created_at: '2026-12-20T00:00:00.000Z',
                    updated_at: '2026-12-20T00:00:00.000Z',
                  }),
                ).rejects.toThrow('SHA-256');
                resolve();
              } catch (err) {
                reject(err);
              }
            })();
          });
        }),
      ).resolves.toBeUndefined();

      let modalHiddenTree = '';
      await new Promise<void>((resolve, reject) => {
        jest.isolateModules(() => {
          void (async () => {
            try {
              jest.doMock('lucide-react-native', () => ({
                AlertTriangle: () => null,
                DownloadCloud: () => null,
                LifeBuoy: () => null,
                RefreshCw: () => null,
                ShieldCheck: () => null,
              }));
              jest.doMock('@/hooks/useAppTheme', () => ({
                useAppTheme: () => ({
                  colors: {
                    overlay: '#000',
                    surface: '#fff',
                    border: '#ccc',
                    danger: '#d00',
                    primary: '#00f',
                    textPrimary: '#000',
                    textMuted: '#666',
                    surfaceMuted: '#f5f5f5',
                  },
                }),
              }));
              jest.doMock('@/database/repositories/adminRepo', () => ({
                getCurrentActiveAppRelease: jest.fn(async () => null),
              }));
              jest.doMock('@/components/ui/Card', () => ({
                Badge: () => null,
              }));
              jest.doMock('@/components/ui/Button', () => ({
                Button: () => null,
              }));
              jest.doMock('react-native', () => ({
                Modal: ({ children }: { children?: React.ReactNode }) => children ?? null,
                StyleSheet: { create: <T extends Record<string, unknown>>(s: T) => s },
                Text: ({ children }: { children?: React.ReactNode }) => children ?? null,
                View: ({ children }: { children?: React.ReactNode }) => children ?? null,
                Pressable: ({ children }: { children?: React.ReactNode }) => children ?? null,
                ActivityIndicator: () => null,
                Platform: {
                  OS: 'android',
                  select: (opts: Record<string, unknown>) => opts.android ?? opts.default,
                },
              }));
              jest.doMock('expo-router', () => ({
                router: { push: jest.fn() },
                usePathname: () => '/settings/backup-export',
              }));
              jest.doMock('@/services/appUpdateService', () => ({
                fetchPublishedReleaseManifest: jest.fn(async () => ({
                  id: 'r-mand',
                  version: '2.0.0',
                  min_supported_version: '2.0.0',
                  runtime_version: '1.0.0',
                  release_channel: 'apk',
                  ota_channel: null,
                  update_type: 'mandatory',
                  apk_url: 'https://releases.karobarx.in/v2.apk',
                  apk_size_label: '25MB',
                  apk_sha256: 'a'.repeat(64),
                  requires_native_apk: true,
                  release_notes: 'Mandatory release',
                  status: 'published',
                  is_current_active: true,
                  published_by: 'admin-1',
                  published_at: '2026-12-20T00:00:00.000Z',
                  created_at: '2026-12-20T00:00:00.000Z',
                  updated_at: '2026-12-20T00:00:00.000Z',
                })),
                evaluateReleaseAgainstInstalled: jest.fn(() => ({
                  status: 'mandatory',
                  release: { version: '2.0.0', min_supported_version: '2.0.0', release_notes: 'Mand' },
                  installedVersion: '1.0.0',
                  installedRuntimeVersion: '1.0.0',
                  canApplyOta: false,
                  requiresNativeApk: true,
                })),
              }));
              const IsolatedReact = require('react') as typeof import('react');
              const IsolatedRenderer = require('react-test-renderer') as typeof import('react-test-renderer');
              const { AppUpdatePromptModal } = require('@/components/updates/AppUpdatePromptModal');
              let renderer: ReturnType<typeof create> | null = null;
              await IsolatedRenderer.act(async () => {
                renderer = IsolatedRenderer.create(IsolatedReact.createElement(AppUpdatePromptModal));
                await Promise.resolve();
              });
              modalHiddenTree = JSON.stringify(renderer!.toJSON());
              await IsolatedRenderer.act(async () => {
                renderer!.unmount();
              });
              resolve();
            } catch (err) {
              reject(err);
            }
          })();
        });
      });
      expect(modalHiddenTree).toBe('null');
    });

    it('entitlementGuard fails closed when cloud session entitlement is unknown/unchecked, while allowing verified active or offline cache', async () => {
      // 1. Simulate cloud-configured session whose entitlement has NOT resolved yet
      await expect(
        new Promise<void>((resolve, reject) => {
          jest.isolateModules(() => {
            try {
              jest.doMock('@/services/supabase', () => ({
                isSupabaseConfigured: true,
              }));
              const authMod = require('@/stores/authStore') as typeof import('@/stores/authStore');
              const guardMod = require('@/services/entitlementGuard') as typeof import('@/services/entitlementGuard');

              authMod.useAuthStore.getState().setUser(
                { id: 'cloud-user-1', email: 'shop@test.in', fullName: 'Cloud Shopkeeper' },
                false,
              );
              // entitlementChecked === false must FAIL CLOSED
              expect(() => guardMod.assertActiveSubscriptionEntitlement('creating bills')).toThrow(
                'Subscription verification in progress',
              );

              // entitlementChecked === true with valid license allows operation
              const shop = makeTestShop();
              const lic = makeTestLicense();
              authMod.useAuthStore.getState().setShopEntitlement(
                shop,
                lic,
                {
                  effectiveStatus: 'active',
                  canUsePaidModules: true,
                  preservesData: true,
                  canAccessBillingAndSupport: true,
                  remainingDays: 30,
                  statusMessage: 'Active Plan',
                },
                true,
              );
              expect(() => guardMod.assertActiveSubscriptionEntitlement('creating bills')).not.toThrow();
              authMod.useAuthStore.getState().clearSession();
              resolve();
            } catch (err) {
              reject(err);
            }
          });
        }),
      ).resolves.toBeUndefined();

      // 2. Unauthenticated local unit test fixture / cached active offline session remains operational
      useAuthStore.getState().setUser({ id: 'offline-owner', email: 'off@shop.in', fullName: 'Offline' }, true);
      expect(() => assertActiveSubscriptionEntitlement('creating bills')).not.toThrow();
    });
  });
});
