-- Migration 0013: Phase 4 Security, RLS, Account Deletion & Entitlement Hardening
-- Preserves 0001-0012 migration checksums and existing user/business data.
-- Non-destructive hardening only; write-only deliverable (do NOT auto-apply without Staging verification).

-- ============================================================================
-- 1. SERVER-SIDE WEBHOOK REPLAY NONCE STORE (verify-upi-payment)
-- ============================================================================

create table if not exists public.webhook_replay_nonces (
  nonce_key text primary key,
  expires_at timestamptz not null,
  created_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_pg_webhook_replay_expires_at
  on public.webhook_replay_nonces(expires_at);

alter table public.webhook_replay_nonces enable row level security;

revoke all on public.webhook_replay_nonces from public, anon, authenticated;
grant all on public.webhook_replay_nonces to service_role;

-- ============================================================================
-- 2. AUD-C4: FIX delete_my_account() BLOCKING auth.users FOREIGN KEYS
-- ============================================================================
-- Convert all audit/reviewer auth.users(id) references across admin & licensing tables
-- to ON DELETE SET NULL and drop NOT NULL on historical audit actor columns so
-- account deletion succeeds while preserving financial & audit ledgers.

alter table public.admin_activity_logs alter column admin_id drop not null;
alter table public.license_renewals alter column approved_by drop not null;
alter table public.app_releases alter column published_by drop not null;
alter table public.payment_verifications alter column admin_id drop not null;

do $$
declare
  rec record;
begin
  for rec in
    select
      tc.table_schema,
      tc.table_name,
      tc.constraint_name,
      kcu.column_name
    from information_schema.table_constraints tc
    join information_schema.key_column_usage kcu
      on tc.constraint_name = kcu.constraint_name
     and tc.table_schema = kcu.table_schema
    join pg_constraint pgc
      on pgc.conname = tc.constraint_name
     and pgc.conrelid = (quote_ident(tc.table_schema) || '.' || quote_ident(tc.table_name))::regclass
    where tc.table_schema = 'public'
      and tc.constraint_type = 'FOREIGN KEY'
      and pgc.confrelid = 'auth.users'::regclass
      and tc.table_name in (
        'pricing_plans',
        'shops',
        'shop_registrations',
        'licenses',
        'payment_orders',
        'payment_verifications',
        'license_renewals',
        'app_releases',
        'support_tickets',
        'admin_activity_logs',
        'platform_payment_settings'
      )
      and kcu.column_name in (
        'updated_by',
        'registered_by_id',
        'reviewed_by',
        'activated_by',
        'verified_by',
        'admin_id',
        'approved_by',
        'published_by',
        'replied_by'
      )
  loop
    execute format('alter table %I.%I drop constraint if exists %I;', rec.table_schema, rec.table_name, rec.constraint_name);
    execute format(
      'alter table %I.%I add constraint %I foreign key (%I) references auth.users(id) on delete set null;',
      rec.table_schema,
      rec.table_name,
      rec.constraint_name,
      rec.column_name
    );
  end loop;
end $$;

create or replace function public.delete_my_account()
returns void
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'Not authenticated';
  end if;

  -- Preserve historical audit trails while detaching owned shopkeeper records cleanly
  delete from public.businesses where owner_id = v_uid;
  delete from public.profiles where id = v_uid;
  delete from auth.users where id = v_uid;
end;
$$;

revoke all on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;

-- ============================================================================
-- 3. AUD-H5 & AUD-M4: SALESMEN, SHOPS, REGISTRATIONS & SUPPORT TICKETS RLS
-- ============================================================================

drop policy if exists "salesmen_admin_or_self" on public.salesmen;
create policy "salesmen_read_admin_or_self" on public.salesmen
  for select using (public.is_super_admin() or user_id = auth.uid());
create policy "salesmen_admin_insert" on public.salesmen
  for insert with check (public.is_super_admin());
create policy "salesmen_admin_update" on public.salesmen
  for update using (public.is_super_admin()) with check (public.is_super_admin());
create policy "salesmen_admin_delete" on public.salesmen
  for delete using (public.is_super_admin());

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
      and (registered_by_id is null or registered_by_id = auth.uid())
    )
    or (
      public.is_salesman()
      and registered_by_id = auth.uid()
      and registered_by_role = 'salesman'
      and account_status = 'active'
      and login_status = 'active'
      and (business_id is null or public.is_business_owner(business_id))
      and trial_started_at is null
      and trial_expires_at is null
    )
  );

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
          and exists (
            select 1 from public.shops s
            where s.id = shop_id
              and s.registered_by_id = auth.uid()
              and s.registered_by_role = 'salesman'
          )
        )
      )
    )
  );

