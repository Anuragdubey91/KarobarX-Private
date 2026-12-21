# KarobarX — Final Phase 5 Audit & Production Readiness Assessment (`PRODUCTION_READINESS.md`)

**Date:** 2026-12-21  
**Project:** KarobarX Private Version (`D:\karobarx mobile`)  
**Git Branch:** `audit/remediation-fixes`  
**Staging Project:** `KarobarX-Staging` (`mjpzmfzceobihpisaaym`)  
**Production Project:** `KarobarX-Private` (`exqamnsfcssinjewovyp` — **UNTOUCHED / NOT MODIFIED**)

---

## 1. Executive Release Verdict

**Pilot Readiness (5–10 Shops Controlled Beta):** **CONDITIONAL GO — READY FOR PHYSICAL DEVICE & REAL-UPI PILOT VERIFICATION ON STAGING**  
**Public / Production Deployment:** **HOLD (Awaiting Manual Device/Bank Testing & Explicit Production Approval)**

All critical (`8/8`) and high-severity (`16/16`) audit findings from Phases 1–4 have been fixed in application code, local SQLite repositories, Edge Functions, and database migrations `0013` + `0014`. Migrations `0001`–`0014` and all 4 hardened Edge Functions are deployed and verified on `KarobarX-Staging`. No Critical security blockers remain in automated checks; final sign-off requires executing the manual Staging device & real UPI verification checklist below.

---

## 2. Complete Phase 5 Verification Matrix

| Area | Verification Scope | Status | Evidence / Notes |
|---|---|---|---|
| **1. Git & Workspace Safety** | Dedicated branch `audit/remediation-fixes`, zero tracked secrets/keystores/APKs, `.env` points to Staging `mjpzmfzceobihpisaaym` | **PASS** | `git status`, `git log`, `.gitignore`, `.env` check |
| **2. Database Migrations (`0001`–`0014`)** | Sequential apply, non-destructive FKs (`delete_my_account`), `FOR UPDATE` locking, trial anti-reset, rate-limit `>=` boundary, entitlement triggers, helper revocations, anon RLS split | **PASS** (Staging) | Dry-run & `supabase db push` succeeded on `KarobarX-Staging` (`0001`–`0014`) |
| **3. Physical CLI Pre-Migration Dump** | `supabase db dump` locally via CLI | **BLOCKED (Tooling)** | Local Docker Desktop / Podman not installed (`DockerRunError`); CLI `table-stats`, REST pricing snapshot & WAL-G (`walg_enabled: true`) verified instead |
| **4. RLS & Multi-Tenant Isolation** | `anon` blocked on all 10 probed protected tables (`401`/`42501`) & privileged RPCs (`404`/`401`); `anon pricing_plans` (`200`); two-shop isolation verified in tests + SQL triggers/policies (`0001`–`0014`) | **PASS (Automated + Anon Staging)** / **NEEDS MANUAL VERIFICATION (2-User Hosted Email Login)** | `mailer_autoconfirm=false` prevents headless unconfirmed session creation; confirm with 2 real Staging emails |
| **5. Edge Functions Security (`4/4`)** | Live Staging HTTP tests (`401`/`400`/`405`/`503`) + unit tests for trusted IP, `user.id`-only buckets, `admin_profiles` ordering, constant-time HMAC, replay nonce | **PASS** | Live probes against `mjpzmfzceobihpisaaym/functions/v1/*` + Jest suite |
| **6. Subscription & UPI (`9149155095@ibl`)** | Plans ₹99/₹199/₹299/₹499 live on Staging; `9149155095@ibl` seeded in `0013` + editable in `/admin/licenses`; manual approval, wrong-amount reject, duplicate UTR block & trial anti-reset | **PASS (Code & Staging Plans)** / **NEEDS MANUAL VERIFICATION (Real UPI Transfer)** | Real ₹99 payment QR scan to `9149155095@ibl` & UTR check requires human bank app |
| **7. Super Admin & Salesman Security** | Server `auth.getUser()` + `admin_profiles`/`salesmen` check, fail-closed `shouldUseCloudAdmin()`, Salesman self-delete & hijacking blocked in `0013`, shopkeeper admin routes gated | **PASS** | Unit/integration suites + live `admin-verify-payment` `401` |
| **8. Offline-First, Sync & Business Ops** | SQLite transaction isolation, `editSale`/`reverseSale`/`reconcilePendingUpiPayment`, `purchaseRepo` outbox, sync pagination/deletes/two-pass conversions, POS double-tap & stock checks | **PASS** | `34/34` suites (`186/186` tests) incl. `batchD`, `phase4`, `phase5` |
| **9. PDF / Print / XSS / CSV Injection** | HTML escaping on `invoice`, `quotation`, `thermal` receipts + sanitized logo URI + CSV formula neutralization | **PASS (Code & HTML/CSV Tests)** / **NEEDS MANUAL VERIFICATION (Physical Printer & WhatsApp App)** | Physical Bluetooth thermal printer & Android WhatsApp share sheet require device |
| **10. Backup & Disaster Recovery** | Empty/corrupt backup rejection, cross-shop `businessId`/`owner_id` block, mid-txn rollback preservation, Web & native export path | **PASS** | Verified in `backupRepo.ts` & `phase5ReleaseReadiness.test.ts` |
| **11. App Updates & Release Security** | Required SHA-256 checksum check on Android APK install & Admin publish, mandatory modal escape on `/settings/backup-export` & `/subscription`, HTTPS APK URL guard | **PASS (Automated)** / **NEEDS MANUAL VERIFICATION (APK Self-Update on Android)** | In-app package installer prompt requires physical Android device |
| **12. Automated Tests & Tooling** | `npx tsc --noEmit` (`0`), `npx expo lint` (`0`), `npm test` (`186/186`), `npx expo-doctor` (`19/20`, patch drift warnings only) | **PASS** | Verified after final edit |
| **13. Android Preview APK Build (EAS)** | EAS project `@anuragdubeydibiyapur/karobarx`, `eas.json` `preview` APK profile | **SEE SECTION 4** | Preview env vars & latest build status documented below |

