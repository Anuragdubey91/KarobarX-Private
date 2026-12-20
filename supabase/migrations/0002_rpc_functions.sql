-- KarobarX Transaction-Safe RPC Functions

-- Secure self-service account deletion (deletes owned businesses via cascade and removes auth user)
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

  delete from public.businesses where owner_id = v_uid;
  delete from public.profiles where id = v_uid;
  delete from auth.users where id = v_uid;
end;
$$;

revoke all on function public.delete_my_account() from public;
grant execute on function public.delete_my_account() to authenticated;

-- Idempotent sync upsert helper for sales (checks LWW updated_at)
create or replace function public.upsert_business_with_settings(
  p_business jsonb,
  p_settings jsonb
)
returns void
language plpgsql
security invoker
as $$
declare
  v_business_id uuid := (p_business->>'id')::uuid;
begin
  if (p_business->>'owner_id')::uuid <> auth.uid() then
    raise exception 'Unauthorized business owner';
  end if;

  insert into public.businesses (
    id, owner_id, name, owner_name, category, phone, email, address, gstin, currency, financial_year, created_at, updated_at, deleted_at
  ) values (
    v_business_id,
    auth.uid(),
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
