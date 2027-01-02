-- Migration 123: the family's currency.
--  ISO 4217 code ("BRL"). Display only: amounts are never converted.
--  null = nobody decided yet: each device writes the currency of its country,
--  and the OWNER's app fills this in with its own the first time it opens.
--  Only the owner may change it: same row policy as the name
--  (households_member_update, migration 111) plus this column grant.
alter table public.households
  add column if not exists currency text
  check (currency is null or currency ~ '^[A-Z]{3}$');

grant update (currency) on public.households to authenticated;
