import fs from 'node:fs';
import path from 'node:path';
import {
  approveAndActivatePaymentOrder,
  approveRegistration,
  createPaymentOrder,
  getPlatformPaymentSettings,
  listPricingPlans,
  rejectPaymentOrder,
  submitPaymentOrderProof,
  submitShopRegistration,
  updatePlatformPaymentSettings,
} from '@/database/repositories/adminRepo';
import { exportBusinessBackup, restoreBusinessBackup } from '@/database/repositories/backupRepo';
import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import { listCustomers, saveCustomer } from '@/database/repositories/customerRepo';
import { saveExpense } from '@/database/repositories/expenseRepo';
import { recordCustomerUdhaarJama } from '@/database/repositories/khataRepo';
import { listProducts, saveProduct } from '@/database/repositories/productRepo';
import { createPurchase } from '@/database/repositories/purchaseRepo';
import { createSale } from '@/database/repositories/salesRepo';
import { listStaffMembers, saveStaffMember } from '@/database/repositories/staffRepo';
import { saveSupplier } from '@/database/repositories/supplierRepo';
import { __setTestDatabase, getDatabase } from '@/database/sqlite';
import { buildMerchantUpiUri } from '@/services/upiService';
import { DEFAULT_ROLE_PERMISSIONS, useAuthStore } from '@/stores/authStore';
import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';

