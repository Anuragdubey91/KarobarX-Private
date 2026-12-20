-- KarobarX Feature Upgrade Migration v2 (Non-destructive additive migration)
-- Adds support for Held Bills, Split/Verified Payments, Cash Change, Invoice Templates/Logos,
-- Damaged & Expiry Inventory, Quotations, Delivery Orders, and Staff Management.

-- ============================================================================
-- 1. EXTEND EXISTING TABLES
-- ============================================================================

alter table public.businesses
  add column if not exists logo_url text,
  add column if not exists upi_id text;

alter table public.business_settings
  add column if not exists invoice_template text not null default 'classic',
  add column if not exists invoice_color text not null default '#1E40AF',
  add column if not exists invoice_paper_size text not null default 'a4',
  add column if not exists thermal_printer_name text,
  add column if not exists thermal_printer_width integer not null default 58;

alter table public.products
  add column if not exists expiry_date text,
  add column if not exists damaged_stock numeric(14,3) not null default 0;

alter table public.sales
  add column if not exists staff_id uuid,
  add column if not exists staff_name text,
  add column if not exists quotation_id uuid,
  add column if not exists delivery_order_id uuid,
  add column if not exists cash_received numeric(14,2),
  add column if not exists change_returned numeric(14,2),
  add column if not exists edited_at timestamptz,
  add column if not exists edit_count integer not null default 0;

alter table public.sale_payments
  add column if not exists verification_status text not null default 'verified',
  add column if not exists verified_at timestamptz,
  add column if not exists upi_vpa text;

-- Expand inventory_movements movement_type check to support damaged & expired tracking
alter table public.inventory_movements
  drop constraint if exists inventory_movements_movement_type_check;
alter table public.inventory_movements
  add constraint inventory_movements_movement_type_check check (
    movement_type in (
      'opening', 'purchase', 'sale', 'sale_return', 'purchase_return',
      'adjustment_in', 'adjustment_out', 'damaged', 'expired'
    )
  );

-- Expand notifications type check to support expiry alerts
alter table public.notifications
  drop constraint if exists notifications_type_check;
alter table public.notifications
  add constraint notifications_type_check check (
    type in ('low_stock', 'out_of_stock', 'customer_due', 'supplier_due', 'backup', 'system', 'expiry')
  );

-- ============================================================================
-- 2. HELD BILLS & INVOICE AUDIT LOGS
-- ============================================================================

create table if not exists public.held_bills (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  label text not null,
  customer_id uuid references public.customers(id) on delete set null,
  customer_name text,
  items_json text not null,
  gst_enabled boolean not null default true,
  bill_discount_type text not null default 'flat' check (bill_discount_type in ('flat', 'percent')),
  bill_discount_value numeric(14,2) not null default 0,
  notes text,
  staff_id uuid,
  staff_name text,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  deleted_at timestamptz
);

create index if not exists idx_held_bills_business on public.held_bills(business_id);

create trigger trg_held_bills_updated_at
  before update on public.held_bills
  for each row execute function public.handle_updated_at();

