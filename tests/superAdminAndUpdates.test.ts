jest.mock('@/services/supabase', () => ({
  SUPABASE_URL: '',
  SUPABASE_ANON_KEY: '',
  isSupabaseConfigured: false,
  getSupabase: () => null,
}));

import { createInMemoryTestDb } from './helpers/sqliteTestDb';
import { __setTestDatabase, getDatabase } from '@/database/sqlite';
import {
  approveAndActivatePaymentOrder,
  approveRegistration,
  createPaymentOrder,
  createSupportTicket,
  findDuplicateUtrOrders,
  getAdminDashboardMetrics,
  getCurrentActiveAppRelease,
  getRenewalDashboardSummary,
  listAuditLogs,
  listPricingPlans,
  listRegistrationsBySalesman,
  manuallyExtendLicense,
  publishAppRelease,
  rejectPaymentOrder,
  replySupportTicket,
  rollbackToAppRelease,
  setLicenseSuspension,
  setShopAccountStatus,
  submitPaymentOrderProof,
  submitShopRegistration,
  updatePricingPlanPrice,
  updateReleaseStatus,
  type AdminActor,
} from '@/database/repositories/adminRepo';
import {
  applyCompatibleOtaUpdate,
  compareSemVer,
  evaluateReleaseAgainstInstalled,
  isValidApkDownloadUrl,
} from '@/services/appUpdateService';
import {
  canRolePerform,
  computeRenewalDates,
  evaluateShopEntitlement,
  OFFICIAL_PRIVATE_PLANS,
} from '@/services/licensingService';
import { useAdminStore } from '@/stores/adminStore';

const SUPER_ADMIN: AdminActor = {
  id: 'admin-1',
  label: 'KarobarX Super Admin',
  role: 'super_admin',
};

const SALESMAN: AdminActor = {
  id: 'sales-1',
  label: 'Amit Salesman',
  role: 'salesman',
};

const SHOPKEEPER: AdminActor = {
  id: 'shopkeeper-1',
  label: 'Normal Shopkeeper',
  role: 'shopkeeper',
};

