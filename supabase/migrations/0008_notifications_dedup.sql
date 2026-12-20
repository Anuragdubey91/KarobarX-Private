-- Migration 0008: Notification deduplication and read-timestamp persistence
alter table public.notifications
  add column if not exists event_key text,
  add column if not exists read_at timestamptz;

-- Remove any legacy exact-duplicate rows while preserving read rows when present
delete from public.notifications
where id not in (
  select id from (
    select id,
           row_number() over (
             partition by business_id, type, coalesce(entity_id::text, ''), title, body, (created_at at time zone 'UTC')::date
             order by is_read desc, updated_at desc, created_at asc, id asc
           ) as rn
    from public.notifications
  ) dedup
  where rn = 1
);

create unique index if not exists idx_notifications_business_event_key
  on public.notifications(business_id, event_key)
  where event_key is not null;
