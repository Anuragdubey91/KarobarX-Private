-- Migration 0014: Separate anon vs authenticated SELECT policies on pricing_plans and app_releases
-- Fixes PostgreSQL 42501 ("permission denied for function is_super_admin") when anon role
-- reads pricing_plans or app_releases after Migration 0013 revoked EXECUTE on helper functions from anon.

drop policy if exists "pricing_plans_public_read_admin_write" on public.pricing_plans;
drop policy if exists "pricing_plans_anon_read" on public.pricing_plans;
drop policy if exists "pricing_plans_auth_read" on public.pricing_plans;

create policy "pricing_plans_anon_read" on public.pricing_plans
  for select to anon
  using (is_active = true);

create policy "pricing_plans_auth_read" on public.pricing_plans
  for select to authenticated
  using (public.is_super_admin() or is_active = true);

drop policy if exists "app_releases_read_published" on public.app_releases;
drop policy if exists "app_releases_admin_write" on public.app_releases;
drop policy if exists "app_releases_anon_read" on public.app_releases;
drop policy if exists "app_releases_auth_read" on public.app_releases;
drop policy if exists "app_releases_admin_insert" on public.app_releases;
drop policy if exists "app_releases_admin_update" on public.app_releases;
drop policy if exists "app_releases_admin_delete" on public.app_releases;

create policy "app_releases_anon_read" on public.app_releases
  for select to anon
  using (status = 'published');

create policy "app_releases_auth_read" on public.app_releases
  for select to authenticated
  using (public.is_super_admin() or status = 'published');

create policy "app_releases_admin_insert" on public.app_releases
  for insert to authenticated
  with check (public.is_super_admin());

create policy "app_releases_admin_update" on public.app_releases
  for update to authenticated
  using (public.is_super_admin())
  with check (public.is_super_admin());

create policy "app_releases_admin_delete" on public.app_releases
  for delete to authenticated
  using (public.is_super_admin());
