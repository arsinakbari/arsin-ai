-- Arsin AI v7.26: app_secrets — AvalAI key entered by Arsin in his own admin panel.
-- Run once in Supabase SQL Editor (project arsin-ai).
-- Only the admin email can write; the browser can never read the value back
-- (column-level grants: authenticated may SELECT only key/updated_at).
-- Edge Functions read the value with the service-role key (bypasses RLS).

create table if not exists public.app_secrets (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);

alter table public.app_secrets enable row level security;

revoke all on public.app_secrets from anon;
revoke all on public.app_secrets from authenticated;
grant select (key, updated_at) on public.app_secrets to authenticated;
grant insert (key, value, updated_at) on public.app_secrets to authenticated;
grant update (value, updated_at) on public.app_secrets to authenticated;

drop policy if exists app_secrets_admin_select on public.app_secrets;
create policy app_secrets_admin_select on public.app_secrets
  for select to authenticated
  using ((auth.jwt() ->> 'email') = 'a65407118@gmail.com');

drop policy if exists app_secrets_admin_insert on public.app_secrets;
create policy app_secrets_admin_insert on public.app_secrets
  for insert to authenticated
  with check ((auth.jwt() ->> 'email') = 'a65407118@gmail.com');

drop policy if exists app_secrets_admin_update on public.app_secrets;
create policy app_secrets_admin_update on public.app_secrets
  for update to authenticated
  using ((auth.jwt() ->> 'email') = 'a65407118@gmail.com')
  with check ((auth.jwt() ->> 'email') = 'a65407118@gmail.com');

-- No delete policy, no anon access: non-admins get nothing.
