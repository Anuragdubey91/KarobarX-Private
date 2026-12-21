import { getDatabase, withDbTransaction } from '@/database/sqlite';
import { enqueueOutbox } from '@/database/repositories/syncRepo';
import { roundMoney } from '@/features/finance/money';
import { assertActiveSubscriptionEntitlement } from '@/services/entitlementGuard';
import { assertStaffPermission } from '@/services/staffPermissionGuard';
import type { InventoryMovement, InventoryMovementType, Product, ProductCategory } from '@/types/database';
import { generateId, nowIso } from '@/utils/id';

export interface SaveProductInput {
  id?: string;
  business_id: string;
  category_id?: string | null;
  category_name: string;
  name: string;
  sku?: string | null;
  barcode?: string | null;
  image_url?: string | null;
  unit: string;
  purchase_price: number;
  selling_price: number;
  gst_rate: number;
  opening_stock: number;
  min_stock_level: number;
  damaged_stock?: number;
  expiry_date?: string | null;
  description?: string | null;
}

interface RawProductRow extends Omit<Product, 'is_active'> {
  is_active: number;
}

function mapProduct(row: RawProductRow): Product {
  return {
    ...row,
    is_active: Boolean(row.is_active),
  };
}

export async function listProducts(
  businessId: string,
  options?: {
    search?: string;
    category?: string;
    stockFilter?: 'all' | 'low' | 'out' | 'expiring' | 'damaged';
  },
): Promise<Product[]> {
  const db = await getDatabase();
  const clauses = ['business_id = ?', 'deleted_at IS NULL'];
  const params: (string | number)[] = [businessId];

  if (options?.category && options.category !== 'All') {
    clauses.push('category_name = ?');
    params.push(options.category);
  }

  if (options?.search && options.search.trim().length > 0) {
    const q = `%${options.search.trim()}%`;
    clauses.push('(name LIKE ? OR sku LIKE ? OR barcode LIKE ?)');
    params.push(q, q, q);
  }

  if (options?.stockFilter === 'low') {
    clauses.push('current_stock > 0 AND current_stock <= min_stock_level');
  } else if (options?.stockFilter === 'out') {
    clauses.push('current_stock <= 0');
  } else if (options?.stockFilter === 'expiring') {
    const cutoff = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    clauses.push("expiry_date IS NOT NULL AND expiry_date != '' AND expiry_date <= ?");
    params.push(cutoff);
  } else if (options?.stockFilter === 'damaged') {
    clauses.push('damaged_stock > 0');
  }

  const rows = await db.getAllAsync<RawProductRow>(
    `SELECT * FROM products WHERE ${clauses.join(' AND ')} ORDER BY name COLLATE NOCASE ASC`,
    ...params,
  );
  return rows.map(mapProduct);
}

export async function getProductById(productId: string): Promise<Product | null> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<RawProductRow>(
    'SELECT * FROM products WHERE id = ? AND deleted_at IS NULL',
    productId,
  );
  return row ? mapProduct(row) : null;
}

export async function getProductByBarcode(businessId: string, barcode: string): Promise<Product | null> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<RawProductRow>(
    'SELECT * FROM products WHERE business_id = ? AND barcode = ? AND deleted_at IS NULL LIMIT 1',
    businessId,
    barcode.trim(),
  );
  return row ? mapProduct(row) : null;
}

export async function listProductCategories(businessId: string): Promise<ProductCategory[]> {
  const db = await getDatabase();
  return db.getAllAsync<ProductCategory>(
    'SELECT * FROM product_categories WHERE business_id = ? AND deleted_at IS NULL ORDER BY name ASC',
    businessId,
  );
}

export class DuplicateProductError extends Error {
  existingProduct: Product;
  field: 'barcode' | 'name';

  constructor(existingProduct: Product, field: 'barcode' | 'name') {
    super(
      field === 'barcode'
        ? `A product with barcode "${existingProduct.barcode}" already exists: ${existingProduct.name}`
        : `A product named "${existingProduct.name}" already exists in this business.`,
    );
    this.name = 'DuplicateProductError';
    this.existingProduct = existingProduct;
    this.field = field;
  }
}

