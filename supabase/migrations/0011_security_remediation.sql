-- Migration 0011: Security Audit Remediation (Non-Destructive Additive Hardening)
-- Preserves 0001-0010 migration checksums and all existing data.
-- Safe to apply sequentially via `supabase db push` or Supabase SQL Editor after 0001-0010.

-- ============================================================================
-- A. RATE LIMIT SECURITY: SERVER-ONLY EXECUTION & CANONICAL POLICY LIMITS
-- ============================================================================

create or replace function public.check_and_consume_rate_limit(
  p_action text,
  p_subject text,
  p_max_attempts integer default 6,
  p_window_seconds integer default 600,
  p_block_seconds integer default 180
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := timezone('utc', now());
  v_action text := lower(trim(coalesce(p_action, '')));
  v_clean_sub text;
  v_key text;
  v_row public.api_rate_limits%rowtype;
  v_next_count integer;
  v_win_start timestamptz;
  v_blocked_until timestamptz := null;
  v_retry_secs integer := 0;
  v_eff_max integer;
  v_eff_window integer;
  v_eff_block integer;
begin
  -- Defense in depth: only trusted backend callers (service_role via PostgREST JWT) may consume buckets
  if coalesce(
       nullif(current_setting('request.jwt.claim.role', true), ''),
       nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
       ''
     ) <> 'service_role' then
    raise exception 'Forbidden: rate-limit RPC requires trusted server role.';
  end if;

  -- Canonical server-side action allowlist & safe bounds (never trust extreme client parameters)
  case v_action
    when 'auth_login' then
      v_eff_max := 6; v_eff_window := 600; v_eff_block := 180;
    when 'otp_request' then
      v_eff_max := 4; v_eff_window := 900; v_eff_block := 300;
    when 'password_reset' then
      v_eff_max := 4; v_eff_window := 900; v_eff_block := 300;
    when 'admin_login' then
      v_eff_max := 5; v_eff_window := 600; v_eff_block := 300;
    when 'registration' then
      v_eff_max := 5; v_eff_window := 1800; v_eff_block := 300;
    when 'payment_order' then
      v_eff_max := 10; v_eff_window := 600; v_eff_block := 60;
    when 'utr_submission' then
      v_eff_max := 6; v_eff_window := 600; v_eff_block := 120;
    when 'license_activation' then
      v_eff_max := 15; v_eff_window := 300; v_eff_block := 60;
    when 'upi_verify' then
      v_eff_max := 20; v_eff_window := 300; v_eff_block := 60;
    when 'app_update_check' then
      v_eff_max := 60; v_eff_window := 600; v_eff_block := 60;
    when 'staff_pin' then
      v_eff_max := 5; v_eff_window := 300; v_eff_block := 120;
    else
      raise exception 'Unsupported rate-limit action: %', v_action;
  end case;

  -- Clamp optional caller overrides strictly within server-safe bounds
  if p_max_attempts is not null and p_max_attempts between 2 and 100 then
    v_eff_max := least(v_eff_max, p_max_attempts);
  end if;
  if p_window_seconds is not null and p_window_seconds between 30 and 3600 then
    v_eff_window := p_window_seconds;
  end if;
  if p_block_seconds is not null and p_block_seconds between 15 and 900 then
    v_eff_block := least(v_eff_block, p_block_seconds);
  end if;

  v_clean_sub := left(
    coalesce(
      nullif(regexp_replace(lower(trim(coalesce(p_subject, ''))), '[^a-z0-9@._:+/-]', '', 'g'), ''),
      'anonymous'
    ),
    160
  );
  v_key := v_action || ':' || v_clean_sub;

  -- Serialize concurrent callers for this bucket before reading/creating the row
  perform pg_advisory_xact_lock(hashtextextended(v_key, 0));

  select * into v_row from public.api_rate_limits where bucket_key = v_key for update;

  if found and v_row.blocked_until is not null and v_row.blocked_until > v_now then
    v_retry_secs := greatest(1, ceil(extract(epoch from (v_row.blocked_until - v_now)))::integer);
    return jsonb_build_object(
      'allowed', false,
      'remaining', 0,
      'retry_after_seconds', v_retry_secs,
      'blocked_until', v_row.blocked_until
    );
  end if;

  if not found or v_row.window_started_at + make_interval(secs => v_eff_window) <= v_now then
    v_next_count := 1;
    v_win_start := v_now;
  else
    v_next_count := v_row.attempt_count + 1;
    v_win_start := v_row.window_started_at;
  end if;

  if v_next_count > v_eff_max then
    v_blocked_until := v_now + make_interval(secs => v_eff_block);
    v_retry_secs := greatest(1, v_eff_block);
  end if;

  insert into public.api_rate_limits (bucket_key, action, subject, attempt_count, window_started_at, blocked_until, updated_at)
  values (v_key, v_action, v_clean_sub, v_next_count, v_win_start, v_blocked_until, v_now)
  on conflict (bucket_key) do update set
    attempt_count = excluded.attempt_count,
    window_started_at = excluded.window_started_at,
    blocked_until = excluded.blocked_until,
    updated_at = excluded.updated_at;

  if v_blocked_until is not null then
    insert into public.security_audit_events (event_type, severity, actor_key, details)
    values (
      v_action || '_rate_limited',
      case when v_action in ('admin_login', 'staff_pin', 'license_activation') then 'high' else 'medium' end,
      v_clean_sub,
      format('Blocked action %s for %s seconds after %s attempts', v_action, v_eff_block, v_next_count)
    );

    return jsonb_build_object(
      'allowed', false,
      'remaining', 0,
      'retry_after_seconds', v_retry_secs,
      'blocked_until', v_blocked_until
    );
  end if;

  return jsonb_build_object(
    'allowed', true,
    'remaining', greatest(0, v_eff_max - v_next_count),
    'retry_after_seconds', 0,
    'blocked_until', null
  );
end;
$$;

revoke all on function public.check_and_consume_rate_limit(text, text, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.check_and_consume_rate_limit(text, text, integer, integer, integer) to service_role;

-- ============================================================================
-- B. PAYMENT PLAN INTEGRITY, SEQUENCE-BASED LICENSE CODES & APPROVAL HARDENING
-- ============================================================================

create sequence if not exists public.karobarx_license_seq start with 1 increment by 1;

create table if not exists public.platform_payment_settings (
  id text primary key default 'default',
  merchant_upi_id text not null,
  merchant_name text not null default 'KarobarX Official',
  is_active boolean not null default true,
  updated_by uuid references auth.users(id),
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

drop trigger if exists trg_platform_payment_settings_updated_at on public.platform_payment_settings;
create trigger trg_platform_payment_settings_updated_at
  before update on public.platform_payment_settings
  for each row execute function public.handle_updated_at();

alter table public.platform_payment_settings enable row level security;

drop policy if exists "platform_payment_settings_auth_read" on public.platform_payment_settings;
create policy "platform_payment_settings_auth_read" on public.platform_payment_settings
  for select using (auth.uid() is not null);

drop policy if exists "platform_payment_settings_super_admin_write" on public.platform_payment_settings;
create policy "platform_payment_settings_super_admin_write" on public.platform_payment_settings
  for all using (public.is_super_admin()) with check (public.is_super_admin());

insert into public.platform_payment_settings (id, merchant_upi_id, merchant_name, is_active)
values ('default', 'karobarx.official@upi', 'KarobarX Official', true)
on conflict (id) do nothing;

create or replace function public.enforce_payment_order_plan_snapshot()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plan public.pricing_plans%rowtype;
  v_platform_upi text;
begin
  select * into v_plan
  from public.pricing_plans
  where id = new.plan_id
    and is_active = true;

  if not found then
    raise exception 'Invalid or inactive pricing plan (%).', new.plan_id;
  end if;

  select merchant_upi_id into v_platform_upi
  from public.platform_payment_settings
  where id = 'default'
    and is_active = true;

  if nullif(trim(coalesce(v_platform_upi, '')), '') is null then
    raise exception 'Platform merchant UPI configuration is missing or inactive.';
  end if;

  if new.submitted_amount is null or new.submitted_amount <= 0 then
    raise exception 'Submitted payment amount must be greater than zero.';
  end if;

  -- Server-authoritative pricing & VPA assignment: never require or trust client amount/duration/name/VPA
  new.merchant_upi_id := trim(v_platform_upi);
  new.plan_name := v_plan.name;
  new.plan_duration_days := v_plan.duration_days;
  new.expected_amount := v_plan.price_inr;

  if nullif(trim(coalesce(new.order_id, '')), '') is null then
    new.order_id := public.generate_karobarx_order_id();
  end if;

  if not public.is_super_admin() then
    new.payment_status := case
      when new.payment_status in ('pending', 'under_review') then new.payment_status
      else 'pending'
    end;
    new.verified_by := null;
    new.verified_at := null;
    new.rejection_reason := null;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_enforce_payment_order_plan_snapshot on public.payment_orders;
create trigger trg_enforce_payment_order_plan_snapshot
  before insert on public.payment_orders
  for each row execute function public.enforce_payment_order_plan_snapshot();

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
  v_uid uuid := auth.uid();
  v_admin_name text;
  v_platform_upi text;
  v_order public.payment_orders%rowtype;
  v_plan public.pricing_plans%rowtype;
  v_shop public.shops%rowtype;
  v_latest_license public.licenses%rowtype;
  v_now timestamptz := timezone('utc', now());
  v_start timestamptz;
  v_expiry timestamptz;
  v_mode text;
  v_license_id uuid := gen_random_uuid();
  v_license_code text;
begin
  if v_uid is null or p_admin_id is distinct from v_uid then
    raise exception 'Unauthorized: caller identity mismatch.';
  end if;

  select full_name into v_admin_name
  from public.admin_profiles
  where user_id = v_uid and role = 'super_admin' and is_active = true;

  if not found then
    raise exception 'Forbidden: super_admin role required.';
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

  if v_order.payment_status = 'rejected' then
    raise exception 'Rejected payment order cannot be activated.';
  end if;

  if v_order.normalized_utr is null
     or length(v_order.normalized_utr) < 8
     or length(v_order.normalized_utr) > 30 then
    raise exception 'Valid 8-30 character UTR number is required before approval.';
  end if;

  select * into v_plan
  from public.pricing_plans
  where id = v_order.plan_id
    and is_active = true;

  if not found then
    raise exception 'Pricing plan not found or inactive.';
  end if;

  if v_order.expected_amount is distinct from v_plan.price_inr
     or v_order.plan_duration_days is distinct from v_plan.duration_days then
    raise exception 'Payment order plan terms do not match official pricing plan.';
  end if;

  if v_order.submitted_amount is null
     or v_order.submitted_amount <= 0
     or v_order.submitted_amount is distinct from v_plan.price_inr then
    raise exception 'Submitted amount does not match official pricing plan amount.';
  end if;

  select merchant_upi_id into v_platform_upi
  from public.platform_payment_settings
  where id = 'default'
    and is_active = true;

  if nullif(trim(coalesce(v_platform_upi, '')), '') is null
     or lower(trim(coalesce(v_order.merchant_upi_id, ''))) <> lower(trim(v_platform_upi)) then
    raise exception 'Payment order merchant UPI ID does not match active platform configuration.';
  end if;

  select * into v_shop from public.shops where id = v_order.shop_id;
  if not found or v_shop.account_status = 'suspended' then
    raise exception 'Shop not found or suspended.';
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
      verified_by = v_uid,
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
    v_expiry := v_latest_license.expiry_date + make_interval(days => v_plan.duration_days);
    v_mode := 'active_stack';
  else
    v_start := v_now;
    v_expiry := v_now + make_interval(days => v_plan.duration_days);
    v_mode := case when v_order.is_renewal then 'expired_restart' else 'initial_activation' end;
  end if;

  v_license_code := 'LIC-' || to_char(v_now, 'YYYY') || '-' || lpad(nextval('public.karobarx_license_seq')::text, 6, '0');

  insert into public.licenses (
    id, license_code, shop_id, plan_id, plan_name, duration_days,
    amount_paid, start_date, expiry_date, status, payment_order_id,
    payment_reference, activated_by, activated_at
  ) values (
    v_license_id, v_license_code, v_order.shop_id, v_plan.id, v_plan.name, v_plan.duration_days,
    v_plan.price_inr, v_start, v_expiry, 'active', v_order.id,
    v_order.utr_number, v_uid, v_now
  );

  insert into public.license_renewals (
    shop_id, license_id, payment_order_id, plan_name, duration_days,
    amount_paid, previous_expiry_date, new_start_date, new_expiry_date, renewal_mode, approved_by
  ) values (
    v_order.shop_id, v_license_id, v_order.id, v_plan.name, v_plan.duration_days,
    v_plan.price_inr, v_latest_license.expiry_date, v_start, v_expiry, v_mode, v_uid
  );

  insert into public.payment_verifications (
    payment_order_id, order_id, shop_id, utr_number, submitted_amount, expected_amount, outcome, notes, admin_id
  ) values (
    v_order.id, v_order.order_id, v_order.shop_id, v_order.utr_number, v_order.submitted_amount,
    v_plan.price_inr, 'verified', 'Manual bank/UPI match confirmed by Super Admin', v_uid
  );

  insert into public.admin_activity_logs (
    action, admin_id, admin_label, target_type, target_id, new_value
  ) values (
    'license_activated', v_uid, coalesce(nullif(trim(v_admin_name), ''), 'Super Admin'), 'payment_order', v_order.order_id, v_license_code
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

revoke all on function public.approve_payment_order_and_activate_license(uuid, uuid) from public, anon;
grant execute on function public.approve_payment_order_and_activate_license(uuid, uuid) to authenticated;

-- ============================================================================
-- C. MULTI-TENANT DATA SECURITY: CROSS-SHOP PARENT CONSISTENCY TRIGGERS
-- ============================================================================

create or replace function public.enforce_same_business_parent()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  case tg_table_name
    when 'products' then
      if new.category_id is not null and not exists (
        select 1 from public.product_categories c where c.id = new.category_id and c.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: category_id belongs to another business.';
      end if;

    when 'inventory_movements' then
      if not exists (
        select 1 from public.products p where p.id = new.product_id and p.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: product_id belongs to another business.';
      end if;

    when 'sales' then
      if new.customer_id is not null and not exists (
        select 1 from public.customers c where c.id = new.customer_id and c.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: customer_id belongs to another business.';
      end if;
      if new.staff_id is not null and not exists (
        select 1 from public.staff_members s where s.id = new.staff_id and s.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: staff_id belongs to another business.';
      end if;
      if new.quotation_id is not null and not exists (
        select 1 from public.quotations q where q.id = new.quotation_id and q.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: quotation_id belongs to another business.';
      end if;
      if new.delivery_order_id is not null and not exists (
        select 1 from public.delivery_orders d where d.id = new.delivery_order_id and d.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: delivery_order_id belongs to another business.';
      end if;

    when 'sale_items' then
      if not exists (
        select 1 from public.sales s where s.id = new.sale_id and s.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: sale_id belongs to another business.';
      end if;
      if new.product_id is not null and not exists (
        select 1 from public.products p where p.id = new.product_id and p.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: product_id belongs to another business.';
      end if;

    when 'sale_payments' then
      if not exists (
        select 1 from public.sales s where s.id = new.sale_id and s.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: sale_id belongs to another business.';
      end if;
      if new.customer_id is not null and not exists (
        select 1 from public.customers c where c.id = new.customer_id and c.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: customer_id belongs to another business.';
      end if;

    when 'sale_audit_logs' then
      if not exists (
        select 1 from public.sales s where s.id = new.sale_id and s.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: sale_id belongs to another business.';
      end if;
      if new.staff_id is not null and not exists (
        select 1 from public.staff_members s where s.id = new.staff_id and s.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: staff_id belongs to another business.';
      end if;

    when 'held_bills' then
      if new.customer_id is not null and not exists (
        select 1 from public.customers c where c.id = new.customer_id and c.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: customer_id belongs to another business.';
      end if;
      if new.staff_id is not null and not exists (
        select 1 from public.staff_members s where s.id = new.staff_id and s.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: staff_id belongs to another business.';
      end if;

    when 'purchases' then
      if new.supplier_id is not null and not exists (
        select 1 from public.suppliers s where s.id = new.supplier_id and s.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: supplier_id belongs to another business.';
      end if;

    when 'purchase_items' then
      if not exists (
        select 1 from public.purchases p where p.id = new.purchase_id and p.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: purchase_id belongs to another business.';
      end if;
      if new.product_id is not null and not exists (
        select 1 from public.products p where p.id = new.product_id and p.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: product_id belongs to another business.';
      end if;

    when 'purchase_payments' then
      if not exists (
        select 1 from public.purchases p where p.id = new.purchase_id and p.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: purchase_id belongs to another business.';
      end if;
      if new.supplier_id is not null and not exists (
        select 1 from public.suppliers s where s.id = new.supplier_id and s.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: supplier_id belongs to another business.';
      end if;

    when 'expenses' then
      if new.category_id is not null and not exists (
        select 1 from public.expense_categories c where c.id = new.category_id and c.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: category_id belongs to another business.';
      end if;

    when 'customer_ledger' then
      if not exists (
        select 1 from public.customers c where c.id = new.customer_id and c.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: customer_id belongs to another business.';
      end if;

    when 'supplier_ledger' then
      if not exists (
        select 1 from public.suppliers s where s.id = new.supplier_id and s.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: supplier_id belongs to another business.';
      end if;

    when 'quotations' then
      if new.customer_id is not null and not exists (
        select 1 from public.customers c where c.id = new.customer_id and c.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: customer_id belongs to another business.';
      end if;
      if new.converted_sale_id is not null and not exists (
        select 1 from public.sales s where s.id = new.converted_sale_id and s.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: converted_sale_id belongs to another business.';
      end if;
      if new.staff_id is not null and not exists (
        select 1 from public.staff_members s where s.id = new.staff_id and s.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: staff_id belongs to another business.';
      end if;

    when 'quotation_items' then
      if not exists (
        select 1 from public.quotations q where q.id = new.quotation_id and q.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: quotation_id belongs to another business.';
      end if;
      if new.product_id is not null and not exists (
        select 1 from public.products p where p.id = new.product_id and p.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: product_id belongs to another business.';
      end if;

    when 'delivery_orders' then
      if new.customer_id is not null and not exists (
        select 1 from public.customers c where c.id = new.customer_id and c.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: customer_id belongs to another business.';
      end if;
      if new.converted_sale_id is not null and not exists (
        select 1 from public.sales s where s.id = new.converted_sale_id and s.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: converted_sale_id belongs to another business.';
      end if;
      if new.staff_id is not null and not exists (
        select 1 from public.staff_members s where s.id = new.staff_id and s.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: staff_id belongs to another business.';
      end if;

    when 'delivery_order_items' then
      if not exists (
        select 1 from public.delivery_orders d where d.id = new.delivery_order_id and d.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: delivery_order_id belongs to another business.';
      end if;
      if new.product_id is not null and not exists (
        select 1 from public.products p where p.id = new.product_id and p.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: product_id belongs to another business.';
      end if;

    when 'staff_activity_logs' then
      if new.staff_id is not null and not exists (
        select 1 from public.staff_members s where s.id = new.staff_id and s.business_id = new.business_id
      ) then
        raise exception 'Cross-tenant reference blocked: staff_id belongs to another business.';
      end if;
  end case;

  return new;
end;
$$;

do $$
declare
  t text;
  child_tables text[] := array[
    'products',
    'inventory_movements',
    'sales',
    'sale_items',
    'sale_payments',
    'sale_audit_logs',
    'held_bills',
    'purchases',
    'purchase_items',
    'purchase_payments',
    'expenses',
    'customer_ledger',
    'supplier_ledger',
    'quotations',
    'quotation_items',
    'delivery_orders',
    'delivery_order_items',
    'staff_activity_logs'
  ];
begin
  foreach t in array child_tables loop
    execute format('drop trigger if exists trg_enforce_same_business_parent on public.%I;', t);
    execute format(
      'create trigger trg_enforce_same_business_parent before insert or update on public.%I for each row execute function public.enforce_same_business_parent();',
      t
    );
  end loop;
end $$;

-- ============================================================================
-- D. BUSINESS DELETION PROTECTION: SOFT DELETE ONLY VIA CLIENT API
-- ============================================================================

drop policy if exists "Users can delete own businesses" on public.businesses;

-- Prevent clients from reassigning business ownership via UPDATE
create or replace function public.prevent_business_owner_reassignment()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.owner_id is distinct from old.owner_id then
    raise exception 'Security violation: business owner_id cannot be transferred.';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_immutable_business_owner on public.businesses;
create trigger trg_immutable_business_owner
  before update on public.businesses
  for each row execute function public.prevent_business_owner_reassignment();

-- Account deletion (`public.delete_my_account()`) remains intact as SECURITY DEFINER.

-- ============================================================================
-- E. STAFF PIN SECURITY: HIDE pin_hash FROM NORMAL CLIENT SELECT QUERIES
-- ============================================================================

revoke select on public.staff_members from public, anon, authenticated;
grant select (
  id, business_id, name, phone, email, role, permissions_json, is_active, created_at, updated_at, deleted_at
) on public.staff_members to authenticated;

-- Server-side Staff PIN verification RPC with transaction-safe advisory lock & persistent rate limiting
drop function if exists public.verify_staff_pin(uuid, text);
create or replace function public.verify_staff_pin(
  p_business_id uuid,
  p_pin_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := timezone('utc', now());
  v_bucket text;
  v_rl public.api_rate_limits%rowtype;
  v_has_rl boolean := false;
  v_next_count integer;
  v_win_start timestamptz;
  v_blocked_until timestamptz := null;
  v_retry_secs integer := 0;
  v_staff_id uuid := null;
  v_staff_name text;
  v_staff_role text;
  v_staff_perms text;
  v_staff_active boolean;
begin
  if auth.uid() is null or not public.is_business_owner(p_business_id) then
    raise exception 'Forbidden: unauthorized business access.';
  end if;

  v_bucket := 'staff_pin:' || p_business_id::text;

  -- Acquire transaction-scoped advisory lock so parallel requests across devices cannot bypass attempt counts
  perform pg_advisory_xact_lock(hashtextextended(v_bucket, 0));

  select * into v_rl from public.api_rate_limits where bucket_key = v_bucket for update;
  v_has_rl := found;

  if v_has_rl and v_rl.blocked_until is not null and v_rl.blocked_until > v_now then
    v_retry_secs := greatest(1, ceil(extract(epoch from (v_rl.blocked_until - v_now)))::integer);
    return jsonb_build_object(
      'verified', false,
      'rate_limited', true,
      'remaining_attempts', 0,
      'retry_after_seconds', v_retry_secs,
      'blocked_until', v_rl.blocked_until,
      'staff', null
    );
  end if;

  if nullif(trim(coalesce(p_pin_hash, '')), '') is not null then
    select s.id, s.name, s.role, s.permissions_json, s.is_active
    into v_staff_id, v_staff_name, v_staff_role, v_staff_perms, v_staff_active
    from public.staff_members s
    where s.business_id = p_business_id
      and s.pin_hash = p_pin_hash
      and s.is_active = true
      and s.deleted_at is null
    limit 1;
  end if;

  if v_staff_id is not null then
    delete from public.api_rate_limits where bucket_key = v_bucket;
    return jsonb_build_object(
      'verified', true,
      'rate_limited', false,
      'remaining_attempts', 5,
      'retry_after_seconds', 0,
      'blocked_until', null,
      'staff', jsonb_build_object(
        'id', v_staff_id,
        'name', v_staff_name,
        'role', v_staff_role,
        'permissions_json', v_staff_perms,
        'is_active', v_staff_active
      )
    );
  end if;

  if not v_has_rl or v_rl.window_started_at + interval '300 seconds' <= v_now then
    v_next_count := 1;
    v_win_start := v_now;
  else
    v_next_count := v_rl.attempt_count + 1;
    v_win_start := v_rl.window_started_at;
  end if;

  if v_next_count > 5 then
    v_blocked_until := v_now + interval '120 seconds';
    v_retry_secs := 120;
  end if;

  insert into public.api_rate_limits (bucket_key, action, subject, attempt_count, window_started_at, blocked_until, updated_at)
  values (v_bucket, 'staff_pin', p_business_id::text, v_next_count, v_win_start, v_blocked_until, v_now)
  on conflict (bucket_key) do update set
    attempt_count = excluded.attempt_count,
    window_started_at = excluded.window_started_at,
    blocked_until = excluded.blocked_until,
    updated_at = excluded.updated_at;

  if v_blocked_until is not null then
    insert into public.security_audit_events (event_type, severity, actor_key, details)
    values (
      'staff_pin_rate_limited',
      'high',
      p_business_id::text,
      format('Blocked verify_staff_pin for 120s after %s failed attempts', v_next_count)
    );

    -- Return structured rate-limited payload (NEVER raise exception, so lockout row commits)
    return jsonb_build_object(
      'verified', false,
      'rate_limited', true,
      'remaining_attempts', 0,
      'retry_after_seconds', v_retry_secs,
      'blocked_until', v_blocked_until,
      'staff', null
    );
  end if;

  return jsonb_build_object(
    'verified', false,
    'rate_limited', false,
    'remaining_attempts', greatest(0, 5 - v_next_count),
    'retry_after_seconds', 0,
    'blocked_until', null,
    'staff', null
  );
end;
$$;

revoke all on function public.verify_staff_pin(uuid, text) from public, anon;
grant execute on function public.verify_staff_pin(uuid, text) to authenticated;

-- ============================================================================
-- F. SALESMAN SHOP ACCESS & CROSS-TENANT business_id LINKAGE PROTECTION
-- ============================================================================

drop policy if exists "shops_self_insert" on public.shops;
create policy "shops_self_insert" on public.shops
  for insert with check (
    public.is_super_admin()
    or (
      owner_user_id = auth.uid()
      and (business_id is null or public.is_business_owner(business_id))
      and account_status = 'active'
      and login_status = 'active'
      and trial_started_at is null
      and trial_expires_at is null
      and registered_by_role = 'self'
    )
    or (
      public.is_salesman()
      and registered_by_id = auth.uid()
      and registered_by_role = 'salesman'
      and (business_id is null or public.is_business_owner(business_id))
      and trial_started_at is null
      and trial_expires_at is null
    )
  );

drop policy if exists "shops_isolation_policy" on public.shops;
create policy "shops_isolation_policy" on public.shops
  for select using (
    public.is_super_admin()
    or owner_user_id = auth.uid()
    or (
      public.is_salesman()
      and registered_by_id = auth.uid()
      and registered_by_role = 'salesman'
    )
  );

-- ============================================================================
-- G. OTHER HARDENING: SINGLE ACTIVE RELEASE, LICENSE FK, PENDING UPI GUARD & FUNCTIONS
-- ============================================================================

-- Ensure at most one published release is marked is_current_active without deleting any release history
with ranked_active as (
  select id,
         row_number() over (order by published_at desc, updated_at desc, id desc) as rn
  from public.app_releases
  where is_current_active = true
    and status = 'published'
)
update public.app_releases r
set is_current_active = false
from ranked_active ra
where r.id = ra.id
  and ra.rn > 1;

create unique index if not exists idx_pg_app_releases_single_active
  on public.app_releases ((true))
  where is_current_active = true and status = 'published';

-- Enforce referential integrity & 1-to-1 uniqueness between payment_orders and licenses
do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'fk_licenses_payment_order'
      and conrelid = 'public.licenses'::regclass
  ) then
    alter table public.licenses
      add constraint fk_licenses_payment_order
      foreign key (payment_order_id)
      references public.payment_orders(id)
      on delete restrict;
  end if;
end $$;

create unique index if not exists idx_pg_licenses_unique_payment_order
  on public.licenses(payment_order_id)
  where payment_order_id is not null;

-- Guard pending UPI customer_ledger rows from recording reduced balances before confirmation
create or replace function public.guard_pending_customer_ledger()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.verification_status = 'pending' then
    if new.entry_type <> 'jama' then
      raise exception 'Only Udhaar Jama entries can remain in pending verification state.';
    end if;
    if new.verified_at is not null or new.verified_by_staff_id is not null then
      raise exception 'Pending ledger entry cannot carry verification metadata.';
    end if;
    if new.previous_balance is not null and new.balance_after is distinct from new.previous_balance then
      raise exception 'Pending UPI payment cannot reduce customer balance_after before manual confirmation.';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_guard_pending_customer_ledger on public.customer_ledger;
create trigger trg_guard_pending_customer_ledger
  before insert or update on public.customer_ledger
  for each row execute function public.guard_pending_customer_ledger();

-- Harden search_path and grants on previously defined helper & RPC functions
create or replace function public.handle_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.updated_at is not distinct from old.updated_at then
    new.updated_at = timezone('utc', now());
  end if;
  return new;
end;
$$;

create or replace function public.prevent_audit_log_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'KarobarX audit logs are append-only and cannot be modified or deleted.';
end;
$$;

create or replace function public.prevent_business_id_reassignment()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.business_id is distinct from old.business_id then
    raise exception 'Security violation: business_id is immutable and cannot be transferred across shops.';
  end if;
  return new;
end;
$$;

create or replace function public.guard_payment_order_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if public.is_super_admin() then
    return new;
  end if;

  if old.payment_status not in ('pending', 'info_requested') then
    raise exception 'Forbidden: payment order is locked after submission/verification.';
  end if;

  if new.submitted_amount is null or new.submitted_amount <= 0 then
    raise exception 'Submitted payment amount must be greater than zero.';
  end if;

  if new.shop_id is distinct from old.shop_id
     or new.plan_id is distinct from old.plan_id
     or new.plan_name is distinct from old.plan_name
     or new.expected_amount is distinct from old.expected_amount
     or new.plan_duration_days is distinct from old.plan_duration_days
     or new.merchant_upi_id is distinct from old.merchant_upi_id
     or new.verified_by is not null
     or new.verified_at is not null
     or new.payment_status not in ('pending', 'under_review') then
    raise exception 'Forbidden: only Super Admin can verify payments or alter order plan terms.';
  end if;

  return new;
end;
$$;

create or replace function public.upsert_business_with_settings(
  p_business jsonb,
  p_settings jsonb
)
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_business_id uuid := (p_business->>'id')::uuid;
begin
  if v_uid is null or (p_business->>'owner_id')::uuid is distinct from v_uid then
    raise exception 'Unauthorized business owner';
  end if;

  insert into public.businesses (
    id, owner_id, name, owner_name, category, phone, email, address, gstin, currency, financial_year, created_at, updated_at, deleted_at
  ) values (
    v_business_id,
    v_uid,
    p_business->>'name',
    p_business->>'owner_name',
    coalesce(p_business->>'category', 'Retail'),
    coalesce(p_business->>'phone', ''),
    p_business->>'email',
    p_business->>'address',
    p_business->>'gstin',
    coalesce(p_business->>'currency', 'INR'),
    coalesce(p_business->>'financial_year', '2026-2027'),
    coalesce((p_business->>'created_at')::timestamptz, timezone('utc', now())),
    coalesce((p_business->>'updated_at')::timestamptz, timezone('utc', now())),
    (p_business->>'deleted_at')::timestamptz
  )
  on conflict (id) do update set
    name = excluded.name,
    owner_name = excluded.owner_name,
    category = excluded.category,
    phone = excluded.phone,
    email = excluded.email,
    address = excluded.address,
    gstin = excluded.gstin,
    currency = excluded.currency,
    financial_year = excluded.financial_year,
    updated_at = excluded.updated_at,
    deleted_at = excluded.deleted_at
  where public.businesses.updated_at <= excluded.updated_at;

  insert into public.business_settings (
    id, business_id, invoice_prefix, next_invoice_number, gst_enabled, default_gst_rate, allow_negative_stock, invoice_footer, terms_and_conditions, updated_at
  ) values (
    (p_settings->>'id')::uuid,
    v_business_id,
    coalesce(p_settings->>'invoice_prefix', 'KX'),
    coalesce((p_settings->>'next_invoice_number')::integer, 1),
    coalesce((p_settings->>'gst_enabled')::boolean, true),
    coalesce((p_settings->>'default_gst_rate')::numeric, 18.00),
    coalesce((p_settings->>'allow_negative_stock')::boolean, false),
    coalesce(p_settings->>'invoice_footer', 'Thank you for your business!'),
    p_settings->>'terms_and_conditions',
    coalesce((p_settings->>'updated_at')::timestamptz, timezone('utc', now()))
  )
  on conflict (business_id) do update set
    invoice_prefix = excluded.invoice_prefix,
    next_invoice_number = greatest(public.business_settings.next_invoice_number, excluded.next_invoice_number),
    gst_enabled = excluded.gst_enabled,
    default_gst_rate = excluded.default_gst_rate,
    allow_negative_stock = excluded.allow_negative_stock,
    invoice_footer = excluded.invoice_footer,
    terms_and_conditions = excluded.terms_and_conditions,
    updated_at = excluded.updated_at
  where public.business_settings.updated_at <= excluded.updated_at;
end;
$$;

revoke all on function public.upsert_business_with_settings(jsonb, jsonb) from public, anon;
grant execute on function public.upsert_business_with_settings(jsonb, jsonb) to authenticated;

revoke all on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;

revoke all on function public.generate_karobarx_order_id() from public, anon;
grant execute on function public.generate_karobarx_order_id() to authenticated;
