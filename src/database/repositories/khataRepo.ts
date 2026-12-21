import { getDatabase, withDbTransaction } from '@/database/sqlite';
import { enqueueOutbox } from '@/database/repositories/syncRepo';
import { addMoney, roundMoney, subtractMoney } from '@/features/finance/money';
import { assertActiveSubscriptionEntitlement } from '@/services/entitlementGuard';
import { assertStaffPermission } from '@/services/staffPermissionGuard';
import type {
  CustomerLedgerEntry,
  ExpensePaymentMethod,
  SupplierLedgerEntry,
  UpiVerificationMethod,
  UpiVerificationSource,
} from '@/types/database';
import { generateId, nowIso } from '@/utils/id';

export interface RecordCustomerUdhaarJamaInput {
  businessId: string;
  customerId: string;
  amount: number;
  paymentMethod: ExpensePaymentMethod;
  referenceNo?: string | null;
  upiVpa?: string | null;
  upiTrRef?: string | null;
  verificationStatus?: 'verified' | 'pending';
  verifiedBy?: UpiVerificationSource | null;
  staffId?: string | null;
  staffName?: string | null;
  entryDate?: string;
  notes?: string | null;
  idempotencyKey?: string;
}

export async function recordCustomerUdhaarJama(
  params: RecordCustomerUdhaarJamaInput,
): Promise<CustomerLedgerEntry> {
  assertActiveSubscriptionEntitlement('recording Udhaar Jama payments');
  assertStaffPermission('khata', 'recording Udhaar Jama payments');
  const amount = roundMoney(params.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Payment amount must be greater than zero.');
  }

  const now = nowIso();
  const verStatus: 'verified' | 'pending' =
    params.paymentMethod === 'upi'
      ? params.verificationStatus ?? 'pending'
      : 'verified';

  const cleanRef = params.referenceNo?.trim() || null;
  if (params.paymentMethod === 'card' && cleanRef && cleanRef.length < 4) {
    throw new Error('Card reference must be at least 4 characters (or leave blank).');
  }
  if (params.paymentMethod === 'upi' && verStatus === 'verified' && cleanRef && cleanRef.length < 4) {
    throw new Error('Entered UPI UTR must be at least 4 characters (or leave blank).');
  }

  return withDbTransaction(async (txn) => {
    if (params.idempotencyKey) {
      const existingByIdem = await txn.getFirstAsync<CustomerLedgerEntry>(
        'SELECT * FROM customer_ledger WHERE idempotency_key = ? AND business_id = ?',
        params.idempotencyKey,
        params.businessId,
      );
      if (existingByIdem) {
        return existingByIdem;
      }
    }

    const customer = await txn.getFirstAsync<Record<string, unknown>>(
      'SELECT * FROM customers WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
      params.customerId,
      params.businessId,
    );
    if (!customer) throw new Error('Customer not found.');

    const currentBalance = roundMoney(Number(customer.current_balance ?? 0));
    if (currentBalance <= 0) {
      throw new Error('This customer has no outstanding udhaar due.');
    }
    if (amount - currentBalance > 0.01) {
      throw new Error(
        `Payment amount cannot exceed total outstanding udhaar (${currentBalance.toFixed(2)}).`,
      );
    }

    const effectivePayment = Math.min(currentBalance, amount);
    const isVerified = verStatus === 'verified';
    const nextBalance = isVerified
      ? Math.max(0, subtractMoney(currentBalance, effectivePayment))
      : currentBalance;

    if (isVerified) {
      await txn.runAsync(
        `UPDATE customers SET current_balance = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
        nextBalance,
        now,
        params.customerId,
      );

      await enqueueOutbox(txn, {
        businessId: params.businessId,
        tableName: 'customers',
        recordId: params.customerId,
        operation: 'upsert',
        payload: {
          ...customer,
          current_balance: nextBalance,
          updated_at: now,
          sync_status: undefined,
        },
      });
    }

    const entryId = generateId();
    const idemKey = params.idempotencyKey ?? `cledger:jama:${entryId}`;
    const verSource: UpiVerificationSource | null = isVerified
      ? params.verifiedBy ?? 'manual_cashier'
      : null;
    const verMethod: UpiVerificationMethod | null = isVerified
      ? verSource === 'merchant_gateway'
        ? 'GATEWAY'
        : 'MANUAL'
      : null;

    const entry: CustomerLedgerEntry = {
      id: entryId,
      business_id: params.businessId,
      customer_id: params.customerId,
      entry_type: 'jama',
      direction: 'credit',
      amount: effectivePayment,
      previous_balance: currentBalance,
      balance_after: nextBalance,
      payment_method: params.paymentMethod,
      reference_type: 'khata',
      reference_id: entryId,
      reference_no: cleanRef,
      upi_vpa: params.upiVpa?.trim() || null,
      upi_tr_ref: params.upiTrRef?.trim() || null,
      verification_status: verStatus,
      verification_method: verMethod,
      verified_by: verSource,
      verified_by_staff_id: isVerified ? params.staffId ?? null : null,
      verified_by_name: isVerified ? params.staffName ?? null : null,
      verified_at: isVerified ? now : null,
      entry_date: params.entryDate ?? now,
      notes:
        params.notes?.trim() ||
        (params.paymentMethod === 'upi' && !isVerified
          ? 'UPI QR payment pending verification'
          : `Udhaar Jama (${params.paymentMethod.toUpperCase()})`),
      idempotency_key: idemKey,
      created_at: now,
      updated_at: now,
      sync_status: 'pending',
    };

    await txn.runAsync(
      `INSERT INTO customer_ledger (
        id, business_id, customer_id, entry_type, direction, amount, previous_balance, balance_after,
        payment_method, reference_type, reference_id, reference_no, upi_vpa, upi_tr_ref,
        verification_status, verification_method, verified_by, verified_by_staff_id, verified_by_name, verified_at,
        entry_date, notes, idempotency_key, created_at, updated_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      entry.id,
      entry.business_id,
      entry.customer_id,
      entry.entry_type,
      entry.direction,
      entry.amount,
      entry.previous_balance ?? null,
      entry.balance_after,
      entry.payment_method,
      entry.reference_type,
      entry.reference_id,
      entry.reference_no ?? null,
      entry.upi_vpa ?? null,
      entry.upi_tr_ref ?? null,
      entry.verification_status ?? 'verified',
      entry.verification_method ?? null,
      entry.verified_by ?? null,
      entry.verified_by_staff_id ?? null,
      entry.verified_by_name ?? null,
      entry.verified_at ?? null,
      entry.entry_date,
      entry.notes,
      entry.idempotency_key,
      entry.created_at,
      entry.updated_at,
    );

    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'customer_ledger',
      recordId: entry.id,
      operation: 'upsert',
      idempotencyKey: idemKey,
      payload: { ...entry, sync_status: undefined },
    });

    return entry;
  });
}

