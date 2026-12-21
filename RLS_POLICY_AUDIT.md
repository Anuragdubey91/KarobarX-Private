# KarobarX — Complete RLS Policy & Multi-Tenant Isolation Audit

**Date:** 2026-12-20  
**Scope:** All `44` tables across `supabase/migrations/0001`–`0012`  
**Result:** RLS is enabled on **44 / 44** tables (`63` active policies; `91` active triggers). Cross-tenant isolation on all `26` shopkeeper business-scoped tables is strong (backed by `is_business_owner()`, `trg_immutable_business_id`, and `trg_enforce_same_business_parent`), with specific gaps identified in platform/salesman/support tables and soft-delete interaction.

---

## 1. Summary by Table Group

### Group A: User Core (`3` Tables)
| Table | RLS | Policies | Gap / Note |
|---|---|---|---|
| `public.profiles` | ON | `SELECT`, `INSERT`, `UPDATE` (`auth.uid() = id`) | Safe; deletion via `delete_my_account()` only. |
| `public.app_settings` | ON | `ALL` (`auth.uid() = user_id`) | Safe. |
| `public.businesses` | ON | `SELECT`, `INSERT`, `UPDATE` (`auth.uid() = owner_id`); hard `DELETE` policy dropped in `0011:680`; `trg_immutable_business_owner` (`0011:690`) | **Gap (MEDIUM):** `businesses` SELECT allows viewing soft-deleted rows (`deleted_at is not null`), while `is_business_owner()` rejects them (`0001:85`). |

### Group B: Shopkeeper Business-Scoped Data (`26` Tables)
Tables: `business_settings`, `product_categories`, `products`, `inventory_movements`, `customers`, `suppliers`, `sales`, `sale_items`, `sale_payments`, `purchases`, `purchase_items`, `purchase_payments`, `expense_categories`, `expenses`, `customer_ledger`, `supplier_ledger`, `notifications`, `sync_metadata`, `held_bills`, `sale_audit_logs`, `quotations`, `quotation_items`, `delivery_orders`, `delivery_order_items`, `staff_members`, `staff_activity_logs`.

- **Policy:** `"Owner access <table>"` `FOR ALL USING (public.is_business_owner(business_id)) WITH CHECK (public.is_business_owner(business_id))`
- **Multi-Tenant Parent/Update Protections:**
  - `trg_immutable_business_id` (`0010`) on all `26` tables prevents reassigning `business_id`.
  - `trg_enforce_same_business_parent` (`0011`) on `18` child/cross-referencing tables prevents a user from supplying their own `business_id` while referencing another business's `customer_id`, `supplier_id`, `category_id`, `product_id`, `sale_id`, `purchase_id`, `quotation_id`, `delivery_order_id`, or `staff_id`.
  - `staff_members` has column-level `SELECT` restricting `pin_hash` (`0011:707-710`), with PIN checks routed through `verify_staff_pin()`.
- **Cross-Shop Isolation Verdict (Shop A vs Shop B):** Shop A **cannot** read, insert, update, delete, or reference Shop B's customers, inventory, sales, invoices, ledger entries, staff, or subscriptions on PostgreSQL.
- **Minor Gaps:**
  - Column-level `SELECT` on `staff_members` rejects `.select('*')` after `INSERT`/`UPDATE`.
  - `staff_id`, `quotation_id`, `delivery_order_id` lack `ON DELETE SET NULL` FKs, so deleting a referenced row blocks later `UPDATE`s on `sales` via `enforce_same_business_parent`.
  - **Local SQLite (`src/database/repositories/*`)**: Unlike PostgreSQL, several local SQLite getters and `INSERT OR REPLACE` calls omit `AND business_id = ?`, creating local multi-business isolation risk.

### Group C: Platform, Licensing, Admin & Security Tables (`15` Tables)
| Table | RLS | Active Policies | Identified Gaps |
|---|---|---|---|
| `public.admin_profiles` | ON | `SELECT`: `user_id = auth.uid() or is_super_admin()` | Missing explicit `GRANT SELECT TO authenticated` in `0009`. |
| `public.salesmen` | ON | `ALL`: `USING (is_super_admin() or user_id = auth.uid()) WITH CHECK (is_super_admin())` | **HIGH:** Salesman can `DELETE` their own `salesmen` row because PostgreSQL `DELETE` checks `USING` only. |
| `public.pricing_plans` | ON | `SELECT`: `true`; `UPDATE`: `is_super_admin()` | **LOW:** Exposes inactive plans (`is_active = false`) to `anon`/`authenticated`. |
| `public.shops` | ON | `SELECT` (`shops_isolation_policy` `0011:874`), `INSERT` (`shops_self_insert` `0011:851`), `UPDATE` & `DELETE` (`0010`: `is_super_admin()`) | **HIGH:** Salesman branch in `shops_self_insert` does not enforce `account_status = 'active'`, `login_status = 'active'`, or constrain `owner_user_id`. |
| `public.shop_registrations` | ON | `SELECT` (`registrations_isolation_policy`), `INSERT` (`registrations_submit_policy` `0010:239`), `UPDATE` (`is_super_admin()`) | **HIGH:** Salesman branch in `registrations_submit_policy` does not verify `shop_id` belongs to a shop created by that salesman, enabling `SELECT` visibility on arbitrary shops. |
| `public.licenses` | ON | `SELECT` (`is_super_admin()` or shop owner), `ALL` (`is_super_admin()`) | Safe (trial abuse prevented by `0012` triggers/indexes with remaining expired-trial index gap). |
| `public.payment_orders` | ON | `SELECT` (admin/owner), `INSERT` (`payment_orders_shop_insert` `0010:264`), `UPDATE` (`payment_orders_shop_proof_update` `0010:308` & `payment_orders_admin_update`) | **MEDIUM:** `guard_payment_order_mutation` (`0011:992`) does not lock `order_id`, `is_renewal`, `rejection_reason`, `info_request_note` on non-admin `UPDATE`. |
| `public.payment_verifications` | ON | `ALL`: `is_super_admin()` | Safe. |
| `public.license_renewals` | ON | `SELECT` (admin/owner), `INSERT` (`is_super_admin()` `0012:842`) | Depends on `0012` being applied. |
| `public.app_releases` | ON | `SELECT` (`is_super_admin() or status = 'published'`), `ALL` (`is_super_admin()`) | **LOW:** Direct table read bypasses `check-app-update` rate limit and exposes `published_by` UUID. |
| `public.support_tickets` | ON | `SELECT` (admin/owner), `INSERT` (shop owner `0009:576`), `UPDATE` (`is_super_admin()`) | **MEDIUM:** `INSERT` `WITH CHECK` allows shop owner to set `status = 'resolved'`, `admin_reply`, `replied_by`, `replied_at`. |
| `public.admin_activity_logs` | ON | `SELECT` & `INSERT`: `is_super_admin()` + immutable trigger | Safe. |
| `public.api_rate_limits` | ON | `SELECT`: `is_super_admin()` (writes via `service_role` RPC only) | Safe. |
| `public.security_audit_events` | ON | `SELECT`: `is_super_admin()` | Safe. |
| `public.platform_payment_settings` | ON | `SELECT`: `auth.uid() is not null`; `ALL`: `is_super_admin()` | Safe. |
