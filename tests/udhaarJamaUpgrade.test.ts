import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';
import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import { getCustomerById, saveCustomer } from '@/database/repositories/customerRepo';
import {
  addCustomerKhataEntry,
  listCustomerLedger,
  reconcilePendingCustomerJama,
  recordCustomerUdhaarJama,
} from '@/database/repositories/khataRepo';
import { getBusinessReport } from '@/database/repositories/reportsRepo';
import {
  getDueOutboxItems,
  getPendingOutboxCount,
  markOutboxItemSynced,
} from '@/database/repositories/syncRepo';
import { runBusinessInsightQuery } from '@/services/insightsEngine';
import { buildUdhaarReceiptShareMessage } from '@/services/pdfService';
import { buildMerchantUpiUri, buildUpiQrMatrix } from '@/services/upiService';
import type { Business, BusinessSettings } from '@/types/database';

describe('KarobarX Udhaar Jama Payment System Upgrade', () => {
  let business: Business;
  let settings: BusinessSettings;

  beforeEach(async () => {
    createInMemoryTestDb();
    const res = await saveBusinessAndSettings({
      owner_id: 'owner-udhaar-1111-4111-8111-111111111111',
      name: 'Sharma Kirana Store',
      owner_name: 'Ramesh Sharma',
      category: 'Grocery',
      phone: '9876500001',
      currency: 'INR',
      financial_year: '2026-27',
      invoice_prefix: 'SK',
      gst_enabled: true,
      default_gst_rate: 5,
      allow_negative_stock: false,
      upi_id: 'sharma.kirana@okicici',
      upi_merchant_name: 'Sharma Kirana',
      preferred_payment_method: 'upi',
      default_upi_option: 'dynamic_qr',
    });
    business = res.business;
    settings = res.settings;
  });

  afterEach(() => {
    teardownTestDb();
  });

  it('handles full and partial cash repayment and prevents overpayment above outstanding', async () => {
    const cust = await saveCustomer({
      business_id: business.id,
      name: 'Raju Gupta',
      phone: '9876543210',
    });
    await addCustomerKhataEntry({
      businessId: business.id,
      customerId: cust.id,
      entryType: 'baaki',
      amount: 5000,
      notes: 'Opening credit',
    });

    // Reject overpayment > 5000
    await expect(
      recordCustomerUdhaarJama({
        businessId: business.id,
        customerId: cust.id,
        amount: 5500,
        paymentMethod: 'cash',
      }),
    ).rejects.toThrow('cannot exceed total outstanding udhaar');

    // Partial cash repayment: 5000 - 2000 = 3000
    const partial = await recordCustomerUdhaarJama({
      businessId: business.id,
      customerId: cust.id,
      amount: 2000,
      paymentMethod: 'cash',
      staffId: 'staff-1',
      staffName: 'Ramesh Owner',
    });
    expect(partial.previous_balance).toBe(5000);
    expect(partial.balance_after).toBe(3000);
    expect(partial.verification_status).toBe('verified');
    expect((await getCustomerById(cust.id))?.current_balance).toBe(3000);

    // Full settlement of remaining 3000 -> 0
    const full = await recordCustomerUdhaarJama({
      businessId: business.id,
      customerId: cust.id,
      amount: 3000,
      paymentMethod: 'cash',
      staffId: 'staff-1',
      staffName: 'Ramesh Owner',
    });
    expect(full.previous_balance).toBe(3000);
    expect(full.balance_after).toBe(0);
    expect((await getCustomerById(cust.id))?.current_balance).toBe(0);

    // Receipt text contains required metadata
    const receiptText = buildUdhaarReceiptShareMessage({
      business,
      customerName: cust.name,
      customerPhone: cust.phone,
      entry: partial,
    });
    expect(receiptText).toContain('Sharma Kirana Store');
    expect(receiptText).toContain('Raju Gupta');
    expect(receiptText).toContain('5,000.00');
    expect(receiptText).toContain('3,000.00');
    expect(receiptText).toContain('CASH');
  });

  it('generates merchant-specific UPI QR, keeps pending UPI from reducing balance, reconciles once, and blocks duplicates', async () => {
    const cust = await saveCustomer({
      business_id: business.id,
      name: 'Anita Verma',
      phone: '9988776655',
    });
    await addCustomerKhataEntry({
      businessId: business.id,
      customerId: cust.id,
      entryType: 'baaki',
      amount: 5000,
    });

    // Generate merchant dynamic UPI QR for ₹2,000 partial UPI repayment
    const upiUri = buildMerchantUpiUri({
      business,
      settings,
      amount: 2000,
      transactionRef: 'JAMA-TEST-01',
      note: 'Udhaar Jama - Anita Verma',
    });
    expect(upiUri).toContain('pa=sharma.kirana%40okicici');
    expect(upiUri).toContain('am=2000.00');
    expect(upiUri).toContain('tr=JAMA-TEST-01');
    const matrix = buildUpiQrMatrix(upiUri);
    expect(matrix.size).toBeGreaterThan(15);

    // 1. Save UPI payment as PENDING verification
    const pendingEntry = await recordCustomerUdhaarJama({
      businessId: business.id,
      customerId: cust.id,
      amount: 2000,
      paymentMethod: 'upi',
      upiVpa: business.upi_id,
      upiTrRef: 'JAMA-TEST-01',
      verificationStatus: 'pending',
    });
    expect(pendingEntry.verification_status).toBe('pending');
    expect(pendingEntry.balance_after).toBe(5000);
    // Customer balance MUST NOT decrease while pending!
    expect((await getCustomerById(cust.id))?.current_balance).toBe(5000);

    // Reports & Insights MUST NOT count pending UPI Jama as collected money
    const reportWhilePending = await getBusinessReport(business.id, 'daily');
    expect(reportWhilePending.creditCollected).toBe(0);
    const upiInsightPending = await runBusinessInsightQuery({
      businessId: business.id,
      questionId: 'payments_upi',
    });
    expect(upiInsightPending.primaryValue).toContain('0.00');

    // 2. Manually verify and reconcile once
    const verifiedEntry = await reconcilePendingCustomerJama({
      businessId: business.id,
      ledgerEntryId: pendingEntry.id,
      confirmed: true,
      utr: '435219876543',
      verifiedBy: 'manual_cashier',
      staffId: 'cashier-9',
      staffName: 'Suresh Cashier',
    });
    expect(verifiedEntry.verification_status).toBe('verified');
    expect(verifiedEntry.verification_method).toBe('MANUAL');
    expect(verifiedEntry.verified_by_staff_id).toBe('cashier-9');
    expect(verifiedEntry.verified_at).toBeTruthy();
    expect(verifiedEntry.reference_no).toBe('435219876543');
    expect(verifiedEntry.previous_balance).toBe(5000);
    expect(verifiedEntry.balance_after).toBe(3000);
    expect((await getCustomerById(cust.id))?.current_balance).toBe(3000);

    // Reports & Insights now count the verified ₹2,000
    const reportAfterVerify = await getBusinessReport(business.id, 'daily');
    expect(reportAfterVerify.creditCollected).toBe(2000);
    const upiInsightVerified = await runBusinessInsightQuery({
      businessId: business.id,
      questionId: 'payments_upi',
    });
    expect(upiInsightVerified.primaryValue).toContain('2,000.00');

    // 3. Prevent duplicate confirmation of the exact same pending record
    await expect(
      reconcilePendingCustomerJama({
        businessId: business.id,
        ledgerEntryId: pendingEntry.id,
        confirmed: true,
        utr: '435219876543',
      }),
    ).rejects.toThrow('already been confirmed');
    expect((await getCustomerById(cust.id))?.current_balance).toBe(3000);

    // 4. Full immediate confirmed UPI repayment for remaining ₹3,000 using idempotency key
    const idem = 'jama-upi-full-idem';
    const firstFull = await recordCustomerUdhaarJama({
      businessId: business.id,
      customerId: cust.id,
      amount: 3000,
      paymentMethod: 'upi',
      upiVpa: business.upi_id,
      upiTrRef: 'JAMA-TEST-02',
      referenceNo: '998877665544',
      verificationStatus: 'verified',
      verifiedBy: 'manual_cashier',
      staffName: 'Ramesh Owner',
      idempotencyKey: idem,
    });
    const duplicateRetry = await recordCustomerUdhaarJama({
      businessId: business.id,
      customerId: cust.id,
      amount: 3000,
      paymentMethod: 'upi',
      verificationStatus: 'verified',
      idempotencyKey: idem,
    });
    expect(duplicateRetry.id).toBe(firstFull.id);
    expect((await getCustomerById(cust.id))?.current_balance).toBe(0);

    const ledger = await listCustomerLedger(business.id, cust.id);
    // Baaki + first reconciled Jama + second full Jama = 3 entries (no duplicates)
    expect(ledger).toHaveLength(3);
  });

  it('queues offline cash & card/bank Udhaar Jama in sync outbox and syncs cleanly without duplicates', async () => {
    const cust = await saveCustomer({
      business_id: business.id,
      name: 'Mohan Kirana',
      phone: '9811223344',
    });
    await addCustomerKhataEntry({
      businessId: business.id,
      customerId: cust.id,
      entryType: 'baaki',
      amount: 1500,
    });

    const cardPay = await recordCustomerUdhaarJama({
      businessId: business.id,
      customerId: cust.id,
      amount: 500,
      paymentMethod: 'card',
      referenceNo: 'AUTH-1122',
      staffName: 'Ramesh',
    });
    const bankPay = await recordCustomerUdhaarJama({
      businessId: business.id,
      customerId: cust.id,
      amount: 1000,
      paymentMethod: 'bank',
      referenceNo: 'NEFT-8899',
      staffName: 'Ramesh',
    });
    expect(cardPay.balance_after).toBe(1000);
    expect(bankPay.balance_after).toBe(0);
    expect(cardPay.sync_status).toBe('pending');
    expect(bankPay.sync_status).toBe('pending');

    const pendingBefore = await getPendingOutboxCount(business.id);
    expect(pendingBefore).toBeGreaterThanOrEqual(2);

    const due = await getDueOutboxItems(business.id);
    for (const item of due) {
      await markOutboxItemSynced(item);
    }
    expect(await getPendingOutboxCount(business.id)).toBe(0);
    expect((await getCustomerById(cust.id))?.current_balance).toBe(0);
  });
});