export async function reconcilePendingCustomerJama(params: {
  businessId: string;
  ledgerEntryId: string;
  confirmed: boolean;
  utr?: string | null;
  verifiedBy?: UpiVerificationSource;
  staffId?: string | null;
  staffName?: string | null;
}): Promise<CustomerLedgerEntry> {
  assertActiveSubscriptionEntitlement('verifying pending Udhaar Jama payments');
  assertStaffPermission('khata', 'verifying pending Udhaar Jama payments');
  if (!params.confirmed) {
    throw new Error('Keep payment pending until bank/UPI credit is confirmed.');
  }
  const cleanUtr = params.utr?.trim() || null;
  if (cleanUtr && cleanUtr.length < 4) {
    throw new Error('Entered UTR must be at least 4 characters (or leave blank).');
  }

  const now = nowIso();
  return withDbTransaction(async (txn) => {
    const existing = await txn.getFirstAsync<CustomerLedgerEntry>(
      'SELECT * FROM customer_ledger WHERE id = ? AND business_id = ?',
      params.ledgerEntryId,
      params.businessId,
    );
    if (!existing) {
      throw new Error('Udhaar Jama payment record not found.');
    }
    if ((existing.verification_status ?? 'verified') === 'verified') {
      throw new Error('This UPI Jama payment has already been confirmed.');
    }

    const customer = await txn.getFirstAsync<Record<string, unknown>>(
      'SELECT * FROM customers WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
      existing.customer_id,
      params.businessId,
    );
    if (!customer) {
      throw new Error('Customer not found.');
    }

    const currentBalance = roundMoney(Number(customer.current_balance ?? 0));
    if (existing.amount - currentBalance > 0.01) {
      throw new Error(
        `Customer balance (${currentBalance.toFixed(2)}) is lower than this pending payment (${existing.amount.toFixed(2)}).`,
      );
    }

    const nextBalance = Math.max(0, subtractMoney(currentBalance, existing.amount));
    const source: UpiVerificationSource = params.verifiedBy ?? 'manual_cashier';
    const method: UpiVerificationMethod = source === 'merchant_gateway' ? 'GATEWAY' : 'MANUAL';
    const finalRef = cleanUtr ?? existing.reference_no ?? null;

    await txn.runAsync(
      `UPDATE customers SET current_balance = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      nextBalance,
      now,
      existing.customer_id,
    );
    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'customers',
      recordId: existing.customer_id,
      operation: 'upsert',
      payload: {
        ...customer,
        current_balance: nextBalance,
        updated_at: now,
        sync_status: undefined,
      },
    });

    const updatedNotes =
      existing.notes && !existing.notes.includes('pending verification')
        ? existing.notes
        : `Udhaar Jama (UPI) — Manually Verified${finalRef ? ` • UTR: ${finalRef}` : ''}`;

    await txn.runAsync(
      `UPDATE customer_ledger SET
        previous_balance = ?,
        balance_after = ?,
        reference_no = ?,
        verification_status = 'verified',
        verification_method = ?,
        verified_by = ?,
        verified_by_staff_id = ?,
        verified_by_name = ?,
        verified_at = ?,
        notes = ?,
        updated_at = ?,
        sync_status = 'pending'
       WHERE id = ? AND business_id = ?`,
      currentBalance,
      nextBalance,
      finalRef,
      method,
      source,
      params.staffId ?? null,
      params.staffName ?? null,
      now,
      updatedNotes,
      now,
      existing.id,
      params.businessId,
    );

    const updatedEntry: CustomerLedgerEntry = {
      ...existing,
      previous_balance: currentBalance,
      balance_after: nextBalance,
      reference_no: finalRef,
      verification_status: 'verified',
      verification_method: method,
      verified_by: source,
      verified_by_staff_id: params.staffId ?? null,
      verified_by_name: params.staffName ?? null,
      verified_at: now,
      notes: updatedNotes,
      updated_at: now,
      sync_status: 'pending',
    };

    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'customer_ledger',
      recordId: updatedEntry.id,
      operation: 'upsert',
      payload: { ...updatedEntry, sync_status: undefined },
    });

    return updatedEntry;
  });
}

export async function addCustomerKhataEntry(params: {
  businessId: string;
  customerId: string;
  entryType: 'baaki' | 'jama';
  amount: number;
  paymentMethod?: string | null;
  entryDate?: string;
  notes?: string | null;
}): Promise<CustomerLedgerEntry> {
  assertActiveSubscriptionEntitlement('updating customer khata');
  assertStaffPermission('khata', 'updating customer khata');
  if (params.amount <= 0) throw new Error('Amount must be greater than zero');
  const now = nowIso();
  const amount = roundMoney(params.amount);

  return withDbTransaction(async (txn) => {
    const customer = await txn.getFirstAsync<Record<string, unknown>>(
      'SELECT * FROM customers WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
      params.customerId,
      params.businessId,
    );
    if (!customer) throw new Error('Customer not found');

    const currentBalance = Number(customer.current_balance ?? 0);
    // baaki = debit (customer owes more); jama = credit (customer paid / reduced due)
    const direction = params.entryType === 'baaki' ? 'debit' : 'credit';
    const nextBalance =
      direction === 'debit'
        ? addMoney(currentBalance, amount)
        : subtractMoney(currentBalance, amount);

    await txn.runAsync(
      `UPDATE customers SET current_balance = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      nextBalance,
      now,
      params.customerId,
    );

    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'customers',
      recordId: params.customerId,
      operation: 'upsert',
      payload: { ...customer, current_balance: nextBalance, updated_at: now, sync_status: undefined },
    });

    const entryId = generateId();
    const idemKey = `cledger:${entryId}`;
    const entry: CustomerLedgerEntry = {
      id: entryId,
      business_id: params.businessId,
      customer_id: params.customerId,
      entry_type: params.entryType,
      direction,
      amount,
      previous_balance: currentBalance,
      balance_after: nextBalance,
      payment_method: params.paymentMethod ?? null,
      reference_type: 'khata',
      reference_id: entryId,
      verification_status: 'verified',
      entry_date: params.entryDate ?? now,
      notes: params.notes?.trim() || (params.entryType === 'baaki' ? 'Udhaar given (Baaki)' : 'Payment received (Jama)'),
      idempotency_key: idemKey,
      created_at: now,
      updated_at: now,
      sync_status: 'pending',
    };

    await txn.runAsync(
      `INSERT INTO customer_ledger (
        id, business_id, customer_id, entry_type, direction, amount, previous_balance, balance_after,
        payment_method, reference_type, reference_id, verification_status, entry_date, notes,
        idempotency_key, created_at, updated_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'verified', ?, ?, ?, ?, ?, 'pending')`,
      entry.id,
      entry.business_id,
      entry.customer_id,
      entry.entry_type,
      entry.direction,
      entry.amount,
      entry.previous_balance ?? null,
      entry.balance_after,
      entry.payment_method,
      entry.reference_type,
      entry.reference_id,
      entry.entry_date,
      entry.notes,
      entry.idempotency_key,
      now,
      now,
    );

    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'customer_ledger',
      recordId: entry.id,
      operation: 'upsert',
      idempotencyKey: idemKey,
      payload: { ...entry, sync_status: undefined },
    });

    return entry;
  });
}