create table if not exists public.sale_audit_logs (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  sale_id uuid not null references public.sales(id) on delete cascade,
  action text not null check (action in ('created', 'edited', 'returned', 'cancelled', 'payment_added')),
  staff_id uuid,
  staff_name text,
  previous_total numeric(14,2),
  new_total numeric(14,2),
  summary text not null,
  details_json text,
  idempotency_key text unique,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_sale_audit_logs_sale on public.sale_audit_logs(sale_id, created_at desc);

create trigger trg_sale_audit_logs_updated_at
  before update on public.sale_audit_logs
  for each row execute function public.handle_updated_at();

-- ============================================================================
-- 3. QUOTATIONS
-- ============================================================================

create table if not exists public.quotations (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  customer_id uuid references public.customers(id) on delete set null,
  customer_name text,
  quotation_number text not null,
  quotation_date timestamptz not null default timezone('utc', now()),
  valid_until timestamptz,
  is_gst boolean not null default true,
  subtotal numeric(14,2) not null default 0,
  discount_amount numeric(14,2) not null default 0,
  tax_amount numeric(14,2) not null default 0,
  total_amount numeric(14,2) not null default 0,
  status text not null default 'draft' check (status in ('draft', 'sent', 'approved', 'rejected', 'expired', 'converted')),
  converted_sale_id uuid references public.sales(id) on delete set null,
  notes text,
  staff_id uuid,
  staff_name text,
  idempotency_key text unique,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  deleted_at timestamptz,
  unique (business_id, quotation_number)
);

create index if not exists idx_quotations_business_date on public.quotations(business_id, quotation_date desc);

create trigger trg_quotations_updated_at
  before update on public.quotations
  for each row execute function public.handle_updated_at();

create table if not exists public.quotation_items (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  quotation_id uuid not null references public.quotations(id) on delete cascade,
  product_id uuid references public.products(id) on delete set null,
  product_name text not null,
  unit text not null default 'pcs',
  quantity numeric(14,3) not null check (quantity > 0),
  unit_price numeric(14,2) not null check (unit_price >= 0),
  purchase_cost numeric(14,2) not null default 0,
  discount_amount numeric(14,2) not null default 0,
  tax_rate numeric(5,2) not null default 0,
  tax_amount numeric(14,2) not null default 0,
  line_total numeric(14,2) not null default 0,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_quotation_items_quotation on public.quotation_items(quotation_id);

create trigger trg_quotation_items_updated_at
  before update on public.quotation_items
  for each row execute function public.handle_updated_at();

-- ============================================================================
-- 4. HOME DELIVERY & ORDERS
-- ============================================================================

create table if not exists public.delivery_orders (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  customer_id uuid references public.customers(id) on delete set null,
  customer_name text not null,
  customer_phone text not null,
  delivery_address text not null,
  order_number text not null,
  order_date timestamptz not null default timezone('utc', now()),
  scheduled_date timestamptz,
  delivery_charge numeric(14,2) not null default 0,
  subtotal numeric(14,2) not null default 0,
  discount_amount numeric(14,2) not null default 0,
  tax_amount numeric(14,2) not null default 0,
  total_amount numeric(14,2) not null default 0,
  status text not null default 'pending' check (
    status in ('pending', 'confirmed', 'processing', 'ready', 'dispatched', 'delivered', 'cancelled')
  ),
  converted_sale_id uuid references public.sales(id) on delete set null,
  notes text,
  staff_id uuid,
  staff_name text,
  idempotency_key text unique,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  deleted_at timestamptz,
  unique (business_id, order_number)
);

create index if not exists idx_delivery_orders_business_date on public.delivery_orders(business_id, order_date desc);

create trigger trg_delivery_orders_updated_at
  before update on public.delivery_orders
  for each row execute function public.handle_updated_at();

create table if not exists public.delivery_order_items (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  delivery_order_id uuid not null references public.delivery_orders(id) on delete cascade,
  product_id uuid references public.products(id) on delete set null,
  product_name text not null,
  unit text not null default 'pcs',
  quantity numeric(14,3) not null check (quantity > 0),
  unit_price numeric(14,2) not null check (unit_price >= 0),
  purchase_cost numeric(14,2) not null default 0,
  tax_rate numeric(5,2) not null default 0,
  tax_amount numeric(14,2) not null default 0,
  line_total numeric(14,2) not null default 0,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_delivery_order_items_order on public.delivery_order_items(delivery_order_id);

create trigger trg_delivery_order_items_updated_at
  before update on public.delivery_order_items
  for each row execute function public.handle_updated_at();

-- ============================================================================
-- 5. STAFF MANAGEMENT & ACTIVITY LOGS
-- ============================================================================

create table if not exists public.staff_members (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null,
  phone text,
  email text,
  role text not null check (role in ('manager', 'cashier')),
  pin_hash text not null,
  permissions_json text not null,
  is_active boolean not null default true,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  deleted_at timestamptz
);

create index if not exists idx_staff_members_business on public.staff_members(business_id);

create trigger trg_staff_members_updated_at
  before update on public.staff_members
  for each row execute function public.handle_updated_at();

create table if not exists public.staff_activity_logs (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  staff_id uuid,
  staff_name text not null,
  action text not null,
  entity_type text,
  entity_id uuid,
  description text not null,
  idempotency_key text unique,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_staff_activity_business on public.staff_activity_logs(business_id, created_at desc);

create trigger trg_staff_activity_logs_updated_at
  before update on public.staff_activity_logs
  for each row execute function public.handle_updated_at();

-- ============================================================================
-- 6. ROW LEVEL SECURITY POLICIES FOR NEW TABLES
-- ============================================================================

alter table public.held_bills enable row level security;
alter table public.sale_audit_logs enable row level security;
alter table public.quotations enable row level security;
alter table public.quotation_items enable row level security;
alter table public.delivery_orders enable row level security;
alter table public.delivery_order_items enable row level security;
alter table public.staff_members enable row level security;
alter table public.staff_activity_logs enable row level security;

create policy "Owner access held_bills" on public.held_bills for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access sale_audit_logs" on public.sale_audit_logs for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access quotations" on public.quotations for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access quotation_items" on public.quotation_items for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access delivery_orders" on public.delivery_orders for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access delivery_order_items" on public.delivery_order_items for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access staff_members" on public.staff_members for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));

create policy "Owner access staff_activity_logs" on public.staff_activity_logs for all
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));
