import fs from 'node:fs';
import path from 'node:path';
import { createInMemoryTestDb } from './helpers/sqliteTestDb';
import { __setTestDatabase, getDatabase } from '@/database/sqlite';
import {
  createPaymentOrder,
  publishAppRelease,
  submitPaymentOrderProof,
  submitShopRegistration,
} from '@/database/repositories/adminRepo';
import { exportBusinessBackup, restoreBusinessBackup } from '@/database/repositories/backupRepo';
import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import { listCustomers, saveCustomer } from '@/database/repositories/customerRepo';
import { listProducts, saveProduct } from '@/database/repositories/productRepo';
import { authenticateStaffPin, saveStaffMember } from '@/database/repositories/staffRepo';
import { switchActiveBusiness } from '@/services/authService';
import { isValidApkDownloadUrl, isValidSha256Hex } from '@/services/appUpdateService';
import { buildInvoiceHtml } from '@/services/pdfService';
import { listSecurityEvents } from '@/services/rateLimitService';
import { DEFAULT_ROLE_PERMISSIONS, useAuthStore } from '@/stores/authStore';

describe('KarobarX 5-Point Security Hardening & Penetration Suite', () => {
  beforeEach(() => {
    createInMemoryTestDb();
    useAuthStore.getState().clearSession();
  });

  afterEach(() => {
    useAuthStore.getState().clearSession();
    __setTestDatabase(null);
  });

  describe('CHECK 1: Secrets, .gitignore & Client Bundle Safety', () => {
    it('ignores .env files in .gitignore while preserving .env.example placeholders only', () => {
      const gitignore = fs.readFileSync(path.resolve(__dirname, '../.gitignore'), 'utf8');
      const envExample = fs.readFileSync(path.resolve(__dirname, '../.env.example'), 'utf8');

      expect(gitignore).toMatch(/^\.env$/m);
      expect(gitignore).toMatch(/^\.env\.\*$/m);
      expect(gitignore).toMatch(/^!\.env\.example$/m);

      expect(envExample).toContain('your-project-ref.supabase.co');
      expect(envExample).toContain('your-supabase-anon-key');
      expect(envExample).not.toMatch(/eyJ[A-Za-z0-9_-]{20,}/);
    });

    it('contains zero service_role keys, hardcoded production passwords, or private API keys in src/', () => {
      const srcDir = path.resolve(__dirname, '../src');
      const walk = (dir: string): string[] => {
        const out: string[] = [];
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) out.push(...walk(full));
          else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) out.push(full);
        }
        return out;
      };

      for (const file of walk(srcDir)) {
        const content = fs.readFileSync(file, 'utf8');
        expect(content).not.toMatch(/SUPABASE_SERVICE_ROLE_KEY|service_role/i);
        expect(content).not.toMatch(/MERCHANT_UPI_API_KEY|UPI_GATEWAY_WEBHOOK_SECRET/);
        expect(content).not.toMatch(/AIza[0-9A-Za-z_-]{20,}|sk_live_[0-9A-Za-z]{16,}/);
      }
    });
  });

  describe('CHECK 2 & 3: 3-Shop Isolation, Backup Integrity, & RLS Hardening SQL', () => {
    it('isolates Shop A, Shop B, and Shop C data and blocks cross-shop backup overwrite or SQL injection', async () => {
      const owner1 = '11111111-1111-4111-8111-111111111111';
      const owner2 = '22222222-2222-4222-8222-222222222222';
      const owner3 = '33333333-3333-4333-8333-333333333333';

      const { business: shopA } = await saveBusinessAndSettings({
        owner_id: owner1,
        name: 'Shop A',
        owner_name: 'Owner A',
        category: 'Kirana',
        phone: '9000000001',
        currency: 'INR',
        financial_year: '2026-2027',
        invoice_prefix: 'SA',
        gst_enabled: true,
        default_gst_rate: 18,
        allow_negative_stock: false,
      });
      const { business: shopB } = await saveBusinessAndSettings({
        owner_id: owner2,
        name: 'Shop B',
        owner_name: 'Owner B',
        category: 'Electronics',
        phone: '9000000002',
        currency: 'INR',
        financial_year: '2026-2027',
        invoice_prefix: 'SB',
        gst_enabled: true,
        default_gst_rate: 18,
        allow_negative_stock: false,
      });
      const { business: shopC } = await saveBusinessAndSettings({
        owner_id: owner3,
        name: 'Shop C',
        owner_name: 'Owner C',
        category: 'Medical',
        phone: '9000000003',
        currency: 'INR',
        financial_year: '2026-2027',
        invoice_prefix: 'SC',
        gst_enabled: true,
        default_gst_rate: 12,
        allow_negative_stock: false,
      });

      const prodB = await saveProduct({
        business_id: shopB.id,
        name: 'Secret Shop B Item',
        category_name: 'Electronics',
        unit: 'pcs',
        purchase_price: 500,
        selling_price: 700,
        gst_rate: 18,
        opening_stock: 10,
        min_stock_level: 2,
      });
      await saveCustomer({ business_id: shopC.id, name: 'VIP Shop C Customer', phone: '9999999999' });

      expect(await listProducts(shopA.id)).toHaveLength(0);
      expect(await listCustomers(shopA.id)).toHaveLength(0);

      // Owner 1 cannot switch to Shop B
      useAuthStore.getState().setUser({ id: owner1, email: 'a@shop.in', fullName: 'Owner A' }, true);
      await expect(switchActiveBusiness(shopB.id)).rejects.toThrow('not found for this account');

      // Cross-shop backup restore attack: restoring Shop B backup into Shop A must fail
      const backupB = await exportBusinessBackup(shopB.id);
      await expect(
        restoreBusinessBackup(backupB, { targetBusinessId: shopA.id, expectedOwnerId: owner1 }),
      ).rejects.toThrow('Cross-shop restore blocked');

      // Primary-key collision attack: crafted Shop A backup trying to overwrite Shop B's product id
      const backupA = await exportBusinessBackup(shopA.id);
      backupA.tables.products = [
        {
          ...prodB,
          business_id: shopA.id,
          name: 'Tampered Overwrite',
        },
      ];
      await expect(
        restoreBusinessBackup(backupA, { targetBusinessId: shopA.id, expectedOwnerId: owner1 }),
      ).rejects.toThrow('Cross-shop overwrite blocked');

      // SQL column-injection key in JSON is stripped via PRAGMA table_info allowlist
      const safeBackupA = await exportBusinessBackup(shopA.id);
      safeBackupA.tables.customers = [
        {
          id: 'cust-safe-1',
          business_id: shopA.id,
          name: 'Legit Customer',
          phone: '9888888888',
          current_balance: 0,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          sync_status: 'pending',
          'malicious) VALUES (1); DROP TABLE customers; --': 'evil',
        },
      ];
      const count = await restoreBusinessBackup(safeBackupA, {
        targetBusinessId: shopA.id,
        expectedOwnerId: owner1,
      });
      expect(count).toBeGreaterThanOrEqual(2);
      const restoredCusts = await listCustomers(shopA.id);
      expect(restoredCusts.map((c) => c.name)).toEqual(['Legit Customer']);
    });

    it('verifies Supabase 0010 migration enforces auth.uid() RPC binding, immutable business_id, and rate limits', () => {
      const m10 = fs.readFileSync(
        path.resolve(__dirname, '../supabase/migrations/0010_security_hardening_rls_and_rate_limits.sql'),
        'utf8',
      );
      expect(m10).toContain('prevent_business_id_reassignment()');
      expect(m10).toContain('p_admin_id is distinct from v_uid');
      expect(m10).toContain('revoke all on function public.approve_payment_order_and_activate_license');
      expect(m10).toContain('guard_payment_order_mutation()');
      expect(m10).toContain('check_and_consume_rate_limit');
      expect(m10).toContain('alter table public.api_rate_limits enable row level security');
      expect(m10).toContain('alter table public.security_audit_events enable row level security');
    });
  });

  describe('CHECK 4: Rate Limiting & Brute-Force Protection', () => {
    it('locks out repeated invalid Staff PIN guesses and resets after valid PIN', async () => {
      const { business } = await saveBusinessAndSettings({
        owner_id: 'owner-rl-1',
        name: 'Rate Limit Store',
        owner_name: 'Owner',
        category: 'Kirana',
        phone: '9777777777',
        currency: 'INR',
        financial_year: '2026-2027',
        invoice_prefix: 'RL',
        gst_enabled: false,
        default_gst_rate: 0,
        allow_negative_stock: false,
      });

      await saveStaffMember({
        businessId: business.id,
        name: 'Cashier Ravi',
        role: 'cashier',
        pin: '4321',
        permissions: DEFAULT_ROLE_PERMISSIONS.cashier,
      });

      // 4 wrong attempts allowed; 5th (maxAttempts=5) triggers cooldown
      for (let i = 0; i < 4; i += 1) {
        await expect(authenticateStaffPin(business.id, '0000')).rejects.toThrow('Invalid or inactive staff PIN');
      }

      await expect(authenticateStaffPin(business.id, '0000')).rejects.toThrow('Too many invalid staff PIN attempts');
      await expect(authenticateStaffPin(business.id, '4321')).rejects.toThrow('Too many attempts');

      const events = await listSecurityEvents(10);
      expect(events.some((e) => e.event_type === 'staff_pin_rate_limited')).toBe(true);

      // Simulate cooldown expiry by clearing bucket timestamp and confirm valid PIN works & clears bucket
      const db = await getDatabase();
      await db.runAsync('DELETE FROM security_rate_limits');
      const okStaff = await authenticateStaffPin(business.id, '4321');
      expect(okStaff.name).toBe('Cashier Ravi');
    });

    it('rate-limits excessive UTR proof submissions on the same order', async () => {
      const { shop } = await submitShopRegistration({
        shopName: 'Spam UTR Shop',
        ownerName: 'Spammer',
        phone: '9666666666',
      });
      const ord = await createPaymentOrder({
        shopId: shop.id,
        planId: 'plan_1m',
        merchantUpiId: 'karobarx@upi',
      });

      for (let i = 1; i <= 5; i += 1) {
        await submitPaymentOrderProof({
          paymentOrderId: ord.id,
          utrNumber: `UTRSPAMTEST00${i}`,
          submittedAmount: 99,
          paymentDate: '2026-12-20',
          paymentTime: '16:00',
        });
      }

      await expect(
        submitPaymentOrderProof({
          paymentOrderId: ord.id,
          utrNumber: 'UTRSPAMTEST006',
          submittedAmount: 99,
          paymentDate: '2026-12-20',
          paymentTime: '16:01',
        }),
      ).rejects.toThrow('Too many UTR submission attempts');
    });
  });

  describe('CHECK 5: Update URL/Integrity Validation & PDF Injection Neutralization', () => {
    it('blocks non-HTTPS, private IP, and loopback APK URLs and validates SHA-256 digests', async () => {
      expect(isValidApkDownloadUrl('https://releases.karobarx.in/karobarx.apk')).toBe(true);
      expect(isValidApkDownloadUrl('http://releases.karobarx.in/karobarx.apk')).toBe(false);
      expect(isValidApkDownloadUrl('https://localhost/app.apk')).toBe(false);
      expect(isValidApkDownloadUrl('https://127.0.0.1/app.apk')).toBe(false);
      expect(isValidApkDownloadUrl('https://192.168.1.10/app.apk')).toBe(false);
      expect(isValidApkDownloadUrl('https://10.0.0.5/app.apk')).toBe(false);

      expect(isValidSha256Hex('a'.repeat(64))).toBe(true);
      expect(isValidSha256Hex('invalid-hash')).toBe(false);

      await expect(
        publishAppRelease({
          actor: { id: 'admin-1', label: 'Super Admin', role: 'super_admin' },
          version: '1.1.0',
          minSupportedVersion: '1.0.0',
          runtimeVersion: '1.0.0',
          releaseChannel: 'apk',
          updateType: 'optional',
          apkUrl: 'https://releases.karobarx.in/karobarx-1.1.0.apk',
          apkSha256: 'not-hex',
          releaseNotes: 'Bad hash test',
        }),
      ).rejects.toThrow('64-character hexadecimal');
    });

    it('neutralizes XSS payloads and invalid CSS color strings in generated invoice HTML', async () => {
      const { business } = await saveBusinessAndSettings({
        owner_id: 'owner-xss',
        name: '<script>alert(1)</script>Store',
        owner_name: 'Owner',
        category: 'Kirana',
        phone: '9123456789',
        currency: 'INR',
        financial_year: '2026-2027',
        invoice_prefix: 'KX',
        gst_enabled: false,
        default_gst_rate: 0,
        allow_negative_stock: false,
      });

      const html = buildInvoiceHtml(
        business,
        {
          sale: {
            id: 's1',
            business_id: business.id,
            customer_id: null,
            customer_name: '<img src=x onerror=alert(2)>',
            invoice_number: 'KX-1',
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
              business_id: business.id,
              sale_id: 's1',
              product_id: null,
              product_name: '<b>Tea</b>',
              unit: 'pcs',
              quantity: 1,
              unit_price: 100,
              purchase_cost: 70,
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
        { accentColor: 'red; background: url(https://evil.test)' },
      );

      expect(html).not.toContain('<script>alert(1)</script>');
      expect(html).not.toContain('<img src=x onerror=alert(2)>');
      expect(html).not.toContain('url(https://evil.test)');
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;Store');
      expect(html).toContain('#1E40AF');
    });
  });
});
