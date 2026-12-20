-- Migration 0009: KarobarX Super Admin, Licensing, Manual UPI Verification, Renewals & Centralized App Updates
-- Note: Pending Supabase Configuration. Safe additive migration preserving all existing shop tables & RLS.

-- ============================================================================
-- 1. PLATFORM ROLES & ADMIN/SALESMEN PROFILES
-- ============================================================================

create table if not exists public.admin_profiles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users(id) on delete cascade,
  email text not null unique,
  full_name text not null,
  role text not null check (role in ('super_admin')),
  is_active boolean not null default true,
  last_login_at timestamptz,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create trigger trg_admin_profiles_updated_at
  before update on public.admin_profiles
  for each row execute function public.handle_updated_at();

create table if not exists public.salesmen (
  id uuid primary key default gen_random_uuid(),
  user_id uuid unique references auth.users(id) on delete set null,
  name text not null,
  phone text not null,
  email text,
  territory text,
  is_active boolean not null default true,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create trigger trg_salesmen_updated_at
  before update on public.salesmen
  for each row execute function public.handle_updated_at();

create or replace function public.is_super_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.admin_profiles ap
    where ap.user_id = auth.uid()
      and ap.role = 'super_admin'
      and ap.is_active = true
  );
$$;

create or replace function public.is_salesman()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.salesmen s
    where s.user_id = auth.uid()
      and s.is_active = true
  );
$$;

-- ============================================================================
-- 2. OFFICIAL PRIVATE VERSION PRICING PLANS
-- ============================================================================

