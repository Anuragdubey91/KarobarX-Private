# KarobarX — Complete End-to-End Audit Report (Updated After Phase 3–5 Remediation)

**Initial Audit Date:** 2026-12-20 (Read-Only)  
**Phase 5 Verification Date:** 2026-12-21  
**Repository:** `https://github.com/Anuragdubey91/KarobarX-Private`  
**Local Directory:** `D:\karobarx mobile`  
**Active Branch / Base Commit:** `audit/remediation-fixes` (branched from `03d336c`)  
**Linked Staging Ref (`supabase/.temp/project-ref`):** `mjpzmfzceobihpisaaym`  
**Production Ref (`exqamnsfcssinjewovyp`):** **UNTOUCHED / NOT MODIFIED**  

> [!NOTE]
> Phases 3, 4, and 5 remediated all **8 Critical** and **16 High** findings identified in this baseline audit. See [`BUG_FIX_REPORT.md`](./BUG_FIX_REPORT.md), [`TEST_RESULTS.md`](./TEST_RESULTS.md), and [`PRODUCTION_READINESS.md`](./PRODUCTION_READINESS.md) for current resolution status, Staging migration (`0013` & `0014`) & Edge Function live verification results, and remaining manual device/bank tests.

---

## 1. Exact Inspection Inventory & Metrics

- **Total Project Code/Config/SQL/Test Files Inspected:** `205+` (`197` across `src/`, `supabase/` excl. `.temp/`, `tests/`, `plugins/`, plus root configs `package.json`, `app.json`, `eas.json`, `tsconfig.json`, `eslint.config.js`, `metro.config.js`, `.gitignore`, `.env.example`)
  - `src/`: `146` files (`src/app/`: `61`, `src/components/`: `25`, `src/database/`: `19`, `src/services/`: `17`, plus `src/features/`, `src/stores/`, `src/hooks/`, `src/utils/`, `src/constants/`, `src/localization/`, `src/types/`)
  - `supabase/`: `12` SQL migrations (`0001`–`0012`), `4` Edge Functions (`admin-verify-payment`, `auth-rate-guard`, `check-app-update`, `verify-upi-payment`), `config.jsonc`, `README.md`
  - `tests/`: `31` test & helper files
  - `plugins/`: `1` custom Expo config plugin (`whatsapp-queries.plugin.js`)
- **Total Supabase Tables (`public`):** `44` (RLS enabled on `44/44`)
- **Total Unique SQL Functions:** `27` (`11` trigger functions, `10` authenticated RPCs, `5` un-revoked helper functions, `1` `service_role`-only RPC)
- **Total Active RLS Policies:** `63` across `44` tables
- **Total Active Database Triggers:** `91` (`90` on `public.*` + `1` on `auth.users`)
- **Git Working Tree at Audit Start:**
  - Uncommitted modifications from prior Super Admin routing/verification work on `main`: `src/app/(auth)/login.tsx`, `src/app/(auth)/signup.tsx`, `src/app/(tabs)/_layout.tsx`, `src/app/business-setup.tsx`, `src/app/index.tsx`, `src/app/onboarding.tsx`, `src/services/adminAuthService.ts`, `src/services/authService.ts`, `src/services/supabase.ts`, `src/stores/adminStore.ts`
  - Untracked files: `src/components/ui/AccountVerificationView.tsx`, `src/features/auth/`, `src/hooks/useAccountVerificationRecovery.ts`, `tests/supabaseClientAndSchema.test.ts`, `tests/superAdminRouting.test.tsx`
  - Tracked secret check: `0` `.env`, `service_role`, `.keystore`, `.apk`, or `.aab` files tracked in Git; `0` hardcoded `exqamnsfcssinjewovyp` or `service_role` tokens in `src/`, `app.json`, `eas.json`, or `plugins/`.

---

## 2. Diagnosis of Known Super Admin & Schema Cache Issues

