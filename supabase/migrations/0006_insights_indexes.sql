-- Performance indexes for KarobarX Business Insights aggregations
create index if not exists idx_sale_payments_business_date
  on public.sale_payments(business_id, payment_date desc);

create index if not exists idx_customer_ledger_business_date
  on public.customer_ledger(business_id, entry_date desc);

create index if not exists idx_inventory_movements_business_date
  on public.inventory_movements(business_id, created_at desc);
