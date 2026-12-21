import { DEFAULT_EXPENSE_CATEGORIES, DEFAULT_PRODUCT_CATEGORIES } from '@/constants/categories';
import { getDatabase, withDbTransaction } from '@/database/sqlite';
import { enqueueOutbox } from '@/database/repositories/syncRepo';
import { assertStaffPermission, isOwnerMode } from '@/services/staffPermissionGuard';
import type {
  Business,
  BusinessSettings,
  DefaultUpiOption,
  InvoicePaperSize,
  InvoiceTemplate,
  PaymentMethod,
} from '@/types/database';
import { generateId, nowIso } from '@/utils/id';

export interface SaveBusinessInput {
  id?: string;
  owner_id: string;
  name: string;
  owner_name: string;
  category: string;
  phone: string;
  email?: string | null;
  address?: string | null;
  gstin?: string | null;
  currency: string;
  financial_year: string;
  logo_url?: string | null;
  upi_id?: string | null;
  invoice_prefix: string;
  gst_enabled: boolean;
  default_gst_rate: number;
  allow_negative_stock: boolean;
  invoice_footer?: string | null;
  terms_and_conditions?: string | null;
  invoice_template?: InvoiceTemplate;
  invoice_color?: string;
  invoice_paper_size?: InvoicePaperSize;
  thermal_printer_name?: string | null;
  thermal_printer_width?: number;
  upi_merchant_name?: string | null;
  preferred_payment_method?: PaymentMethod;
  default_upi_option?: DefaultUpiOption;
}

export async function listBusinessesByOwner(ownerId: string): Promise<Business[]> {
  const db = await getDatabase();
  return db.getAllAsync<Business>(
    'SELECT * FROM businesses WHERE owner_id = ? AND deleted_at IS NULL ORDER BY created_at ASC',
    ownerId,
  );
}

export async function getBusinessByOwner(
  ownerId: string,
  preferredBusinessId?: string | null,
): Promise<Business | null> {
  const db = await getDatabase();
  if (preferredBusinessId) {
    const preferred = await db.getFirstAsync<Business>(
      'SELECT * FROM businesses WHERE owner_id = ? AND id = ? AND deleted_at IS NULL LIMIT 1',
      ownerId,
      preferredBusinessId,
    );
    if (preferred) return preferred;
  }
  return db.getFirstAsync<Business>(
    'SELECT * FROM businesses WHERE owner_id = ? AND deleted_at IS NULL ORDER BY created_at ASC LIMIT 1',
    ownerId,
  );
}

export async function getBusinessById(businessId: string): Promise<Business | null> {
  const db = await getDatabase();
  return db.getFirstAsync<Business>(
    'SELECT * FROM businesses WHERE id = ? AND deleted_at IS NULL',
    businessId,
  );
}

export async function getBusinessSettings(businessId: string): Promise<BusinessSettings | null> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{
    id: string;
    business_id: string;
    invoice_prefix: string;
    next_invoice_number: number;
    gst_enabled: number;
    default_gst_rate: number;
    allow_negative_stock: number;
    invoice_footer: string;
    terms_and_conditions: string | null;
    invoice_template?: InvoiceTemplate;
    invoice_color?: string;
    invoice_paper_size?: InvoicePaperSize;
    thermal_printer_name?: string | null;
    thermal_printer_width?: number;
    upi_merchant_name?: string | null;
    preferred_payment_method?: PaymentMethod;
    default_upi_option?: DefaultUpiOption;
    created_at: string;
    updated_at: string;
    sync_status: 'synced' | 'pending' | 'failed';
  }>('SELECT * FROM business_settings WHERE business_id = ?', businessId);

  if (!row) return null;
  return {
    ...row,
    gst_enabled: Boolean(row.gst_enabled),
    allow_negative_stock: Boolean(row.allow_negative_stock),
    invoice_template: row.invoice_template ?? 'classic',
    invoice_color: row.invoice_color ?? '#1E40AF',
    invoice_paper_size: row.invoice_paper_size ?? 'a4',
    thermal_printer_name: row.thermal_printer_name ?? null,
    thermal_printer_width: row.thermal_printer_width ?? 58,
    upi_merchant_name: row.upi_merchant_name ?? null,
    preferred_payment_method: row.preferred_payment_method ?? 'cash',
    default_upi_option: row.default_upi_option ?? 'dynamic_qr',
  };
}

