-- Migration 0010: Security Hardening — Cross-Shop RLS Immutability, Privilege Escalation Fixes, & Server-Side Rate Limiting
-- Status: PENDING SUPABASE CONFIGURATION (apply via `supabase db push` once linked).

-- ============================================================================
-- 1. PREVENT CROSS-SHOP business_id REASSIGNMENT ON ANY BUSINESS-SCOPED TABLE
-- ============================================================================

create or replace function public.prevent_business_id_reassignment()
returns trigger
language plpgsql
as $$
begin
  if new.business_id is distinct from old.business_id then
    raise exception 'Security violation: business_id is immutable and cannot be transferred across shops.';
  end if;
  return new;
end;
$$;

do $$
declare
  t text;
  business_tables text[] := array[
    'business_settings',
    'product_categories',
    'products',
    'inventory_movements',
    'customers',
    'suppliers',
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
    'sync_metadata',
    'quotations',
    'quotation_items',
    'delivery_orders',
    'delivery_order_items',
    'staff_members',
    'staff_activity_logs'
  ];
begin
  foreach t in array business_tables loop
    execute format('drop trigger if exists trg_immutable_business_id on public.%I;', t);
    execute format(
      'create trigger trg_immutable_business_id before update on public.%I for each row execute function public.prevent_business_id_reassignment();',
      t
    );
  end loop;
end $$;

-- ============================================================================
-- 2. HARDEN SUPER ADMIN RPC EXECUTION & AUTH.UID() BINDING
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
  v_uid uuid := auth.uid();
  v_order public.payment_orders%rowtype;
  v_shop public.shops%rowtype;
  v_latest_license public.licenses%rowtype;
  v_now timestamptz := timezone('utc', now());
  v_start timestamptz;
  v_expiry timestamptz;
  v_mode text;
  v_license_id uuid := gen_random_uuid();
  v_license_code text;
