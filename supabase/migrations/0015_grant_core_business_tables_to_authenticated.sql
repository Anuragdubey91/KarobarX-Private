-- Migration 0015: Restore explicit table DML grants for core & v2 business tables (0001 & 0003)
-- Root cause: Migrations 0001 and 0003 omitted explicit GRANT statements, and Staging pg_default_acl
-- grants only Dxtm (TRUNCATE/REFERENCES/TRIGGER) to authenticated/service_role on newly created tables.
-- Migration 0013 granted DML only on 0009-0012 admin/licensing tables, leaving public.businesses and all
-- 0001/0003 business-scoped tables returning SQLSTATE 42501 ("permission denied for table businesses").
-- Preserves all RLS policies, staff_members.pin_hash column restriction, and soft-delete protection on businesses.

-- 1. Account & profile tables (no direct client DELETE; delete_my_account() runs SECURITY DEFINER)
revoke all on public.profiles from public, anon;
grant select, insert, update on public.profiles to authenticated;
grant all on public.profiles to service_role;

revoke all on public.app_settings from public, anon;
grant select, insert, update, delete on public.app_settings to authenticated;
grant all on public.app_settings to service_role;

-- 2. Businesses (soft-delete only via UPDATE deleted_at; direct client DELETE remains disallowed)
revoke all on public.businesses from public, anon;
grant select, insert, update on public.businesses to authenticated;
grant all on public.businesses to service_role;

-- 3. Business-scoped core & v2 tables protected by is_business_owner(business_id) RLS policies
do $$
declare
  t text;
  owned_tables text[] := array[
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
    'held_bills',
    'sale_audit_logs',
    'quotations',
    'quotation_items',
    'delivery_orders',
    'delivery_order_items',
    'staff_activity_logs'
  ];
begin
  foreach t in array owned_tables loop
    execute format('revoke all on public.%I from public, anon;', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated;', t);
    execute format('grant all on public.%I to service_role;', t);
  end loop;
end $$;

-- 4. staff_members: keep column-level SELECT hiding pin_hash while allowing owner INSERT/UPDATE/DELETE
revoke all on public.staff_members from public, anon;
revoke select on public.staff_members from public, anon, authenticated;
grant select (
  id, business_id, name, phone, email, role, permissions_json, is_active, created_at, updated_at, deleted_at
) on public.staff_members to authenticated;
grant insert, update, delete on public.staff_members to authenticated;
grant all on public.staff_members to service_role;

-- 5. Backfill any auth.users missing a profile/app_settings row (idempotent safety net)
insert into public.profiles (id, full_name, email, phone)
select
  u.id,
  coalesce(u.raw_user_meta_data->>'full_name', ''),
  u.email,
  u.phone
from auth.users u
where not exists (select 1 from public.profiles p where p.id = u.id)
on conflict (id) do nothing;

insert into public.app_settings (user_id)
select p.id
from public.profiles p
where not exists (select 1 from public.app_settings a where a.user_id = p.id)
on conflict (user_id) do nothing;