export async function saveBusinessAndSettings(
  input: SaveBusinessInput,
): Promise<{ business: Business; settings: BusinessSettings }> {
  const now = nowIso();
  const isNew = !input.id;
  if (isNew && !isOwnerMode()) {
    assertStaffPermission('owner_only', 'creating a new business');
  } else if (!isNew) {
    assertStaffPermission('settings', 'updating business profile or settings');
  }
  const businessId = input.id ?? generateId();

  return withDbTransaction(async (txn) => {
    const existing = await txn.getFirstAsync<Business>(
      'SELECT * FROM businesses WHERE id = ?',
      businessId,
    );

    const business: Business = {
      id: businessId,
      owner_id: input.owner_id,
      name: input.name.trim(),
      owner_name: input.owner_name.trim(),
      category: input.category,
      phone: input.phone.trim(),
      email: input.email?.trim() || null,
      address: input.address?.trim() || null,
      gstin: input.gstin?.trim().toUpperCase() || null,
      currency: input.currency || 'INR',
      financial_year: input.financial_year || '2026-2027',
      logo_url: input.logo_url !== undefined ? input.logo_url : existing?.logo_url ?? null,
      upi_id: input.upi_id !== undefined ? input.upi_id?.trim() || null : existing?.upi_id ?? null,
      created_at: existing?.created_at ?? now,
      updated_at: now,
      deleted_at: null,
      sync_status: 'pending',
    };

    await txn.runAsync(
      `INSERT OR REPLACE INTO businesses (
        id, owner_id, name, owner_name, category, phone, email, address, gstin, currency, financial_year,
        logo_url, upi_id, created_at, updated_at, deleted_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pending')`,
      business.id,
      business.owner_id,
      business.name,
      business.owner_name,
      business.category,
      business.phone,
      business.email,
      business.address,
      business.gstin,
      business.currency,
      business.financial_year,
      business.logo_url ?? null,
      business.upi_id ?? null,
      business.created_at,
      business.updated_at,
    );

    const existingSettings = await txn.getFirstAsync<{
      id: string;
      next_invoice_number: number;
      invoice_template?: InvoiceTemplate;
      invoice_color?: string;
      invoice_paper_size?: InvoicePaperSize;
      thermal_printer_name?: string | null;
      thermal_printer_width?: number;
      upi_merchant_name?: string | null;
      preferred_payment_method?: PaymentMethod;
      default_upi_option?: DefaultUpiOption;
      created_at: string;
    }>('SELECT * FROM business_settings WHERE business_id = ?', businessId);

    const settings: BusinessSettings = {
      id: existingSettings?.id ?? generateId(),
      business_id: businessId,
      invoice_prefix: input.invoice_prefix.trim().toUpperCase() || 'KX',
      next_invoice_number: existingSettings?.next_invoice_number ?? 1,
      gst_enabled: input.gst_enabled,
      default_gst_rate: input.default_gst_rate,
      allow_negative_stock: input.allow_negative_stock,
      invoice_footer: input.invoice_footer?.trim() || 'Thank you for your business!',
      terms_and_conditions: input.terms_and_conditions?.trim() || null,
      invoice_template: input.invoice_template ?? existingSettings?.invoice_template ?? 'classic',
      invoice_color: input.invoice_color ?? existingSettings?.invoice_color ?? '#1E40AF',
      invoice_paper_size: input.invoice_paper_size ?? existingSettings?.invoice_paper_size ?? 'a4',
      thermal_printer_name:
        input.thermal_printer_name !== undefined
          ? input.thermal_printer_name
          : existingSettings?.thermal_printer_name ?? null,
      thermal_printer_width: input.thermal_printer_width ?? existingSettings?.thermal_printer_width ?? 58,
      upi_merchant_name:
        input.upi_merchant_name !== undefined
          ? input.upi_merchant_name?.trim() || null
          : existingSettings?.upi_merchant_name ?? input.name.trim(),
      preferred_payment_method:
        input.preferred_payment_method ?? existingSettings?.preferred_payment_method ?? 'cash',
      default_upi_option:
        input.default_upi_option ?? existingSettings?.default_upi_option ?? 'dynamic_qr',
      created_at: existingSettings?.created_at ?? now,
      updated_at: now,
      sync_status: 'pending',
    };

    await txn.runAsync(
      `INSERT OR REPLACE INTO business_settings (
        id, business_id, invoice_prefix, next_invoice_number, gst_enabled, default_gst_rate,
        allow_negative_stock, invoice_footer, terms_and_conditions, invoice_template, invoice_color,
        invoice_paper_size, thermal_printer_name, thermal_printer_width,
        upi_merchant_name, preferred_payment_method, default_upi_option, created_at, updated_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      settings.id,
      settings.business_id,
      settings.invoice_prefix,
      settings.next_invoice_number,
      settings.gst_enabled ? 1 : 0,
      settings.default_gst_rate,
      settings.allow_negative_stock ? 1 : 0,
      settings.invoice_footer,
      settings.terms_and_conditions,
      settings.invoice_template,
      settings.invoice_color,
      settings.invoice_paper_size,
      settings.thermal_printer_name,
      settings.thermal_printer_width,
      settings.upi_merchant_name ?? null,
      settings.preferred_payment_method ?? 'cash',
      settings.default_upi_option ?? 'dynamic_qr',
      settings.created_at,
      settings.updated_at,
    );

    await enqueueOutbox(txn, {
      businessId,
      tableName: 'businesses',
      recordId: business.id,
      operation: 'upsert',
      payload: {
        id: business.id,
        owner_id: business.owner_id,
        name: business.name,
        owner_name: business.owner_name,
        category: business.category,
        phone: business.phone,
        email: business.email,
        address: business.address,
        gstin: business.gstin,
        currency: business.currency,
        financial_year: business.financial_year,
        logo_url: business.logo_url ?? null,
        upi_id: business.upi_id ?? null,
        created_at: business.created_at,
        updated_at: business.updated_at,
        deleted_at: null,
      },
    });

    await enqueueOutbox(txn, {
      businessId,
      tableName: 'business_settings',
      recordId: settings.id,
      operation: 'upsert',
      payload: {
        id: settings.id,
        business_id: settings.business_id,
        invoice_prefix: settings.invoice_prefix,
        next_invoice_number: settings.next_invoice_number,
        gst_enabled: settings.gst_enabled,
        default_gst_rate: settings.default_gst_rate,
        allow_negative_stock: settings.allow_negative_stock,
        invoice_footer: settings.invoice_footer,
        terms_and_conditions: settings.terms_and_conditions,
        invoice_template: settings.invoice_template,
        invoice_color: settings.invoice_color,
        invoice_paper_size: settings.invoice_paper_size,
        thermal_printer_name: settings.thermal_printer_name,
        thermal_printer_width: settings.thermal_printer_width,
        upi_merchant_name: settings.upi_merchant_name ?? null,
        preferred_payment_method: settings.preferred_payment_method ?? 'cash',
        default_upi_option: settings.default_upi_option ?? 'dynamic_qr',
        created_at: settings.created_at,
        updated_at: settings.updated_at,
      },
    });

    if (isNew) {
      for (const catName of DEFAULT_PRODUCT_CATEGORIES) {
        const catId = generateId();
        await txn.runAsync(
          `INSERT INTO product_categories (id, business_id, name, description, created_at, updated_at, sync_status)
           VALUES (?, ?, ?, NULL, ?, ?, 'pending')`,
          catId,
          businessId,
          catName,
          now,
          now,
        );
        await enqueueOutbox(txn, {
          businessId,
          tableName: 'product_categories',
          recordId: catId,
          operation: 'upsert',
          payload: { id: catId, business_id: businessId, name: catName, created_at: now, updated_at: now },
        });
      }

      for (const expCat of DEFAULT_EXPENSE_CATEGORIES) {
        const expCatId = generateId();
        await txn.runAsync(
          `INSERT INTO expense_categories (id, business_id, name, created_at, updated_at, sync_status)
           VALUES (?, ?, ?, ?, ?, 'pending')`,
          expCatId,
          businessId,
          expCat,
          now,
          now,
        );
        await enqueueOutbox(txn, {
          businessId,
          tableName: 'expense_categories',
          recordId: expCatId,
          operation: 'upsert',
          payload: { id: expCatId, business_id: businessId, name: expCat, created_at: now, updated_at: now },
        });
      }
    }

    return { business, settings };
  });
}