1. **Error 1 (`Could not find the function public.delete_my_account without parameters in the schema cache`) & Error 2 (`Could not find the table 'public.admin_profiles' in the schema cache`):**
   - `0002_rpc_functions.sql` grants `EXECUTE` on `delete_my_account()` strictly to `authenticated` (revoking `anon`); if invoked without a valid `authenticated` JWT (or if migrations `0002` / `0009`–`0012` were not pushed to the target project or PostgREST schema cache wasn't reloaded), PostgREST returns `PGRST202` / `PGRST205`.
   - Additionally, `0009_super_admin_licensing_updates.sql` contains **no explicit `GRANT SELECT/INSERT/UPDATE/DELETE ... TO authenticated`** statements on its `12` tables (`admin_profiles`, `salesmen`, `shops`, etc.), relying on `auto_expose_new_tables = true`. If created under a restricted role or altered default privileges, PostgREST hides the tables from `authenticated` (`PGRST205` / `42501`).
   - **Critical execution defect found in `delete_my_account()`:** `11` FK columns in `0009`/`0011` referencing `auth.users(id)` (including `shops.registered_by_id` and `shop_registrations.registered_by_id`) have **no `ON DELETE` clause** (`NO ACTION`), causing `delete from auth.users where id = v_uid` inside `delete_my_account()` to fail with SQLSTATE `23503` for any registered shop owner.
2. **Error 3 (`/business-setup` instead of `/admin`) & Error 4 (stuck on `"Verifying account access..."`):**
   - Root cause & uncommitted fix verified on working tree: `authService.ts` previously had an infinite cross-tab `BroadcastChannel` ping-pong (`restoreAuthSession` broadcasting unconditionally -> `bc.onmessage` calling `restoreAuthSession`), unbounded Supabase `getUser`/`admin_profiles` queries, and no UI recovery/error state. The uncommitted working-tree changes add `withVerificationTimeout` (`10s`), `verificationError`, `BroadcastChannel` loop fix (`fromBroadcast: true`), `useAccountVerificationRecovery`, and `AccountVerificationView`. These remain uncommitted on `main` and need review + safe branching before commit.

---

## 3. All Findings Summary by Severity

### CRITICAL (`8` Findings)

| ID | Category | Affected File / Table / Function | Summary |
|---|---|---|---|
| **AUD-C1** | Entitlement Enforcement | `src/services/licensingService.ts:152-219`, `src/app/subscription.tsx:163`, `(tabs)/_layout.tsx` | `evaluateShopEntitlement()` / `canUsePaidModules` is never enforced across app screens/tabs; unlinked/unapproved shops also default to an active 7-day trial. |
| **AUD-C2** | Account Suspension | `src/services/authService.ts`, `src/app/index.tsx`, `src/app/(tabs)/_layout.tsx` | `shop.account_status = 'suspended'` and `shop.login_status = 'locked'` are synced locally but never checked at login or route guards; suspended shops keep full access. |
| **AUD-C3** | Auth / Escalation | `src/app/staff/login.tsx:80-104` | Any Cashier/Manager can tap `Switch Back to Owner` (`exitStaffMode()`) with zero PIN, password, or owner authentication, gaining full `OWNER_PERMISSIONS`. |
| **AUD-C4** | Account Deletion SQL | `supabase/migrations/0002_rpc_functions.sql:16-18`, `0009:82..329`, `0011:168` | `delete_my_account()` fails with FK `23503` on 11 `auth.users(id)` FKs lacking `ON DELETE SET NULL`/`CASCADE` (`shops.registered_by_id`, `shop_registrations.registered_by_id`, etc.) and leaves orphaned shop PII. |
| **AUD-C5** | Invoice Edit & Sync | `src/database/repositories/salesRepo.ts:860-1166`, `src/services/syncEngine.ts` | `editSale` deletes local `sale_items` without cloud delete sync, omits outbox enqueue for restored/removed products, movements & ledger entries, and does not update `paid_amount` on price reductions (`paid_amount > total_amount`). |
| **AUD-C6** | Khata / UPI Balance | `src/database/repositories/salesRepo.ts:303-310, 1252-1311, 1605-1882` | `reconcilePendingUpiPayment` & `reverseSale` corrupt `customers.current_balance` and `customer_ledger` (double-charging Udhaar on `cancel_pending`, reducing unrelated Udhaar without ledger entry on `manual_confirm`, allowing orphan walk-in credit sales). |
| **AUD-C7** | Purchase Sync Loss | `src/database/repositories/purchaseRepo.ts:473-527, 612-668` | `returnPurchase` and `recordPurchasePayment` insert `inventory_movements`, `purchase_payments`, and `supplier_ledger` without calling `enqueueOutbox`, losing records on cloud backup/restore. |
| **AUD-C8** | Sync Engine Data Loss | `src/services/syncEngine.ts:109-445` | Pull caps at `.limit(500)` rows without pagination, silently skips failed table pulls, advances `lastSyncedAt` using client clock (`nowIso()`), ignores `delete` outbox ops, and fails on multi-device `UNIQUE` number collisions (`23505`). |

### HIGH (`16` Findings)

| ID | Category | Affected File / Table / Function | Summary |
|---|---|---|---|
| **AUD-H1** | Cloud Code Collisions | `src/database/repositories/adminRepo.ts:382-399, 1409-1420, 1599-1830, 1966-2260, 3375-3450` | Local `platform_counters` starting at `1` collide on `shop_code`, `registration_code`, `order_id`, and `ticket_code` in Supabase; `support_tickets` has no outbox/retry queue. |
| **AUD-H2** | SQLite Purge Leak | `src/services/authService.ts:535-567` (`deleteAccountAndLocalData`) | Account deletion purge omits 11 local tables (`shops`, `shop_registrations`, `licenses`, `payment_orders`, `support_tickets`, etc.), risking cross-account upload/leak on the same device. |
| **AUD-H3** | SQLite Txn Re-entrancy | `src/database/sqlite.ts:124-156, 263-294` | Global `activeTxnDb` singleton causes concurrent `withDbTransaction` callers to attach to an unrelated open transaction, risking silent rollback or closed-handle errors. |
| **AUD-H4** | Backup Restore Sync | `src/database/repositories/backupRepo.ts:4-146` | `restoreBusinessBackup` does not clear stale post-backup rows, ignores `notifications`, and restores rows without resetting `sync_status = 'pending'` or enqueuing to `sync_outbox`. |
| **AUD-H5** | Salesman RLS Bypass | `supabase/migrations/0011:851-870`, `0010:239-261`, `0009:512-514, 526-530` | `salesmen` policy allows self-`DELETE`; `shops_self_insert` (salesman) omits `owner_user_id`/`account_status`/`login_status` checks; `registrations_submit_policy` lets salesmen attach registrations to any `shop_id`. |
| **AUD-H6** | Rate-Limit Spoofing | `supabase/functions/auth-rate-guard/index.ts`, `check-app-update/index.ts`, `src/services/rateLimitService.ts` | Edge functions trust client-spoofable `x-forwarded-for` leftmost IP (even appending IP to user buckets); `authService.ts` (`auth_login`, `password_reset`) and `adminRepo.ts` (`payment_order`, `utr_submission`) only rate-limit in local SQLite. |
| **AUD-H7** | Payment Webhook Auth | `supabase/functions/verify-upi-payment/index.ts:38-40, 55-82` | Non-constant-time `===` HMAC comparison; webhook branch lacks rate limiting and timestamp/nonce replay protection. |
| **AUD-H8** | License Concurrency | `supabase/migrations/0011_security_remediation.sql:362-375` | `approve_payment_order_and_activate_license` does not lock `shops`/`licenses` (`FOR UPDATE`), allowing concurrent approvals for one shop to lose stacked days. |
| **AUD-H9** | Duplicate Trial Hole | `supabase/migrations/0012_registration_trial_and_admin_rpcs.sql:40-42, 204-219` | `idx_pg_licenses_one_trial_per_shop` only enforces `WHERE status = 'trial'`; once expired, a second trial license row is not blocked by index/trigger on the same `shop_id`. |
| **AUD-H10** | Auth Config | `supabase/config.jsonc:236, 242, 245, 275` | `enable_confirmations = false` with open signup (`enable_signup = true`) and weak 6-char password policy allows unverified accounts to obtain JWTs. |
| **AUD-H11** | Staff RBAC Bypass | `src/app/(tabs)/index.tsx`, `pos.tsx`, `khata.tsx`, `purchases/*`, `quotations/*`, `deliveries/*`, `settings/*` | `hasPermission()` is mainly enforced in `more.tsx`; Dashboard Quick Actions, `monthlyProfit` tile, POS `QuickAddProductModal`, voice commands, and direct routes bypass staff restrictions. |
| **AUD-H12** | Route Auth Guards | Shopkeeper stack routes (`customers/*`, `products/*`, `sales/*`, `purchases/*`, `reports/*`, `settings/*`, etc.) | Non-tab shopkeeper screens lack guards for `!user` / `!business` / `isVerifiedSuperAdminSession` on direct Web refresh/deep-links. |
| **AUD-H13** | POS Verify Stale | `src/app/(tabs)/pos.tsx:1177-1401` | Editing quantities, prices, discounts, or `paidAmountText` does not reset `upiConfirmed`/`cardConfirmed`, allowing checkout verification for a smaller amount to apply to a larger bill. |
| **AUD-H14** | Negative Stock Bypass | `src/database/repositories/salesRepo.ts:317-339`, `src/app/products/scanner.tsx:42-51` | Duplicate `productId` cart lines bypass aggregate stock validation; barcode scanner `pos` mode skips stock check and leaks uncleaned `setTimeout`. |
| **AUD-H15** | Receipt HTML XSS | `src/services/printerService.ts:212-265` (`printThermalReceipt`) | Unescaped HTML interpolation of `product_name`, `customer_name`, and `business.*` inside thermal fallback receipt HTML. |
| **AUD-H16** | Update / Subscription UX | `AppUpdatePromptModal.tsx:39-181`, `admin/updates.tsx:74-88`, `subscription.tsx:127-153` | Mandatory update modal covers `Backup` & `Support` destinations permanently; `admin/updates.tsx` swallows cloud errors silently; `subscription.tsx` initial mount skips `pullShopkeeperCloudEntitlement`. |

### MEDIUM (`16` Findings — Condensed)
- **AUD-M1**: `reject_or_request_info_payment_order` & `reject_or_request_info_registration` (`0012`) allow transitioning `'rejected'` -> `'info_requested'`.
- **AUD-M2**: `is_business_owner()` (`0001:85`) filters `deleted_at is null`, locking owners out of child tables / `upsert_business_with_settings` upon soft-delete.
- **AUD-M3**: `approve_payment_order_and_activate_license` (`0011:310-339`) re-checks current `platform_payment_settings.merchant_upi_id` & `pricing_plans.price_inr`, breaking in-flight pending orders if settings/prices change.
- **AUD-M4**: `support_tickets_shop_insert` (`0009:576`) allows forging `status = 'resolved'` and `admin_reply`; `guard_payment_order_mutation` (`0011:992`) leaves `order_id`, `is_renewal`, `rejection_reason`, `info_request_note` unlocked on shopkeeper `UPDATE`.
- **AUD-M5**: `staff_members` column-level SELECT revocation (`0011:707`) breaks `.select('*')` on insert/update; hard-deleting staff/quotations/delivery_orders breaks `enforce_same_business_parent` on future sale `UPDATE`s.
- **AUD-M6**: `admin_login` server rate limit (`adminAuthService.ts:75-106`) increments on **every** attempt including valid logins and is never reset server-side; off-by-one `nextCount > maxAttempts` in `rateLimitService.ts` & `0011` grants `maxAttempts + 1` tries.
- **AUD-M7**: `syncEngine.ts:141, 395` compares ISO strings lexicographically (`Z` vs `+00:00` Postgres formatting); `adminCloudService.ts:2906` (`maybeSingle`) and `adminRepo.ts:382` missing `withDbTransaction` around direct `db.runAsync`.
- **AUD-M8**: `licensingService.ts:98-121` (`computeRenewalDates`) stacks paid renewals onto `'trial'`, diverging from `approve_payment_order_and_activate_license` (`status in ('active', 'expiring_soon')`).
- **AUD-M9**: `authService.ts:174-193` fails to clear offline cached user (`projectRef: null`) when Supabase `.env` is configured.
- **AUD-M10**: `appUpdateService.ts:298-311` skips SHA-256 verification when `apk_sha256` is null; `requiresNativeApk` set even if `apk_url` is null.
- **AUD-M11**: `adminCloudService.ts:869-896, 1203-1208` uses unbounded `.in('shop_id', ...)` / `.limit(1000)` on shop/renewal queries, and `createCloudSalesman` inserts `user_id: null` with no login-linking flow; `publishCloudAppRelease` non-atomic deactivate+insert; cache desync on `setCloudShopAccountStatus` / `updateCloudReleaseStatus`.
- **AUD-M12**: Missing `business_id` filters on single-record SQLite `SELECT`/`INSERT OR REPLACE` queries across `salesRepo`, `purchaseRepo`, `productRepo`, `customerRepo`, `supplierRepo`, `expenseRepo`, `quotationRepo`, `deliveryRepo`, `staffRepo`, `heldBillsRepo`, `businessRepo` (`owner_id`), `notificationsRepo`.
- **AUD-M13**: `deliveryRepo.ts:295-330` includes `delivery_charge` inside `calculatePosTotals` bill-discount tax proration, inflating converted invoice tax; `khataRepo.ts` lacks `cancelPendingCustomerJama`, and both `khataRepo`/`salesRepo` report pending UPI collections on creation date instead of `verified_at`.
- **AUD-M14**: `reportsRepo.ts` omits bill-level discount allocation in `bestSellingProducts`, overlaps `customer_ledger` vs `sale_payments`, uses raw float multiplication in SQLite/JS sums; `money.ts:11` (`toMinorUnits`) rounds negative half-cents asymmetrically; `insightsEngine.ts:442` groups `sales_best_day` in UTC instead of local date.
- **AUD-M15**: Admin UI (`AdminShell.tsx` `"Shop App"` loop, Salesman mode error hiding in `admin/index.tsx`, missing loading/debounce in admin lists, duplicate pagination bar in `admin/licenses.tsx`, 4-query overfetch in `admin/support.tsx`, modal overflow in `admin/payments.tsx`).
- **AUD-M16**: `backup-export.tsx` fails on Expo Web (`FileSystem.Directory`); `pos.tsx` retains prior business's checkout UI state after `switchActiveBusiness`; `onboarding.tsx` does not redirect signed-in shopkeepers; `staffRepo.saveStaffMember` omits `enqueueOutbox` for `staff_activity_logs`.

### LOW (`10` Findings) & INFORMATIONAL (`5` Items)
See [SECURITY_AUDIT.md](./SECURITY_AUDIT.md), [DATABASE_FUNCTION_INVENTORY.md](./DATABASE_FUNCTION_INVENTORY.md), and [RLS_POLICY_AUDIT.md](./RLS_POLICY_AUDIT.md) for the complete LOW & INFO catalog (CSV formula injection, unescaped `logoDataUri` in `buildQuotationHtml`, Web PDF ASCII stripping for Hindi text, `posStore.loadForInvoiceEdit` dropping `product_id: null` lines, `calculateSplitPayments` credit clamping, `formatWhatsAppPhone` leading `0`, `parseVoiceProductEntry` digit stripping, `verify-upi-payment`/`admin-verify-payment` error leaks & pre-auth rate-limit write, un-revoked helper `PUBLIC` grants, missing `0009–0012` table `GRANT`s, legacy `ai-assistant.tsx` & unused wrappers).

---

## 4. Recommended Fix Order (Next Phase — Dedicated Git Branch)

1. **Create a clean dedicated branch** from current working tree (preserving all existing user work and uncommitted Super Admin routing/verification fixes).
2. **Wave 1 — Critical Auth, Staff Escalation & Entitlement/Suspension Enforcement:**
   - Protect `Switch Back to Owner` in `staff/login.tsx`, close `hasPermission` bypasses across dashboard & stack screens, add route guards for shopkeeper stack screens, enforce `account_status === 'suspended'` / `login_status === 'locked'`, fix `evaluateShopEntitlement` unlinked default & enforce `canUsePaidModules`.
3. **Wave 2 — Critical Database & Security Remediation (`0013` Migration + Edge Functions):**
   - Prepare reviewed migration `0013` (DO NOT push automatically): fix 11 `auth.users(id)` FKs & `delete_my_account()`, add explicit table `GRANT`s on `0009–0012` tables, close Salesman RLS gaps, fix `support_tickets` INSERT policy & `guard_payment_order_mutation`, add `shops FOR UPDATE` lock to payment approval, enforce permanent one-trial-per-shop, prevent `rejected -> info_requested`, and fix Edge Function `X-Forwarded-For` / constant-time HMAC / webhook rate limits.
4. **Wave 3 — Offline Sync, POS Accounting & Ledger Integrity:**
   - Fix `editSale` (deleted items, missing outbox, `paid_amount` clamp), `reconcilePendingUpiPayment` & `reverseSale` balance/ledger sync, `purchaseRepo` outbox enqueue, `syncEngine.ts` pagination + clock-skew + LWW epoch comparison + `delete` handling, `platform_counters` cloud code reconciliation & `support_tickets` sync, `deleteAccountAndLocalData()` complete purge, `activeTxnDb` & `backupRepo` fixes, `pos.tsx` UPI/Card invalidation & scanner stock validation.
5. **Wave 4 — Reports, Money Precision, Admin UX, Print Security & Tests:**
   - Fix `printerService.ts` HTML escaping, `toMinorUnits` negative rounding, `deliveryRepo` GST proration, `reportsRepo` bill discount & collection accuracy, Admin UI pagination/error states, `backup-export.tsx` Web support, and add regression tests for all new/fixed invariants.
