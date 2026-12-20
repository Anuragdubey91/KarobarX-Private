-- KarobarX Initial PostgreSQL Schema & Row Level Security
-- Safe to run via Supabase CLI (`supabase db push`) or Supabase SQL Editor.

create extension if not exists "pgcrypto";

-- ============================================================================
-- HELPER FUNCTIONS
-- ============================================================================

-- Sync-friendly updated_at trigger: bumps updated_at only if caller didn't explicitly update it
create or replace function public.handle_updated_at()
returns trigger
language plpgsql
as $$
begin
  if new.updated_at is not distinct from old.updated_at then
    new.updated_at = timezone('utc', now());
  end if;
  return new;
end;
$$;

-- ============================================================================
-- 1. PROFILES & APP SETTINGS
-- ============================================================================

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  full_name text not null default '',
  phone text,
  email text,
  avatar_url text,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create trigger trg_profiles_updated_at
  before update on public.profiles
  for each row execute function public.handle_updated_at();

create table if not exists public.app_settings (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references public.profiles(id) on delete cascade,
  language text not null default 'en' check (language in ('en', 'hi')),
  theme_mode text not null default 'light' check (theme_mode in ('light', 'dark', 'system')),
  low_stock_alerts boolean not null default true,
  payment_reminders boolean not null default true,
  backup_reminders boolean not null default true,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create trigger trg_app_settings_updated_at
  before update on public.app_settings
  for each row execute function public.handle_updated_at();

-- ============================================================================
-- 2. BUSINESSES & BUSINESS SETTINGS
-- ============================================================================

create table if not exists public.businesses (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles(id) on delete cascade,
  name text not null,
  owner_name text not null,
  category text not null default 'Retail',
  phone text not null default '',
  email text,
  address text,
  gstin text,
  currency text not null default 'INR',
  financial_year text not null default '2026-2027',
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  deleted_at timestamptz
);

create index if not exists idx_businesses_owner_id on public.businesses(owner_id);

create trigger trg_businesses_updated_at
  before update on public.businesses
  for each row execute function public.handle_updated_at();

-- Authorization helper used across all business-scoped RLS policies
create or replace function public.is_business_owner(target_business_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.businesses b
    where b.id = target_business_id
      and b.owner_id = auth.uid()
      and b.deleted_at is null
  );
$$;

create table if not exists public.business_settings (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null unique references public.businesses(id) on delete cascade,
  invoice_prefix text not null default 'KX',
  next_invoice_number integer not null default 1 check (next_invoice_number >= 1),
  gst_enabled boolean not null default true,
  default_gst_rate numeric(5,2) not null default 18.00 check (default_gst_rate >= 0 and default_gst_rate <= 100),
  allow_negative_stock boolean not null default false,
  invoice_footer text not null default 'Thank you for your business!',
  terms_and_conditions text,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create trigger trg_business_settings_updated_at
  before update on public.business_settings
  for each row execute function public.handle_updated_at();

-- ============================================================================
-- 3. PRODUCTS & INVENTORY
-- ============================================================================

create table if not exists public.product_categories (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null,
  description text,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  deleted_at timestamptz
);

create index if not exists idx_product_categories_business on public.product_categories(business_id);

create trigger trg_product_categories_updated_at
  before update on public.product_categories
  for each row execute function public.handle_updated_at();

create table if not exists public.products (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  category_id uuid references public.product_categories(id) on delete set null,
  category_name text not null default 'General',
  name text not null,
  sku text,
  barcode text,
  image_url text,
  unit text not null default 'pcs',
  purchase_price numeric(14,2) not null default 0 check (purchase_price >= 0),
  selling_price numeric(14,2) not null default 0 check (selling_price >= 0),
  gst_rate numeric(5,2) not null default 0 check (gst_rate >= 0 and gst_rate <= 100),
  opening_stock numeric(14,3) not null default 0,
  current_stock numeric(14,3) not null default 0,
  min_stock_level numeric(14,3) not null default 5 check (min_stock_level >= 0),
  description text,
  is_active boolean not null default true,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  deleted_at timestamptz
);

create index if not exists idx_products_business on public.products(business_id);
create index if not exists idx_products_barcode on public.products(business_id, barcode) where barcode is not null;
create index if not exists idx_products_sku on public.products(business_id, sku) where sku is not null;

create trigger trg_products_updated_at
  before update on public.products
  for each row execute function public.handle_updated_at();

create table if not exists public.inventory_movements (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  product_id uuid not null references public.products(id) on delete cascade,
  movement_type text not null check (
    movement_type in ('opening', 'purchase', 'sale', 'sale_return', 'purchase_return', 'adjustment_in', 'adjustment_out')
  ),
  quantity_delta numeric(14,3) not null,
  stock_after numeric(14,3) not null,
  unit_cost numeric(14,2) not null default 0,
  reference_type text,
  reference_id uuid,
  notes text,
  idempotency_key text unique,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_inv_movements_business_product on public.inventory_movements(business_id, product_id, created_at desc);

create trigger trg_inventory_movements_updated_at
  before update on public.inventory_movements
  for each row execute function public.handle_updated_at();

-- ============================================================================
-- 4. CUSTOMERS & SUPPLIERS
-- ============================================================================

create table if not exists public.customers (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null,
  phone text,
  email text,
  address text,
  gstin text,
  notes text,
  current_balance numeric(14,2) not null default 0,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  deleted_at timestamptz
);

create index if not exists idx_customers_business on public.customers(business_id);

create trigger trg_customers_updated_at
  before update on public.customers
  for each row execute function public.handle_updated_at();

create table if not exists public.suppliers (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null,
  phone text,
  email text,
  address text,
  gstin text,
  notes text,
  current_balance numeric(14,2) not null default 0,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  deleted_at timestamptz
);

create index if not exists idx_suppliers_business on public.suppliers(business_id);

create trigger trg_suppliers_updated_at
  before update on public.suppliers
  for each row execute function public.handle_updated_at();

-- ============================================================================
-- 5. SALES & POS BILLING
-- ============================================================================

create table if not exists public.sales (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  customer_id uuid references public.customers(id) on delete set null,
  customer_name text,
  invoice_number text not null,
  sale_date timestamptz not null default timezone('utc', now()),
  is_gst_invoice boolean not null default false,
  subtotal numeric(14,2) not null default 0,
  discount_amount numeric(14,2) not null default 0,
  tax_amount numeric(14,2) not null default 0,
  total_amount numeric(14,2) not null default 0,
  paid_amount numeric(14,2) not null default 0,
  due_amount numeric(14,2) not null default 0,
  payment_status text not null check (payment_status in ('paid', 'partial', 'unpaid')),
  status text not null default 'completed' check (status in ('completed', 'returned', 'cancelled')),
  notes text,
  idempotency_key text unique,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  deleted_at timestamptz,
  unique (business_id, invoice_number)
);

create index if not exists idx_sales_business_date on public.sales(business_id, sale_date desc);
create index if not exists idx_sales_customer on public.sales(customer_id) where customer_id is not null;

create trigger trg_sales_updated_at
  before update on public.sales
  for each row execute function public.handle_updated_at();

create table if not exists public.sale_items (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  sale_id uuid not null references public.sales(id) on delete cascade,
  product_id uuid references public.products(id) on delete set null,
  product_name text not null,
  unit text not null default 'pcs',
  quantity numeric(14,3) not null check (quantity > 0),
  unit_price numeric(14,2) not null check (unit_price >= 0),
  purchase_cost numeric(14,2) not null default 0 check (purchase_cost >= 0),
  discount_amount numeric(14,2) not null default 0 check (discount_amount >= 0),
  tax_rate numeric(5,2) not null default 0 check (tax_rate >= 0),
  tax_amount numeric(14,2) not null default 0 check (tax_amount >= 0),
  line_total numeric(14,2) not null check (line_total >= 0),
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_sale_items_sale on public.sale_items(sale_id);

create trigger trg_sale_items_updated_at
  before update on public.sale_items
  for each row execute function public.handle_updated_at();

create table if not exists public.sale_payments (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  sale_id uuid not null references public.sales(id) on delete cascade,
  customer_id uuid references public.customers(id) on delete set null,
  amount numeric(14,2) not null check (amount >= 0),
  payment_method text not null check (payment_method in ('cash', 'upi', 'card', 'bank', 'credit')),
  reference_no text,
  payment_date timestamptz not null default timezone('utc', now()),
  notes text,
  idempotency_key text unique,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_sale_payments_sale on public.sale_payments(sale_id);

create trigger trg_sale_payments_updated_at
  before update on public.sale_payments
  for each row execute function public.handle_updated_at();

-- ============================================================================
-- 6. PURCHASES
-- ============================================================================

create table if not exists public.purchases (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  supplier_id uuid references public.suppliers(id) on delete set null,
  supplier_name text,
  invoice_number text not null,
  purchase_date timestamptz not null default timezone('utc', now()),
  subtotal numeric(14,2) not null default 0,
  additional_costs numeric(14,2) not null default 0,
  tax_amount numeric(14,2) not null default 0,
  total_amount numeric(14,2) not null default 0,
  paid_amount numeric(14,2) not null default 0,
  due_amount numeric(14,2) not null default 0,
  payment_status text not null check (payment_status in ('paid', 'partial', 'unpaid')),
  status text not null default 'completed' check (status in ('completed', 'returned', 'cancelled')),
  notes text,
  idempotency_key text unique,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  deleted_at timestamptz
);

create index if not exists idx_purchases_business_date on public.purchases(business_id, purchase_date desc);

create trigger trg_purchases_updated_at
  before update on public.purchases
  for each row execute function public.handle_updated_at();

create table if not exists public.purchase_items (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  purchase_id uuid not null references public.purchases(id) on delete cascade,
  product_id uuid references public.products(id) on delete set null,
  product_name text not null,
  unit text not null default 'pcs',
  quantity numeric(14,3) not null check (quantity > 0),
  unit_cost numeric(14,2) not null check (unit_cost >= 0),
  tax_amount numeric(14,2) not null default 0 check (tax_amount >= 0),
  line_total numeric(14,2) not null check (line_total >= 0),
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_purchase_items_purchase on public.purchase_items(purchase_id);

create trigger trg_purchase_items_updated_at
  before update on public.purchase_items
  for each row execute function public.handle_updated_at();

create table if not exists public.purchase_payments (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  purchase_id uuid not null references public.purchases(id) on delete cascade,
  supplier_id uuid references public.suppliers(id) on delete set null,
  amount numeric(14,2) not null check (amount >= 0),
  payment_method text not null check (payment_method in ('cash', 'upi', 'card', 'bank', 'credit')),
  reference_no text,
  payment_date timestamptz not null default timezone('utc', now()),
  notes text,
  idempotency_key text unique,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_purchase_payments_purchase on public.purchase_payments(purchase_id);

create trigger trg_purchase_payments_updated_at
  before update on public.purchase_payments
  for each row execute function public.handle_updated_at();

-- ============================================================================
-- 7. EXPENSES
-- ============================================================================

create table if not exists public.expense_categories (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  deleted_at timestamptz
);

create index if not exists idx_expense_categories_business on public.expense_categories(business_id);

create trigger trg_expense_categories_updated_at
  before update on public.expense_categories
  for each row execute function public.handle_updated_at();

create table if not exists public.expenses (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  category_id uuid references public.expense_categories(id) on delete set null,
  category_name text not null default 'Other',
  description text not null,
  amount numeric(14,2) not null check (amount > 0),
  payment_method text not null check (payment_method in ('cash', 'upi', 'card', 'bank')),
  expense_date timestamptz not null default timezone('utc', now()),
  receipt_url text,
  notes text,
  idempotency_key text unique,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  deleted_at timestamptz
);

create index if not exists idx_expenses_business_date on public.expenses(business_id, expense_date desc);

create trigger trg_expenses_updated_at
  before update on public.expenses
  for each row execute function public.handle_updated_at();

-- ============================================================================
-- 8. UDHAAR / KHATA LEDGERS
-- ============================================================================

create table if not exists public.customer_ledger (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  customer_id uuid not null references public.customers(id) on delete cascade,
  entry_type text not null check (entry_type in ('baaki', 'jama', 'sale', 'payment', 'return', 'adjustment')),
  direction text not null check (direction in ('debit', 'credit')),
  amount numeric(14,2) not null check (amount > 0),
  balance_after numeric(14,2) not null,
  payment_method text,
  reference_type text,
  reference_id uuid,
  entry_date timestamptz not null default timezone('utc', now()),
  notes text,
  idempotency_key text unique,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_customer_ledger_customer_date on public.customer_ledger(customer_id, entry_date desc);

create trigger trg_customer_ledger_updated_at
  before update on public.customer_ledger
  for each row execute function public.handle_updated_at();

create table if not exists public.supplier_ledger (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  supplier_id uuid not null references public.suppliers(id) on delete cascade,
  entry_type text not null check (entry_type in ('baaki', 'jama', 'purchase', 'payment', 'return', 'adjustment')),
  direction text not null check (direction in ('debit', 'credit')),
  amount numeric(14,2) not null check (amount > 0),
  balance_after numeric(14,2) not null,
  payment_method text,
  reference_type text,
  reference_id uuid,
  entry_date timestamptz not null default timezone('utc', now()),
  notes text,
  idempotency_key text unique,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_supplier_ledger_supplier_date on public.supplier_ledger(supplier_id, entry_date desc);

create trigger trg_supplier_ledger_updated_at
  before update on public.supplier_ledger
  for each row execute function public.handle_updated_at();

-- ============================================================================
-- 9. NOTIFICATIONS & SYNC METADATA
-- ============================================================================

create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  type text not null check (type in ('low_stock', 'out_of_stock', 'customer_due', 'supplier_due', 'backup', 'system')),
  title text not null,
  body text not null,
  entity_type text,
  entity_id uuid,
  is_read boolean not null default false,
  scheduled_for timestamptz,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_notifications_business on public.notifications(business_id, created_at desc);

create trigger trg_notifications_updated_at
  before update on public.notifications
  for each row execute function public.handle_updated_at();

create table if not exists public.sync_metadata (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  device_id text not null,
  entity_type text not null,
  last_synced_at timestamptz not null default timezone('utc', now()),
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  unique (business_id, device_id, entity_type)
);

create trigger trg_sync_metadata_updated_at
  before update on public.sync_metadata
  for each row execute function public.handle_updated_at();

-- ============================================================================
-- 10. AUTO-CREATE PROFILE ON AUTH SIGNUP
-- ============================================================================

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, full_name, email, phone)
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'full_name', ''),
    new.email,
    new.phone
  )
  on conflict (id) do nothing;

  insert into public.app_settings (user_id)
  values (new.id)
  on conflict (user_id) do nothing;

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ============================================================================
-- 11. ROW LEVEL SECURITY (RLS) POLICIES
-- ============================================================================

alter table public.profiles enable row level security;
alter table public.app_settings enable row level security;
alter table public.businesses enable row level security;
alter table public.business_settings enable row level security;
alter table public.product_categories enable row level security;
alter table public.products enable row level security;
alter table public.inventory_movements enable row level security;
alter table public.customers enable row level security;
alter table public.suppliers enable row level security;
alter table public.sales enable row level security;
alter table public.sale_items enable row level security;
alter table public.sale_payments enable row level security;
alter table public.purchases enable row level security;
alter table public.purchase_items enable row level security;
alter table public.purchase_payments enable row level security;
alter table public.expense_categories enable row level security;
alter table public.expenses enable row level security;
alter table public.customer_ledger enable row level security;
alter table public.supplier_ledger enable row level security;
alter table public.notifications enable row level security;
alter table public.sync_metadata enable row level security;

-- Profiles
create policy "Users can view own profile" on public.profiles for select using (auth.uid() = id);
create policy "Users can insert own profile" on public.profiles for insert with check (auth.uid() = id);
create policy "Users can update own profile" on public.profiles for update using (auth.uid() = id) with check (auth.uid() = id);

-- App settings
create policy "Users can manage own app_settings" on public.app_settings for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- Businesses
create policy "Users can view own businesses" on public.businesses for select using (auth.uid() = owner_id);
create policy "Users can create own businesses" on public.businesses for insert with check (auth.uid() = owner_id);
create policy "Users can update own businesses" on public.businesses for update using (auth.uid() = owner_id) with check (auth.uid() = owner_id);
create policy "Users can delete own businesses" on public.businesses for delete using (auth.uid() = owner_id);

-- Business-scoped tables (strict isolation via public.is_business_owner)
create policy "Owner access business_settings" on public.business_settings for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access product_categories" on public.product_categories for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access products" on public.products for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access inventory_movements" on public.inventory_movements for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access customers" on public.customers for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access suppliers" on public.suppliers for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access sales" on public.sales for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access sale_items" on public.sale_items for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access sale_payments" on public.sale_payments for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access purchases" on public.purchases for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access purchase_items" on public.purchase_items for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access purchase_payments" on public.purchase_payments for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access expense_categories" on public.expense_categories for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access expenses" on public.expenses for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access customer_ledger" on public.customer_ledger for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access supplier_ledger" on public.supplier_ledger for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access notifications" on public.notifications for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access sync_metadata" on public.sync_metadata for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));