export async function findDuplicateProduct(params: {
  businessId: string;
  name?: string;
  barcode?: string | null;
  excludeId?: string;
}): Promise<{ product: Product; field: 'barcode' | 'name' } | null> {
  const db = await getDatabase();
  const cleanBarcode = params.barcode?.trim() || '';
  if (cleanBarcode) {
    const byBarcode = await db.getFirstAsync<RawProductRow>(
      `SELECT * FROM products
       WHERE business_id = ? AND barcode = ? AND deleted_at IS NULL
         AND (? IS NULL OR id != ?)
       LIMIT 1`,
      params.businessId,
      cleanBarcode,
      params.excludeId ?? null,
      params.excludeId ?? null,
    );
    if (byBarcode) {
      return { product: mapProduct(byBarcode), field: 'barcode' };
    }
  }

  const cleanName = params.name?.trim() || '';
  if (cleanName) {
    const byName = await db.getFirstAsync<RawProductRow>(
      `SELECT * FROM products
       WHERE business_id = ? AND LOWER(TRIM(name)) = LOWER(?) AND deleted_at IS NULL
         AND (? IS NULL OR id != ?)
       LIMIT 1`,
      params.businessId,
      cleanName,
      params.excludeId ?? null,
      params.excludeId ?? null,
    );
    if (byName) {
      return { product: mapProduct(byName), field: 'name' };
    }
  }

  return null;
}

export async function saveProduct(input: SaveProductInput): Promise<Product> {
  assertActiveSubscriptionEntitlement('saving products');
  assertStaffPermission('inventory', 'saving or editing products');
  const now = nowIso();

  return withDbTransaction(async (txn) => {
    const existing = input.id
      ? await txn.getFirstAsync<RawProductRow>('SELECT * FROM products WHERE id = ?', input.id)
      : null;

    const cleanBarcode = input.barcode?.trim() || null;
    const cleanName = input.name.trim();
    const excludeId = existing?.id ?? input.id ?? null;

    if (cleanBarcode) {
      const dupBarcode = await txn.getFirstAsync<RawProductRow>(
        `SELECT * FROM products
         WHERE business_id = ? AND barcode = ? AND deleted_at IS NULL
           AND (? IS NULL OR id != ?)
         LIMIT 1`,
        input.business_id,
        cleanBarcode,
        excludeId,
        excludeId,
      );
      if (dupBarcode) {
        throw new DuplicateProductError(mapProduct(dupBarcode), 'barcode');
      }
    }

    if (cleanName) {
      const dupName = await txn.getFirstAsync<RawProductRow>(
        `SELECT * FROM products
         WHERE business_id = ? AND LOWER(TRIM(name)) = LOWER(?) AND deleted_at IS NULL
           AND (? IS NULL OR id != ?)
         LIMIT 1`,
        input.business_id,
        cleanName,
        excludeId,
        excludeId,
      );
      if (dupName) {
        throw new DuplicateProductError(mapProduct(dupName), 'name');
      }
    }

    const id = existing?.id ?? input.id ?? generateId();
    const isNew = !existing;
    const openingStock = Math.max(0, input.opening_stock);
    const currentStock = isNew ? openingStock : existing.current_stock;

    const product: Product = {
      id,
      business_id: input.business_id,
      category_id: input.category_id ?? null,
      category_name: input.category_name.trim() || 'General',
      name: input.name.trim(),
      sku: input.sku?.trim() || null,
      barcode: input.barcode?.trim() || null,
      image_url: input.image_url ?? existing?.image_url ?? null,
      unit: input.unit.trim() || 'pcs',
      purchase_price: roundMoney(input.purchase_price),
      selling_price: roundMoney(input.selling_price),
      gst_rate: Math.max(0, input.gst_rate),
      opening_stock: isNew ? openingStock : existing.opening_stock,
      current_stock: currentStock,
      min_stock_level: Math.max(0, input.min_stock_level),
      damaged_stock: input.damaged_stock ?? existing?.damaged_stock ?? 0,
      expiry_date: input.expiry_date?.trim() || null,
      description: input.description?.trim() || null,
      is_active: true,
      created_at: existing?.created_at ?? now,
      updated_at: now,
      deleted_at: null,
      sync_status: 'pending',
    };

    await txn.runAsync(
      `INSERT OR REPLACE INTO products (
        id, business_id, category_id, category_name, name, sku, barcode, image_url, unit,
        purchase_price, selling_price, gst_rate, opening_stock, current_stock, min_stock_level,
        damaged_stock, expiry_date, description, is_active, created_at, updated_at, deleted_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, 'pending')`,
      product.id,
      product.business_id,
      product.category_id,
      product.category_name,
      product.name,
      product.sku,
      product.barcode,
      product.image_url,
      product.unit,
      product.purchase_price,
      product.selling_price,
      product.gst_rate,
      product.opening_stock,
      product.current_stock,
      product.min_stock_level,
      product.damaged_stock,
      product.expiry_date,
      product.description,
      product.created_at,
      product.updated_at,
    );

    await enqueueOutbox(txn, {
      businessId: product.business_id,
      tableName: 'products',
      recordId: product.id,
      operation: 'upsert',
      payload: {
        ...product,
        sync_status: undefined,
      },
    });

    if (isNew && openingStock > 0) {
      const movId = generateId();
      const idemKey = `opening:${product.id}`;
      await txn.runAsync(
        `INSERT INTO inventory_movements (
          id, business_id, product_id, movement_type, quantity_delta, stock_after, unit_cost,
          reference_type, reference_id, notes, idempotency_key, created_at, updated_at, sync_status
        ) VALUES (?, ?, ?, 'opening', ?, ?, ?, 'product', ?, 'Opening stock', ?, ?, ?, 'pending')`,
        movId,
        product.business_id,
        product.id,
        openingStock,
        openingStock,
        product.purchase_price,
        product.id,
        idemKey,
        now,
        now,
      );
      await enqueueOutbox(txn, {
        businessId: product.business_id,
        tableName: 'inventory_movements',
        recordId: movId,
        operation: 'upsert',
        idempotencyKey: idemKey,
        payload: {
          id: movId,
          business_id: product.business_id,
          product_id: product.id,
          movement_type: 'opening',
          quantity_delta: openingStock,
          stock_after: openingStock,
          unit_cost: product.purchase_price,
          reference_type: 'product',
          reference_id: product.id,
          notes: 'Opening stock',
          idempotency_key: idemKey,
          created_at: now,
          updated_at: now,
        },
      });
    }

    return product;
  });
}

