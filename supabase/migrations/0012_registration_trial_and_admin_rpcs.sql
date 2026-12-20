-- Migration 0012 (PROPOSED FOR REVIEW — DO NOT APPLY AUTOMATICALLY):
-- Atomic Shop Registration Approval, Server-Side 7-Day Trial Anti-Reset Enforcement,
-- Concurrent Payment/Registration Rejection RPCs, Super Admin Dashboard Metrics RPC,
-- Privacy-Preserving Salesman Duplicate Summary RPC, and License Renewal RLS Alignment.
-- Preserves 0001-0011 checksums and all existing data.

-- ============================================================================
-- 1. TRIAL HELPERS: NORMALIZE PHONE & EMAIL IDENTIFIERS FOR ANTI-RESET CHECKS
-- ============================================================================

create or replace function public.normalize_trial_phone(p_phone text)
returns text
language sql
immutable
set search_path = public
as $$
  select case
    when length(regexp_replace(coalesce(p_phone, ''), '\D', '', 'g')) < 8 then null
    -- Reject repeated-digit placeholder/fake numbers like 0000000000, 1111111111, 9999999999
    when regexp_replace(coalesce(p_phone, ''), '\D', '', 'g') ~ '^(\d)\1+$' then null
    when length(regexp_replace(coalesce(p_phone, ''), '\D', '', 'g')) >= 10
      then case
        when right(regexp_replace(coalesce(p_phone, ''), '\D', '', 'g'), 10) ~ '^(\d)\1+$' then null
        else right(regexp_replace(coalesce(p_phone, ''), '\D', '', 'g'), 10)
      end
    else regexp_replace(coalesce(p_phone, ''), '\D', '', 'g')
  end;
$$;

create or replace function public.normalize_trial_email(p_email text)
returns text
language sql
immutable
set search_path = public
as $$
  select nullif(lower(trim(coalesce(p_email, ''))), '');
$$;

-- Enforce at most one trial license per shop at database level
create unique index if not exists idx_pg_licenses_one_trial_per_shop
  on public.licenses(shop_id)
  where status = 'trial';

-- ============================================================================
-- 2. TRIGGER GUARDS: CONCURRENCY-SAFE MAX 7-DAY TRIAL & ANTI-RESET PROTECTION
-- ============================================================================

create or replace function public.guard_shop_trial_window()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_norm_phone text := public.normalize_trial_phone(new.phone);
  v_norm_gstin text := nullif(upper(trim(coalesce(new.gstin, ''))), '');
  v_norm_fp text := nullif(lower(trim(coalesce(new.device_fingerprint, ''))), '');
  v_norm_email text := public.normalize_trial_email(new.email);
begin
  -- Both timestamps must be paired cleanly whenever trial is present
  if (new.trial_started_at is null) <> (new.trial_expires_at is null) then
    raise exception 'Invalid trial window: trial_started_at and trial_expires_at must both be set or both null.';
  end if;

  if new.trial_started_at is null then
    return new;
  end if;

  if new.trial_expires_at <= new.trial_started_at then
    raise exception 'Invalid trial window: trial_expires_at must be after trial_started_at.';
  end if;

  -- Strictly enforce maximum 7-day trial duration
  if new.trial_expires_at > new.trial_started_at + interval '7 days' then
    raise exception 'Trial duration limit exceeded: maximum allowed free trial is 7 days.';
  end if;

  -- Never allow an already-activated trial window to be reset or extended
  if tg_op = 'UPDATE' and old.trial_started_at is not null then
    if new.trial_started_at is distinct from old.trial_started_at
       or new.trial_expires_at is distinct from old.trial_expires_at then
      raise exception 'Trial anti-reset violation: trial window cannot be reset or extended once activated.';
    end if;
    return new;
  end if;

  -- Acquire deterministic advisory locks in fixed order to prevent concurrent direct-write races & deadlocks
  if v_norm_phone is not null then
    perform pg_advisory_xact_lock(hashtextextended('trial_phone:' || v_norm_phone, 0));
  end if;
  if v_norm_gstin is not null then
    perform pg_advisory_xact_lock(hashtextextended('trial_gstin:' || v_norm_gstin, 0));
  end if;
  if new.owner_user_id is not null then
    perform pg_advisory_xact_lock(hashtextextended('trial_owner:' || new.owner_user_id::text, 0));
  end if;
  if v_norm_fp is not null then
    perform pg_advisory_xact_lock(hashtextextended('trial_fp:' || v_norm_fp, 0));
  end if;
  if v_norm_email is not null then
    perform pg_advisory_xact_lock(hashtextextended('trial_email:' || v_norm_email, 0));
  end if;

  -- Prevent duplicate trial across prior shops sharing phone, GSTIN, owner_user_id, device_fingerprint, or email
  if exists (
    select 1
    from public.shops s
    where s.id <> new.id
      and s.trial_started_at is not null
      and (
        (v_norm_phone is not null and public.normalize_trial_phone(s.phone) = v_norm_phone)
        or (v_norm_gstin is not null and upper(trim(coalesce(s.gstin, ''))) = v_norm_gstin)
        or (new.owner_user_id is not null and s.owner_user_id = new.owner_user_id)
        or (v_norm_fp is not null and lower(trim(coalesce(s.device_fingerprint, ''))) = v_norm_fp)
        or (v_norm_email is not null and public.normalize_trial_email(s.email) = v_norm_email)
      )
  ) then
    raise exception 'Duplicate trial blocked: prior 7-day trial already consumed for this phone, GSTIN, owner, email, or device.';
  end if;

  return new;
