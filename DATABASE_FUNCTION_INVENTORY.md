# KarobarX — Database & SQL Function / RPC Inventory

**Date:** 2026-12-20  
**Scope:** `supabase/migrations/0001_initial_schema.sql` through `0012_registration_trial_and_admin_rpcs.sql`  
**Totals:** `44` tables (all in `public`), `27` unique SQL functions (`11` trigger functions, `10` explicit authenticated RPCs, `5` helper functions with default `PUBLIC` grant, `1` `service_role`-only RPC), `91` active triggers.

---

## 1. Complete SQL Function & RPC Inventory (`27` Functions)

| # | Schema & Signature | Returns | Security | `search_path` | EXECUTE Grants | Defined -> Latest | App Caller(s) | Notes / Risks |
|---|---|---|---|---|---|---|---|---|
| 1 | `public.handle_updated_at()` | `trigger` | `INVOKER` | `public` | `PUBLIC` (trigger) | `0001:11` -> `0011:956` | Trigger only (39 tables) | Safe |
| 2 | `public.is_business_owner(target_business_id uuid)` | `boolean` | `DEFINER` | `public` | `PUBLIC` (`anon`, `authenticated`, `service_role`) | `0001:85` | RLS on 26 tables + `0011` | Filters `deleted_at is null` -> breaks soft-deleted child access & `upsert_business_with_settings`; revoke `anon` if unused |
| 3 | `public.handle_new_user()` | `trigger` | `DEFINER` | `public` | `PUBLIC` (trigger) | `0001:531` | `on_auth_user_created` (`auth.users`) | Safe (`set search_path = public`) |
| 4 | `public.delete_my_account()` | `void` | `DEFINER` | `public, auth` | `authenticated` (`public`, `anon` revoked) | `0002:4` (grants `0011:1105`) | `authService.ts:deleteAccountAndLocalData` | **CRITICAL:** Fails with FK `23503` on 11 `auth.users(id)` FKs in `0009`/`0011` lacking `ON DELETE`; requires valid `authenticated` JWT for PostgREST discovery |
| 5 | `public.upsert_business_with_settings(p_business jsonb, p_settings jsonb)` | `void` | `INVOKER` | `public` | `authenticated` | `0002:27` -> `0011:1026` | Unused in `src/` | Omits v2/v3 columns (`upi_id`, `logo_url`, etc.); fails if `businesses.deleted_at` is set |
| 6 | `public.is_super_admin()` | `boolean` | `DEFINER` | `public` | `PUBLIC` | `0009:40` | RLS on `admin_*`, `shops`, `licenses`, etc. | Safe (`auth.uid()` check); excess `anon` RPC exposure |
| 7 | `public.is_salesman()` | `boolean` | `DEFINER` | `public` | `PUBLIC` | `0009:56` | RLS on `shops`, `shop_registrations` | Excess `anon` RPC exposure |
| 8 | `public.generate_karobarx_order_id()` | `text` | `DEFINER` | `public` | `authenticated` | `0009:175` (grants `0010:201`, `0011:1108`) | Unused directly (used by `0011` trigger default) | Uses `karobarx_payment_order_seq`; client inserts bypass it by supplying local `KX-YYYY-NNNNNN` |
| 9 | `public.prevent_audit_log_mutation()` | `trigger` | `INVOKER` | `public` | `PUBLIC` (trigger) | `0009:353` -> `0011:969` | Trigger on `admin_activity_logs` | Blocks `UPDATE`/`DELETE` on audit logs |
| 10 | `public.approve_payment_order_and_activate_license(p_payment_order_id uuid, p_admin_id uuid)` | `jsonb` | `DEFINER` | `public` | `authenticated` | `0009:370` -> `0010:65` -> `0011:253` | `adminCloudService.ts`, `admin-verify-payment` | Enforces `p_admin_id = auth.uid()`, `super_admin`, UTR, plan snapshot; **missing `shops FOR UPDATE` lock**; re-checks mutable `pricing_plans`/`platform_payment_settings` |
| 11 | `public.prevent_business_id_reassignment()` | `trigger` | `INVOKER` | `public` | `PUBLIC` (trigger) | `0010:8` -> `0011:979` | Triggers on 26 child tables | Prevents cross-tenant `business_id` change |
| 12 | `public.guard_payment_order_mutation()` | `trigger` | `INVOKER` | `public` | `PUBLIC` (trigger) | `0010:275` -> `0011:992` | Trigger on `payment_orders` | Leaves `order_id`, `is_renewal`, `rejection_reason`, `info_request_note` unlocked on non-admin `UPDATE` |
| 13 | `public.check_and_consume_rate_limit(p_action text, p_subject text, p_max_attempts integer DEFAULT 6, p_window_seconds integer DEFAULT 600, p_block_seconds integer DEFAULT 180)` | `jsonb` | `DEFINER` | `public` | `service_role` only (`0011:138`) | `0010:350` -> `0011:9` | Edge functions (`auth-rate-guard`, `check-app-update`, `admin-verify-payment`, `verify-upi-payment`) | Off-by-one `v_count > p_max_attempts` allows `max + 1` failures before block |
| 14 | `public.enforce_payment_order_plan_snapshot()` | `trigger` | `DEFINER` | `public` | `PUBLIC` (trigger) | `0011:192` | `BEFORE INSERT` on `payment_orders` | Derives `merchant_upi_id`, `expected_amount`, `plan_name`, `plan_duration_days` server-side |
| 15 | `public.enforce_same_business_parent()` | `trigger` | `DEFINER` | `public` | `PUBLIC` (trigger) | `0011:429` | Triggers on 18 child tables | Prevents cross-business parent UUIDs; blocks `UPDATE` on sales if soft-less `staff_id`/`quotation_id`/`delivery_order_id` was deleted |
| 16 | `public.prevent_business_owner_reassignment()` | `trigger` | `INVOKER` | `public` | `PUBLIC` (trigger) | `0011:683` | Trigger on `businesses` | Safe |
| 17 | `public.verify_staff_pin(p_business_id uuid, p_pin_hash text)` | `jsonb` | `DEFINER` | `public` | `authenticated` | `0011:714` | `staffRepo.ts:verifyStaffPin` | Atomic rate limit (advisory lock + persist without rollback); off-by-one `v_count > 5` allows 6th try |
| 18 | `public.guard_pending_customer_ledger()` | `trigger` | `INVOKER` | `public` | `PUBLIC` (trigger) | `0011:929` | Trigger on `customer_ledger` | Blocks `pending` verification rows from inflating `balance_after` on `INSERT` |
| 19 | `public.normalize_trial_phone(p_phone text)` | `text` | `INVOKER` | `public` | `PUBLIC` | `0012:11` | Trigger & RPC `0012` | Excess `anon` RPC exposure |
| 20 | `public.normalize_trial_email(p_email text)` | `text` | `INVOKER` | `public` | `PUBLIC` | `0012:30` | Trigger & RPC `0012` | Excess `anon` RPC exposure |
| 21 | `public.guard_shop_trial_window()` | `trigger` | `DEFINER` | `public` | Revoked (`public, anon, authenticated`) | `0012:48` | `BEFORE INSERT OR UPDATE` on `shops` | Enforces 7-day trial immutability + advisory locks + cross-shop dedup |
| 22 | `public.guard_trial_license_record()` | `trigger` | `DEFINER` | `public` | Revoked (`public, anon, authenticated`) | `0012:132` | `BEFORE INSERT OR UPDATE` on `licenses` | Misses second trial insert on **same** `shop_id` once prior trial transitions to `'expired'` |
| 23 | `public.approve_shop_registration_and_start_trial(p_registration_id uuid, p_grant_seven_day_trial boolean DEFAULT true)` | `jsonb` | `DEFINER` | `public` | `authenticated` | `0012:237` | `adminCloudService.ts:approveCloudRegistration` | Does not check for another existing `approved` registration for the same `shop_id` |
| 24 | `public.reject_or_request_info_payment_order(p_payment_order_id uuid, p_action text, p_note text)` | `jsonb` | `DEFINER` | `public` | `authenticated` | `0012:435` | `adminCloudService.ts:rejectOrRequestInfoCloudPaymentOrder` | **Bug:** Allows `'rejected'` -> `'info_requested'` transition |
| 25 | `public.reject_or_request_info_registration(p_registration_id uuid, p_action text, p_note text)` | `jsonb` | `DEFINER` | `public` | `authenticated` | `0012:542` | `adminCloudService.ts:rejectOrRequestInfoCloudRegistration` | **Bug:** Allows `'rejected'` -> `'info_requested'` transition |
| 26 | `public.get_super_admin_dashboard_metrics(p_from timestamptz, p_to timestamptz, p_month_from timestamptz, p_month_to timestamptz)` | `jsonb` | `DEFINER` | `public` | `authenticated` | `0012:645` | `adminCloudService.ts:fetchCloudDashboardMetrics` | Enforces `super_admin`; computes KPIs server-side |
| 27 | `public.check_registration_duplicates_summary(p_phone text, p_gstin text DEFAULT NULL, p_email text DEFAULT NULL)` | `jsonb` | `DEFINER` | `public` | `authenticated` | `0012:782` | `adminCloudService.ts:checkCloudRegistrationDuplicates` | Enforces `super_admin` or `salesman`; zero PII leak |

