-- KarobarX Manual UPI Payment Verification Metadata (Non-destructive additive migration)

alter table public.sale_payments
  add column if not exists verification_method text
    check (verification_method is null or verification_method in ('MANUAL', 'GATEWAY')),
  add column if not exists verified_by_staff_id text;
