# KarobarX — Complete Security Audit (`SECURITY_AUDIT.md`)

**Initial Audit Date:** 2026-12-20  
**Phase 5 Verification Date:** 2026-12-21 (`KarobarX-Staging` `mjpzmfzceobihpisaaym`)  
**Scope:** Application secrets & storage, Authentication & RBAC, RLS & multi-tenancy, SQL `SECURITY DEFINER` & RPCs, Edge Functions, Rate Limiting, Input/Output Injection (XSS/CSV), Payment/Trial integrity.

> [!NOTE]
> All Critical (`SEC-C1..C2`) and High (`SEC-H1..H8`) security findings below have been remediated across Phases 3–5, verified by automated regression suites (`34/34` suites, `186/186` tests), and hardened on `KarobarX-Staging` via Migrations `0013` & `0014` and Edge Function deployments. Refer to [`BUG_FIX_REPORT.md`](./BUG_FIX_REPORT.md) and [`PRODUCTION_READINESS.md`](./PRODUCTION_READINESS.md) for current verification status and remaining manual Staging/device checks.

---

## 1. Environment, Secrets & Storage Posture

| Check | Status | Evidence & Notes |
|---|---|---|
| Tracked `.env` / Keystores / APKs | PASS | `git ls-files` confirms `0` `.env`, `.keystore`, `.apk`, or `.aab` files tracked; `.gitignore` excludes `.env`, `.env.*`, `*.keystore`, `*.apk`, `*.aab`, `*.db`, `*.sqlite*`, `supabase/.temp/`. |
| Hardcoded `service_role` or Prod Ref in `src/` | PASS | Regex scan across `src/`, `app.json`, `eas.json`, `plugins/` found zero `service_role`, JWT tokens, or `exqamnsfcssinjewovyp` references. |
| `.env.example` safety | PASS | Contains placeholder URL/key only (`https://your-project-ref.supabase.co`, `your-supabase-anon-key`). |
| Local token/session storage | INFO / LOW | Mobile uses `expo-secure-store` (chunked); Web falls back to `window.localStorage` (`src/utils/secureStorage.ts:4-47`), making strict XSS prevention critical. |
| Android `REQUEST_INSTALL_PACKAGES` & APK SHA-256 | MEDIUM | `app.json:41` requests `REQUEST_INSTALL_PACKAGES`; `appUpdateService.ts:298-311` skips SHA-256 check when `apk_sha256` is null (`adminCloudService.ts:2613`). Should mandate valid 64-hex SHA-256 on all APK releases. |

---

## 2. Detailed Security Findings

### CRITICAL

#### SEC-C1: Unauthenticated Staff-to-Owner Privilege Escalation
- **Location:** `src/app/staff/login.tsx:80-104`
- **Problem:** When operating as a restricted Cashier or Manager (`activeStaff !== null`), `StaffLoginScreen` renders a `"Switch Back to Owner"` button that directly calls `exitStaffMode()` without requesting an Owner PIN, password, or biometric confirmation.
- **Impact:** Any employee with device access can immediately escalate to full `OWNER_PERMISSIONS` (accessing reports, bill cancellation, invoice edits, business settings, and UPI settings).
- **Fix:** Gate `exitStaffMode()` behind an owner authentication check (owner passcode/PIN verification or Supabase password re-authentication).

#### SEC-C2: Subscription Expiration & Shop Suspension Never Enforced in Client App
- **Location:** `src/services/licensingService.ts:152-219`, `src/app/subscription.tsx:163`, `src/services/authService.ts`, `src/app/(tabs)/_layout.tsx`
- **Problem:**
  1. `evaluateShopEntitlement().canUsePaidModules` is only used for display badges inside `subscription.tsx`; no route or repository enforces it.
  2. `shop.account_status = 'suspended'` and `shop.login_status = 'locked'` are never checked during login, session restoration, or tab rendering.
  3. Unlinked/pending shops (`latestLicense === null && trial_expires_at === null`) default to `effectiveStatus: 'trial'`, `canUsePaidModules: true`, `remainingDays: 7`.
- **Impact:** Suspended or expired shops retain unlimited operational access.
- **Fix:** Enforce `account_status`/`login_status` blocks on boot/auth/tabs and gate paid modules on verified `canUsePaidModules`, keeping existing business data, backup export, and `/subscription` accessible.

### HIGH

