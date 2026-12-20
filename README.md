# KarobarX

**KarobarX** is a production-ready, offline-first mobile business management application built with **React Native**, **Expo (SDK 58)**, **TypeScript**, **Expo Router**, **Expo SQLite**, and **Supabase (PostgreSQL + Auth + Row Level Security)**.

Designed specifically for small shop owners, kirana stores, retailers, wholesalers, garment shops, and mobile shops—simple enough for non-technical shopkeepers to operate every day, even with zero internet connectivity.

---

## Core Modules

1. **Authentication & Security**
   - Branded Splash Screen & 3-slide Onboarding (EN / हिन्दी)
   - Email Sign Up, Login, Forgot Password, Password Reset, Email Verification
   - Hardware-backed `expo-secure-store` session persistence (chunked adapter)
   - Secure Logout & Account Deletion (`delete_my_account` RPC + local purge)
2. **Business Setup**
   - Shop name, owner name, business category, phone, email, address, GSTIN (optional), currency (`INR` default), financial year, invoice prefix, GST toggles, and negative stock policy
3. **Live Dashboard**
   - Real-time DB metrics: Today's Sales, Today's Profit, Total Expenses, Total Purchases, Customer Receivables, Supplier Payables, Product & Low-Stock counts, 7-day SVG Sales Chart, Monthly Performance, Recent Transactions, and Quick Actions
4. **Product & Inventory Management**
   - Add/Edit/Delete products, SKU, barcode, product images (`expo-image-picker`), category & unit chips, purchase/selling prices, GST rate, opening & minimum stock levels
   - Camera Barcode Scanner (`expo-camera`)
   - Stock In / Stock Out adjustments, full movement history, low-stock & out-of-stock alerts, cost & retail inventory valuation
   - Prevents negative stock unless explicitly enabled in Business Settings
5. **Fast POS Billing**
   - Search & barcode scan to cart, quantity steppers, item & bill-level discounts (flat or `%`), GST vs Non-GST invoices (CGST/SGST split), Cash / UPI / Card / Credit / Partial payments
   - Automatic invoice numbering, PDF invoice generation (`expo-print`), system/WhatsApp sharing (`expo-sharing` & WhatsApp deep links), printing, Sales History, Sales Returns, and Cancelled Bill records
6. **Purchase Management**
   - Supplier selection, multi-item purchases, additional freight/costs, partial/credit payment tracking, automatic stock inward & purchase price update, and purchase returns
7. **Customer & Supplier Management**
   - Contact details, purchase/sales history, outstanding balances, and party-wise reports
8. **Expense Management**
   - Categorized expenses, payment method tracking, receipt photo attachments, daily & monthly expense summaries
9. **Digital Udhaar / Khata**
   - Complete Customer & Supplier ledgers (`Jama` & `Baaki` entries)
   - Transaction-safe balance calculations (never hardcoded)
   - WhatsApp payment reminders & PDF ledger statement exports
10. **Reports & Analytics**
    - Daily, Weekly, Monthly, Yearly P&L (Revenue, COGS, Gross Profit, Expenses, Net Profit), Best-Selling Products, Slow-Moving Stock, Inventory Valuation, Customer/Supplier Reports, and PDF / CSV export
11. **AI Business Assistant**
    - Context-aware advisor grounded in live shop metrics via a secure backend Supabase Edge Function (`supabase/functions/ai-assistant`)
    - Never exposes AI API keys in the mobile app; clearly reports unconfigured state if server secrets are absent
12. **Notifications & Alerts**
    - Low-stock, out-of-stock, customer/supplier payment reminders, and backup alerts via `expo-notifications`
13. **Settings, Localization & Backup**
    - English & Hindi (`हिन्दी`) UI language, Light & Dark theme, Business Profile editor, JSON Backup & Restore snapshots, CSV export, Legal pages

> **Scope Note:** Staff Management, Employee Management, Attendance Management, and Salary Management are intentionally excluded from KarobarX.

---

## Folder Structure

