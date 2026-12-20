import { getDatabase, withDbTransaction } from '@/database/sqlite';
import { nowIso } from '@/utils/id';

const BACKUP_TABLES = [
  'businesses',
  'business_settings',
  'staff_members',
  'staff_activity_logs',
  'product_categories',
  'products',
  'inventory_movements',
  'customers',
  'suppliers',
  'quotations',
  'quotation_items',
  'delivery_orders',
  'delivery_order_items',
  'sales',
  'sale_items',
  'sale_payments',
  'sale_audit_logs',
  'held_bills',
  'purchases',
  'purchase_items',
  'purchase_payments',
  'expense_categories',
  'expenses',
  'customer_ledger',
  'supplier_ledger',
] as const;

export interface KarobarXBackupPayload {
  version: 1;
  exportedAt: string;
  businessId: string;
  tables: Record<string, Record<string, unknown>[]>;
}

export async function exportBusinessBackup(businessId: string): Promise<KarobarXBackupPayload> {
  const db = await getDatabase();
  const tables: Record<string, Record<string, unknown>[]> = {};

  for (const table of BACKUP_TABLES) {
    const col = table === 'businesses' ? 'id' : 'business_id';
    const rows = await db.getAllAsync<Record<string, unknown>>(
      `SELECT * FROM ${table} WHERE ${col} = ?`,
      businessId,
    );
    tables[table] = rows;
  }

  return {
    version: 1,
    exportedAt: nowIso(),
    businessId,
    tables,
  };
}

export interface RestoreBackupOptions {
  targetBusinessId?: string;
  expectedOwnerId?: string;
}

const SAFE_SQL_IDENT = /^[a-z_][a-z0-9_]*$/;

export async function restoreBusinessBackup(
  payload: KarobarXBackupPayload,
  options?: RestoreBackupOptions,
): Promise<number> {
  if (!payload || payload.version !== 1 || !payload.tables || !payload.businessId) {
    throw new Error('Invalid KarobarX backup file format.');
  }

  if (options?.targetBusinessId && payload.businessId !== options.targetBusinessId) {
    throw new Error(
      'Cross-shop restore blocked: this backup belongs to a different business account.',
    );
  }

  let restoredRows = 0;

  await withDbTransaction(async (txn) => {
    for (const table of BACKUP_TABLES) {
      const rows = payload.tables[table];
      if (!Array.isArray(rows) || rows.length === 0) continue;

      const schemaCols = await txn.getAllAsync<{ name: string }>(`PRAGMA table_info(${table})`);
      const allowedCols = new Set(schemaCols.map((c) => c.name).filter((n) => SAFE_SQL_IDENT.test(n)));
      if (allowedCols.size === 0) continue;

      const scopeCol = table === 'businesses' ? 'id' : 'business_id';

      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const rowRecordId = typeof row.id === 'string' ? row.id : '';
        if (!rowRecordId) {
          throw new Error(`Invalid row in ${table}: missing record id.`);
        }

        const rowScopeVal = row[scopeCol];
        if (typeof rowScopeVal !== 'string' || rowScopeVal !== payload.businessId) {
          throw new Error(
            `Cross-shop restore blocked: row in ${table} does not match target businessId.`,
          );
        }

        if (
          table === 'businesses' &&
          options?.expectedOwnerId &&
          row.owner_id !== options.expectedOwnerId
        ) {
          throw new Error('Unauthorized backup: business owner_id does not match current account.');
        }

        // Guard against primary-key collision overwriting another shop's record in shared SQLite
        if (table !== 'businesses') {
          const existingOther = await txn.getFirstAsync<{ business_id: string }>(
            `SELECT business_id FROM ${table} WHERE id = ? LIMIT 1`,
            rowRecordId,
          );
          if (existingOther && existingOther.business_id !== payload.businessId) {
            throw new Error(
              `Cross-shop overwrite blocked: record ${rowRecordId} in ${table} belongs to another shop.`,
            );
          }
        }

        const keys = Object.keys(row).filter((k) => allowedCols.has(k));
        if (keys.length === 0) continue;
        const placeholders = keys.map(() => '?').join(', ');
        const values = keys.map((k) => {
          const v = row[k];
          return v === undefined ? null : (v as string | number | null);
        });

        await txn.runAsync(
          `INSERT OR REPLACE INTO ${table} (${keys.join(', ')}) VALUES (${placeholders})`,
          ...values,
        );
        restoredRows += 1;
      }
    }
  });

  return restoredRows;
}