---

## 3. Staging Auth & Remaining Manual Verification Checklist

Before declaring Staging pilot-ready on physical phones, complete these **7 human/device checks** on `KarobarX-Staging`:

1. **Email-Confirmed Two-Shop Live Isolation Test:** Sign up Shop A & Shop B with two real email addresses on Staging preview APK, confirm both emails, verify Shop A bills/customers are invisible to Shop B and `delete_my_account()` cleanly deletes a disposable test user.
2. **Real Subscription Payment & Manual Verification Test (`9149155095@ibl`):**
   - Sign in as Shop A -> open **Plan, License & Updates** -> select **1 Month (₹99)**.
   - Confirm QR encodes `upi://pay?pa=9149155095%40ibl&pn=KarobarX%20Official&am=99.00&cu=INR&tn=KX-...`.
   - Pay ₹99 via GPay/PhonePe/Paytm into `9149155095@ibl` OR verify payee name & VPA prompt cleanly, record real UTR, submit proof in app -> confirm status stays **Under Review** (never auto-activated).
   - Sign in as Super Admin -> verify credit in bank app -> **Approve & Activate** -> verify 30-day active license, and verify attempting to reuse the same UTR fails.
3. **Trial Anti-Reset & Suspension Check:** Approve a 7-day trial -> sign out/uninstall/reinstall -> sign back in or attempt new registration with same phone/email -> confirm no duplicate trial; test Admin **Suspend** -> confirm immediate lock/redirect to `/subscription` with intact data + working JSON backup export.
4. **Offline -> Online Sync & App Restart:** Turn airplane mode ON -> create 3 POS bills (Cash, Udhaar, split), add 1 product & 1 customer -> kill & reopen app -> verify offline totals persist -> restore internet -> confirm all records sync cleanly without duplicates.
5. **Physical Thermal Printer & WhatsApp Share:** Test 58mm/80mm Bluetooth/OS print, Invoice PDF, Quotation PDF, Yearly CSV open in Excel/Sheets, and WhatsApp share sheet on Android.
6. **Hardware Barcode Scanner & Voice Navigation:** Scan retail EAN/UPC barcode directly into POS cart (confirm out-of-stock warning works) and test `hi-IN`/`en-IN` voice command recognition on Android.
7. **Backup & Disaster Recovery on Staging:** Export JSON backup -> modify/delete a test product -> restore JSON backup -> confirm original snapshot restores cleanly & syncs back to Staging.

---

## 4. Production Deployment Plan — **DO NOT EXECUTE WITHOUT EXPLICIT APPROVAL**

> [!CAUTION]
> Do NOT modify Production (`exqamnsfcssinjewovyp`) or update `.env` to Production credentials until all Staging physical-device & real-UPI checks pass and the owner gives explicit approval.

### 4.1 Production Pre-Flight Backup Plan
1. In Supabase Dashboard (`KarobarX-Private`, ref `exqamnsfcssinjewovyp`), verify automated **Daily Backups / WAL-G** and capture an on-demand pre-migration logical backup (or `pg_dump` via machine with Docker/Postgres client):
   ```bash
   npx supabase link --project-ref exqamnsfcssinjewovyp
   npx supabase db dump -f backups/prod_pre_remediation_$(date +%Y%m%d_%H%M).sql
   ```
2. Export current `pricing_plans`, `platform_payment_settings`, `admin_profiles`, `shops`, and `licenses` JSON snapshots before applying schema changes.

### 4.2 Production Migration Sequence
1. Check existing remote migrations first:
   ```bash
   npx supabase migration list --remote=exqamnsfcssinjewovyp
   ```
2. Dry-run migrations on Production (`0011`..`0014`, skipping any already applied):
   ```bash
   npx supabase db push --remote=exqamnsfcssinjewovyp --dry-run
   ```
3. Inspect the dry-run list carefully. Verify zero destructive `DROP TABLE` / `TRUNCATE` statements. Apply only after approval:
   ```bash
   npx supabase db push --remote=exqamnsfcssinjewovyp
   ```