drop policy if exists "support_tickets_shop_insert" on public.support_tickets;
create policy "support_tickets_shop_insert" on public.support_tickets
  for insert with check (
    exists (
      select 1 from public.shops s
      where s.id = shop_id and s.owner_user_id = auth.uid()
    )
    and status = 'pending'
    and admin_reply is null
    and replied_by is null
    and replied_at is null
  );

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
     or new.order_id is distinct from old.order_id
     or new.is_renewal is distinct from old.is_renewal
     or new.plan_id is distinct from old.plan_id
     or new.plan_name is distinct from old.plan_name
     or new.expected_amount is distinct from old.expected_amount
     or new.plan_duration_days is distinct from old.plan_duration_days
     or new.merchant_upi_id is distinct from old.merchant_upi_id
     or new.rejection_reason is distinct from old.rejection_reason
     or new.info_request_note is distinct from old.info_request_note
     or new.verified_by is not null
     or new.verified_at is not null
     or new.payment_status not in ('pending', 'under_review') then
    raise exception 'Forbidden: only Super Admin can verify payments or alter order plan terms.';
  end if;

  return new;
end;
$$;

-- ============================================================================
-- 4. AUD-H8, AUD-H9 & AUD-M1: APPROVAL ROW LOCK, PERMANENT TRIAL GUARD & TRANSITIONS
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

  -- Lock parent shop row to prevent concurrent approvals on separate payment orders from double-stacking expiry
  select * into v_shop from public.shops where id = v_order.shop_id for update;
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
  limit 1
  for update;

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

drop index if exists public.idx_pg_licenses_one_trial_per_shop;
create unique index if not exists idx_pg_licenses_one_trial_per_shop
  on public.licenses(shop_id)
  where status = 'trial' or upper(trim(coalesce(payment_reference, ''))) = 'FREE_TRIAL';

create or replace function public.guard_trial_license_record()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_shop public.shops%rowtype;
  v_norm_phone text;
  v_norm_gstin text;
  v_norm_fp text;
  v_norm_email text;
  v_is_free_trial boolean;