#### SEC-H1: Cross-Account Local SQLite Leakage on Account Deletion
- **Location:** `src/services/authService.ts:535-567` (`deleteAccountAndLocalData`), `src/database/repositories/adminRepo.ts:1600` (`syncPendingShopRegistrations`)
- **Problem:** `deleteAccountAndLocalData` clears `businesses`/`sales`/etc. but leaves `shops`, `shop_registrations`, `licenses`, `payment_orders`, `payment_verifications`, `license_renewals`, `support_tickets`, `admin_activity_logs`, `security_rate_limits`, `security_events`, and `platform_counters` intact in SQLite.
- **Impact:** A subsequent user signing into the same device can trigger `syncPendingShopRegistrations()` against leftover pending rows from the deleted account.
- **Fix:** Purge all platform, license, ticket, and security SQLite tables inside `deleteAccountAndLocalData`.

#### SEC-H2: Salesman RLS Allows Self-Deletion, Arbitrary `owner_user_id`, and Registration Hijacking
- **Location:** `supabase/migrations/0009:512-514, 526-530`, `0010:239-261`, `0011:851-870`
- **Problem:**
  - `"salesmen_admin_or_self"` (`FOR ALL USING (is_super_admin() or user_id = auth.uid()) WITH CHECK (is_super_admin())`) lets a salesman `DELETE` their own row.
  - `"shops_self_insert"` (salesman branch) does not enforce `account_status = 'active'`, `login_status = 'active'`, or restrict `owner_user_id`.
  - `"registrations_submit_policy"` (salesman branch) does not check that `shop_id` belongs to a shop created by that salesman, enabling `SELECT` snooping via `registrations_isolation_policy`.
- **Fix:** Split `salesmen` policies by command (`SELECT` vs admin `INSERT`/`UPDATE`/`DELETE`) and bind salesman `shop_registrations` inserts to shops where `registered_by_id = auth.uid() and registered_by_role = 'salesman'`.

#### SEC-H3: HTML / XSS Injection in Thermal Print Fallback (`printThermalReceipt`)
- **Location:** `src/services/printerService.ts:212-265`
- **Problem:** `product_name`, `unit`, `business.*`, `invoice_number`, `customer_name`, and `footer` are interpolated unescaped into HTML passed to `Print.printAsync({ html })`.
- **Impact:** Script/HTML tags in product or customer names execute/break layout inside Web print or mobile WebView print preview.
- **Fix:** Escape all interpolated values with `escapeHtml` (matching `pdfService.ts`).

#### SEC-H4: Rate Limit Bypass via `X-Forwarded-For` Spoofing & Client-Only Auth Rate Limiting
- **Location:** `supabase/functions/auth-rate-guard/index.ts:51, 78`, `supabase/functions/check-app-update/index.ts:32`, `src/services/rateLimitService.ts:66-186`, `src/services/authService.ts:403-490`
- **Problem:** Edge functions trust leftmost `x-forwarded-for` (including on authenticated user buckets `${uid}:${callerIp}`), and `authService.ts` / `adminRepo.ts` rate limits only run in local SQLite (`security_rate_limits`), not on the server.
- **Impact:** Attackers can reset rate limits trivially by clearing local storage or rotating `X-Forwarded-For`.
- **Fix:** Key authenticated server rate limits strictly by `user.id` (without IP), use trusted proxy IP headers for anonymous endpoints, and invoke `auth-rate-guard` on auth/registration/payment actions.

#### SEC-H5: Non-Constant-Time Webhook HMAC & Replay Exposure in `verify-upi-payment`
- **Location:** `supabase/functions/verify-upi-payment/index.ts:38-40, 55-82`
- **Problem:** `verifyHmacSignature` compares hex digests with `===`, and the webhook handler has no timestamp freshness check, nonce deduplication, or rate limiting.
- **Fix:** Use `crypto.subtle.verify` (or constant-time byte XOR), enforce timestamp + nonce replay guard, and rate-limit webhook requests.

#### SEC-H6: Staff RBAC Bypass Across Tabs, Dashboard, Quick-Add & Direct Routes
- **Location:** `src/app/(tabs)/index.tsx`, `pos.tsx:724-735`, `khata.tsx`, `products/form.tsx`, `purchases/*`, `quotations/*`, `deliveries/*`, `settings/*`, `staff/activity.tsx`
- **Problem:** Permissions (`hasPermission`) are primarily checked in `more.tsx`, while Dashboard Quick Actions, `monthlyProfit` tile, POS `QuickAddProductModal`, voice commands, and direct routes are unguarded.
- **Fix:** Enforce `hasPermission` checks inside every restricted screen/action and hide `monthlyProfit` on Home when `hasPermission('reports')` is false.

