export interface SqliteMigration {
  version: number;
  name: string;
  sql: string;
}

export const SQLITE_MIGRATIONS: SqliteMigration[] = [
  {
    version: 1,
    name: 'initial_karobarx_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS businesses (
        id TEXT PRIMARY KEY NOT NULL,
        owner_id TEXT NOT NULL,
        name TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'Retail',
        phone TEXT NOT NULL DEFAULT '',
        email TEXT,
        address TEXT,
        gstin TEXT,
        currency TEXT NOT NULL DEFAULT 'INR',
        financial_year TEXT NOT NULL DEFAULT '2026-2027',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );

      CREATE TABLE IF NOT EXISTS business_settings (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL UNIQUE,
        invoice_prefix TEXT NOT NULL DEFAULT 'KX',
        next_invoice_number INTEGER NOT NULL DEFAULT 1,
        gst_enabled INTEGER NOT NULL DEFAULT 1,
        default_gst_rate REAL NOT NULL DEFAULT 18,
        allow_negative_stock INTEGER NOT NULL DEFAULT 0,
        invoice_footer TEXT NOT NULL DEFAULT 'Thank you for your business!',
        terms_and_conditions TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );

      CREATE TABLE IF NOT EXISTS product_categories (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );

      CREATE TABLE IF NOT EXISTS products (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        category_id TEXT,
        category_name TEXT NOT NULL DEFAULT 'General',
        name TEXT NOT NULL,
        sku TEXT,
        barcode TEXT,
        image_url TEXT,
        unit TEXT NOT NULL DEFAULT 'pcs',
        purchase_price REAL NOT NULL DEFAULT 0,
        selling_price REAL NOT NULL DEFAULT 0,
        gst_rate REAL NOT NULL DEFAULT 0,
        opening_stock REAL NOT NULL DEFAULT 0,
        current_stock REAL NOT NULL DEFAULT 0,
        min_stock_level REAL NOT NULL DEFAULT 5,
        description TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_products_business ON products(business_id);
      CREATE INDEX IF NOT EXISTS idx_products_barcode ON products(business_id, barcode);

      CREATE TABLE IF NOT EXISTS inventory_movements (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        product_id TEXT NOT NULL,
        movement_type TEXT NOT NULL,
        quantity_delta REAL NOT NULL,
        stock_after REAL NOT NULL,
        unit_cost REAL NOT NULL DEFAULT 0,
        reference_type TEXT,
        reference_id TEXT,
        notes TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_inv_movements_product ON inventory_movements(business_id, product_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS customers (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        name TEXT NOT NULL,
        phone TEXT,
        email TEXT,
        address TEXT,
        gstin TEXT,
        notes TEXT,
        current_balance REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_customers_business ON customers(business_id);

      CREATE TABLE IF NOT EXISTS suppliers (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        name TEXT NOT NULL,
        phone TEXT,
        email TEXT,
        address TEXT,
        gstin TEXT,
        notes TEXT,
        current_balance REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_suppliers_business ON suppliers(business_id);

      CREATE TABLE IF NOT EXISTS sales (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        customer_id TEXT,
        customer_name TEXT,
        invoice_number TEXT NOT NULL,
        sale_date TEXT NOT NULL,
        is_gst_invoice INTEGER NOT NULL DEFAULT 0,
        subtotal REAL NOT NULL DEFAULT 0,
        discount_amount REAL NOT NULL DEFAULT 0,
        tax_amount REAL NOT NULL DEFAULT 0,
        total_amount REAL NOT NULL DEFAULT 0,
        paid_amount REAL NOT NULL DEFAULT 0,
        due_amount REAL NOT NULL DEFAULT 0,
        payment_status TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'completed',
        notes TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_sales_business_date ON sales(business_id, sale_date DESC);

      CREATE TABLE IF NOT EXISTS sale_items (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        sale_id TEXT NOT NULL,
        product_id TEXT,
        product_name TEXT NOT NULL,
        unit TEXT NOT NULL DEFAULT 'pcs',
        quantity REAL NOT NULL,
        unit_price REAL NOT NULL,
        purchase_cost REAL NOT NULL DEFAULT 0,
        discount_amount REAL NOT NULL DEFAULT 0,
        tax_rate REAL NOT NULL DEFAULT 0,
        tax_amount REAL NOT NULL DEFAULT 0,
        line_total REAL NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_sale_items_sale ON sale_items(sale_id);

      CREATE TABLE IF NOT EXISTS sale_payments (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        sale_id TEXT NOT NULL,
        customer_id TEXT,
        amount REAL NOT NULL,
        payment_method TEXT NOT NULL,
        reference_no TEXT,
        payment_date TEXT NOT NULL,
        notes TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_sale_payments_sale ON sale_payments(sale_id);

      CREATE TABLE IF NOT EXISTS purchases (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        supplier_id TEXT,
        supplier_name TEXT,
        invoice_number TEXT NOT NULL,
        purchase_date TEXT NOT NULL,
        subtotal REAL NOT NULL DEFAULT 0,
        additional_costs REAL NOT NULL DEFAULT 0,
        tax_amount REAL NOT NULL DEFAULT 0,
        total_amount REAL NOT NULL DEFAULT 0,
        paid_amount REAL NOT NULL DEFAULT 0,
        due_amount REAL NOT NULL DEFAULT 0,
        payment_status TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'completed',
        notes TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_purchases_business_date ON purchases(business_id, purchase_date DESC);

      CREATE TABLE IF NOT EXISTS purchase_items (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        purchase_id TEXT NOT NULL,
        product_id TEXT,
        product_name TEXT NOT NULL,
        unit TEXT NOT NULL DEFAULT 'pcs',
        quantity REAL NOT NULL,
        unit_cost REAL NOT NULL,
        tax_amount REAL NOT NULL DEFAULT 0,
        line_total REAL NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_purchase_items_purchase ON purchase_items(purchase_id);

      CREATE TABLE IF NOT EXISTS purchase_payments (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        purchase_id TEXT NOT NULL,
        supplier_id TEXT,
        amount REAL NOT NULL,
        payment_method TEXT NOT NULL,
        reference_no TEXT,
        payment_date TEXT NOT NULL,
        notes TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );

      CREATE TABLE IF NOT EXISTS expense_categories (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );

      CREATE TABLE IF NOT EXISTS expenses (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        category_id TEXT,
        category_name TEXT NOT NULL DEFAULT 'Other',
        description TEXT NOT NULL,
        amount REAL NOT NULL,
        payment_method TEXT NOT NULL,
        expense_date TEXT NOT NULL,
        receipt_url TEXT,
        notes TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_expenses_business_date ON expenses(business_id, expense_date DESC);

      CREATE TABLE IF NOT EXISTS customer_ledger (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        entry_type TEXT NOT NULL,
        direction TEXT NOT NULL,
        amount REAL NOT NULL,
        balance_after REAL NOT NULL,
        payment_method TEXT,
        reference_type TEXT,
        reference_id TEXT,
        entry_date TEXT NOT NULL,
        notes TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_customer_ledger_customer ON customer_ledger(customer_id, entry_date DESC);

      CREATE TABLE IF NOT EXISTS supplier_ledger (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        supplier_id TEXT NOT NULL,
        entry_type TEXT NOT NULL,
        direction TEXT NOT NULL,
        amount REAL NOT NULL,
        balance_after REAL NOT NULL,
        payment_method TEXT,
        reference_type TEXT,
        reference_id TEXT,
        entry_date TEXT NOT NULL,
        notes TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_supplier_ledger_supplier ON supplier_ledger(supplier_id, entry_date DESC);

      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        entity_type TEXT,
        entity_id TEXT,
        is_read INTEGER NOT NULL DEFAULT 0,
        scheduled_for TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_notifications_business ON notifications(business_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS sync_outbox (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        table_name TEXT NOT NULL,
        record_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        payload TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        next_retry_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sync_outbox_pending ON sync_outbox(business_id, attempts, next_retry_at, created_at);

      CREATE TABLE IF NOT EXISTS sync_metadata (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: 'upgrade_v2_features',
    sql: `
      ALTER TABLE businesses ADD COLUMN logo_url TEXT;
      ALTER TABLE businesses ADD COLUMN upi_id TEXT;

      ALTER TABLE business_settings ADD COLUMN invoice_template TEXT NOT NULL DEFAULT 'classic';
      ALTER TABLE business_settings ADD COLUMN invoice_color TEXT NOT NULL DEFAULT '#1E40AF';
      ALTER TABLE business_settings ADD COLUMN invoice_paper_size TEXT NOT NULL DEFAULT 'a4';
      ALTER TABLE business_settings ADD COLUMN thermal_printer_name TEXT;
      ALTER TABLE business_settings ADD COLUMN thermal_printer_width INTEGER NOT NULL DEFAULT 58;

      ALTER TABLE products ADD COLUMN expiry_date TEXT;
      ALTER TABLE products ADD COLUMN damaged_stock REAL NOT NULL DEFAULT 0;

      ALTER TABLE sales ADD COLUMN staff_id TEXT;
      ALTER TABLE sales ADD COLUMN staff_name TEXT;
      ALTER TABLE sales ADD COLUMN quotation_id TEXT;
      ALTER TABLE sales ADD COLUMN delivery_order_id TEXT;
      ALTER TABLE sales ADD COLUMN cash_received REAL;
      ALTER TABLE sales ADD COLUMN change_returned REAL;
      ALTER TABLE sales ADD COLUMN edited_at TEXT;
      ALTER TABLE sales ADD COLUMN edit_count INTEGER NOT NULL DEFAULT 0;

      ALTER TABLE sale_payments ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'verified';
      ALTER TABLE sale_payments ADD COLUMN verified_at TEXT;
      ALTER TABLE sale_payments ADD COLUMN upi_vpa TEXT;

      CREATE TABLE IF NOT EXISTS held_bills (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        label TEXT NOT NULL,
        customer_id TEXT,
        customer_name TEXT,
        items_json TEXT NOT NULL,
        gst_enabled INTEGER NOT NULL DEFAULT 1,
        bill_discount_type TEXT NOT NULL DEFAULT 'flat',
        bill_discount_value REAL NOT NULL DEFAULT 0,
        notes TEXT,
        staff_id TEXT,
        staff_name TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_held_bills_business ON held_bills(business_id);

      CREATE TABLE IF NOT EXISTS sale_audit_logs (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        sale_id TEXT NOT NULL,
        action TEXT NOT NULL,
        staff_id TEXT,
        staff_name TEXT,
        previous_total REAL,
        new_total REAL,
        summary TEXT NOT NULL,
        details_json TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_sale_audit_sale ON sale_audit_logs(sale_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS quotations (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        customer_id TEXT,
        customer_name TEXT,
        quotation_number TEXT NOT NULL,
        quotation_date TEXT NOT NULL,
        valid_until TEXT,
        is_gst INTEGER NOT NULL DEFAULT 1,
        subtotal REAL NOT NULL DEFAULT 0,
        discount_amount REAL NOT NULL DEFAULT 0,
        tax_amount REAL NOT NULL DEFAULT 0,
        total_amount REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'draft',
        converted_sale_id TEXT,
        notes TEXT,
        staff_id TEXT,
        staff_name TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_quotations_business_date ON quotations(business_id, quotation_date DESC);

      CREATE TABLE IF NOT EXISTS quotation_items (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        quotation_id TEXT NOT NULL,
        product_id TEXT,
        product_name TEXT NOT NULL,
        unit TEXT NOT NULL DEFAULT 'pcs',
        quantity REAL NOT NULL,
        unit_price REAL NOT NULL,
        purchase_cost REAL NOT NULL DEFAULT 0,
        discount_amount REAL NOT NULL DEFAULT 0,
        tax_rate REAL NOT NULL DEFAULT 0,
        tax_amount REAL NOT NULL DEFAULT 0,
        line_total REAL NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_quotation_items_q ON quotation_items(quotation_id);

      CREATE TABLE IF NOT EXISTS delivery_orders (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        customer_id TEXT,
        customer_name TEXT NOT NULL,
        customer_phone TEXT NOT NULL,
        delivery_address TEXT NOT NULL,
        order_number TEXT NOT NULL,
        order_date TEXT NOT NULL,
        scheduled_date TEXT,
        delivery_charge REAL NOT NULL DEFAULT 0,
        subtotal REAL NOT NULL DEFAULT 0,
        discount_amount REAL NOT NULL DEFAULT 0,
        tax_amount REAL NOT NULL DEFAULT 0,
        total_amount REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        converted_sale_id TEXT,
        notes TEXT,
        staff_id TEXT,
        staff_name TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_delivery_orders_business_date ON delivery_orders(business_id, order_date DESC);

      CREATE TABLE IF NOT EXISTS delivery_order_items (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        delivery_order_id TEXT NOT NULL,
        product_id TEXT,
        product_name TEXT NOT NULL,
        unit TEXT NOT NULL DEFAULT 'pcs',
        quantity REAL NOT NULL,
        unit_price REAL NOT NULL,
        purchase_cost REAL NOT NULL DEFAULT 0,
        tax_rate REAL NOT NULL DEFAULT 0,
        tax_amount REAL NOT NULL DEFAULT 0,
        line_total REAL NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_delivery_order_items_o ON delivery_order_items(delivery_order_id);

      CREATE TABLE IF NOT EXISTS staff_members (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        name TEXT NOT NULL,
        phone TEXT,
        email TEXT,
        role TEXT NOT NULL,
        pin_hash TEXT NOT NULL,
        permissions_json TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_staff_members_business ON staff_members(business_id);

      CREATE TABLE IF NOT EXISTS staff_activity_logs (
        id TEXT PRIMARY KEY NOT NULL,
        business_id TEXT NOT NULL,
        staff_id TEXT,
        staff_name TEXT NOT NULL,
        action TEXT NOT NULL,
        entity_type TEXT,
        entity_id TEXT,
        description TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_staff_activity_business ON staff_activity_logs(business_id, created_at DESC);
    `,
  },
  {
    version: 3,
    name: 'merchant_upi_settings',
    sql: `
      ALTER TABLE business_settings ADD COLUMN upi_merchant_name TEXT;
      ALTER TABLE business_settings ADD COLUMN preferred_payment_method TEXT NOT NULL DEFAULT 'cash';
      ALTER TABLE business_settings ADD COLUMN default_upi_option TEXT NOT NULL DEFAULT 'dynamic_qr';

      ALTER TABLE sale_payments ADD COLUMN upi_tr_ref TEXT;
      ALTER TABLE sale_payments ADD COLUMN verified_by TEXT;
      CREATE INDEX IF NOT EXISTS idx_sale_payments_upi_tr ON sale_payments(business_id, upi_tr_ref);
    `,
  },
  {
    version: 4,
    name: 'manual_upi_verification',
    sql: `
      ALTER TABLE sale_payments ADD COLUMN verification_method TEXT;
      ALTER TABLE sale_payments ADD COLUMN verified_by_staff_id TEXT;
    `,
  },
  {
    version: 5,
    name: 'business_insights_indexes',
    sql: `
      CREATE INDEX IF NOT EXISTS idx_sale_payments_business_date ON sale_payments(business_id, payment_date DESC);
      CREATE INDEX IF NOT EXISTS idx_customer_ledger_business_date ON customer_ledger(business_id, entry_date DESC);
      CREATE INDEX IF NOT EXISTS idx_inventory_movements_business_date ON inventory_movements(business_id, created_at DESC);
    `,
  },
  {
    version: 6,
    name: 'udhaar_jama_verification',
    sql: `
      ALTER TABLE customer_ledger ADD COLUMN previous_balance REAL;
      ALTER TABLE customer_ledger ADD COLUMN reference_no TEXT;
      ALTER TABLE customer_ledger ADD COLUMN upi_vpa TEXT;
      ALTER TABLE customer_ledger ADD COLUMN upi_tr_ref TEXT;
      ALTER TABLE customer_ledger ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'verified';
      ALTER TABLE customer_ledger ADD COLUMN verification_method TEXT;
      ALTER TABLE customer_ledger ADD COLUMN verified_by TEXT;
      ALTER TABLE customer_ledger ADD COLUMN verified_by_staff_id TEXT;
      ALTER TABLE customer_ledger ADD COLUMN verified_by_name TEXT;
      ALTER TABLE customer_ledger ADD COLUMN verified_at TEXT;
    `,
  },
  {
    version: 7,
    name: 'notifications_dedup_and_read_sync',
    sql: `
      ALTER TABLE notifications ADD COLUMN event_key TEXT;
      ALTER TABLE notifications ADD COLUMN read_at TEXT;

      DELETE FROM notifications
      WHERE id NOT IN (
        SELECT id FROM (
          SELECT id,
                 ROW_NUMBER() OVER (
                   PARTITION BY business_id, type, COALESCE(entity_id, ''), title, body, substr(created_at, 1, 10)
                   ORDER BY is_read DESC, updated_at DESC, created_at ASC, id ASC
                 ) AS rn
          FROM notifications
        )
        WHERE rn = 1
      );

      UPDATE notifications
      SET read_at = updated_at
      WHERE is_read = 1 AND read_at IS NULL;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_event_key
        ON notifications(business_id, event_key)
        WHERE event_key IS NOT NULL;
    `,
  },
  {
    version: 8,
    name: 'super_admin_licensing_and_updates',
    sql: `
      CREATE TABLE IF NOT EXISTS admin_profiles (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT,
        email TEXT NOT NULL UNIQUE,
        full_name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'super_admin',
        is_active INTEGER NOT NULL DEFAULT 1,
        last_login_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS salesmen (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT,
        name TEXT NOT NULL,
        phone TEXT NOT NULL,
        email TEXT,
        territory TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pricing_plans (
        id TEXT PRIMARY KEY NOT NULL,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        duration_days INTEGER NOT NULL,
        price_inr REAL NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 1,
        updated_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      INSERT OR IGNORE INTO pricing_plans (id, code, name, duration_days, price_inr, is_active, sort_order, updated_by, created_at, updated_at)
      VALUES
        ('plan_1m', '1m', '1 Month', 30, 99, 1, 1, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('plan_3m', '3m', '3 Months', 90, 199, 1, 2, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('plan_6m', '6m', '6 Months', 180, 299, 1, 3, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('plan_1y', '1y', '1 Year', 365, 499, 1, 4, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');

      CREATE TABLE IF NOT EXISTS platform_counters (
        counter_key TEXT PRIMARY KEY NOT NULL,
        next_value INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS shops (
        id TEXT PRIMARY KEY NOT NULL,
        shop_code TEXT NOT NULL UNIQUE,
        business_id TEXT,
        owner_user_id TEXT,
        shop_name TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        phone TEXT NOT NULL,
        email TEXT,
        category TEXT NOT NULL DEFAULT 'Retail',
        address TEXT,
        gstin TEXT,
        registered_by_id TEXT,
        registered_by_name TEXT,
        registered_by_role TEXT NOT NULL DEFAULT 'self',
        registration_date TEXT NOT NULL,
        account_status TEXT NOT NULL DEFAULT 'active',
        login_status TEXT NOT NULL DEFAULT 'active',
        trial_started_at TEXT,
        trial_expires_at TEXT,
        device_fingerprint TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_shops_phone ON shops(phone);
      CREATE INDEX IF NOT EXISTS idx_shops_gstin ON shops(gstin);

      CREATE TABLE IF NOT EXISTS shop_registrations (
        id TEXT PRIMARY KEY NOT NULL,
        registration_code TEXT NOT NULL UNIQUE,
        shop_id TEXT NOT NULL,
        shop_name TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        phone TEXT NOT NULL,
        email TEXT,
        category TEXT NOT NULL DEFAULT 'Retail',
        address TEXT,
        gstin TEXT,
        registered_by_id TEXT,
        registered_by_name TEXT,
        registered_by_role TEXT NOT NULL DEFAULT 'self',
        duplicate_check_status TEXT NOT NULL DEFAULT 'clear',
        duplicate_match_notes TEXT,
        matched_shop_ids_json TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        info_request_message TEXT,
        reviewed_by TEXT,
        reviewed_at TEXT,
        rejection_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_shop_regs_status ON shop_registrations(status, created_at DESC);

      CREATE TABLE IF NOT EXISTS licenses (
        id TEXT PRIMARY KEY NOT NULL,
        license_code TEXT NOT NULL UNIQUE,
        shop_id TEXT NOT NULL,
        plan_id TEXT,
        plan_name TEXT NOT NULL,
        duration_days INTEGER NOT NULL,
        amount_paid REAL NOT NULL DEFAULT 0,
        start_date TEXT NOT NULL,
        expiry_date TEXT NOT NULL,
        status TEXT NOT NULL,
        payment_order_id TEXT,
        payment_reference TEXT,
        activated_by TEXT,
        activated_at TEXT,
        suspended_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_licenses_shop ON licenses(shop_id, expiry_date DESC);

      CREATE TABLE IF NOT EXISTS payment_orders (
        id TEXT PRIMARY KEY NOT NULL,
        order_id TEXT NOT NULL UNIQUE,
        shop_id TEXT NOT NULL,
        shop_name TEXT NOT NULL,
        customer_name TEXT NOT NULL,
        phone TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        plan_name TEXT NOT NULL,
        plan_duration_days INTEGER NOT NULL,
        expected_amount REAL NOT NULL,
        submitted_amount REAL NOT NULL,
        merchant_upi_id TEXT NOT NULL,
        utr_number TEXT,
        normalized_utr TEXT,
        payment_date TEXT,
        payment_time TEXT,
        payer_details TEXT,
        screenshot_uri TEXT,
        payment_status TEXT NOT NULL DEFAULT 'pending',
        is_renewal INTEGER NOT NULL DEFAULT 0,
        verified_by TEXT,
        verified_at TEXT,
        rejection_reason TEXT,
        info_request_note TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_payment_orders_status ON payment_orders(payment_status, created_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_orders_verified_utr
        ON payment_orders(normalized_utr)
        WHERE payment_status = 'verified' AND normalized_utr IS NOT NULL;

      CREATE TABLE IF NOT EXISTS payment_verifications (
        id TEXT PRIMARY KEY NOT NULL,
        payment_order_id TEXT NOT NULL,
        order_id TEXT NOT NULL,
        shop_id TEXT NOT NULL,
        utr_number TEXT,
        submitted_amount REAL NOT NULL,
        expected_amount REAL NOT NULL,
        outcome TEXT NOT NULL,
        notes TEXT,
        admin_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_payment_verifications_order ON payment_verifications(payment_order_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS license_renewals (
        id TEXT PRIMARY KEY NOT NULL,
        shop_id TEXT NOT NULL,
        license_id TEXT NOT NULL,
        payment_order_id TEXT,
        plan_name TEXT NOT NULL,
        duration_days INTEGER NOT NULL,
        amount_paid REAL NOT NULL DEFAULT 0,
        previous_expiry_date TEXT,
        new_start_date TEXT NOT NULL,
        new_expiry_date TEXT NOT NULL,
        renewal_mode TEXT NOT NULL,
        reason TEXT,
        approved_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_license_renewals_shop ON license_renewals(shop_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS app_releases (
        id TEXT PRIMARY KEY NOT NULL,
        version TEXT NOT NULL,
        min_supported_version TEXT NOT NULL,
        runtime_version TEXT NOT NULL DEFAULT '1.0.0',
        release_channel TEXT NOT NULL DEFAULT 'apk',
        ota_channel TEXT,
        update_type TEXT NOT NULL DEFAULT 'optional',
        apk_url TEXT,
        apk_size_label TEXT,
        apk_sha256 TEXT,
        requires_native_apk INTEGER NOT NULL DEFAULT 1,
        release_notes TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'published',
        is_current_active INTEGER NOT NULL DEFAULT 0,
        published_by TEXT NOT NULL,
        published_at TEXT NOT NULL,
        disabled_at TEXT,
        rolled_back_from_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_app_releases_active ON app_releases(is_current_active, published_at DESC);

      CREATE TABLE IF NOT EXISTS support_tickets (
        id TEXT PRIMARY KEY NOT NULL,
        ticket_code TEXT NOT NULL UNIQUE,
        shop_id TEXT NOT NULL,
        shop_name TEXT NOT NULL,
        customer_name TEXT NOT NULL,
        phone TEXT NOT NULL,
        category TEXT NOT NULL,
        message TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        admin_reply TEXT,
        replied_by TEXT,
        replied_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_support_tickets_status ON support_tickets(status, created_at DESC);

      CREATE TABLE IF NOT EXISTS admin_activity_logs (
        id TEXT PRIMARY KEY NOT NULL,
        action TEXT NOT NULL,
        admin_id TEXT NOT NULL,
        admin_label TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        previous_value TEXT,
        new_value TEXT,
        reason TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_admin_logs_created ON admin_activity_logs(created_at DESC);
    `,
  },
  {
    version: 9,
    name: 'security_rate_limits_and_events',
    sql: `
      CREATE TABLE IF NOT EXISTS security_rate_limits (
        bucket_key TEXT PRIMARY KEY NOT NULL,
        action TEXT NOT NULL,
        subject TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        window_started_at TEXT NOT NULL,
        blocked_until TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS security_events (
        id TEXT PRIMARY KEY NOT NULL,
        event_type TEXT NOT NULL,
        severity TEXT NOT NULL,
        actor_key TEXT NOT NULL,
        details TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_security_events_created ON security_events(created_at DESC);
    `,
  },
  {
    version: 10,
    name: 'payment_order_sync_validation_state',
    sql: `
      ALTER TABLE payment_orders ADD COLUMN sync_validation_status TEXT NOT NULL DEFAULT 'validated';
      ALTER TABLE payment_orders ADD COLUMN server_expected_amount REAL;
      ALTER TABLE payment_orders ADD COLUMN price_change_note TEXT;
      ALTER TABLE payment_orders ADD COLUMN sync_status TEXT NOT NULL DEFAULT 'pending';
    `,
  },
  {
    version: 11,
    name: 'shop_registration_sync_tracking',
    sql: `
      ALTER TABLE shops ADD COLUMN sync_status TEXT NOT NULL DEFAULT 'pending';
      ALTER TABLE shops ADD COLUMN sync_error TEXT;
      ALTER TABLE shop_registrations ADD COLUMN sync_status TEXT NOT NULL DEFAULT 'pending';
      ALTER TABLE shop_registrations ADD COLUMN sync_error TEXT;
    `,
  },
];