begin
  -- Strict caller binding: p_admin_id MUST match the authenticated JWT user
  if v_uid is null or p_admin_id is distinct from v_uid then
    raise exception 'Unauthorized: caller identity mismatch.';
  end if;

  if not exists (
    select 1 from public.admin_profiles
    where user_id = v_uid and role = 'super_admin' and is_active = true
  ) then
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

  if v_order.normalized_utr is null then
    raise exception 'Valid UTR number is required before approval.';
  end if;

  if v_order.submitted_amount <> v_order.expected_amount then
    raise exception 'Submitted amount does not match expected plan price.';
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
    v_order.utr_number, v_uid, v_now
  );

  insert into public.license_renewals (
    shop_id, license_id, payment_order_id, plan_name, duration_days,
    amount_paid, previous_expiry_date, new_start_date, new_expiry_date, renewal_mode, approved_by
  ) values (
    v_order.shop_id, v_license_id, v_order.id, v_order.plan_name, v_order.plan_duration_days,
    v_order.expected_amount, v_latest_license.expiry_date, v_start, v_expiry, v_mode, v_uid
  );

  insert into public.payment_verifications (
    payment_order_id, order_id, shop_id, utr_number, submitted_amount, expected_amount, outcome, notes, admin_id
  ) values (
    v_order.id, v_order.order_id, v_order.shop_id, v_order.utr_number, v_order.submitted_amount,
    v_order.expected_amount, 'verified', 'Manual bank/UPI match confirmed by Super Admin', v_uid
  );

  insert into public.admin_activity_logs (
    action, admin_id, admin_label, target_type, target_id, new_value
  ) values (
    'license_activated', v_uid, 'Super Admin', 'payment_order', v_order.order_id, v_license_code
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

revoke all on function public.approve_payment_order_and_activate_license(uuid, uuid) from public;
grant execute on function public.approve_payment_order_and_activate_license(uuid, uuid) to authenticated;

revoke all on function public.generate_karobarx_order_id() from public;
grant execute on function public.generate_karobarx_order_id() to authenticated;

-- ============================================================================
-- 3. HARDEN SHOPS, REGISTRATIONS & PAYMENT ORDER RLS POLICIES
-- ============================================================================

drop policy if exists "shops_admin_write" on public.shops;
create policy "shops_self_insert" on public.shops
  for insert with check (
    public.is_super_admin()
    or (
      owner_user_id = auth.uid()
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
      and trial_started_at is null
      and trial_expires_at is null
    )
  );
create policy "shops_admin_update_delete" on public.shops
  for update using (public.is_super_admin()) with check (public.is_super_admin());
create policy "shops_admin_delete" on public.shops
  for delete using (public.is_super_admin());

drop policy if exists "registrations_submit_policy" on public.shop_registrations;
create policy "registrations_submit_policy" on public.shop_registrations
  for insert with check (
    public.is_super_admin()
    or (
      registered_by_id = auth.uid()
      and status = 'pending'
      and reviewed_by is null
      and reviewed_at is null
      and (
        (
          registered_by_role = 'self'
          and exists (
            select 1 from public.shops s
            where s.id = shop_id and s.owner_user_id = auth.uid()
          )
        )
        or (
          registered_by_role = 'salesman'
          and public.is_salesman()
        )
      )
    )
  );

drop policy if exists "payment_orders_shop_insert" on public.payment_orders;
create policy "payment_orders_shop_insert" on public.payment_orders
  for insert with check (
    exists (
      select 1 from public.shops s
      where s.id = shop_id and s.owner_user_id = auth.uid() and s.account_status = 'active'
    )
    and payment_status in ('pending', 'under_review')
    and verified_by is null
    and verified_at is null
  );

create or replace function public.guard_payment_order_mutation()
returns trigger
language plpgsql
as $$
begin
  if public.is_super_admin() then
    return new;
  end if;

  -- Non-admins may only attach UTR proof while order is pending/info_requested, never self-verify or alter plan/amount
  if old.payment_status not in ('pending', 'info_requested') then
    raise exception 'Forbidden: payment order is locked after submission/verification.';
  end if;

  if new.shop_id <> old.shop_id
     or new.plan_id <> old.plan_id
     or new.expected_amount <> old.expected_amount
     or new.plan_duration_days <> old.plan_duration_days
     or new.verified_by is not null
     or new.verified_at is not null
     or new.payment_status not in ('pending', 'under_review') then
    raise exception 'Forbidden: only Super Admin can verify payments or alter order amounts.';
  end if;

  return new;
end;
$$;

drop trigger if exists trg_guard_payment_order_mutation on public.payment_orders;
create trigger trg_guard_payment_order_mutation
  before update on public.payment_orders
  for each row execute function public.guard_payment_order_mutation();

create policy "payment_orders_shop_proof_update" on public.payment_orders
  for update using (
    exists (select 1 from public.shops s where s.id = shop_id and s.owner_user_id = auth.uid())
    and payment_status in ('pending', 'info_requested')
  )
  with check (
    exists (select 1 from public.shops s where s.id = shop_id and s.owner_user_id = auth.uid())
    and payment_status in ('pending', 'under_review')
  );

-- ============================================================================
-- 4. SERVER-SIDE RATE LIMITING & SUSPICIOUS SECURITY EVENT LOGS
-- ============================================================================

create table if not exists public.api_rate_limits (
  bucket_key text primary key,
  action text not null,
  subject text not null,
  attempt_count integer not null default 0,
  window_started_at timestamptz not null default timezone('utc', now()),
  blocked_until timestamptz,
  updated_at timestamptz not null default timezone('utc', now())
);

create table if not exists public.security_audit_events (
  id uuid primary key default gen_random_uuid(),
  event_type text not null,
  severity text not null check (severity in ('low', 'medium', 'high', 'critical')),
  actor_key text not null,
  details text not null,
  created_at timestamptz not null default timezone('utc', now())
);

alter table public.api_rate_limits enable row level security;
alter table public.security_audit_events enable row level security;

create policy "security_events_super_admin_read" on public.security_audit_events
  for select using (public.is_super_admin());

create policy "api_rate_limits_super_admin_read" on public.api_rate_limits
  for select using (public.is_super_admin());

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
  v_clean_sub text := coalesce(nullif(lower(trim(p_subject)), ''), 'anonymous');
  v_key text := lower(trim(p_action)) || ':' || v_clean_sub;
  v_row public.api_rate_limits%rowtype;
  v_next_count integer;
  v_win_start timestamptz;
  v_blocked_until timestamptz := null;
  v_retry_secs integer := 0;
begin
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

  if not found or v_row.window_started_at + make_interval(secs => p_window_seconds) <= v_now then
    v_next_count := 1;
    v_win_start := v_now;
  else
    v_next_count := v_row.attempt_count + 1;
    v_win_start := v_row.window_started_at;
  end if;

  if v_next_count > p_max_attempts then
    v_blocked_until := v_now + make_interval(secs => p_block_seconds);
    v_retry_secs := greatest(1, p_block_seconds);
  end if;

  insert into public.api_rate_limits (bucket_key, action, subject, attempt_count, window_started_at, blocked_until, updated_at)
  values (v_key, p_action, v_clean_sub, v_next_count, v_win_start, v_blocked_until, v_now)
  on conflict (bucket_key) do update set
    attempt_count = excluded.attempt_count,
    window_started_at = excluded.window_started_at,
    blocked_until = excluded.blocked_until,
    updated_at = excluded.updated_at;

  if v_blocked_until is not null then
    insert into public.security_audit_events (event_type, severity, actor_key, details)
    values (
      p_action || '_rate_limited',
      case when p_action in ('admin_login', 'admin_verify_payment') then 'high' else 'medium' end,
      v_clean_sub,
      format('Blocked action %s for %s seconds after %s attempts', p_action, p_block_seconds, v_next_count)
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
    'remaining', greatest(0, p_max_attempts - v_next_count),
    'retry_after_seconds', 0,
    'blocked_until', null
  );
end;
$$;

revoke all on function public.check_and_consume_rate_limit(text, text, integer, integer, integer) from public;
grant execute on function public.check_and_consume_rate_limit(text, text, integer, integer, integer) to authenticated, anon;