describe('KarobarX Super Admin, Licensing, UTR Protection & Centralized Updates', () => {
  beforeEach(() => {
    createInMemoryTestDb();
    useAdminStore.getState().clearAdminSession();
  });

  afterEach(() => {
    useAdminStore.getState().clearAdminSession();
    __setTestDatabase(null);
  });

  describe('Admin Security & Role Isolation', () => {
    it('blocks normal shopkeeper and salesman from privileged Super Admin actions', async () => {
      expect(canRolePerform('shopkeeper', 'view_admin_dashboard')).toBe(false);
      expect(canRolePerform('shopkeeper', 'approve_payment')).toBe(false);
      expect(canRolePerform('salesman', 'submit_registration')).toBe(true);
      expect(canRolePerform('salesman', 'view_own_registrations')).toBe(true);
      expect(canRolePerform('salesman', 'approve_payment')).toBe(false);
      expect(canRolePerform('salesman', 'activate_license')).toBe(false);
      expect(canRolePerform('salesman', 'change_pricing')).toBe(false);
      expect(canRolePerform('salesman', 'suspend_shop')).toBe(false);

      const { shop, registration } = await submitShopRegistration({
        shopName: 'Ramesh Kirana',
        ownerName: 'Ramesh',
        phone: '9876543210',
        registeredById: SALESMAN.id,
        registeredByName: SALESMAN.label,
        registeredByRole: 'salesman',
      });

      const salesmanRegs = await listRegistrationsBySalesman(SALESMAN.id);
      expect(salesmanRegs.map((r) => r.id)).toEqual([registration.id]);

      await expect(
        approveRegistration({ actor: SALESMAN, registrationId: registration.id }),
      ).rejects.toThrow('Forbidden');

      const order = await createPaymentOrder({
        shopId: shop.id,
        planId: 'plan_1y',
        merchantUpiId: 'karobarx.official@upi',
      });
      await submitPaymentOrderProof({
        paymentOrderId: order.id,
        utrNumber: 'UTR9988776655',
        submittedAmount: 499,
        paymentDate: '2026-12-20',
        paymentTime: '14:30',
      });

      await expect(
        approveAndActivatePaymentOrder({ actor: SALESMAN, paymentOrderId: order.id }),
      ).rejects.toThrow('Forbidden');
      await expect(
        approveAndActivatePaymentOrder({ actor: SHOPKEEPER, paymentOrderId: order.id }),
      ).rejects.toThrow('Forbidden');
      await expect(
        updatePricingPlanPrice({ actor: SALESMAN, planId: 'plan_1m', newPriceInr: 149 }),
      ).rejects.toThrow('Forbidden');
    });

    it('detects session expiration accurately', () => {
      const store = useAdminStore.getState();
      const issued = Date.now();
      store.setSession({
        userId: 'admin-1',
        email: 'admin@karobarx.in',
        fullName: 'Super Admin',
        role: 'super_admin',
        isSandboxMode: true,
        issuedAt: new Date(issued).toISOString(),
        expiresAt: new Date(issued + 60_000).toISOString(),
      });
      expect(store.isSessionExpired(issued + 10_000)).toBe(false);
      expect(store.isSessionExpired(issued + 65_000)).toBe(true);
    });
  });

  describe('Pricing, Registration Duplicate Detection & Trial Anti-Reset', () => {
    it('seeds exact official Private Version pricing plans and isolates price edits from existing orders', async () => {
      const plans = await listPricingPlans();
      expect(plans.map((p) => ({ code: p.code, days: p.duration_days, price: p.price_inr }))).toEqual(
        OFFICIAL_PRIVATE_PLANS.map((p) => ({ code: p.code, days: p.duration_days, price: p.price_inr })),
      );

      const { shop } = await submitShopRegistration({
        shopName: 'Anil Electronics',
        ownerName: 'Anil',
        phone: '9811112222',
      });

      // Customer creates order at ₹499 before price update
      const orderBefore = await createPaymentOrder({
        shopId: shop.id,
        planId: 'plan_1y',
        merchantUpiId: 'karobarx.official@upi',
      });
      expect(orderBefore.expected_amount).toBe(499);

      // Admin updates 1 Year price to ₹599 -> existing order MUST stay ₹499, new order gets ₹599
      await updatePricingPlanPrice({
        actor: SUPER_ADMIN,
        planId: 'plan_1y',
        newPriceInr: 599,
      });

      const orderAfter = await createPaymentOrder({
        shopId: shop.id,
        planId: 'plan_1y',
        merchantUpiId: 'karobarx.official@upi',
      });
      expect(orderAfter.expected_amount).toBe(599);

      const db = await getDatabase();
      const persistedOld = await db.getFirstAsync<{ expected_amount: number }>(
        'SELECT expected_amount FROM payment_orders WHERE id = ?',
        orderBefore.id,
      );
      expect(persistedOld?.expected_amount).toBe(499);
    });

    it('flags shared mobile numbers for manual review and blocks trial reset on re-registration', async () => {
      const first = await submitShopRegistration({
        shopName: 'Shop Alpha',
        ownerName: 'Mohan',
        phone: '9800001111',
        deviceFingerprint: 'dev-xyz-001',
      });
      expect(first.registration.duplicate_check_status).toBe('clear');

      const approve1 = await approveRegistration({
        actor: SUPER_ADMIN,
        registrationId: first.registration.id,
      });
      expect(approve1.trialActivated).toBe(true);

      // Second shop with same mobile (not auto-rejected; flagged as possible_match for manual review)
      const second = await submitShopRegistration({
        shopName: 'Shop Beta',
        ownerName: 'Mohan',
        phone: '9800001111',
        deviceFingerprint: 'dev-xyz-001',
      });
      expect(second.registration.duplicate_check_status).toBe('possible_match');
      expect(second.registration.status).toBe('pending');

      // Even if approved manually, trial eligibility cannot be reset on same phone/device
      const approve2 = await approveRegistration({
        actor: SUPER_ADMIN,
        registrationId: second.registration.id,
      });
      expect(approve2.trialActivated).toBe(false);
    });
  });

  describe('Manual UPI Payment Orders, Unique Order IDs & Duplicate UTR Protection', () => {
    it('generates sequential unique KX-YYYY-NNNNNN order IDs and rejects duplicate UTR across two ₹499 orders', async () => {
      const { shop: shopA } = await submitShopRegistration({
        shopName: 'Shop A',
        ownerName: 'Owner A',
        phone: '9111111111',
      });
      const { shop: shopB } = await submitShopRegistration({
        shopName: 'Shop B',
        ownerName: 'Owner B',
        phone: '9222222222',
      });

      const orderA = await createPaymentOrder({
        shopId: shopA.id,
        planId: 'plan_1y',
        merchantUpiId: 'karobarx.official@upi',
      });
      const orderB = await createPaymentOrder({
        shopId: shopB.id,
        planId: 'plan_1y',
        merchantUpiId: 'karobarx.official@upi',
      });

      const yr = new Date().getUTCFullYear();
      expect(orderA.order_id).toBe(`KX-${yr}-000001`);
      expect(orderB.order_id).toBe(`KX-${yr}-000002`);

      // Both submit the SAME ₹499 UTR
      await submitPaymentOrderProof({
        paymentOrderId: orderA.id,
        utrNumber: '635412890123',
        submittedAmount: 499,
        paymentDate: '2026-12-20',
        paymentTime: '15:00',
      });
      await submitPaymentOrderProof({
        paymentOrderId: orderB.id,
        utrNumber: '6354-1289-0123', // formatted differently, normalizes identically
        submittedAmount: 499,
        paymentDate: '2026-12-20',
        paymentTime: '15:02',
      });

      const dupMatchesForA = await findDuplicateUtrOrders('635412890123', orderA.id);
      expect(dupMatchesForA.map((m) => m.id)).toEqual([orderB.id]);

      // Admin verifies Shop A actually sent ₹499 and approves Order A
      const activated = await approveAndActivatePaymentOrder({
        actor: SUPER_ADMIN,
        paymentOrderId: orderA.id,
      });
      expect(activated.license.duration_days).toBe(365);

      // Re-clicking approve on Order A is rejected (prevents duplicate license activation)
      await expect(
        approveAndActivatePaymentOrder({ actor: SUPER_ADMIN, paymentOrderId: orderA.id }),
      ).rejects.toThrow('already been verified');

      // Approving Order B with the same normalized UTR MUST fail
      await expect(
        approveAndActivatePaymentOrder({ actor: SUPER_ADMIN, paymentOrderId: orderB.id }),
      ).rejects.toThrow('Duplicate UTR blocked');
    });

    it('rejects wrong amount orders and allows rejecting unmatched payment orders', async () => {
      const { shop } = await submitShopRegistration({
        shopName: 'Mismatch Shop',
        ownerName: 'Karan',
        phone: '9333333333',
      });
      const ord = await createPaymentOrder({
        shopId: shop.id,
        planId: 'plan_6m', // ₹299
        merchantUpiId: 'karobarx.official@upi',
      });
      await submitPaymentOrderProof({
        paymentOrderId: ord.id,
        utrNumber: 'UTR299MISMATCH',
        submittedAmount: 199,
        paymentDate: '2026-12-20',
        paymentTime: '15:10',
      });

      await expect(
        approveAndActivatePaymentOrder({ actor: SUPER_ADMIN, paymentOrderId: ord.id }),
      ).rejects.toThrow('Amount mismatch');

      await rejectPaymentOrder({
        actor: SUPER_ADMIN,
        paymentOrderId: ord.id,
        reason: 'Paid ₹199 instead of ₹299',
      });

      await expect(
        approveAndActivatePaymentOrder({ actor: SUPER_ADMIN, paymentOrderId: ord.id }),
      ).rejects.toThrow('Rejected payment order');
    });
  });

  describe('License Validity & Renewal Stacking Rules', () => {
    it('adds active renewal after existing expiry, restarts expired plan from approval date, and handles multiple renewals', async () => {
      // Pure unit check on exact dates from specification:
      // Existing expiry: 2027-01-20, Customer purchases 1Y on 2027-01-10 -> starts 2027-01-20
      const activeRenewal = computeRenewalDates({
        existingExpiryIso: '2027-01-20T00:00:00.000Z',
        existingStatus: 'active',
        durationDays: 365,
        nowIso: '2027-01-10T10:00:00.000Z',
        isRenewal: true,
      });
      expect(activeRenewal.renewalMode).toBe('active_stack');
      expect(activeRenewal.startDate).toBe('2027-01-20T00:00:00.000Z');
      expect(activeRenewal.expiryDate).toBe('2028-01-20T00:00:00.000Z');

      // Expired plan restarts from approval date
      const expiredRenewal = computeRenewalDates({
        existingExpiryIso: '2026-12-01T00:00:00.000Z',
        existingStatus: 'expired',
        durationDays: 90,
        nowIso: '2026-12-20T12:00:00.000Z',
        isRenewal: true,
      });
      expect(expiredRenewal.renewalMode).toBe('expired_restart');
      expect(expiredRenewal.startDate).toBe('2026-12-20T12:00:00.000Z');

      // End-to-end SQLite multiple renewal stacking: 30d + 90d = +120d cumulative
      const { shop } = await submitShopRegistration({
        shopName: 'Stacked Renewals Store',
        ownerName: 'Sita',
        phone: '9444444444',
      });

      const o1 = await createPaymentOrder({ shopId: shop.id, planId: 'plan_1m', merchantUpiId: 'karobarx@upi' });
      await submitPaymentOrderProof({
        paymentOrderId: o1.id,
        utrNumber: 'UTRSTACK00001',
        submittedAmount: 99,
        paymentDate: '2026-12-20',
        paymentTime: '11:00',
      });
      const r1 = await approveAndActivatePaymentOrder({ actor: SUPER_ADMIN, paymentOrderId: o1.id });

      const o2 = await createPaymentOrder({ shopId: shop.id, planId: 'plan_3m', merchantUpiId: 'karobarx@upi', isRenewal: true });
      await submitPaymentOrderProof({
        paymentOrderId: o2.id,
        utrNumber: 'UTRSTACK00002',
        submittedAmount: 199,
        paymentDate: '2026-12-20',
        paymentTime: '11:05',
      });
      const r2 = await approveAndActivatePaymentOrder({ actor: SUPER_ADMIN, paymentOrderId: o2.id });

      expect(r2.renewal.renewal_mode).toBe('active_stack');
      expect(r2.license.start_date).toBe(r1.license.expiry_date);
      const totalMs = Date.parse(r2.license.expiry_date) - Date.parse(r1.license.start_date);
      expect(Math.round(totalMs / (24 * 60 * 60 * 1000))).toBe(120);

      // Manual extension & suspension preserve data
      await manuallyExtendLicense({
        actor: SUPER_ADMIN,
        licenseId: r2.license.id,
        extraDays: 15,
        reason: 'Festival bonus extension',
      });
      await setLicenseSuspension({
        actor: SUPER_ADMIN,
        licenseId: r2.license.id,
        suspend: true,
        reason: 'Policy review',
      });
      const ent = evaluateShopEntitlement(shop, { ...r2.license, status: 'suspended' });
      expect(ent.canUsePaidModules).toBe(false);
      expect(ent.preservesData).toBe(true);
      expect(ent.canAccessBillingAndSupport).toBe(true);

      const summary = await getRenewalDashboardSummary();
      expect(summary.renewals.length).toBeGreaterThanOrEqual(3);
    });
  });

  describe('Centralized App Updates, Rollback & OTA Compatibility', () => {
    it('evaluates optional, mandatory, disabled, rollback, APK URL & OTA compatibility rules', async () => {
      expect(compareSemVer('1.0.0', '1.1.0')).toBe(-1);
      expect(compareSemVer('1.2.0', '1.1.9')).toBe(1);
      expect(isValidApkDownloadUrl('https://releases.karobarx.in/karobarx-1.1.0.apk')).toBe(true);
      expect(isValidApkDownloadUrl('http://insecure.example.com/app.apk')).toBe(false);

      await expect(
        publishAppRelease({
          actor: SUPER_ADMIN,
          version: '1.1.0',
          minSupportedVersion: '1.0.0',
          runtimeVersion: '1.0.0',
          releaseChannel: 'apk',
          updateType: 'optional',
          apkUrl: 'http://bad-url.example/app.apk',
          releaseNotes: 'Invalid http URL',
        }),
      ).rejects.toThrow('valid official HTTPS');

      const relOptional = await publishAppRelease({
        actor: SUPER_ADMIN,
        version: '1.1.0',
        minSupportedVersion: '1.0.0',
        runtimeVersion: '1.0.0',
        releaseChannel: 'apk',
        updateType: 'optional',
        apkUrl: 'https://releases.karobarx.in/karobarx-1.1.0.apk',
        apkSizeLabel: '41 MB',
        releaseNotes: 'Faster POS billing',
      });

      const evalOpt = evaluateReleaseAgainstInstalled(relOptional, {
        version: '1.0.0',
        runtimeVersion: '1.0.0',
        otaChannel: 'production',
        otaUpdatesEnabled: true,
        isExpoGo: false,
      });
      expect(evalOpt.status).toBe('optional');
      expect(evalOpt.requiresNativeApk).toBe(true);

      // Publish incompatible native OTA attempt -> blocked by runtime check
      const relBadOta = await publishAppRelease({
        actor: SUPER_ADMIN,
        version: '1.2.0',
        minSupportedVersion: '1.2.0',
        runtimeVersion: '2.0.0',
        releaseChannel: 'ota',
        otaChannel: 'production',
        updateType: 'mandatory',
        apkUrl: 'https://releases.karobarx.in/karobarx-1.2.0.apk',
        releaseNotes: 'Major native SDK update',
        requiresNativeApk: false,
      });

      const evalMand = evaluateReleaseAgainstInstalled(relBadOta, {
        version: '1.0.0',
        runtimeVersion: '1.0.0',
        otaChannel: 'production',
        otaUpdatesEnabled: true,
        isExpoGo: false,
      });
      expect(evalMand.status).toBe('mandatory');
      expect(evalMand.canApplyOta).toBe(false);

      const otaCheck = await applyCompatibleOtaUpdate(relBadOta);
      expect(otaCheck.applied).toBe(false);
      expect(otaCheck.message).toContain('Incompatible runtime version');

      // Rollback switches active manifest back to v1.1.0 without error
      await rollbackToAppRelease({
        actor: SUPER_ADMIN,
        targetReleaseId: relOptional.id,
        reason: 'Regression in 1.2.0 login screen',
      });
      const activeAfterRollback = await getCurrentActiveAppRelease();
      expect(activeAfterRollback?.version).toBe('1.1.0');

      // Disable active release -> clients evaluate up_to_date / no update prompt
      await updateReleaseStatus({
        actor: SUPER_ADMIN,
        releaseId: relOptional.id,
        action: 'disable',
        reason: 'Pause rollout',
      });
      expect(await getCurrentActiveAppRelease()).toBeNull();
    });
  });

  describe('Support Tickets, Dashboard Metrics & Immutable Audit Logs', () => {
    it('tracks support replies, real dashboard metrics, shop suspension, and immutable audit entries', async () => {
      const { shop } = await submitShopRegistration({
        shopName: 'Support Shop',
        ownerName: 'Vikram',
        phone: '9555555555',
      });

      const ticket = await createSupportTicket({
        shopId: shop.id,
        shopName: shop.shop_name,
        customerName: shop.owner_name,
        phone: shop.phone,
        category: 'Billing / Payment',
        message: 'UTR pending check',
      });
      await replySupportTicket({
        actor: SUPER_ADMIN,
        ticketId: ticket.id,
        reply: 'Verified and resolved.',
        markResolved: true,
      });

      await setShopAccountStatus({
        actor: SUPER_ADMIN,
        shopId: shop.id,
        status: 'suspended',
        reason: 'Temporary verification hold',
      });

      const metrics = await getAdminDashboardMetrics({ preset: 'today' });
      expect(metrics.totalShops).toBe(1);
      expect(metrics.suspendedShops).toBe(1);
      expect(metrics.openSupportTickets).toBe(0);

      const logs = await listAuditLogs(20);
      expect(logs.some((l) => l.action === 'support_ticket_replied')).toBe(true);
      expect(logs.some((l) => l.action === 'shop_suspended')).toBe(true);
    });
  });
});