export async function addSupplierKhataEntry(params: {
  businessId: string;
  supplierId: string;
  entryType: 'baaki' | 'jama';
  amount: number;
  paymentMethod?: string | null;
  entryDate?: string;
  notes?: string | null;
}): Promise<SupplierLedgerEntry> {
  assertActiveSubscriptionEntitlement('updating supplier khata');
  assertStaffPermission('purchases', 'updating supplier khata');
  if (params.amount <= 0) throw new Error('Amount must be greater than zero');
  const now = nowIso();
  const amount = roundMoney(params.amount);

  return withDbTransaction(async (txn) => {
    const supplier = await txn.getFirstAsync<Record<string, unknown>>(
      'SELECT * FROM suppliers WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
      params.supplierId,
      params.businessId,
    );
    if (!supplier) throw new Error('Supplier not found');

    const currentBalance = Number(supplier.current_balance ?? 0);
    // baaki = debit (payable increased); jama = credit (paid to supplier / payable reduced)
    const direction = params.entryType === 'baaki' ? 'debit' : 'credit';
    const nextBalance =
      direction === 'debit'
        ? addMoney(currentBalance, amount)
        : subtractMoney(currentBalance, amount);

    await txn.runAsync(
      `UPDATE suppliers SET current_balance = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      nextBalance,
      now,
      params.supplierId,
    );

    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'suppliers',
      recordId: params.supplierId,
      operation: 'upsert',
      payload: { ...supplier, current_balance: nextBalance, updated_at: now, sync_status: undefined },
    });

    const entryId = generateId();
    const idemKey = `sledger:${entryId}`;
    const entry: SupplierLedgerEntry = {
      id: entryId,
      business_id: params.businessId,
      supplier_id: params.supplierId,
      entry_type: params.entryType,
      direction,
      amount,
      balance_after: nextBalance,
      payment_method: params.paymentMethod ?? null,
      reference_type: 'khata',
      reference_id: entryId,
      entry_date: params.entryDate ?? now,
      notes: params.notes?.trim() || (params.entryType === 'baaki' ? 'Credit taken (Baaki)' : 'Payment given (Jama)'),
      idempotency_key: idemKey,
      created_at: now,
      updated_at: now,
      sync_status: 'pending',
    };

    await txn.runAsync(
      `INSERT INTO supplier_ledger (
        id, business_id, supplier_id, entry_type, direction, amount, balance_after,
        payment_method, reference_type, reference_id, entry_date, notes,
        idempotency_key, created_at, updated_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      entry.id,
      entry.business_id,
      entry.supplier_id,
      entry.entry_type,
      entry.direction,
      entry.amount,
      entry.balance_after,
      entry.payment_method,
      entry.reference_type,
      entry.reference_id,
      entry.entry_date,
      entry.notes,
      entry.idempotency_key,
      now,
      now,
    );

    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'supplier_ledger',
      recordId: entry.id,
      operation: 'upsert',
      idempotencyKey: idemKey,
      payload: { ...entry, sync_status: undefined },
    });

    return entry;
  });
}