export async function adjustProductStock(params: {
  businessId: string;
  productId: string;
  type: 'adjustment_in' | 'adjustment_out';
  quantity: number;
  notes?: string;
  allowNegativeStock: boolean;
}): Promise<Product> {
  assertActiveSubscriptionEntitlement('adjusting inventory stock');
  assertStaffPermission('inventory', 'adjusting inventory stock');
  if (params.quantity <= 0) {
    throw new Error('Adjustment quantity must be greater than zero');
  }

  return withDbTransaction(async (txn) => {
    const row = await txn.getFirstAsync<RawProductRow>(
      'SELECT * FROM products WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
      params.productId,
      params.businessId,
    );
    if (!row) throw new Error('Product not found');

    const delta = params.type === 'adjustment_in' ? params.quantity : -params.quantity;
    const nextStock = Number((row.current_stock + delta).toFixed(3));

    if (!params.allowNegativeStock && nextStock < 0) {
      throw new Error(`Insufficient stock for ${row.name}. Available: ${row.current_stock} ${row.unit}`);
    }

    const now = nowIso();
    await txn.runAsync(
      `UPDATE products SET current_stock = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      nextStock,
      now,
      row.id,
    );

    const movId = generateId();
    const idemKey = `adj:${row.id}:${now}:${generateId()}`;
    const movementType: InventoryMovementType = params.type;

    await txn.runAsync(
      `INSERT INTO inventory_movements (
        id, business_id, product_id, movement_type, quantity_delta, stock_after, unit_cost,
        reference_type, reference_id, notes, idempotency_key, created_at, updated_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'adjustment', ?, ?, ?, ?, ?, 'pending')`,
      movId,
      params.businessId,
      row.id,
      movementType,
      delta,
      nextStock,
      row.purchase_price,
      movId,
      params.notes?.trim() || (params.type === 'adjustment_in' ? 'Manual stock in' : 'Manual stock out'),
      idemKey,
      now,
      now,
    );

    const updated = await txn.getFirstAsync<RawProductRow>('SELECT * FROM products WHERE id = ?', row.id);
    if (!updated) throw new Error('Product missing after update');

    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'products',
      recordId: row.id,
      operation: 'upsert',
      payload: { ...mapProduct(updated), sync_status: undefined },
    });

    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'inventory_movements',
      recordId: movId,
      operation: 'upsert',
      idempotencyKey: idemKey,
      payload: {
        id: movId,
        business_id: params.businessId,
        product_id: row.id,
        movement_type: movementType,
        quantity_delta: delta,
        stock_after: nextStock,
        unit_cost: row.purchase_price,
        reference_type: 'adjustment',
        reference_id: movId,
        notes: params.notes?.trim() || null,
        idempotency_key: idemKey,
        created_at: now,
        updated_at: now,
      },
    });

    return mapProduct(updated);
  });
}

export async function recordProductLoss(params: {
  businessId: string;
  productId: string;
  type: 'damaged' | 'expired';
  quantity: number;
  notes?: string;
  allowNegativeStock: boolean;
}): Promise<Product> {
  assertActiveSubscriptionEntitlement('adjusting inventory stock');
  assertStaffPermission('inventory', 'recording damaged or expired stock');
  if (params.quantity <= 0) {
    throw new Error('Quantity must be greater than zero');
  }

  return withDbTransaction(async (txn) => {
    const row = await txn.getFirstAsync<RawProductRow>(
      'SELECT * FROM products WHERE id = ? AND business_id = ? AND deleted_at IS NULL',
      params.productId,
      params.businessId,
    );
    if (!row) throw new Error('Product not found');

    const delta = -params.quantity;
    const nextStock = Number((row.current_stock + delta).toFixed(3));
    if (!params.allowNegativeStock && nextStock < 0) {
      throw new Error(`Insufficient stock for ${row.name}. Available: ${row.current_stock} ${row.unit}`);
    }

    const nextDamaged = Number(((row.damaged_stock ?? 0) + params.quantity).toFixed(3));
    const now = nowIso();
    await txn.runAsync(
      `UPDATE products SET current_stock = ?, damaged_stock = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      nextStock,
      nextDamaged,
      now,
      row.id,
    );

    const movId = generateId();
    const idemKey = `loss:${params.type}:${row.id}:${now}:${generateId()}`;
    const noteText =
      params.notes?.trim() || (params.type === 'damaged' ? 'Damaged goods write-off' : 'Expired goods write-off');

    await txn.runAsync(
      `INSERT INTO inventory_movements (
        id, business_id, product_id, movement_type, quantity_delta, stock_after, unit_cost,
        reference_type, reference_id, notes, idempotency_key, created_at, updated_at, sync_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'loss', ?, ?, ?, ?, ?, 'pending')`,
      movId,
      params.businessId,
      row.id,
      params.type,
      delta,
      nextStock,
      row.purchase_price,
      movId,
      noteText,
      idemKey,
      now,
      now,
    );

    const updated = await txn.getFirstAsync<RawProductRow>('SELECT * FROM products WHERE id = ?', row.id);
    if (!updated) throw new Error('Product missing after loss update');

    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'products',
      recordId: row.id,
      operation: 'upsert',
      payload: { ...mapProduct(updated), sync_status: undefined },
    });

    await enqueueOutbox(txn, {
      businessId: params.businessId,
      tableName: 'inventory_movements',
      recordId: movId,
      operation: 'upsert',
      idempotencyKey: idemKey,
      payload: {
        id: movId,
        business_id: params.businessId,
        product_id: row.id,
        movement_type: params.type,
        quantity_delta: delta,
        stock_after: nextStock,
        unit_cost: row.purchase_price,
        reference_type: 'loss',
        reference_id: movId,
        notes: noteText,
        idempotency_key: idemKey,
        created_at: now,
        updated_at: now,
      },
    });

    return mapProduct(updated);
  });
}