end;
$$;

revoke all on function public.guard_shop_trial_window() from public, anon, authenticated;

drop trigger if exists trg_guard_shop_trial_window on public.shops;
create trigger trg_guard_shop_trial_window
  before insert or update on public.shops
  for each row execute function public.guard_shop_trial_window();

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

  -- Free-trial licenses must retain trial identity (trial/suspended/expired only, never promoted to paid 'active')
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

  -- Never allow extending a free trial license expiry once created
  if tg_op = 'UPDATE' then
    if new.start_date is distinct from old.start_date or new.expiry_date is distinct from old.expiry_date then
      raise exception 'Free trial license validity dates cannot be extended or reset.';
    end if;
    return new;
  end if;

  select * into v_shop from public.shops where id = new.shop_id;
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

  if exists (
    select 1
    from public.licenses l
    join public.shops s on s.id = l.shop_id
    where (l.status = 'trial' or coalesce(upper(trim(l.payment_reference)), '') = 'FREE_TRIAL')
      and s.id <> v_shop.id
      and (
        (v_norm_phone is not null and public.normalize_trial_phone(s.phone) = v_norm_phone)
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

revoke all on function public.guard_trial_license_record() from public, anon, authenticated;

drop trigger if exists trg_guard_trial_license_record on public.licenses;
create trigger trg_guard_trial_license_record
  before insert or update on public.licenses
  for each row execute function public.guard_trial_license_record();

-- ============================================================================
-- 3. ATOMIC SUPER ADMIN REGISTRATION APPROVAL & 7-DAY TRIAL RPC
-- ============================================================================

create or replace function public.approve_shop_registration_and_start_trial(
  p_registration_id uuid,
  p_grant_seven_day_trial boolean default true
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
  v_shop public.shops%rowtype;
  v_now timestamptz := timezone('utc', now());
  v_norm_phone text;
  v_norm_gstin text;
  v_norm_fp text;
  v_norm_email text;
  v_prior_trial_exists boolean := false;
  v_trial_activated boolean := false;
  v_trial_start timestamptz := null;
  v_trial_exp timestamptz := null;
  v_license_id uuid := null;
  v_license_code text := null;
  v_trial_note text;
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

  select * into v_reg
  from public.shop_registrations
  where id = p_registration_id
  for update;

  if not found then
    raise exception 'Registration record not found.';
  end if;

  if v_reg.status = 'approved' then
    raise exception 'Registration is already approved.';
  end if;

  if v_reg.status = 'rejected' then
    raise exception 'Rejected registration cannot be approved directly.';
  end if;

  select * into v_shop
  from public.shops
  where id = v_reg.shop_id
  for update;

  if not found then
    raise exception 'Linked shop record not found.';
  end if;

  if v_shop.account_status = 'suspended' then
    raise exception 'Cannot approve registration for a suspended shop.';
  end if;

  if nullif(trim(coalesce(v_shop.owner_name, '')), '') is null then
    raise exception 'Owner name is required before registration approval.';
  end if;

  v_norm_phone := public.normalize_trial_phone(v_shop.phone);
  if v_norm_phone is null then
    raise exception 'Valid non-placeholder phone number is required before registration approval.';
  end if;

  v_norm_gstin := nullif(upper(trim(coalesce(v_shop.gstin, ''))), '');
  v_norm_fp := nullif(lower(trim(coalesce(v_shop.device_fingerprint, ''))), '');
  v_norm_email := public.normalize_trial_email(v_shop.email);

  -- Deterministic lock acquisition order matching trigger guards
  perform pg_advisory_xact_lock(hashtextextended('trial_phone:' || v_norm_phone, 0));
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

  v_prior_trial_exists :=
    v_shop.trial_started_at is not null
    or exists (
      select 1 from public.licenses l
      where l.shop_id = v_shop.id
        and (l.status = 'trial' or coalesce(upper(trim(l.payment_reference)), '') = 'FREE_TRIAL')
    )
    or exists (
      select 1
      from public.shops s
      where s.id <> v_shop.id
        and s.trial_started_at is not null
        and (
          public.normalize_trial_phone(s.phone) = v_norm_phone
          or (v_norm_gstin is not null and upper(trim(coalesce(s.gstin, ''))) = v_norm_gstin)
          or (v_shop.owner_user_id is not null and s.owner_user_id = v_shop.owner_user_id)
          or (v_norm_fp is not null and lower(trim(coalesce(s.device_fingerprint, ''))) = v_norm_fp)
          or (v_norm_email is not null and public.normalize_trial_email(s.email) = v_norm_email)
        )
    );

  if coalesce(p_grant_seven_day_trial, true) and not v_prior_trial_exists then
    v_trial_start := v_now;
    v_trial_exp := v_now + interval '7 days';
    v_license_id := gen_random_uuid();
    v_license_code := 'LIC-TRL-' || to_char(v_now, 'YYYY') || '-' || lpad(nextval('public.karobarx_license_seq')::text, 6, '0');

    update public.shops
    set trial_started_at = v_trial_start,
        trial_expires_at = v_trial_exp,
        updated_at = v_now
    where id = v_shop.id;

    insert into public.licenses (
      id, license_code, shop_id, plan_id, plan_name, duration_days,
      amount_paid, start_date, expiry_date, status, payment_order_id,
      payment_reference, activated_by, activated_at
    ) values (
      v_license_id, v_license_code, v_shop.id, null, '7-Day Free Trial', 7,
      0, v_trial_start, v_trial_exp, 'trial', null,
      'FREE_TRIAL', v_uid, v_now
    );

    v_trial_activated := true;
    v_trial_note := '7-Day Free Trial active until ' || to_char(v_trial_exp at time zone 'UTC', 'YYYY-MM-DD') || '.';
  else
    v_trial_activated := false;
    v_trial_start := v_shop.trial_started_at;
    v_trial_exp := v_shop.trial_expires_at;
    if not coalesce(p_grant_seven_day_trial, true) then
      v_trial_note := 'Approved without activating a 7-day trial.';
    else
      v_trial_note := 'Trial eligibility already consumed by prior registration/owner/email/device.';
    end if;
  end if;

  update public.shop_registrations
  set status = 'approved',
      reviewed_by = v_uid,
      reviewed_at = v_now,
      rejection_reason = null,
      info_request_message = null,
      updated_at = v_now
  where id = v_reg.id;

  insert into public.admin_activity_logs (
    action, admin_id, admin_label, target_type, target_id, previous_value, new_value, reason
  ) values (
    'registration_approved',
    v_uid,
    coalesce(nullif(trim(v_admin_name), ''), 'Super Admin'),
    'registration',
    v_reg.registration_code,
    v_reg.status,
    'approved',
    v_trial_note
  );

  return jsonb_build_object(
    'registration_id', v_reg.id,
    'shop_id', v_shop.id,
    'status', 'approved',
    'trial_activated', v_trial_activated,
    'trial_started_at', v_trial_start,
    'trial_expires_at', v_trial_exp,
    'license_id', v_license_id,
    'license_code', v_license_code,
    'trial_note', v_trial_note
  );
end;
$$;

revoke all on function public.approve_shop_registration_and_start_trial(uuid, boolean) from public, anon;
grant execute on function public.approve_shop_registration_and_start_trial(uuid, boolean) to authenticated;

-- ============================================================================
-- 4. ATOMIC PAYMENT & REGISTRATION REJECTION / INFO-REQUEST RPCS
-- ============================================================================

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

  if p_action = 'reject' and v_order.payment_status = 'rejected' then
    raise exception 'Payment order is already rejected.';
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

  if p_action = 'reject' and v_reg.status = 'rejected' then
    raise exception 'Registration is already rejected.';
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
-- 5. SUPER ADMIN DASHBOARD METRICS RPC & PRIVACY-SAFE DUPLICATE SUMMARY RPC
-- ============================================================================

create or replace function public.get_super_admin_dashboard_metrics(
  p_from timestamptz,
  p_to timestamptz,
  p_month_from timestamptz,
  p_month_to timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_now timestamptz := timezone('utc', now());
  v_total_shops integer := 0;
  v_active_shops integer := 0;
  v_trial_shops integer := 0;
  v_expired_shops integer := 0;
  v_suspended_shops integer := 0;
  v_active_licenses integer := 0;
  v_expiring_soon_licenses integer := 0;
  v_pending_registrations integer := 0;
  v_new_registrations integer := 0;
  v_pending_payments integer := 0;
  v_approved_payments integer := 0;
  v_rejected_payments integer := 0;
  v_total_revenue numeric := 0;
  v_period_revenue numeric := 0;
  v_monthly_revenue numeric := 0;
  v_open_tickets integer := 0;
begin
  if v_uid is null or not exists (
    select 1 from public.admin_profiles
    where user_id = v_uid and role = 'super_admin' and is_active = true
  ) then
    raise exception 'Forbidden: super_admin role required.';
  end if;

  with latest_lic as (
    select distinct on (l.shop_id)
      l.shop_id, l.status, l.expiry_date
    from public.licenses l
    order by l.shop_id, l.expiry_date desc, l.created_at desc
  ),
  shop_eval as (
    select
      s.id,
      s.account_status,
      s.trial_expires_at,
      ll.status as lic_status,
      ll.expiry_date as lic_expiry,
      case
        when s.account_status = 'suspended' or ll.status = 'suspended' then 'suspended'
        when ll.status is not null then
          case
            when ll.status in ('rejected', 'pending_payment') then ll.status
            when ll.expiry_date <= v_now then 'expired'
            when ll.status = 'trial' then 'trial'
            when ll.expiry_date <= v_now + interval '7 days' then 'expiring_soon'
            else 'active'
          end
        when s.trial_expires_at is not null and s.trial_expires_at > v_now then 'trial'
        when s.trial_expires_at is not null then 'expired'
        else 'pending_payment'
      end as effective_status
    from public.shops s
    left join latest_lic ll on ll.shop_id = s.id
  )
  select
    count(*)::integer,
    count(*) filter (where effective_status = 'suspended')::integer,
    count(*) filter (where effective_status = 'trial')::integer,
    count(*) filter (where effective_status = 'expired')::integer,
    count(*) filter (where effective_status in ('trial', 'active', 'expiring_soon'))::integer,
    count(*) filter (where effective_status in ('active', 'expiring_soon'))::integer,
    count(*) filter (where effective_status = 'expiring_soon')::integer
  into
    v_total_shops,
    v_suspended_shops,
    v_trial_shops,
    v_expired_shops,
    v_active_shops,
    v_active_licenses,
    v_expiring_soon_licenses
  from shop_eval;

  select
    count(*) filter (where status in ('pending', 'info_requested'))::integer,
    count(*) filter (where created_at >= p_from and created_at <= p_to)::integer
  into v_pending_registrations, v_new_registrations
  from public.shop_registrations;

  select
    count(*) filter (where payment_status in ('pending', 'under_review', 'info_requested'))::integer,
    count(*) filter (where payment_status = 'verified')::integer,
    count(*) filter (where payment_status = 'rejected')::integer,
    coalesce(sum(expected_amount) filter (where payment_status = 'verified'), 0),
    coalesce(sum(expected_amount) filter (where payment_status = 'verified' and coalesce(verified_at, created_at) >= p_from and coalesce(verified_at, created_at) <= p_to), 0),
    coalesce(sum(expected_amount) filter (where payment_status = 'verified' and coalesce(verified_at, created_at) >= p_month_from and coalesce(verified_at, created_at) <= p_month_to), 0)
  into
    v_pending_payments,
    v_approved_payments,
    v_rejected_payments,
    v_total_revenue,
    v_period_revenue,
    v_monthly_revenue
  from public.payment_orders;

  select count(*) filter (where status <> 'resolved')::integer
  into v_open_tickets
  from public.support_tickets;

  return jsonb_build_object(
    'totalShops', v_total_shops,
    'activeShops', v_active_shops,
    'trialShops', v_trial_shops,
    'expiredShops', v_expired_shops,
    'suspendedShops', v_suspended_shops,
    'pendingRegistrations', v_pending_registrations,
    'pendingPayments', v_pending_payments,
    'approvedPayments', v_approved_payments,
    'rejectedPayments', v_rejected_payments,
    'activeLicenses', v_active_licenses,
    'expiringSoonLicenses', v_expiring_soon_licenses,
    'totalRevenue', v_total_revenue,
    'periodRevenue', v_period_revenue,
    'monthlyRevenue', v_monthly_revenue,
    'newRegistrations', v_new_registrations,
    'openSupportTickets', v_open_tickets
  );
end;
$$;

revoke all on function public.get_super_admin_dashboard_metrics(timestamptz, timestamptz, timestamptz, timestamptz) from public, anon;
grant execute on function public.get_super_admin_dashboard_metrics(timestamptz, timestamptz, timestamptz, timestamptz) to authenticated;

-- Privacy-preserving duplicate check for salesmen (never returns other shops' PII)
create or replace function public.check_registration_duplicates_summary(
  p_phone text,
  p_gstin text default null,
  p_email text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_norm_phone text := public.normalize_trial_phone(p_phone);
  v_norm_gstin text := nullif(upper(trim(coalesce(p_gstin, ''))), '');
  v_norm_email text := public.normalize_trial_email(p_email);
  v_exact_matches integer := 0;
  v_possible_matches integer := 0;
begin
  if v_uid is null or (not public.is_super_admin() and not public.is_salesman()) then
    raise exception 'Forbidden: Super Admin or active Salesman role required.';
  end if;

  select
    count(*) filter (where v_norm_gstin is not null and upper(trim(coalesce(s.gstin, ''))) = v_norm_gstin)::integer,
    count(*) filter (
      where (v_norm_phone is not null and public.normalize_trial_phone(s.phone) = v_norm_phone)
         or (v_norm_email is not null and public.normalize_trial_email(s.email) = v_norm_email)
    )::integer
  into v_exact_matches, v_possible_matches
  from public.shops s;

  if v_exact_matches > 0 then
    return jsonb_build_object(
      'status', 'exact_match',
      'notes', 'Matching GSTIN detected in platform registry — queued for Super Admin verification.'
    );
  end if;

  if v_possible_matches > 0 then
    return jsonb_build_object(
      'status', 'possible_match',
      'notes', 'Matching phone/email detected in platform registry — queued for Super Admin manual review.'
    );
  end if;

  return jsonb_build_object(
    'status', 'clear',
    'notes', 'No duplicate phone, GSTIN, or email detected.'
  );
end;
$$;

revoke all on function public.check_registration_duplicates_summary(text, text, text) from public, anon;
grant execute on function public.check_registration_duplicates_summary(text, text, text) to authenticated;

-- ============================================================================
-- 6. ALLOW SUPER ADMIN INSERT ON LICENSE_RENEWALS FOR MANUAL EXTENSIONS
-- ============================================================================

drop policy if exists "license_renewals_admin_insert" on public.license_renewals;
create policy "license_renewals_admin_insert" on public.license_renewals
  for insert with check (public.is_super_admin());
