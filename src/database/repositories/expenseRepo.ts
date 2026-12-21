import { getDatabase, withDbTransaction } from '@/database/sqlite';
import { enqueueOutbox } from '@/database/repositories/syncRepo';
import { roundMoney } from '@/features/finance/money';
import { assertActiveSubscriptionEntitlement } from '@/services/entitlementGuard';
import { assertStaffPermission } from '@/services/staffPermissionGuard';
import type { Expense, ExpenseCategory, ExpensePaymentMethod } from '@/types/database';
import { endOfDayIso, startOfDayIso, startOfMonthIso } from '@/utils/date';
import { generateId, nowIso } from '@/utils/id';

export interface SaveExpenseInput {
  id?: string;
  business_id: string;
  category_id?: string | null;
  category_name: string;
  description: string;
  amount: number;
  payment_method: ExpensePaymentMethod;
  expense_date: string;
  receipt_url?: string | null;
  notes?: string | null;
}

export async function listExpenseCategories(businessId: string): Promise<ExpenseCategory[]> {
  const db = await getDatabase();
  return db.getAllAsync<ExpenseCategory>(
    'SELECT * FROM expense_categories WHERE business_id = ? AND deleted_at IS NULL ORDER BY name ASC',
    businessId,
  );
}

export async function listExpenses(
  businessId: string,
  options?: { category?: string; startIso?: string; endIso?: string },
): Promise<Expense[]> {
  const db = await getDatabase();
  const clauses = ['business_id = ?', 'deleted_at IS NULL'];
  const params: string[] = [businessId];

  if (options?.category && options.category !== 'All') {
    clauses.push('category_name = ?');
    params.push(options.category);
  }
  if (options?.startIso) {
    clauses.push('expense_date >= ?');
    params.push(options.startIso);
  }
  if (options?.endIso) {
    clauses.push('expense_date <= ?');
    params.push(options.endIso);
  }

  return db.getAllAsync<Expense>(
    `SELECT * FROM expenses WHERE ${clauses.join(' AND ')} ORDER BY expense_date DESC, created_at DESC`,
    ...params,
  );
}

export async function getExpenseById(expenseId: string): Promise<Expense | null> {
  const db = await getDatabase();
  return db.getFirstAsync<Expense>(
    'SELECT * FROM expenses WHERE id = ? AND deleted_at IS NULL',
    expenseId,
  );
}

export async function saveExpense(input: SaveExpenseInput): Promise<Expense> {
  assertActiveSubscriptionEntitlement('recording expenses');
  assertStaffPermission('reports', 'recording or editing expenses');
  const now = nowIso();
  return withDbTransaction(async (txn) => {
    const existing = input.id
      ? await txn.getFirstAsync<Expense>('SELECT * FROM expenses WHERE id = ?', input.id)
      : null;

    const id = existing?.id ?? input.id ?? generateId();
    const idemKey = existing?.idempotency_key ?? `exp:${id}`;

    const expense: Expense = {
      id,
      business_id: input.business_id,
      category_id: input.category_id ?? null,
      category_name: input.category_name.trim() || 'Other',
      description: input.description.trim(),
      amount: roundMoney(input.amount),
      payment_method: input.payment_method,
      expense_date: input.expense_date || now,
      receipt_url: input.receipt_url ?? existing?.receipt_url ?? null,
      notes: input.notes?.trim() || null,
      idempotency_key: idemKey,
      created_at: existing?.created_at ?? now,
      updated_at: now,
      deleted_at: null,
      sync_status: 'pending',
    };

    await txn.runAsync(
      `INSERT OR REPLACE INTO expenses (
        id, business_id, category_id, category_name, description, amount, payment_method,
        expense_date, receipt_url, notes, idempotency_key, created_at, updated_at, deleted_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pending')`,
      expense.id,
      expense.business_id,
      expense.category_id,
      expense.category_name,
      expense.description,
      expense.amount,
      expense.payment_method,
      expense.expense_date,
      expense.receipt_url,
      expense.notes,
      expense.idempotency_key,
      expense.created_at,
      expense.updated_at,
    );

    await enqueueOutbox(txn, {
      businessId: expense.business_id,
      tableName: 'expenses',
      recordId: expense.id,
      operation: 'upsert',
      idempotencyKey: idemKey,
      payload: { ...expense, sync_status: undefined },
    });

    return expense;
  });
}

export async function softDeleteExpense(businessId: string, expenseId: string): Promise<void> {
  assertActiveSubscriptionEntitlement('deleting expenses');
  assertStaffPermission('reports', 'deleting expenses');
  const now = nowIso();
  await withDbTransaction(async (txn) => {
    const existing = await txn.getFirstAsync<Expense>(
      'SELECT * FROM expenses WHERE id = ? AND business_id = ?',
      expenseId,
      businessId,
    );
    if (!existing) return;

    await txn.runAsync(
      `UPDATE expenses SET deleted_at = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      now,
      now,
      expenseId,
    );
    await enqueueOutbox(txn, {
      businessId,
      tableName: 'expenses',
      recordId: expenseId,
      operation: 'upsert',
      payload: { ...existing, deleted_at: now, updated_at: now, sync_status: undefined },
    });
  });
}

export async function getExpenseSummary(businessId: string): Promise<{
  todayTotal: number;
  monthlyTotal: number;
  allTimeTotal: number;
  byCategory: { category: string; amount: number }[];
}> {
  const db = await getDatabase();
  const todayStart = startOfDayIso();
  const todayEnd = endOfDayIso();
  const monthStart = startOfMonthIso();

  const row = await db.getFirstAsync<{
    today_total: number;
    monthly_total: number;
    all_total: number;
  }>(
    `SELECT
      COALESCE(SUM(CASE WHEN expense_date >= ? AND expense_date <= ? THEN amount ELSE 0 END), 0) as today_total,
      COALESCE(SUM(CASE WHEN expense_date >= ? THEN amount ELSE 0 END), 0) as monthly_total,
      COALESCE(SUM(amount), 0) as all_total
     FROM expenses
     WHERE business_id = ? AND deleted_at IS NULL`,
    todayStart,
    todayEnd,
    monthStart,
    businessId,
  );

  const byCategory = await db.getAllAsync<{ category: string; amount: number }>(
    `SELECT category_name as category, COALESCE(SUM(amount), 0) as amount
     FROM expenses
     WHERE business_id = ? AND deleted_at IS NULL AND expense_date >= ?
     GROUP BY category_name
     ORDER BY amount DESC`,
    businessId,
    monthStart,
  );

  return {
    todayTotal: roundMoney(row?.today_total ?? 0),
    monthlyTotal: roundMoney(row?.monthly_total ?? 0),
    allTimeTotal: roundMoney(row?.all_total ?? 0),
    byCategory: byCategory.map((c) => ({ category: c.category, amount: roundMoney(c.amount) })),
  };
}
