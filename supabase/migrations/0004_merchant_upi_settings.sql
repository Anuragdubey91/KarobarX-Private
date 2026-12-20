-- KarobarX Merchant-Owned UPI Settings & Verification Metadata (Additive, Non-Destructive)

alter table public.business_settings
  add column if not exists upi_merchant_name text,
  add column if not exists preferred_payment_method text not null default 'cash'
    check (preferred_payment_method in ('cash', 'upi', 'card', 'bank', 'credit')),
  add column if not exists default_upi_option text not null default 'dynamic_qr'
    check (default_upi_option in ('dynamic_qr', 'upi_intent', 'manual_ref'));

alter table public.sale_payments
  add column if not exists upi_tr_ref text,
  add column if not exists verified_by text
    check (verified_by is null or verified_by in ('manual_cashier', 'merchant_gateway'));

create index if not exists idx_sale_payments_upi_tr_ref
  on public.sale_payments(business_id, upi_tr_ref)
  where upi_tr_ref is not null;
