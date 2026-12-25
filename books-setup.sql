create table if not exists public.book_chunks (
  id bigint generated always as identity primary key,
  book text not null check (char_length(book) between 1 and 200),
  chunk text not null check (char_length(chunk) between 1 and 2000),
  created_at timestamptz not null default now()
);
alter table public.book_chunks enable row level security;
drop policy if exists "book_chunks public read" on public.book_chunks;
create policy "book_chunks public read" on public.book_chunks
  for select to anon, authenticated using (true);
drop policy if exists "book_chunks admin insert" on public.book_chunks;
create policy "book_chunks admin insert" on public.book_chunks
  for insert to authenticated
  with check ((auth.jwt() ->> 'email') = 'a65407118@gmail.com');
drop policy if exists "book_chunks admin delete" on public.book_chunks;
create policy "book_chunks admin delete" on public.book_chunks
  for delete to authenticated
  using ((auth.jwt() ->> 'email') = 'a65407118@gmail.com');
grant select on public.book_chunks to anon, authenticated;
grant insert, delete on public.book_chunks to authenticated;