4. Immediately verify `platform_payment_settings`:
   - Confirm row `id = 'default'` has `merchant_upi_id = '9149155095@ibl'` and `is_active = true`.
   - Confirm `pricing_plans` contains `99` (30d), `199` (90d), `299` (180d), `499` (365d).

### 4.3 Production Edge Functions & Secrets Checklist
1. Deploy all 4 Edge Functions to `exqamnsfcssinjewovyp`:
   ```bash
   npx supabase functions deploy admin-verify-payment --project-ref exqamnsfcssinjewovyp --use-api --no-verify-jwt
   npx supabase functions deploy auth-rate-guard --project-ref exqamnsfcssinjewovyp --use-api --no-verify-jwt
   npx supabase functions deploy check-app-update --project-ref exqamnsfcssinjewovyp --use-api --no-verify-jwt
   npx supabase functions deploy verify-upi-payment --project-ref exqamnsfcssinjewovyp --use-api --no-verify-jwt
   ```
2. Verify default Supabase secrets (`SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`) exist cleanly on Edge Functions. Only set `UPI_GATEWAY_WEBHOOK_SECRET` / `MERCHANT_UPI_STATUS_API_URL` / `MERCHANT_UPI_API_KEY` if integrating an automated bank verification partner later (never needed for manual UPI mode).

### 4.4 Supabase Auth & Dashboard Security Checklist (`KarobarX-Private`)
1. **Auth -> Providers -> Email:** Confirm **Confirm email** is **ON** (`enable_confirmations = true`) and **Allow anonymous sign-ins** is **OFF**.
2. **Auth -> Attack Protection / Password Settings:** Set minimum password length >= **8**, require **Letters & Digits**, and **Enable Leaked Password Protection** (HaveIBeenPwned integration flagged by Supabase Advisors).
3. **Auth -> URL Configuration:** Set **Site URL** and **Redirect URLs** strictly to production KarobarX app scheme (`karobarx://`) and verified HTTPS admin domain (remove `http://localhost` / `127.0.0.1` redirects before public launch).
4. **Database -> Exposed Schemas:** Ensure `public` is exposed and `graphql_public` stays read-only/minimal; reload schema (`NOTIFY pgrst, 'reload schema';`) after push.

### 4.5 Admin Account Preparation
1. Create the Production Super Admin user via **Supabase Dashboard -> Authentication -> Users** (confirmed email, strong >=12-char password, MFA enabled in Dashboard).
2. Insert exactly one active row into `public.admin_profiles` (`user_id`, `email`, `full_name`, `role = 'super_admin'`, `is_active = true`).
3. Verify login into `/admin`, confirm no Shop Setup screen flashes, and check **Pricing, Licenses & Renewals** shows `9149155095@ibl`.

### 4.6 Environment Variables & APK Release Procedure
1. **Mobile App Public Env (EAS `production` & `preview` environments):**
   - `EXPO_PUBLIC_SUPABASE_URL` (Staging URL in `preview`, Production URL in `production` ONLY)
   - `EXPO_PUBLIC_SUPABASE_ANON_KEY` (Corresponding public publishable/anon key ONLY — **NEVER** `service_role`)
   - `EXPO_PUBLIC_UPI_VERIFY_ENDPOINT` (Leave empty for Manual UPI Verification mode, or HTTPS endpoint only)
2. Build Android Preview APK (Staging pilot) / Production APK or AAB:
   ```bash
   npx eas-cli build --platform android --profile preview
   # After pilot sign-off & production env configured:
   npx eas-cli build --platform android --profile production
   ```
3. When publishing self-hosted OTA/APK updates in `/admin/updates`, compute the genuine APK **SHA-256 checksum** (`Get-FileHash <app>.apk -Algorithm SHA256` on Windows or `shasum -a 256`) and enter the exact 64-character hex digest + official HTTPS download URL (update downloads without valid SHA-256 are blocked).

### 4.7 Rollback Procedure
1. **App / APK Rollback:** Use `/admin/updates` **Rollback** button to reactivate the previous known-good `app_releases` record atomically (`is_current_active = true`).
2. **Edge Functions Rollback:** Re-deploy previous tagged commit `supabase functions deploy <name> --project-ref exqamnsfcssinjewovyp`.
3. **Database Rollback:** Restore pre-migration Production snapshot or apply targeted additive reverse-policy/function DDL (never run `DROP SCHEMA` or `TRUNCATE` on live shopkeeper tables).

### 4.8 Post-Deployment Monitoring (First 48 Hours & Pilot)
- Check **Supabase Dashboard -> Logs -> Postgres & Edge Functions** for `401`/`403`/`500`/`503` spikes, `check_and_consume_rate_limit` errors, or `23505` sync collisions.
- Query `public.security_audit_events` and `public.api_rate_limits` for `staff_pin_rate_limited`, `admin_login_rate_limited`, and `duplicate_blocked` `payment_verifications`.
- Verify zero unapproved shops bypass subscription gates and all offline shop sales reconcile cleanly to `sync_status = 'synced'`.