export async function softDeleteProduct(businessId: string, productId: string): Promise<void> {
  assertActiveSubscriptionEntitlement('deleting products');
  assertStaffPermission('inventory', 'deleting products');
  const now = nowIso();
  await withDbTransaction(async (txn) => {
    const existing = await txn.getFirstAsync<RawProductRow>(
      'SELECT * FROM products WHERE id = ? AND business_id = ?',
      productId,
      businessId,
    );
    if (!existing) return;

    await txn.runAsync(
      `UPDATE products SET deleted_at = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      now,
      now,
      productId,
    );

    await enqueueOutbox(txn, {
      businessId,
      tableName: 'products',
      recordId: productId,
      operation: 'upsert',
      payload: {
        ...mapProduct(existing),
        deleted_at: now,
        updated_at: now,
        sync_status: undefined,
      },
    });
  });
}

export async function listInventoryMovements(
  businessId: string,
  productId?: string,
  limit = 100,
): Promise<(InventoryMovement & { product_name?: string; unit?: string })[]> {
  const db = await getDatabase();
  if (productId) {
    return db.getAllAsync(
      `SELECT m.*, p.name as product_name, p.unit as unit
       FROM inventory_movements m
       LEFT JOIN products p ON p.id = m.product_id
       WHERE m.business_id = ? AND m.product_id = ?
       ORDER BY m.created_at DESC LIMIT ?`,
      businessId,
      productId,
      limit,
    );
  }
  return db.getAllAsync(
    `SELECT m.*, p.name as product_name, p.unit as unit
     FROM inventory_movements m
     LEFT JOIN products p ON p.id = m.product_id
     WHERE m.business_id = ?
     ORDER BY m.created_at DESC LIMIT ?`,
    businessId,
    limit,
  );
}

export async function getInventoryValuation(businessId: string): Promise<{
  totalItems: number;
  totalUnits: number;
  costValue: number;
  retailValue: number;
  lowStockCount: number;
  outOfStockCount: number;
  expiringCount: number;
  damagedUnits: number;
}> {
  const db = await getDatabase();
  const cutoff = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const row = await db.getFirstAsync<{
    total_items: number;
    total_units: number;
    cost_value: number;
    retail_value: number;
    low_stock_count: number;
    out_of_stock_count: number;
    expiring_count: number;
    damaged_units: number;
  }>(
    `SELECT
      COUNT(*) as total_items,
      COALESCE(SUM(CASE WHEN current_stock > 0 THEN current_stock ELSE 0 END), 0) as total_units,
      COALESCE(SUM(CASE WHEN current_stock > 0 THEN ROUND(current_stock * purchase_price, 2) ELSE 0 END), 0) as cost_value,
      COALESCE(SUM(CASE WHEN current_stock > 0 THEN ROUND(current_stock * selling_price, 2) ELSE 0 END), 0) as retail_value,
      COALESCE(SUM(CASE WHEN current_stock > 0 AND current_stock <= min_stock_level THEN 1 ELSE 0 END), 0) as low_stock_count,
      COALESCE(SUM(CASE WHEN current_stock <= 0 THEN 1 ELSE 0 END), 0) as out_of_stock_count,
      COALESCE(SUM(CASE WHEN expiry_date IS NOT NULL AND expiry_date != '' AND expiry_date <= ? THEN 1 ELSE 0 END), 0) as expiring_count,
      COALESCE(SUM(damaged_stock), 0) as damaged_units
     FROM products
     WHERE business_id = ? AND deleted_at IS NULL`,
    cutoff,
    businessId,
  );

  return {
    totalItems: row?.total_items ?? 0,
    totalUnits: Number((row?.total_units ?? 0).toFixed(2)),
    costValue: roundMoney(row?.cost_value ?? 0),
    retailValue: roundMoney(row?.retail_value ?? 0),
    lowStockCount: row?.low_stock_count ?? 0,
    outOfStockCount: row?.out_of_stock_count ?? 0,
    expiringCount: row?.expiring_count ?? 0,
    damagedUnits: Number((row?.damaged_units ?? 0).toFixed(2)),
  };
}
