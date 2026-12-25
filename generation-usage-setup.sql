-- Arsin AI v6.0: server-side daily image quota (run once in Supabase SQL Editor)
create table if not exists public.generation_usage (
  email text not null,
  day date not null,
  kind text not null check (kind in ('image','video')),
  count integer not null default 0 check (count >= 0),
  primary key (email, day, kind)
);
alter table public.generation_usage enable row level security;
revoke all on public.generation_usage from anon, authenticated;
grant all on public.generation_usage to service_role;

create or replace function public.claim_generation(p_email text, p_day date, p_kind text, p_limit integer)
returns boolean language plpgsql as $$
declare claimed integer;
begin
  insert into public.generation_usage(email, day, kind, count)
  values (lower(p_email), p_day, p_kind, 1)
  on conflict (email, day, kind) do update
    set count = public.generation_usage.count + 1
    where public.generation_usage.count < p_limit
  returning count into claimed;
  return claimed is not null;
end $$;

create or replace function public.release_generation(p_email text, p_day date, p_kind text)
returns void language sql as $$
  update public.generation_usage
  set count = greatest(count - 1, 0)
  where email = lower(p_email) and day = p_day and kind = p_kind;
$$;

revoke all on function public.claim_generation(text, date, text, integer) from public, anon, authenticated;
revoke all on function public.release_generation(text, date, text) from public, anon, authenticated;
grant execute on function public.claim_generation(text, date, text, integer) to service_role;
grant execute on function public.release_generation(text, date, text) to service_role;