export async function listCustomerLedger(
  businessId: string,
  customerId: string,
): Promise<CustomerLedgerEntry[]> {
  const db = await getDatabase();
  return db.getAllAsync<CustomerLedgerEntry>(
    `SELECT * FROM customer_ledger
     WHERE business_id = ? AND customer_id = ?
     ORDER BY entry_date DESC, created_at DESC`,
    businessId,
    customerId,
  );
}

export async function listSupplierLedger(
  businessId: string,
  supplierId: string,
): Promise<SupplierLedgerEntry[]> {
  const db = await getDatabase();
  return db.getAllAsync<SupplierLedgerEntry>(
    `SELECT * FROM supplier_ledger
     WHERE business_id = ? AND supplier_id = ?
     ORDER BY entry_date DESC, created_at DESC`,
    businessId,
    supplierId,
  );
}

export async function getKhataTotals(businessId: string): Promise<{
  totalCustomerReceivable: number;
  totalCustomerAdvance: number;
  totalSupplierPayable: number;
  totalSupplierAdvance: number;
}> {
  const db = await getDatabase();
  const cRow = await db.getFirstAsync<{ rec: number; adv: number }>(
    `SELECT
      COALESCE(SUM(CASE WHEN current_balance > 0 THEN current_balance ELSE 0 END), 0) as rec,
      COALESCE(SUM(CASE WHEN current_balance < 0 THEN ABS(current_balance) ELSE 0 END), 0) as adv
     FROM customers WHERE business_id = ? AND deleted_at IS NULL`,
    businessId,
  );
  const sRow = await db.getFirstAsync<{ pay: number; adv: number }>(
    `SELECT
      COALESCE(SUM(CASE WHEN current_balance > 0 THEN current_balance ELSE 0 END), 0) as pay,
      COALESCE(SUM(CASE WHEN current_balance < 0 THEN ABS(current_balance) ELSE 0 END), 0) as adv
     FROM suppliers WHERE business_id = ? AND deleted_at IS NULL`,
    businessId,
  );

  return {
    totalCustomerReceivable: roundMoney(cRow?.rec ?? 0),
    totalCustomerAdvance: roundMoney(cRow?.adv ?? 0),
    totalSupplierPayable: roundMoney(sRow?.pay ?? 0),
    totalSupplierAdvance: roundMoney(sRow?.adv ?? 0),
  };
}