begin
  v_is_free_trial :=
    new.status = 'trial'
    or coalesce(upper(trim(new.payment_reference)), '') = 'FREE_TRIAL';

  if not v_is_free_trial then
    return new;
  end if;

  if new.status = 'active' then
    raise exception 'Free trial license cannot be converted into an active paid license status.';
  end if;

  if new.duration_days < 1 or new.duration_days > 7 then
    raise exception 'Trial license duration_days must be between 1 and 7.';
  end if;

  if new.expiry_date <= new.start_date or new.expiry_date > new.start_date + interval '7 days' then
    raise exception 'Trial license window cannot exceed 7 days.';
  end if;

  if new.amount_paid <> 0 or new.payment_order_id is not null then
    raise exception 'Trial license cannot carry paid amount or payment_order_id.';
  end if;

  if tg_op = 'UPDATE' then
    if new.start_date is distinct from old.start_date or new.expiry_date is distinct from old.expiry_date then
      raise exception 'Free trial license validity dates cannot be extended or reset.';
    end if;
    return new;
  end if;

  select * into v_shop from public.shops where id = new.shop_id for update;
  if not found then
    raise exception 'Linked shop not found for trial license.';
  end if;

  v_norm_phone := public.normalize_trial_phone(v_shop.phone);
  v_norm_gstin := nullif(upper(trim(coalesce(v_shop.gstin, ''))), '');
  v_norm_fp := nullif(lower(trim(coalesce(v_shop.device_fingerprint, ''))), '');
  v_norm_email := public.normalize_trial_email(v_shop.email);

  if v_norm_phone is not null then
    perform pg_advisory_xact_lock(hashtextextended('trial_phone:' || v_norm_phone, 0));
  end if;
  if v_norm_gstin is not null then
    perform pg_advisory_xact_lock(hashtextextended('trial_gstin:' || v_norm_gstin, 0));
  end if;
  if v_shop.owner_user_id is not null then
    perform pg_advisory_xact_lock(hashtextextended('trial_owner:' || v_shop.owner_user_id::text, 0));
  end if;
  if v_norm_fp is not null then
    perform pg_advisory_xact_lock(hashtextextended('trial_fp:' || v_norm_fp, 0));
  end if;
  if v_norm_email is not null then
    perform pg_advisory_xact_lock(hashtextextended('trial_email:' || v_norm_email, 0));
  end if;

  -- Block repeated trials on the same shop (even if prior trial expired) OR matching shop identifiers
  if exists (
    select 1
    from public.licenses l
    join public.shops s on s.id = l.shop_id
    where (l.status = 'trial' or coalesce(upper(trim(l.payment_reference)), '') = 'FREE_TRIAL')
      and (
        s.id = v_shop.id
        or (v_norm_phone is not null and public.normalize_trial_phone(s.phone) = v_norm_phone)
        or (v_norm_gstin is not null and upper(trim(coalesce(s.gstin, ''))) = v_norm_gstin)
        or (v_shop.owner_user_id is not null and s.owner_user_id = v_shop.owner_user_id)
        or (v_norm_fp is not null and lower(trim(coalesce(s.device_fingerprint, ''))) = v_norm_fp)
        or (v_norm_email is not null and public.normalize_trial_email(s.email) = v_norm_email)
      )
  ) then
    raise exception 'Duplicate trial license blocked across matching shop identifiers.';
  end if;

  return new;
end;
$$;