#### SEC-H7: Concurrent Payment Approval Race & Second Trial License Insertion Hole
- **Location:** `supabase/migrations/0011:362-375`, `0012:40-42, 204-219`
- **Problem:** `approve_payment_order_and_activate_license` does not lock `shops` (`FOR UPDATE`), allowing parallel approvals to overwrite validity days; `idx_pg_licenses_one_trial_per_shop` only covers `status = 'trial'`, missing re-insertion after `'expired'`.
- **Fix:** Lock the `shops` row `FOR UPDATE` before computing license dates and extend the unique trial index to cover `status = 'trial' OR upper(trim(coalesce(payment_reference, ''))) = 'FREE_TRIAL'`.

#### SEC-H8: Email Confirmations Disabled With Open Signup in `supabase/config.jsonc`
- **Location:** `supabase/config.jsonc:236, 242, 245, 275`
- **Problem:** `enable_confirmations = false` with `enable_signup = true` and minimum password length 6 allows unverified emails to obtain immediate `authenticated` sessions.
- **Fix:** Enforce email confirmation in cloud auth settings and strengthen password rules.

### MEDIUM

- **SEC-M1 (`adminAuthService.ts:75-106, 397, 446`)**: `admin_login` server rate limit consumes quota on valid logins and is never reset on success, risking self-lockout after 5 valid logins in 10 minutes.
- **SEC-M2 (`rateLimitService.ts:104, 135`, `0011:108, 799`)**: Off-by-one `nextCount > maxAttempts` allows `maxAttempts + 1` failures before blocking.
- **SEC-M3 (`0012:480-486, 587-593`)**: `reject_or_request_info_*` allows reverting `'rejected'` orders/registrations back to `'info_requested'`.
- **SEC-M4 (`0009:576`, `0011:992`)**: `support_tickets_shop_insert` allows setting `status = 'resolved'`/`admin_reply`; `guard_payment_order_mutation` leaves `order_id`, `is_renewal`, `rejection_reason`, `info_request_note` mutable by shopkeepers.
- **SEC-M5 (`src/app/(tabs)/pos.tsx:1177-1401`)**: `upiConfirmed`/`cardConfirmed` is not cleared when cart totals or `paidAmountText` change inside the open checkout modal.
- **SEC-M6 (`src/services/authService.ts:174-193`)**: Offline cached user (`projectRef: null`) is not invalidated when Supabase `.env` becomes configured.
- **SEC-M7 (`src/services/appUpdateService.ts:298-311`)**: Native APK installer runs without SHA-256 verification when `apk_sha256` is null.
- **SEC-M8 (`src/features/validation/schemas.ts:74-81`, `src/services/upiService.ts:160`)**: `businessSetupSchema.upi_id` misses `isDisallowedCentralUpiId` check; `UPI_VERIFY_ENDPOINT` sends Bearer JWT without enforcing `https://` for non-localhost endpoints.
- **SEC-M9 (`src/database/repositories/*` + `src/services/syncEngine.ts`)**: Missing `business_id` WHERE clauses on local SQLite single-row getters/`INSERT OR REPLACE`; sync engine executes `syncPendingPaymentOrders()` globally across all shops regardless of active `businessId`.

### LOW

- **SEC-L1 (`src/services/pdfService.ts:830-836`)**: CSV export lacks spreadsheet formula-injection neutralization (`=`, `+`, `-`, `@`, `\t`, `\r`).
- **SEC-L2 (`src/services/pdfService.ts:448`)**: `buildQuotationHtml` interpolates `logoDataUri` without `sanitizeLogoSrc`.
- **SEC-L3 (`supabase/functions/verify-upi-payment`, `admin-verify-payment`)**: Missing upfront env check (`503`), unguarded JSON parsing, and raw `err.message` exposure (`500`); `admin-verify-payment` writes rate-limit bucket before `admin_profiles` check.
- **SEC-L4 (`supabase/migrations/0001`, `0009`, `0012`)**: 5 helper functions (`is_business_owner`, `is_super_admin`, `is_salesman`, `normalize_trial_phone`, `normalize_trial_email`) still grant `EXECUTE` to `PUBLIC`/`anon`.
- **SEC-L5 (`supabase/config.jsonc` / `0009:516, 566` / `check-app-update:57`)**: `pricing_plans` exposes inactive rows and `check-app-update` exposes `published_by` admin UUID.
