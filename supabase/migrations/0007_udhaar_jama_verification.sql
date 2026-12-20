-- Additive migration for Customer Udhaar Jama payment verification metadata & receipt history
alter table public.customer_ledger
  add column if not exists previous_balance numeric(14,2),
  add column if not exists reference_no text,
  add column if not exists upi_vpa text,
  add column if not exists upi_tr_ref text,
  add column if not exists verification_status text not null default 'verified'
    check (verification_status in ('verified', 'pending')),
  add column if not exists verification_method text
    check (verification_method is null or verification_method in ('MANUAL', 'GATEWAY')),
  add column if not exists verified_by text,
  add column if not exists verified_by_staff_id text,
  add column if not exists verified_by_name text,
  add column if not exists verified_at timestamptz;
