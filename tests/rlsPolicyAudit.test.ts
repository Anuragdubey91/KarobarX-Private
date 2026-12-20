import fs from 'node:fs';
import path from 'node:path';

describe('Database Authorization & Security Audit', () => {
  const schemaPath = path.resolve(__dirname, '../supabase/migrations/0001_initial_schema.sql');
  const rpcPath = path.resolve(__dirname, '../supabase/migrations/0002_rpc_functions.sql');
  const v2Path = path.resolve(__dirname, '../supabase/migrations/0003_upgrade_v2_features.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');
  const rpcSql = fs.readFileSync(rpcPath, 'utf8');
  const v2Sql = fs.readFileSync(v2Path, 'utf8');

  const businessScopedTables = [
    'business_settings',
    'product_categories',
    'products',
    'inventory_movements',
    'customers',
    'suppliers',
    'sales',
    'sale_items',
    'sale_payments',
    'purchases',
    'purchase_items',
    'purchase_payments',
    'expense_categories',
    'expenses',
    'customer_ledger',
    'supplier_ledger',
    'notifications',
    'sync_metadata',
  ];

  it('enables Row Level Security on all core and business-scoped tables', () => {
    expect(schemaSql).toContain('alter table public.profiles enable row level security;');
    expect(schemaSql).toContain('alter table public.businesses enable row level security;');
    expect(schemaSql).toContain('alter table public.app_settings enable row level security;');

    for (const table of businessScopedTables) {
      expect(schemaSql).toContain(`alter table public.${table} enable row level security;`);
      expect(schemaSql).toContain(`public.is_business_owner(business_id)`);
    }

    const v2Tables = [
      'held_bills',
      'sale_audit_logs',
      'quotations',
      'quotation_items',
      'delivery_orders',
      'delivery_order_items',
      'staff_members',
      'staff_activity_logs',
    ];
    for (const table of v2Tables) {
      expect(v2Sql).toContain(`alter table public.${table} enable row level security;`);
      expect(v2Sql).toContain(`public.is_business_owner(business_id)`);
    }
  });

  it('defines SECURITY DEFINER ownership check bound to auth.uid()', () => {
    expect(schemaSql).toContain('create or replace function public.is_business_owner');
    expect(schemaSql).toContain('b.owner_id = auth.uid()');
    expect(rpcSql).toContain('delete_my_account()');
    expect(rpcSql).toContain('auth.uid()');
  });

  it('never embeds service_role, gateway, or AI keys in mobile app source and enforces server auth', () => {
    const supabaseClientFile = fs.readFileSync(
      path.resolve(__dirname, '../src/services/supabase.ts'),
      'utf8',
    );
    const aiServiceExists = fs.existsSync(
      path.resolve(__dirname, '../src/services/aiService.ts'),
    );
    const insightsEngineFile = fs.readFileSync(
      path.resolve(__dirname, '../src/services/insightsEngine.ts'),
      'utf8',
    );
    const insightsScreenFile = fs.readFileSync(
      path.resolve(__dirname, '../src/app/business-insights.tsx'),
      'utf8',
    );
    const upiServiceFile = fs.readFileSync(
      path.resolve(__dirname, '../src/services/upiService.ts'),
      'utf8',
    );
    const verifyFnFile = fs.readFileSync(
      path.resolve(__dirname, '../supabase/functions/verify-upi-payment/index.ts'),
      'utf8',
    );
    const v4Sql = fs.readFileSync(
      path.resolve(__dirname, '../supabase/migrations/0004_merchant_upi_settings.sql'),
      'utf8',
    );
    const v5Sql = fs.readFileSync(
      path.resolve(__dirname, '../supabase/migrations/0005_manual_upi_verification.sql'),
      'utf8',
    );
    expect(supabaseClientFile).not.toContain('SERVICE_ROLE');
    expect(aiServiceExists).toBe(false);
    expect(insightsEngineFile).not.toMatch(/GEMINI_API_KEY|OPENAI_API_KEY|GROQ_API_KEY/);
    expect(insightsEngineFile).not.toMatch(/api\.openai\.com|generativelanguage\.googleapis\.com|api\.groq\.com/);
    expect(insightsEngineFile).not.toMatch(/AIza[0-9A-Za-z_-]{20,}/);
    expect(insightsEngineFile).not.toMatch(/\b(INSERT\s+INTO|DELETE\s+FROM|DROP\s+TABLE)\b/i);
    expect(insightsScreenFile).not.toMatch(/GEMINI_API_KEY|OPENAI_API_KEY|GROQ_API_KEY|fetch\(/);
    expect(upiServiceFile).not.toContain('MERCHANT_UPI_API_KEY');
    expect(upiServiceFile).not.toContain('UPI_GATEWAY_WEBHOOK_SECRET');
    expect(verifyFnFile).toContain('auth.getUser()');
    expect(verifyFnFile).toContain('owner_id');
    expect(v4Sql).toContain('upi_merchant_name');
    expect(v5Sql).toContain('verification_method');
  });
});
