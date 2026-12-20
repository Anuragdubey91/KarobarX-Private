import { createInMemoryTestDb } from './helpers/sqliteTestDb';
import { __setTestDatabase } from '@/database/sqlite';
import {
  getBusinessSettings,
  listBusinessesByOwner,
  saveBusinessAndSettings,
} from '@/database/repositories/businessRepo';
import { saveCustomer } from '@/database/repositories/customerRepo';
import { saveProduct } from '@/database/repositories/productRepo';
import { getDashboardSummary } from '@/database/repositories/reportsRepo';
import {
  createSale,
  getSaleDetails,
  reconcilePendingUpiPayment,
} from '@/database/repositories/salesRepo';
import { paymentSettingsSchema } from '@/features/validation/schemas';
import { switchActiveBusiness } from '@/services/authService';
import {
  assertMerchantUpiConfigured,
  buildMerchantUpiUri,
  buildUpiQrMatrix,
  checkMerchantGatewayVerification,
  generateUpiTransactionRef,
  isValidUpiVpa,
} from '@/services/upiService';
import { useAuthStore } from '@/stores/authStore';

describe('Individual Merchant UPI Payment System', () => {
  const ownerId = '33333333-3333-4333-8333-333333333333';

  beforeEach(() => {
    createInMemoryTestDb();
    useAuthStore.getState().setUser(
      {
        id: ownerId,
        email: 'owner@shop.in',
        fullName: 'Ramesh Owner',
      },
      true,
    );
  });

  afterEach(() => {
    useAuthStore.getState().clearSession();
    __setTestDatabase(null);
  });

  it('validates individual merchant UPI VPAs and blocks central KarobarX VPAs', () => {
    expect(isValidUpiVpa('shop@upi')).toBe(true);
    expect(isValidUpiVpa('sharma.kirana@okicici')).toBe(true);
    expect(isValidUpiVpa('karobarx@okicici')).toBe(false);
    expect(isValidUpiVpa('invalid-vpa')).toBe(false);

    const centralAttempt = paymentSettingsSchema.safeParse({
      upi_id: 'karobarx@upi',
      upi_merchant_name: 'Sharma Store',
      preferred_payment_method: 'upi',
      default_upi_option: 'dynamic_qr',
    });
    expect(centralAttempt.success).toBe(false);

    const validMerchant = paymentSettingsSchema.safeParse({
      upi_id: 'shop@upi',
      upi_merchant_name: 'Sharma Kirana',
      preferred_payment_method: 'upi',
      default_upi_option: 'dynamic_qr',
    });
    expect(validMerchant.success).toBe(true);
  });

  it('generates dynamic UPI URI & QR matrix using only the active business UPI ID', async () => {
    const { business, settings } = await saveBusinessAndSettings({
      id: 'aaaa1111-1111-4111-8111-111111111111',
      owner_id: ownerId,
      name: 'Alpha Kirana',
      owner_name: 'Ramesh',
      category: 'Kirana',
      phone: '9876543210',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'AK',
      gst_enabled: false,
      default_gst_rate: 0,
      allow_negative_stock: false,
      upi_id: 'shop@upi',
      upi_merchant_name: 'Alpha Kirana Merchant',
      preferred_payment_method: 'upi',
      default_upi_option: 'dynamic_qr',
    });

    const loadedSettings = await getBusinessSettings(business.id);
    expect(loadedSettings?.upi_merchant_name).toBe('Alpha Kirana Merchant');
    expect(loadedSettings?.preferred_payment_method).toBe('upi');
    expect(loadedSettings?.default_upi_option).toBe('dynamic_qr');

    const ref = generateUpiTransactionRef('AK0001');
    const uri = buildMerchantUpiUri({
      business,
      settings,
      amount: 467,
      transactionRef: ref,
      note: 'Invoice AK-0001',
    });

    expect(uri.startsWith('upi://pay?')).toBe(true);
    expect(uri).toContain('pa=shop%40upi');
    expect(uri).toContain('pn=Alpha%20Kirana%20Merchant');
    expect(uri).toContain('am=467.00');
    expect(uri).toContain(`tr=${ref}`);
    expect(uri).toContain('cu=INR');

    const qr = buildUpiQrMatrix(uri);
    expect(qr.size).toBeGreaterThanOrEqual(21);
    expect(qr.modules.length).toBe(qr.size * qr.size);
  });

  it('keeps scanned UPI QR bills as Pending until confirmed and reconciles accurately', async () => {
    const { business } = await saveBusinessAndSettings({
      id: 'bbbb1111-1111-4111-8111-111111111111',
      owner_id: ownerId,
      name: 'Beta Textiles',
      owner_name: 'Suresh',
      category: 'Garments',
      phone: '9876500000',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'BT',
      gst_enabled: false,
      default_gst_rate: 0,
      allow_negative_stock: false,
      upi_id: 'betatextiles@okaxis',
    });

    const shirt = await saveProduct({
      business_id: business.id,
      category_name: 'Apparel',
      name: 'Cotton Shirt',
      unit: 'pcs',
      purchase_price: 300,
      selling_price: 467,
      gst_rate: 0,
      opening_stock: 10,
      min_stock_level: 2,
    });

    // Unconfigured gateway must NOT claim automatic verification
    const gw = await checkMerchantGatewayVerification({
      businessId: business.id,
      upiVpa: 'betatextiles@okaxis',
      transactionRef: 'KXTEST467',
      amount: 467,
    });
    expect(gw.available).toBe(false);
    expect(gw.verified).toBe(false);
    expect(gw.status).toBe('pending');

    // Walk-in customer scans QR, payment kept Pending -> bill MUST stay unpaid!
    const created = await createSale({
      businessId: business.id,
      customerName: 'Walk-in Customer',
      items: [
        {
          productId: shirt.id,
          productName: shirt.name,
          unit: shirt.unit,
          quantity: 1,
          unitPrice: 467,
          purchaseCost: 300,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 467,
      paymentMethod: 'upi',
      upiVpa: business.upi_id,
      upiTrRef: 'KXBT0001TEST',
      referenceNo: 'KXBT0001TEST',
      paymentVerificationStatus: 'pending',
    });

    expect(created.sale.total_amount).toBe(467);
    expect(created.sale.paid_amount).toBe(0);
    expect(created.sale.due_amount).toBe(467);
    expect(created.sale.payment_status).toBe('unpaid');
    expect(created.payments[0].verification_status).toBe('pending');
    expect(created.payments[0].upi_vpa).toBe('betatextiles@okaxis');

    // Pending UPI MUST NOT count as collected UPI cash flow yet
    const dashBefore = await getDashboardSummary(business.id);
    expect(dashBefore.todayUpiCollection).toBe(0);

    // Shopkeeper checks bank SMS and manually reconciles with UTR
    await reconcilePendingUpiPayment({
      businessId: business.id,
      saleId: created.sale.id,
      paymentId: created.payments[0].id,
      action: 'manual_confirm',
      utrReference: '432910998811',
      staffName: 'Suresh',
    });

    const reconciled = await getSaleDetails(created.sale.id);
    expect(reconciled?.sale.paid_amount).toBe(467);
    expect(reconciled?.sale.due_amount).toBe(0);
    expect(reconciled?.sale.payment_status).toBe('paid');
    expect(reconciled?.payments[0].verification_status).toBe('verified');
    expect(reconciled?.payments[0].verified_by).toBe('manual_cashier');
    expect(reconciled?.payments[0].reference_no).toBe('432910998811');

    const dashAfter = await getDashboardSummary(business.id);
    expect(dashAfter.todayUpiCollection).toBe(467);

    // Duplicate UTR guard: reusing '432910998811' on a second bill must fail
    const secondPending = await createSale({
      businessId: business.id,
      customerName: 'Walk-in Customer',
      items: [
        {
          productId: shirt.id,
          productName: shirt.name,
          unit: shirt.unit,
          quantity: 1,
          unitPrice: 467,
          purchaseCost: 300,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 467,
      paymentMethod: 'upi',
      upiVpa: business.upi_id,
      upiTrRef: 'KXBT0002DUP',
      referenceNo: 'KXBT0002DUP',
      paymentVerificationStatus: 'pending',
    });

    await expect(
      reconcilePendingUpiPayment({
        businessId: business.id,
        saleId: secondPending.sale.id,
        paymentId: secondPending.payments[0].id,
        action: 'manual_confirm',
        utrReference: '432910998811',
      }),
    ).rejects.toThrow(/Duplicate UTR/);

    // Cancelling/expiring unpaid UPI keeps second bill unpaid
    await reconcilePendingUpiPayment({
      businessId: business.id,
      saleId: secondPending.sale.id,
      paymentId: secondPending.payments[0].id,
      action: 'cancel_pending',
      notes: 'QR payment expired',
    });
    const afterCancel = await getSaleDetails(secondPending.sale.id);
    expect(afterCancel?.sale.payment_status).toBe('unpaid');
    expect(afterCancel?.payments[0].amount).toBe(0);
  });

  it('isolates UPI IDs and payment settings cleanly across multiple businesses when switching', async () => {
    const shopA = await saveBusinessAndSettings({
      id: 'cccc1111-1111-4111-8111-111111111111',
      owner_id: ownerId,
      name: 'Shop Alpha',
      owner_name: 'Ramesh',
      category: 'Grocery',
      phone: '9800000001',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'SA',
      gst_enabled: true,
      default_gst_rate: 5,
      allow_negative_stock: false,
      upi_id: 'alpha.store@okicici',
    });

    const shopB = await saveBusinessAndSettings({
      id: 'dddd1111-1111-4111-8111-111111111111',
      owner_id: ownerId,
      name: 'Shop Beta',
      owner_name: 'Ramesh',
      category: 'Electronics',
      phone: '9800000002',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'SB',
      gst_enabled: true,
      default_gst_rate: 18,
      allow_negative_stock: false,
      upi_id: 'beta.elec@ybl',
    });

    const owned = await listBusinessesByOwner(ownerId);
    expect(owned.length).toBe(2);

    await switchActiveBusiness(shopA.business.id);
    expect(assertMerchantUpiConfigured(useAuthStore.getState().business)).toBe('alpha.store@okicici');

    await switchActiveBusiness(shopB.business.id);
    const activeBiz = useAuthStore.getState().business;
    expect(activeBiz?.id).toBe(shopB.business.id);
    expect(assertMerchantUpiConfigured(activeBiz)).toBe('beta.elec@ybl');

    const uriB = buildMerchantUpiUri({
      business: activeBiz!,
      settings: useAuthStore.getState().businessSettings,
      amount: 199,
      transactionRef: 'KXBETA199',
    });
    expect(uriB).toContain('pa=beta.elec%40ybl');
    expect(uriB).not.toContain('alpha.store');
  });

  it('supports manual UPI verification without mandatory UTR, stores MANUAL/staffId/timestamp, and preserves partial split balances', async () => {
    const { business } = await saveBusinessAndSettings({
      id: 'eeee1111-1111-4111-8111-111111111111',
      owner_id: ownerId,
      name: 'Manual Kirana',
      owner_name: 'Vikram',
      category: 'Kirana',
      phone: '9800000009',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'MK',
      gst_enabled: false,
      default_gst_rate: 0,
      allow_negative_stock: false,
      upi_id: 'vikram@okicici',
    });

    const prod = await saveProduct({
      business_id: business.id,
      category_name: 'Grocery',
      name: 'Ghee 1L',
      unit: 'pcs',
      purchase_price: 700,
      selling_price: 1000,
      gst_rate: 0,
      opening_stock: 5,
      min_stock_level: 1,
    });

    const customer = await saveCustomer({
      business_id: business.id,
      name: 'Meena Patel',
      phone: '9811122233',
    });

    // Split ₹1,000 invoice: Cash ₹300 + Pending UPI ₹500 + Udhaar ₹200
    const splitBill = await createSale({
      businessId: business.id,
      customerId: customer.id,
      customerName: customer.name,
      items: [
        {
          productId: prod.id,
          productName: prod.name,
          unit: prod.unit,
          quantity: 1,
          unitPrice: 1000,
          purchaseCost: 700,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 800,
      paymentMethod: 'cash',
      payments: [
        { method: 'cash', amount: 300, verificationStatus: 'verified' },
        {
          method: 'upi',
          amount: 500,
          upiVpa: 'vikram@okicici',
          upiTrRef: 'KXMK500PENDING',
          verificationStatus: 'pending',
        },
      ],
    });

    // Only verified ₹300 cash is counted as paid; ₹700 remains due
    expect(splitBill.sale.paid_amount).toBe(300);
    expect(splitBill.sale.due_amount).toBe(700);
    expect(splitBill.sale.payment_status).toBe('partial');

    const pendingUpiLeg = splitBill.payments.find((p) => p.payment_method === 'upi')!;
    expect(pendingUpiLeg.verification_status).toBe('pending');

    // Shopkeeper verifies ₹500 in banking app manually WITHOUT entering UTR (optional UTR)
    await reconcilePendingUpiPayment({
      businessId: business.id,
      saleId: splitBill.sale.id,
      paymentId: pendingUpiLeg.id,
      action: 'manual_confirm',
      staffId: 'staff-cashier-99',
      staffName: 'Raju Cashier',
    });

    const afterManual = await getSaleDetails(splitBill.sale.id);
    const verifiedUpi = afterManual?.payments.find((p) => p.id === pendingUpiLeg.id);

    // Zero fee, paid=800, due=200 still partial (Udhaar ₹200 remains unpaid!)
    expect(afterManual?.sale.total_amount).toBe(1000);
    expect(afterManual?.sale.paid_amount).toBe(800);
    expect(afterManual?.sale.due_amount).toBe(200);
    expect(afterManual?.sale.payment_status).toBe('partial');

    expect(verifiedUpi?.verification_status).toBe('verified');
    expect(verifiedUpi?.verification_method).toBe('MANUAL');
    expect(verifiedUpi?.verified_by_staff_id).toBe('staff-cashier-99');
    expect(verifiedUpi?.verified_at).toBeTruthy();
    expect(verifiedUpi?.reference_no).toBeNull();
    expect(verifiedUpi?.notes).toContain('Manually Verified by Shopkeeper');
    expect(afterManual?.auditLogs.some((a) => a.summary.includes('Manually Verified by Shopkeeper'))).toBe(true);

    // Duplicate manual confirmation attempt on same payment must fail
    await expect(
      reconcilePendingUpiPayment({
        businessId: business.id,
        saleId: splitBill.sale.id,
        paymentId: pendingUpiLeg.id,
        action: 'manual_confirm',
        staffId: 'staff-cashier-99',
      }),
    ).rejects.toThrow(/already been verified/);
  });
});