create table if not exists public.pricing_plans (
  id text primary key,
  code text not null unique check (code in ('1m', '3m', '6m', '1y')),
  name text not null,
  duration_days integer not null check (duration_days in (30, 90, 180, 365)),
  price_inr numeric(10, 2) not null check (price_inr > 0),
  is_active boolean not null default true,
  sort_order integer not null default 1,
  updated_by uuid references auth.users(id),
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create trigger trg_pricing_plans_updated_at
  before update on public.pricing_plans
  for each row execute function public.handle_updated_at();

insert into public.pricing_plans (id, code, name, duration_days, price_inr, is_active, sort_order)
values
  ('plan_1m', '1m', '1 Month', 30, 99.00, true, 1),
  ('plan_3m', '3m', '3 Months', 90, 199.00, true, 2),
  ('plan_6m', '6m', '6 Months', 180, 299.00, true, 3),
  ('plan_1y', '1y', '1 Year', 365, 499.00, true, 4)
on conflict (id) do nothing;

-- ============================================================================
-- 3. SHOPS, REGISTRATIONS & DUPLICATE PREVENTION
-- ============================================================================

create table if not exists public.shops (
  id uuid primary key default gen_random_uuid(),
  shop_code text not null unique,
  business_id uuid unique references public.businesses(id) on delete set null,
  owner_user_id uuid references auth.users(id) on delete set null,
  shop_name text not null,
  owner_name text not null,
  phone text not null,
  email text,
  category text not null default 'Retail',
  address text,
  gstin text,
  registered_by_id uuid references auth.users(id),
  registered_by_name text,
  registered_by_role text not null default 'self' check (registered_by_role in ('self', 'salesman', 'super_admin')),
  registration_date timestamptz not null default timezone('utc', now()),
  account_status text not null default 'active' check (account_status in ('active', 'suspended')),
  login_status text not null default 'active' check (login_status in ('active', 'locked')),
  trial_started_at timestamptz,
  trial_expires_at timestamptz,
  device_fingerprint text,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_pg_shops_owner on public.shops(owner_user_id);
create index if not exists idx_pg_shops_phone on public.shops(phone);
create index if not exists idx_pg_shops_gstin on public.shops(gstin) where gstin is not null;

create trigger trg_shops_updated_at
  before update on public.shops
  for each row execute function public.handle_updated_at();

create table if not exists public.shop_registrations (
  id uuid primary key default gen_random_uuid(),
  registration_code text not null unique,
  shop_id uuid not null references public.shops(id) on delete cascade,
  shop_name text not null,
  owner_name text not null,
  phone text not null,
  email text,
  category text not null default 'Retail',
  address text,
  gstin text,
  registered_by_id uuid references auth.users(id),
  registered_by_name text,
  registered_by_role text not null default 'self' check (registered_by_role in ('self', 'salesman', 'super_admin')),
  duplicate_check_status text not null default 'clear' check (duplicate_check_status in ('clear', 'possible_match', 'exact_match')),
  duplicate_match_notes text,
  matched_shop_ids_json jsonb,
  status text not null default 'pending' check (status in ('pending', 'info_requested', 'approved', 'rejected')),
  info_request_message text,
  reviewed_by uuid references auth.users(id),
  reviewed_at timestamptz,
  rejection_reason text,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_pg_shop_regs_status on public.shop_registrations(status, created_at desc);

create trigger trg_shop_registrations_updated_at
  before update on public.shop_registrations
  for each row execute function public.handle_updated_at();

-- ============================================================================
-- 4. LICENSES, ORDER IDS, MANUAL UPI PAYMENTS & RENEWALS
-- ============================================================================

create sequence if not exists public.karobarx_payment_order_seq start with 1 increment by 1;

create or replace function public.generate_karobarx_order_id()
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  seq_val bigint;
  yr text;
begin
  seq_val := nextval('public.karobarx_payment_order_seq');
  yr := to_char(timezone('utc', now()), 'YYYY');
  return 'KX-' || yr || '-' || lpad(seq_val::text, 6, '0');
end;
$$;

create table if not exists public.licenses (
  id uuid primary key default gen_random_uuid(),
  license_code text not null unique,
  shop_id uuid not null references public.shops(id) on delete cascade,
  plan_id text references public.pricing_plans(id),
  plan_name text not null,
  duration_days integer not null,
  amount_paid numeric(10, 2) not null default 0,
  start_date timestamptz not null,
  expiry_date timestamptz not null,
  status text not null check (status in ('trial', 'pending_payment', 'active', 'expiring_soon', 'expired', 'suspended', 'rejected')),
  payment_order_id uuid,
  payment_reference text,
  activated_by uuid references auth.users(id),
  activated_at timestamptz,
  suspended_reason text,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_pg_licenses_shop on public.licenses(shop_id, expiry_date desc);

create trigger trg_licenses_updated_at
  before update on public.licenses
  for each row execute function public.handle_updated_at();

create table if not exists public.payment_orders (
  id uuid primary key default gen_random_uuid(),
  order_id text not null unique default public.generate_karobarx_order_id(),
  shop_id uuid not null references public.shops(id) on delete cascade,
  shop_name text not null,
  customer_name text not null,
  phone text not null,
  plan_id text not null references public.pricing_plans(id),
  plan_name text not null,
  plan_duration_days integer not null,
  expected_amount numeric(10, 2) not null,
  submitted_amount numeric(10, 2) not null,
  merchant_upi_id text not null,
  utr_number text,
  normalized_utr text generated always as (nullif(upper(regexp_replace(coalesce(utr_number, ''), '[^a-zA-Z0-9]', '', 'g')), '')) stored,
  payment_date text,
  payment_time text,
  payer_details text,
  screenshot_uri text,
  payment_status text not null default 'pending' check (payment_status in ('pending', 'under_review', 'verified', 'rejected', 'info_requested')),
  is_renewal boolean not null default false,
  verified_by uuid references auth.users(id),
  verified_at timestamptz,
  rejection_reason text,
  info_request_note text,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

-- Critical backend guarantee: one verified UTR can never verify two payment orders
create unique index if not exists idx_pg_payment_orders_unique_verified_utr
  on public.payment_orders(normalized_utr)
  where payment_status = 'verified' and normalized_utr is not null;

create index if not exists idx_pg_payment_orders_status on public.payment_orders(payment_status, created_at desc);

create trigger trg_payment_orders_updated_at
  before update on public.payment_orders
  for each row execute function public.handle_updated_at();

create table if not exists public.payment_verifications (
  id uuid primary key default gen_random_uuid(),
  payment_order_id uuid not null references public.payment_orders(id) on delete cascade,
  order_id text not null,
  shop_id uuid not null references public.shops(id) on delete cascade,
  utr_number text,
  submitted_amount numeric(10, 2) not null,
  expected_amount numeric(10, 2) not null,
  outcome text not null check (outcome in ('verified', 'rejected', 'info_requested', 'duplicate_blocked')),
  notes text,
  admin_id uuid not null references auth.users(id),
  created_at timestamptz not null default timezone('utc', now())
);

create table if not exists public.license_renewals (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references public.shops(id) on delete cascade,
  license_id uuid not null references public.licenses(id) on delete cascade,
  payment_order_id uuid references public.payment_orders(id),
  plan_name text not null,
  duration_days integer not null,
  amount_paid numeric(10, 2) not null default 0,
  previous_expiry_date timestamptz,
  new_start_date timestamptz not null,
  new_expiry_date timestamptz not null,
  renewal_mode text not null check (renewal_mode in ('active_stack', 'expired_restart', 'manual_extension', 'initial_activation')),
  reason text,
  approved_by uuid not null references auth.users(id),
  created_at timestamptz not null default timezone('utc', now())
);

-- ============================================================================
-- 5. CENTRALIZED APP UPDATES, SUPPORT TICKETS & IMMUTABLE AUDIT LOGS
-- ============================================================================

create table if not exists public.app_releases (
  id uuid primary key default gen_random_uuid(),
  version text not null,
  min_supported_version text not null,
  runtime_version text not null default '1.0.0',
  release_channel text not null default 'apk' check (release_channel in ('apk', 'ota')),
  ota_channel text check (ota_channel in ('development', 'preview', 'production')),
  update_type text not null default 'optional' check (update_type in ('optional', 'mandatory')),
  apk_url text,
  apk_size_label text,
  apk_sha256 text,
  requires_native_apk boolean not null default true,
  release_notes text not null default '',
  status text not null default 'published' check (status in ('draft', 'published', 'disabled', 'deprecated', 'rolled_back')),
  is_current_active boolean not null default false,
  published_by uuid not null references auth.users(id),
  published_at timestamptz not null default timezone('utc', now()),
  disabled_at timestamptz,
  rolled_back_from_id uuid references public.app_releases(id),
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create trigger trg_app_releases_updated_at
  before update on public.app_releases
  for each row execute function public.handle_updated_at();

create table if not exists public.support_tickets (
  id uuid primary key default gen_random_uuid(),
  ticket_code text not null unique,
  shop_id uuid not null references public.shops(id) on delete cascade,
  shop_name text not null,
  customer_name text not null,
  phone text not null,
  category text not null,
  message text not null,
  status text not null default 'pending' check (status in ('pending', 'replied', 'resolved')),
  admin_reply text,
  replied_by uuid references auth.users(id),
  replied_at timestamptz,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create trigger trg_support_tickets_updated_at
  before update on public.support_tickets
  for each row execute function public.handle_updated_at();

create table if not exists public.admin_activity_logs (
  id uuid primary key default gen_random_uuid(),
  action text not null,
  admin_id uuid not null,
  admin_label text not null,
  target_type text not null,
  target_id text not null,
  previous_value text,
  new_value text,
  reason text,
  created_at timestamptz not null default timezone('utc', now())
);

create or replace function public.prevent_audit_log_mutation()
returns trigger
language plpgsql
as $$
begin
  raise exception 'KarobarX audit logs are append-only and cannot be modified or deleted.';
end;
$$;

create trigger trg_audit_logs_immutable_update
  before update or delete on public.admin_activity_logs
  for each row execute function public.prevent_audit_log_mutation();

-- ============================================================================
-- 6. SERVER-SIDE ATOMIC PAYMENT VERIFICATION & LICENSE ACTIVATION RPC
-- ============================================================================

create or replace function public.approve_payment_order_and_activate_license(
  p_payment_order_id uuid,
  p_admin_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.payment_orders%rowtype;
  v_latest_license public.licenses%rowtype;
  v_now timestamptz := timezone('utc', now());
  v_start timestamptz;
  v_expiry timestamptz;
  v_mode text;
  v_license_id uuid := gen_random_uuid();
  v_license_code text;
begin
  if not exists (
    select 1 from public.admin_profiles
    where user_id = p_admin_id and role = 'super_admin' and is_active = true
  ) then
    raise exception 'Unauthorized: super_admin role required.';
  end if;

  select * into v_order
  from public.payment_orders
  where id = p_payment_order_id
  for update;

  if not found then
    raise exception 'Payment order not found.';
  end if;

  if v_order.payment_status = 'verified' then
    raise exception 'Payment order already verified and activated.';
  end if;

  if v_order.normalized_utr is null then
    raise exception 'Valid UTR number is required before approval.';
  end if;

  if v_order.submitted_amount <> v_order.expected_amount then
    raise exception 'Submitted amount does not match expected plan price.';
  end if;

  if exists (
    select 1 from public.payment_orders
    where normalized_utr = v_order.normalized_utr
      and payment_status = 'verified'
      and id <> v_order.id
  ) then
    raise exception 'Duplicate UTR detected: this UTR was already used for another verified order.';
  end if;

  update public.payment_orders
  set payment_status = 'verified',
      verified_by = p_admin_id,
      verified_at = v_now
  where id = v_order.id;

  select * into v_latest_license
  from public.licenses
  where shop_id = v_order.shop_id
    and status in ('active', 'expiring_soon')
  order by expiry_date desc
  limit 1;

  if found and v_latest_license.expiry_date > v_now then
    v_start := v_latest_license.expiry_date;
    v_expiry := v_latest_license.expiry_date + make_interval(days => v_order.plan_duration_days);
    v_mode := 'active_stack';
  else
    v_start := v_now;
    v_expiry := v_now + make_interval(days => v_order.plan_duration_days);
    v_mode := case when v_order.is_renewal then 'expired_restart' else 'initial_activation' end;
  end if;

  v_license_code := 'LIC-' || to_char(v_now, 'YYYY') || '-' || upper(substring(v_license_id::text from 1 for 6));

  insert into public.licenses (
    id, license_code, shop_id, plan_id, plan_name, duration_days,
    amount_paid, start_date, expiry_date, status, payment_order_id,
    payment_reference, activated_by, activated_at
  ) values (
    v_license_id, v_license_code, v_order.shop_id, v_order.plan_id, v_order.plan_name, v_order.plan_duration_days,
    v_order.expected_amount, v_start, v_expiry, 'active', v_order.id,
    v_order.utr_number, p_admin_id, v_now
  );

  insert into public.license_renewals (
    shop_id, license_id, payment_order_id, plan_name, duration_days,
    amount_paid, previous_expiry_date, new_start_date, new_expiry_date, renewal_mode, approved_by
  ) values (
    v_order.shop_id, v_license_id, v_order.id, v_order.plan_name, v_order.plan_duration_days,
    v_order.expected_amount, v_latest_license.expiry_date, v_start, v_expiry, v_mode, p_admin_id
  );

  insert into public.payment_verifications (
    payment_order_id, order_id, shop_id, utr_number, submitted_amount, expected_amount, outcome, notes, admin_id
  ) values (
    v_order.id, v_order.order_id, v_order.shop_id, v_order.utr_number, v_order.submitted_amount,
    v_order.expected_amount, 'verified', 'Manual bank/UPI match confirmed by Super Admin', p_admin_id
  );

  insert into public.admin_activity_logs (
    action, admin_id, admin_label, target_type, target_id, new_value
  ) values (
    'license_activated', p_admin_id, 'Super Admin', 'payment_order', v_order.order_id, v_license_code
  );

  return jsonb_build_object(
    'license_id', v_license_id,
    'license_code', v_license_code,
    'start_date', v_start,
    'expiry_date', v_expiry,
    'renewal_mode', v_mode
  );
end;
$$;

-- ============================================================================
-- 7. ROW LEVEL SECURITY (RLS) POLICIES
-- ============================================================================

alter table public.admin_profiles enable row level security;
alter table public.salesmen enable row level security;
alter table public.pricing_plans enable row level security;
alter table public.shops enable row level security;
alter table public.shop_registrations enable row level security;
alter table public.licenses enable row level security;
alter table public.payment_orders enable row level security;
alter table public.payment_verifications enable row level security;
alter table public.license_renewals enable row level security;
alter table public.app_releases enable row level security;
alter table public.support_tickets enable row level security;
alter table public.admin_activity_logs enable row level security;

create policy "admin_profiles_super_admin_only" on public.admin_profiles
  for select using (user_id = auth.uid() or public.is_super_admin());

create policy "salesmen_admin_or_self" on public.salesmen
  for all using (public.is_super_admin() or user_id = auth.uid())
  with check (public.is_super_admin());

create policy "pricing_plans_public_read_admin_write" on public.pricing_plans
  for select using (true);
create policy "pricing_plans_super_admin_update" on public.pricing_plans
  for update using (public.is_super_admin()) with check (public.is_super_admin());

create policy "shops_isolation_policy" on public.shops
  for select using (public.is_super_admin() or owner_user_id = auth.uid());
create policy "shops_admin_write" on public.shops
  for all using (public.is_super_admin()) with check (public.is_super_admin());

create policy "registrations_isolation_policy" on public.shop_registrations
  for select using (
    public.is_super_admin()
    or registered_by_id = auth.uid()
    or exists (select 1 from public.shops s where s.id = shop_id and s.owner_user_id = auth.uid())
  );
create policy "registrations_submit_policy" on public.shop_registrations
  for insert with check (auth.uid() is not null);
create policy "registrations_admin_update" on public.shop_registrations
  for update using (public.is_super_admin()) with check (public.is_super_admin());

create policy "licenses_isolation_policy" on public.licenses
  for select using (
    public.is_super_admin()
    or exists (select 1 from public.shops s where s.id = shop_id and s.owner_user_id = auth.uid())
  );
create policy "licenses_admin_write" on public.licenses
  for all using (public.is_super_admin()) with check (public.is_super_admin());

create policy "payment_orders_isolation_policy" on public.payment_orders
  for select using (
    public.is_super_admin()
    or exists (select 1 from public.shops s where s.id = shop_id and s.owner_user_id = auth.uid())
  );
create policy "payment_orders_shop_insert" on public.payment_orders
  for insert with check (
    exists (select 1 from public.shops s where s.id = shop_id and s.owner_user_id = auth.uid())
  );
create policy "payment_orders_admin_update" on public.payment_orders
  for update using (public.is_super_admin()) with check (public.is_super_admin());

create policy "payment_verifications_admin_only" on public.payment_verifications
  for all using (public.is_super_admin()) with check (public.is_super_admin());

create policy "license_renewals_isolation" on public.license_renewals
  for select using (
    public.is_super_admin()
    or exists (select 1 from public.shops s where s.id = shop_id and s.owner_user_id = auth.uid())
  );

create policy "app_releases_read_published" on public.app_releases
  for select using (public.is_super_admin() or status = 'published');
create policy "app_releases_admin_write" on public.app_releases
  for all using (public.is_super_admin()) with check (public.is_super_admin());

create policy "support_tickets_isolation" on public.support_tickets
  for select using (
    public.is_super_admin()
    or exists (select 1 from public.shops s where s.id = shop_id and s.owner_user_id = auth.uid())
  );
create policy "support_tickets_shop_insert" on public.support_tickets
  for insert with check (
    exists (select 1 from public.shops s where s.id = shop_id and s.owner_user_id = auth.uid())
  );
create policy "support_tickets_admin_update" on public.support_tickets
  for update using (public.is_super_admin()) with check (public.is_super_admin());

create policy "admin_logs_admin_read_insert" on public.admin_activity_logs
  for select using (public.is_super_admin());
create policy "admin_logs_admin_insert" on public.admin_activity_logs
  for insert with check (public.is_super_admin());
