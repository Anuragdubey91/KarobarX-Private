import { getDatabase, withDbTransaction } from '@/database/sqlite';
import { enqueueOutbox } from '@/database/repositories/syncRepo';
import { assertStaffPermission } from '@/services/staffPermissionGuard';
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
  'notifications',
] as const;

const BOOLEAN_COLS = new Set([
  'gst_enabled',
  'allow_negative_stock',
  'is_active',
  'is_gst_invoice',
  'is_gst',
  'is_read',
]);

export interface KarobarXBackupPayload {
  version: 1;
  exportedAt: string;
  businessId: string;
  tables: Record<string, Record<string, unknown>[]>;
}

export async function exportBusinessBackup(businessId: string): Promise<KarobarXBackupPayload> {
  assertStaffPermission('owner_only', 'exporting business backups');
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
  assertStaffPermission('owner_only', 'restoring business backups');
  if (
    !payload ||
    payload.version !== 1 ||
    !payload.businessId ||
    typeof payload.businessId !== 'string' ||
    !payload.tables ||
    typeof payload.tables !== 'object' ||
    Array.isArray(payload.tables)
  ) {
    throw new Error('Invalid KarobarX backup file format.');
  }

  const businessRows = payload.tables.businesses;
  if (!Array.isArray(businessRows) || businessRows.length === 0) {
    throw new Error('Invalid KarobarX backup: missing business profile snapshot.');
  }
  for (const table of BACKUP_TABLES) {
    const val = payload.tables[table];
    if (val !== undefined && !Array.isArray(val)) {
      throw new Error(`Invalid KarobarX backup: corrupted table "${table}".`);
    }
  }

  if (options?.targetBusinessId && payload.businessId !== options.targetBusinessId) {
    throw new Error(
      'Cross-shop restore blocked: this backup belongs to a different business account.',
    );
  }

  let restoredRows = 0;

  await withDbTransaction(async (txn) => {
    // 1. Validate all backup tables & ownership BEFORE modifying existing data
    const schemaColsByTable = new Map<string, Set<string>>();
    for (const table of BACKUP_TABLES) {
      const schemaCols = await txn.getAllAsync<{ name: string }>(`PRAGMA table_info(${table})`);
      const allowedCols = new Set(
        schemaCols.map((c) => c.name).filter((n) => SAFE_SQL_IDENT.test(n)),
      );
      schemaColsByTable.set(table, allowedCols);

      const rows = payload.tables[table];
      if (!Array.isArray(rows) || rows.length === 0) continue;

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
      }
    }

    // 2. Clear stale post-backup local rows & pending outbox items for this business in reverse dependency order
    await txn.runAsync('DELETE FROM sync_outbox WHERE business_id = ?', payload.businessId);
    for (const table of [...BACKUP_TABLES].reverse()) {
      if (table === 'businesses') continue;
      await txn.runAsync(`DELETE FROM ${table} WHERE business_id = ?`, payload.businessId);
    }

    const restoreTs = nowIso();

    // 3. Re-insert backup rows, mark sync_status = 'pending', and enqueue every row to sync_outbox
    for (const table of BACKUP_TABLES) {
      const rows = payload.tables[table];
      if (!Array.isArray(rows) || rows.length === 0) continue;

      const allowedCols = schemaColsByTable.get(table) ?? new Set<string>();
      if (allowedCols.size === 0) continue;

      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const rowRecordId = String(row.id);

        const localRow: Record<string, unknown> = { ...row };
        if (allowedCols.has('sync_status')) {
          localRow.sync_status = 'pending';
        }
        if (allowedCols.has('updated_at')) {
          localRow.updated_at = restoreTs;
        }

        const keys = Object.keys(localRow).filter((k) => allowedCols.has(k));
        if (keys.length === 0) continue;
        const placeholders = keys.map(() => '?').join(', ');
        const values = keys.map((k) => {
          const v = localRow[k];
          if (v === undefined) return null;
          if (BOOLEAN_COLS.has(k) && typeof v === 'boolean') return v ? 1 : 0;
          return v as string | number | null;
        });

        await txn.runAsync(
          `INSERT OR REPLACE INTO ${table} (${keys.join(', ')}) VALUES (${placeholders})`,
          ...values,
        );

        const outboxPayload: Record<string, unknown> = {};
        for (const k of keys) {
          if (k === 'sync_status') continue;
          const v = localRow[k];
          if (BOOLEAN_COLS.has(k)) {
            outboxPayload[k] = Boolean(v);
          } else {
            outboxPayload[k] = v === undefined ? null : v;
          }
        }
        if (
          table === 'staff_members' &&
          (!outboxPayload.pin_hash || outboxPayload.pin_hash === '__PIN_SET_REMOTELY__')
        ) {
          delete outboxPayload.pin_hash;
        }

        await enqueueOutbox(txn, {
          businessId: payload.businessId,
          tableName: table,
          recordId: rowRecordId,
          operation: 'upsert',
          payload: outboxPayload,
        });

        restoredRows += 1;
      }
    }
  });

  return restoredRows;
}