---

## 2. Schema & Migration Consistency Checks

1. **Foreign Keys Lacking `ON DELETE` on `auth.users(id)` (`0009` & `0011`):**
   - `shops.registered_by_id`, `shop_registrations.registered_by_id`, `shop_registrations.reviewed_by`, `pricing_plans.updated_by`, `licenses.activated_by`, `payment_orders.verified_by`, `payment_verifications.admin_id`, `license_renewals.approved_by`, `app_releases.published_by`, `support_tickets.replied_by`, `platform_payment_settings.updated_by`.
   - Breaks `delete_my_account()` (`23503`).
2. **Missing Explicit Table `GRANT`s in `0009`–`0012`:**
   - Tables created in `0009`, `0010`, `0011` rely on `auto_expose_new_tables = true`. Adding explicit least-privilege `GRANT`s prevents PostgREST `PGRST205` / `42501` schema-cache or permission failures.
3. **Unapplied Proposed Migration `0012` Dependency:**
   - `src/services/adminCloudService.ts:2585` (`manuallyExtendCloudLicense`) directly inserts into `license_renewals`, which requires `license_renewals_admin_insert` from `0012_registration_trial_and_admin_rpcs.sql:842`. Ensure `0012` (along with upcoming remediation `0013`) is reviewed and applied to Staging before testing manual renewals.
4. **Local SQLite vs. TypeScript vs. PostgreSQL Drift:**
   - `src/types/database.ts`: `ShopRecord` and `ShopRegistrationRecord` omit `sync_status` and `sync_error` columns present in SQLite migration v11 (`src/database/migrations.ts:918-921`). `AdminProfileRecord.user_id` is typed `string | null` vs Postgres `NOT NULL`.
   - `src/database/migrations.ts`: `support_tickets` lacks `sync_status`/`sync_error` and outbox syncing; SQLite `shops`/`shop_registrations`/`payment_orders` use sequential local `platform_counters` starting at `1`, colliding on Supabase `UNIQUE` constraints (`shop_code`, `registration_code`, `order_id`, `ticket_code`).