```text
src/
  app/                  # Expo Router file-based screens & layouts
    (auth)/             # Login, Signup, Forgot & Reset Password
    (tabs)/             # Home (Dashboard), POS, Inventory, Khata, More
    customers/          # Customer list, detail/ledger, add/edit form
    expenses/           # Expense list & form
    products/           # Product detail, form, barcode scanner
    purchases/          # Purchase list, create, detail/return
    reports/            # P&L, product, party reports & exports
    sales/              # Sales history, invoice detail, PDF/return/cancel
    settings/           # Settings, business profile, backup/export, legal
    suppliers/          # Supplier list, detail/ledger, add/edit form
    ai-assistant.tsx    # AI Business Advisor screen
    business-setup.tsx  # Initial shop setup
    notifications.tsx   # Alerts & reminders center
    onboarding.tsx      # 3-step onboarding
  components/
    charts/             # SVG SalesChart
    ui/                 # Button, Card, ConfirmDialog, EmptyState, Input, Screen, SearchBar, Skeleton, SyncStatusPill, ToastHost
  constants/            # Theme tokens (Light/Dark) & business/product/expense constants
  database/
    migrations.ts       # Versioned SQLite schema & outbox tables
    sqlite.ts           # WAL connection, transaction serializer, test hook
    repositories/       # Transaction-safe data access & outbox enqueuing
  features/
    finance/money.ts    # Integer minor-unit (paise) financial math & GST split
    pos/calculator.ts   # Cart & bill totals calculator
    validation/schemas.ts # Zod validation schemas
  hooks/                # Theme, debounce, network/foreground auto-sync
  localization/         # English & Hindi translations
  services/             # Supabase client, Auth, Sync Engine, PDF/WhatsApp, AI, Notifications
  stores/               # Zustand stores (auth, settings, pos, scanner, toast)
  types/                # Strict TypeScript database & DTO definitions
  utils/                # UUID & date utilities
supabase/
  migrations/           # PostgreSQL schema, indexes, triggers, RLS policies & RPCs
  functions/            # Supabase Edge Function for AI Business Assistant
tests/                  # Jest unit & real-SQLite integration tests
```

---

## Environment Variables

Copy `.env.example` to `.env`:

```bash
cp .env.example .env
```

| Variable | Required | Description |
| --- | --- | --- |
| `EXPO_PUBLIC_SUPABASE_URL` | For cloud sync/auth | Your Supabase project URL (`https://<ref>.supabase.co`). |
| `EXPO_PUBLIC_SUPABASE_ANON_KEY` | For cloud sync/auth | Your Supabase public `anon` key (protected by PostgreSQL RLS). |
| `EXPO_PUBLIC_AI_API_ENDPOINT` | Optional | Defaults to `<EXPO_PUBLIC_SUPABASE_URL>/functions/v1/ai-assistant`. |

> **Security Warning:** Never place `SUPABASE_SERVICE_ROLE_KEY`, `GEMINI_API_KEY`, or `OPENAI_API_KEY` in `.env` or any mobile client code. Configure AI secrets strictly on the Supabase server via `supabase secrets set`.

> **Local Offline Mode:** If Supabase environment variables are not configured yet, KarobarX automatically surfaces a **Continue in Local Offline Mode** option on the login screen so you can test and use all SQLite billing, inventory, khata, and reporting features offline without faking cloud connectivity.

---

## Supabase Database & Edge Function Setup

1. Create a project at [supabase.com](https://supabase.com).
2. Run the SQL migrations in order via the **Supabase SQL Editor** or Supabase CLI:
   - `supabase/migrations/0001_initial_schema.sql` — Creates all 21 normalized PostgreSQL tables, indexes, `updated_at` triggers, `on_auth_user_created` profile trigger, and strict Row Level Security (RLS) policies (`public.is_business_owner(business_id)`).
   - `supabase/migrations/0002_rpc_functions.sql` — Creates `delete_my_account()` and `upsert_business_with_settings()`.
3. (Optional) Deploy the AI Assistant Edge Function:
   ```bash
   supabase functions deploy ai-assistant
   supabase secrets set GEMINI_API_KEY=your_gemini_api_key
   ```

---

## Local Development Commands

```bash
# 1. Install dependencies
npm install

# 2. Start Expo dev server
npx expo start

# 3. Run on Android / iOS
npx expo start --android
npx expo start --ios
```

### Verification Commands

```bash
# TypeScript check
npm run typecheck

# Run unit & SQLite integration tests
npm test

# Lint check
npx expo lint

# Diagnose Expo SDK dependencies
npx expo-doctor
```

> **Note on Native Modules:** Core UI, SQLite, SecureStore, Camera, Print, and Sharing work in Expo Go, while push notifications and custom native permissions work best in an Expo Development Build (`npx expo run:android` / `npx expo run:ios` or `eas build --profile development`).

---

## Production Builds (Android & iOS)

KarobarX includes `eas.json` with `development`, `preview` (Android APK), and `production` (Android AAB & iOS IPA) profiles.

```bash
# Install or invoke EAS CLI
npx eas-cli@latest login

# Build Android APK for internal testing
npx eas-cli@latest build --platform android --profile preview

# Build Production Android App Bundle (.aab)
npx eas-cli@latest build --platform android --profile production

# Build Production iOS binary (.ipa)
npx eas-cli@latest build --platform ios --profile production

# Submit to Google Play / Apple App Store
npx eas-cli@latest submit --platform android
npx eas-cli@latest submit --platform ios
```