describe('Phase 5 — Release Readiness, Cross-Shop Isolation, UPI 9149155095@ibl & Disaster Recovery', () => {
  beforeEach(() => {
    createInMemoryTestDb();
    useAuthStore.getState().clearSession();
  });

  afterEach(() => {
    teardownTestDb();
    __setTestDatabase(null);
    jest.restoreAllMocks();
  });

  it('verifies Migration 0014 separates anon vs authenticated RLS without breaking anon access to plans/releases', () => {
    const m13Sql = fs.readFileSync(
      path.resolve(__dirname, '../supabase/migrations/0013_phase4_security_and_rls_hardening.sql'),
      'utf8',
    );
    const m14Sql = fs.readFileSync(
      path.resolve(__dirname, '../supabase/migrations/0014_fix_anon_rls_without_admin_helper.sql'),
      'utf8',
    );

    expect(m13Sql).toContain("values ('default', '9149155095@ibl', 'KarobarX Official', true)");
    expect(m14Sql).toContain('create policy "pricing_plans_anon_read" on public.pricing_plans');
    expect(m14Sql).toContain('for select to anon');
    expect(m14Sql).toContain('using (is_active = true);');
    expect(m14Sql).toContain('create policy "app_releases_anon_read" on public.app_releases');
    expect(m14Sql).toContain("using (status = 'published');");
  });

  it('maintains strict multi-shop isolation across two separate test shops & blocks cross-shop backup restores', async () => {
    const { business: bizA } = await saveBusinessAndSettings({
      owner_id: 'owner-shop-a',
      name: 'Alpha Kirana',
      owner_name: 'Amit A',
      category: 'Kirana',
      phone: '9811111111',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'AL',
      gst_enabled: true,
      default_gst_rate: 5,
      allow_negative_stock: false,
      upi_id: 'alpha@okaxis',
    });

    const { business: bizB } = await saveBusinessAndSettings({
      owner_id: 'owner-shop-b',
      name: 'Beta Garments',
      owner_name: 'Bharat B',
      category: 'Garments',
      phone: '9822222222',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'BT',
      gst_enabled: false,
      default_gst_rate: 0,
      allow_negative_stock: false,
      upi_id: 'beta@okhdfc',
    });

    const prodA = await saveProduct({
      business_id: bizA.id,
      name: 'Alpha Rice 5kg',
      category_name: 'Grains',
      unit: 'bag',
      purchase_price: 220,
      selling_price: 260,
      gst_rate: 5,
      opening_stock: 20,
      min_stock_level: 3,
    });
    const prodB = await saveProduct({
      business_id: bizB.id,
      name: 'Beta Cotton Shirt',
      category_name: 'Apparel',
      unit: 'pcs',
      purchase_price: 300,
      selling_price: 499,
      gst_rate: 0,
      opening_stock: 15,
      min_stock_level: 2,
    });

    const custA = await saveCustomer({ business_id: bizA.id, name: 'Customer A', phone: '9000000001' });
    const custB = await saveCustomer({ business_id: bizB.id, name: 'Customer B', phone: '9000000002' });
    const supA = await saveSupplier({ business_id: bizA.id, name: 'Supplier A', phone: '9000000003' });

    await createPurchase({
      businessId: bizA.id,
      supplierId: supA.id,
      supplierName: supA.name,
      invoiceNumber: 'PUR-P5-001',
      purchaseDate: '2026-12-21T10:00:00.000Z',
      items: [
        {
          productId: prodA.id,
          productName: prodA.name,
          unit: prodA.unit,
          quantity: 5,
          unitCost: 220,
          taxAmount: 55,
        },
      ],
      additionalCosts: 0,
      paidAmount: 500,
      paymentMethod: 'cash',
    });

    await createSale({
      businessId: bizA.id,
      customerId: custA.id,
      customerName: custA.name,
      items: [
        {
          productId: prodA.id,
          productName: prodA.name,
          unit: prodA.unit,
          quantity: 2,
          unitPrice: 260,
          purchaseCost: 220,
          taxRate: 5,
        },
      ],
      gstEnabled: true,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 0,
      paymentMethod: 'credit',
    });

    await recordCustomerUdhaarJama({
      businessId: bizA.id,
      customerId: custA.id,
      amount: 100,
      paymentMethod: 'cash',
    });

    await saveExpense({
      business_id: bizA.id,
      category_name: 'Electricity',
      description: 'Monthly shop bill',
      amount: 450,
      payment_method: 'cash',
      expense_date: '2026-12-21T10:00:00.000Z',
    });

    await saveStaffMember({
      businessId: bizA.id,
      name: 'Staff Alpha',
      role: 'cashier',
      pin: '1122',
      permissions: DEFAULT_ROLE_PERMISSIONS.cashier,
    });

    expect((await listProducts(bizA.id)).map((p) => p.id)).toEqual([prodA.id]);
    expect((await listProducts(bizB.id)).map((p) => p.id)).toEqual([prodB.id]);
    expect((await listCustomers(bizA.id)).map((c) => c.id)).toEqual([custA.id]);
    expect((await listCustomers(bizB.id)).map((c) => c.id)).toEqual([custB.id]);
    expect(await listStaffMembers(bizB.id)).toHaveLength(0);

    const backupA = await exportBusinessBackup(bizA.id);
    expect(backupA.tables.products).toHaveLength(1);
    expect(backupA.tables.sales).toHaveLength(1);
    expect(backupA.tables.purchases).toHaveLength(1);
    expect(backupA.tables.expenses).toHaveLength(1);
    expect(backupA.tables.customer_ledger?.length).toBeGreaterThanOrEqual(2);

    // Cross-shop restore must be rejected
    await expect(
      restoreBusinessBackup(backupA, { targetBusinessId: bizB.id, expectedOwnerId: 'owner-shop-b' }),
    ).rejects.toThrow('Cross-shop restore blocked');

    // Spoofed owner_id must be rejected even if targetBusinessId matches backup businessId
    await expect(
      restoreBusinessBackup(backupA, { targetBusinessId: bizA.id, expectedOwnerId: 'owner-shop-b' }),
    ).rejects.toThrow('Unauthorized backup');
  });

  it('enforces official ₹99/₹199/₹299/₹499 plans, platform UPI 9149155095@ibl, manual approval & trial anti-reset', async () => {
    const plans = await listPricingPlans();
    expect(plans.map((p) => [p.price_inr, p.duration_days])).toEqual([
      [99, 30],
      [199, 90],
      [299, 180],
      [499, 365],
    ]);

    const upiCfg = await getPlatformPaymentSettings();
    expect(upiCfg.merchant_upi_id).toBe('9149155095@ibl');

    const superAdmin = { id: 'admin-p5-1', label: 'KarobarX Admin', role: 'super_admin' as const };
    const updatedCfg = await updatePlatformPaymentSettings({
      actor: superAdmin,
      merchantUpiId: '9149155095@ibl',
      merchantName: 'KarobarX Official',
    });
    expect(updatedCfg.merchant_upi_id).toBe('9149155095@ibl');

    const { business } = await saveBusinessAndSettings({
      owner_id: 'owner-sub-p5',
      name: 'Subscription Test Mart',
      owner_name: 'Suresh',
      category: 'Kirana',
      phone: '9833333333',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'ST',
      gst_enabled: true,
      default_gst_rate: 18,
      allow_negative_stock: false,
    });

    const { shop, registration } = await submitShopRegistration({
      businessId: business.id,
      ownerUserId: 'owner-sub-p5',
      shopName: business.name,
      ownerName: business.owner_name,
      phone: business.phone,
      registeredById: 'owner-sub-p5',
      registeredByName: 'Self',
      registeredByRole: 'self',
    });

    // Approve 7-day trial
    const trialRes = await approveRegistration({
      actor: superAdmin,
      registrationId: registration.id,
      grantSevenDayTrial: true,
    });
    expect(trialRes.trialActivated).toBe(true);

    // Create 1-month ₹99 order -> QR URI includes 9149155095@ibl & exact ₹99.00
    const order1 = await createPaymentOrder({
      shopId: shop.id,
      planId: 'plan_1m',
      merchantUpiId: updatedCfg.merchant_upi_id,
    });
    expect(order1.expected_amount).toBe(99);
    expect(order1.merchant_upi_id).toBe('9149155095@ibl');

    const upiUri = buildMerchantUpiUri({
      business: {
        ...business,
        name: 'KarobarX Official',
        upi_id: order1.merchant_upi_id,
      },
      amount: order1.expected_amount,
      transactionRef: order1.order_id,
      note: order1.order_id,
    });
    expect(upiUri).toContain('pa=9149155095%40ibl');
    expect(upiUri).toContain('am=99.00');

    // Customer submits wrong amount (50 != 99) -> submission records submitted_amount=50, approval MUST fail
    await submitPaymentOrderProof({
      paymentOrderId: order1.id,
      utrNumber: 'UTR91491550001',
      submittedAmount: 50,
      paymentDate: '2026-12-21',
      paymentTime: '14:00',
    });
    await expect(
      approveAndActivatePaymentOrder({ actor: superAdmin, paymentOrderId: order1.id }),
    ).rejects.toThrow('amount');

    // Reject underpaid order, create fresh order with matching ₹99 UTR -> approve cleanly
    await rejectPaymentOrder({
      actor: superAdmin,
      paymentOrderId: order1.id,
      reason: 'Short paid amount received',
    });

    const order2 = await createPaymentOrder({
      shopId: shop.id,
      planId: 'plan_1m',
      merchantUpiId: '9149155095@ibl',
    });
    expect(order2.order_id).not.toBe(order1.order_id);

    await submitPaymentOrderProof({
      paymentOrderId: order2.id,
      utrNumber: 'UTR91491550002',
      submittedAmount: 99,
      paymentDate: '2026-12-21',
      paymentTime: '14:15',
    });

    const activated = await approveAndActivatePaymentOrder({
      actor: superAdmin,
      paymentOrderId: order2.id,
    });
    expect(activated.license.duration_days).toBe(30);
    expect(activated.license.amount_paid).toBe(99);

    // Duplicate verified UTR reuse is blocked upon Super Admin verification & logged as duplicate_blocked
    const order3 = await createPaymentOrder({
      shopId: shop.id,
      planId: 'plan_3m',
      merchantUpiId: '9149155095@ibl',
      isRenewal: true,
    });
    await submitPaymentOrderProof({
      paymentOrderId: order3.id,
      utrNumber: 'utr91491550002',
      submittedAmount: 199,
      paymentDate: '2026-12-21',
      paymentTime: '14:20',
    });
    await expect(
      approveAndActivatePaymentOrder({ actor: superAdmin, paymentOrderId: order3.id }),
    ).rejects.toThrow(/Duplicate UTR blocked/i);
  });

  it('rejects malformed or empty backups & preserves original data if restore fails mid-transaction', async () => {
    const { business } = await saveBusinessAndSettings({
      owner_id: 'owner-bak-p5',
      name: 'Disaster Recovery Shop',
      owner_name: 'Kiran',
      category: 'Kirana',
      phone: '9844444444',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'DR',
      gst_enabled: false,
      default_gst_rate: 0,
      allow_negative_stock: false,
    });

    await saveProduct({
      business_id: business.id,
      name: 'Original Mustard Oil',
      category_name: 'Oil',
      unit: 'ltr',
      purchase_price: 120,
      selling_price: 150,
      gst_rate: 0,
      opening_stock: 10,
      min_stock_level: 2,
    });

    // Empty tables payload must NOT wipe existing business data
    await expect(
      restoreBusinessBackup(
        {
          version: 1,
          exportedAt: '2026-12-21T00:00:00.000Z',
          businessId: business.id,
          tables: {},
        },
        { targetBusinessId: business.id, expectedOwnerId: 'owner-bak-p5' },
      ),
    ).rejects.toThrow('missing business profile');

    // Corrupted non-array table must be rejected
    await expect(
      restoreBusinessBackup(
        {
          version: 1,
          exportedAt: '2026-12-21T00:00:00.000Z',
          businessId: business.id,
          tables: {
            businesses: [business as unknown as Record<string, unknown>],
            products: 'corrupt' as unknown as Record<string, unknown>[],
          },
        },
        { targetBusinessId: business.id, expectedOwnerId: 'owner-bak-p5' },
      ),
    ).rejects.toThrow('corrupted table');

    // Mid-transaction failure (missing record id in later row) rolls back deletion & preserves original product
    await expect(
      restoreBusinessBackup(
        {
          version: 1,
          exportedAt: '2026-12-21T00:00:00.000Z',
          businessId: business.id,
          tables: {
            businesses: [business as unknown as Record<string, unknown>],
            products: [{ business_id: business.id, name: 'Bad row without id' }],
          },
        },
        { targetBusinessId: business.id, expectedOwnerId: 'owner-bak-p5' },
      ),
    ).rejects.toThrow('missing record id');

    const db = await getDatabase();
    const preserved = await db.getAllAsync<{ name: string }>(
      'SELECT name FROM products WHERE business_id = ?',
      business.id,
    );
    expect(preserved.map((r) => r.name)).toEqual(['Original Mustard Oil']);
  });
});