create or replace function public.reject_or_request_info_payment_order(
  p_payment_order_id uuid,
  p_action text,
  p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_admin_name text;
  v_order public.payment_orders%rowtype;
  v_now timestamptz := timezone('utc', now());
  v_next_status text;
  v_outcome text;
  v_audit_action text;
  v_clean_note text := nullif(trim(coalesce(p_note, '')), '');
begin
  if v_uid is null then
    raise exception 'Unauthorized: authenticated Super Admin session required.';
  end if;

  select full_name into v_admin_name
  from public.admin_profiles
  where user_id = v_uid
    and role = 'super_admin'
    and is_active = true;

  if not found then
    raise exception 'Forbidden: super_admin role required.';
  end if;

  if p_action not in ('reject', 'info_requested') then
    raise exception 'Invalid payment action: %', p_action;
  end if;

  if v_clean_note is null then
    raise exception 'Reason or clarification note is required.';
  end if;

  select * into v_order
  from public.payment_orders
  where id = p_payment_order_id
  for update;

  if not found then
    raise exception 'Payment order not found.';
  end if;

  if v_order.payment_status = 'verified' then
    raise exception 'Verified payment order cannot be modified.';
  end if;

  if v_order.payment_status = 'rejected' then
    raise exception 'Rejected payment order is terminal and cannot transition to %.', p_action;
  end if;

  if p_action = 'reject' then
    v_next_status := 'rejected';
    v_outcome := 'rejected';
    v_audit_action := 'payment_rejected';
    update public.payment_orders
    set payment_status = 'rejected',
        rejection_reason = v_clean_note,
        verified_by = v_uid,
        verified_at = v_now,
        updated_at = v_now
    where id = v_order.id;
  else
    v_next_status := 'info_requested';
    v_outcome := 'info_requested';
    v_audit_action := 'payment_info_requested';
    update public.payment_orders
    set payment_status = 'info_requested',
        info_request_note = v_clean_note,
        updated_at = v_now
    where id = v_order.id;
  end if;

  insert into public.payment_verifications (
    payment_order_id, order_id, shop_id, utr_number, submitted_amount, expected_amount, outcome, notes, admin_id
  ) values (
    v_order.id, v_order.order_id, v_order.shop_id, v_order.utr_number, v_order.submitted_amount,
    v_order.expected_amount, v_outcome, v_clean_note, v_uid
  );

  insert into public.admin_activity_logs (
    action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason
  ) values (
    v_audit_action, v_uid, coalesce(nullif(trim(v_admin_name), ''), 'Super Admin'),
    'payment_order', v_order.order_id, v_order.payment_status, v_next_status, v_clean_note
  );

  return jsonb_build_object(
    'id', v_order.id,
    'order_id', v_order.order_id,
    'payment_status', v_next_status,
    'updated_at', v_now
  );
end;
$$;

revoke all on function public.reject_or_request_info_payment_order(uuid, text, text) from public, anon;
grant execute on function public.reject_or_request_info_payment_order(uuid, text, text) to authenticated;

create or replace function public.reject_or_request_info_registration(
  p_registration_id uuid,
  p_action text,
  p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_admin_name text;
  v_reg public.shop_registrations%rowtype;
  v_now timestamptz := timezone('utc', now());
  v_next_status text;
  v_audit_action text;
  v_clean_note text := nullif(trim(coalesce(p_note, '')), '');
begin
  if v_uid is null then
    raise exception 'Unauthorized: authenticated Super Admin session required.';
  end if;

  select full_name into v_admin_name
  from public.admin_profiles
  where user_id = v_uid
    and role = 'super_admin'
    and is_active = true;

  if not found then
    raise exception 'Forbidden: super_admin role required.';
  end if;

  if p_action not in ('reject', 'info_requested') then
    raise exception 'Invalid registration action: %', p_action;
  end if;

  if v_clean_note is null then
    raise exception 'Reason or message is required.';
  end if;

  select * into v_reg
  from public.shop_registrations
  where id = p_registration_id
  for update;

  if not found then
    raise exception 'Registration record not found.';
  end if;

  if v_reg.status = 'approved' then
    raise exception 'Approved registration cannot be modified.';
  end if;

  if v_reg.status = 'rejected' then
    raise exception 'Rejected registration is terminal and cannot transition to %.', p_action;
  end if;

  if p_action = 'reject' then
    v_next_status := 'rejected';
    v_audit_action := 'registration_rejected';
    update public.shop_registrations
    set status = 'rejected',
        rejection_reason = v_clean_note,
        reviewed_by = v_uid,
        reviewed_at = v_now,
        updated_at = v_now
    where id = v_reg.id;
  else
    v_next_status := 'info_requested';
    v_audit_action := 'registration_info_requested';
    update public.shop_registrations
    set status = 'info_requested',
        info_request_message = v_clean_note,
        reviewed_by = v_uid,
        reviewed_at = v_now,
        updated_at = v_now
    where id = v_reg.id;
  end if;

  insert into public.admin_activity_logs (
    action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason
  ) values (
    v_audit_action, v_uid, coalesce(nullif(trim(v_admin_name), ''), 'Super Admin'),
    'registration', v_reg.registration_code, v_reg.status, v_next_status, v_clean_note
  );

  return jsonb_build_object(
    'id', v_reg.id,
    'registration_code', v_reg.registration_code,
    'status', v_next_status,
    'updated_at', v_now
  );
end;
$$;

revoke all on function public.reject_or_request_info_registration(uuid, text, text) from public, anon;
grant execute on function public.reject_or_request_info_registration(uuid, text, text) to authenticated;

-- ============================================================================
-- 5. AUD-M6: RATE-LIMIT OFF-BY-ONE FIX IN SQL FUNCTIONS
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
  if coalesce(
       nullif(current_setting('request.jwt.claim.role', true), ''),
       nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
       ''
     ) <> 'service_role' then
    raise exception 'Forbidden: rate-limit RPC requires trusted server role.';
  end if;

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

  -- Trigger lockout on reaching max attempts (>= v_eff_max), eliminating the +1 off-by-one window
  if v_next_count >= v_eff_max then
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

  -- Trigger 120s cooldown strictly at attempt #5 (>= 5)
  if v_next_count >= 5 then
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
-- 6. SERVER-SIDE SUBSCRIPTION & SUSPENSION WRITE GUARD (PAID MODULES)
-- ============================================================================

create or replace function public.is_shop_entitled_for_business(p_business_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_now timestamptz := timezone('utc', now());
  v_owner_id uuid;
  v_shop public.shops%rowtype;
begin
  if public.is_super_admin() then
    return true;
  end if;

  select owner_id into v_owner_id
  from public.businesses
  where id = p_business_id;

  if not found then
    return false;
  end if;

  select * into v_shop
  from public.shops s
  where (s.business_id = p_business_id or s.owner_user_id = v_owner_id)
  order by case when s.business_id = p_business_id then 0 else 1 end, s.updated_at desc
  limit 1;

  if not found then
    return false;
  end if;

  if v_shop.account_status <> 'active' or v_shop.login_status <> 'active' then
    return false;
  end if;

  -- Check active paid license
  if exists (
    select 1
    from public.licenses l
    where l.shop_id = v_shop.id
      and l.status in ('active', 'expiring_soon')
      and l.expiry_date > v_now
  ) then
    return true;
  end if;

  -- Check approved active free trial window (max 7 days)
  if v_shop.approval_status = 'approved'
     and v_shop.trial_started_at is not null
     and v_shop.trial_expires_at is not null
     and v_shop.trial_expires_at > v_now
     and exists (
       select 1
       from public.licenses l
       where l.shop_id = v_shop.id
         and l.status = 'trial'
         and l.expiry_date > v_now
     ) then
    return true;
  end if;

  return false;
end;
$$;

create or replace function public.enforce_active_entitlement_on_write()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_jwt_role text := coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
    ''
  );
begin
  if v_jwt_role = 'service_role' or public.is_super_admin() then
    return new;
  end if;

  if not public.is_shop_entitled_for_business(new.business_id) then
    raise exception 'Subscription or approved active trial required for % operations.', tg_table_name;
  end if;

  return new;
end;
$$;

do $$
declare
  t text;
  paid_tables text[] := array[
    'products',
    'inventory_movements',
    'sales',
    'sale_items',
    'sale_payments',
    'purchases',
    'purchase_items',
    'purchase_payments',
    'expenses',
    'customer_ledger',
    'supplier_ledger',
    'quotations',
    'quotation_items',
    'delivery_orders',
    'delivery_order_items'
  ];
begin
  foreach t in array paid_tables loop
    execute format('drop trigger if exists trg_enforce_active_entitlement on public.%I;', t);
    execute format(
      'create trigger trg_enforce_active_entitlement before insert or update on public.%I for each row execute function public.enforce_active_entitlement_on_write();',
      t
    );
  end loop;
end $$;

-- ============================================================================
-- 7. EXPLICIT TABLE GRANTS & FUNCTION EXECUTION LEAST-PRIVILEGE LOCKDOWN
-- ============================================================================

-- Remove implicit PUBLIC / anon execute grants on helper & trigger functions
revoke all on function public.is_business_owner(uuid) from public, anon;
grant execute on function public.is_business_owner(uuid) to authenticated;

revoke all on function public.is_super_admin() from public, anon;
grant execute on function public.is_super_admin() to authenticated;

revoke all on function public.is_salesman() from public, anon;
grant execute on function public.is_salesman() to authenticated;

revoke all on function public.is_shop_entitled_for_business(uuid) from public, anon;
grant execute on function public.is_shop_entitled_for_business(uuid) to authenticated;

revoke all on function public.normalize_trial_phone(text) from public, anon;
revoke all on function public.normalize_trial_email(text) from public, anon;
revoke all on function public.guard_payment_order_mutation() from public, anon, authenticated;
revoke all on function public.enforce_active_entitlement_on_write() from public, anon, authenticated;
revoke all on function public.enforce_payment_order_plan_snapshot() from public, anon, authenticated;
revoke all on function public.enforce_same_business_parent() from public, anon, authenticated;
revoke all on function public.handle_new_user() from public, anon, authenticated;

-- Explicit table grants across 0009-0012 platform & admin tables
revoke all on public.admin_profiles from public, anon;
grant select on public.admin_profiles to authenticated;
grant all on public.admin_profiles to service_role;

revoke all on public.salesmen from public, anon;
grant select, insert, update, delete on public.salesmen to authenticated;
grant all on public.salesmen to service_role;

revoke all on public.pricing_plans from public, anon, authenticated;
grant select on public.pricing_plans to anon, authenticated;
grant insert, update on public.pricing_plans to authenticated;
grant all on public.pricing_plans to service_role;

revoke all on public.shops from public, anon;
grant select, insert, update, delete on public.shops to authenticated;
grant all on public.shops to service_role;

revoke all on public.shop_registrations from public, anon;
grant select, insert, update on public.shop_registrations to authenticated;
grant all on public.shop_registrations to service_role;

revoke all on public.licenses from public, anon;
grant select, insert, update on public.licenses to authenticated;
grant all on public.licenses to service_role;

revoke all on public.payment_orders from public, anon;
grant select, insert, update on public.payment_orders to authenticated;
grant all on public.payment_orders to service_role;

revoke all on public.payment_verifications from public, anon;
grant select, insert on public.payment_verifications to authenticated;
grant all on public.payment_verifications to service_role;

revoke all on public.license_renewals from public, anon;
grant select, insert on public.license_renewals to authenticated;
grant all on public.license_renewals to service_role;

revoke all on public.app_releases from public, anon, authenticated;
grant select on public.app_releases to anon, authenticated;
grant insert, update, delete on public.app_releases to authenticated;
grant all on public.app_releases to service_role;

revoke all on public.support_tickets from public, anon;
grant select, insert, update on public.support_tickets to authenticated;
grant all on public.support_tickets to service_role;

revoke all on public.admin_activity_logs from public, anon;
grant select, insert on public.admin_activity_logs to authenticated;
grant all on public.admin_activity_logs to service_role;

revoke all on public.platform_payment_settings from public, anon;
grant select, insert, update on public.platform_payment_settings to authenticated;
grant all on public.platform_payment_settings to service_role;

revoke all on public.api_rate_limits from public, anon;
grant select on public.api_rate_limits to authenticated;
grant all on public.api_rate_limits to service_role;

revoke all on public.security_audit_events from public, anon;
grant select on public.security_audit_events to authenticated;
grant all on public.security_audit_events to service_role;

-- ============================================================================
-- 8. SUBSCRIPTION PLATFORM MERCHANT UPI ID & PRICING RLS REFINEMENT
-- ============================================================================

drop policy if exists "pricing_plans_public_read_admin_write" on public.pricing_plans;
create policy "pricing_plans_public_read_admin_write" on public.pricing_plans
  for select using (public.is_super_admin() or is_active = true);

-- Configure active platform subscription UPI ID without overwriting non-placeholder custom values
insert into public.platform_payment_settings (id, merchant_upi_id, merchant_name, is_active)
values ('default', '9149155095@ibl', 'KarobarX Official', true)
on conflict (id) do update set
  merchant_upi_id = case
    when nullif(trim(coalesce(public.platform_payment_settings.merchant_upi_id, '')), '') is null
      or lower(trim(public.platform_payment_settings.merchant_upi_id)) = 'karobarx.official@upi'
    then '9149155095@ibl'
    else public.platform_payment_settings.merchant_upi_id
  end,
  updated_at = timezone('utc', now());
