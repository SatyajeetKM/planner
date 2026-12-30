-- Planner cloud database, round 3.
-- Paste all of this into Supabase > SQL Editor and press Run. It is safe to run more than once.

-- One row per task, routine, event, note or problem.
create sequence if not exists public.planner_rev;
create table if not exists public.planner_items (
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  collection text not null check (collection in ('tasksById', 'routinesById', 'logsById', 'notesById', 'eventsById')),
  id         text not null check (length(id) between 1 and 1024),
  data       jsonb not null default '{}'::jsonb,
  purged     boolean not null default false,      -- true = deleted forever; the content is wiped, only the id stays
  base_rev   bigint not null default 0,           -- the version the device last saw
  rev        bigint not null default 0,           -- set by the database on every change
  changed_at timestamptz not null default now(),
  primary key (user_id, collection, id)
);
create index if not exists planner_items_rev on public.planner_items (user_id, rev);

-- Numbers every change, and refuses a save from a device that has not seen the latest version yet.
create or replace function public.planner_stamp() returns trigger language plpgsql set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(new.user_id::text, 0));
  if tg_op = 'UPDATE' and new.base_rev is distinct from old.rev then
    return null;
  end if;
  new.rev := pg_catalog.nextval('public.planner_rev');
  new.changed_at := pg_catalog.now();
  return new;
end $$;
drop trigger if exists planner_stamp on public.planner_items;
create trigger planner_stamp before insert or update on public.planner_items
  for each row execute function public.planner_stamp();

-- Privacy: only a signed-in user can reach the table, and only their own rows.
alter table public.planner_items enable row level security;
drop policy if exists "Own rows: read" on public.planner_items;
drop policy if exists "Own rows: add" on public.planner_items;
drop policy if exists "Own rows: change" on public.planner_items;
create policy "Own rows: read" on public.planner_items for select to authenticated using ((select auth.uid()) = user_id);
create policy "Own rows: add" on public.planner_items for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "Own rows: change" on public.planner_items for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

revoke all on public.planner_items from public, anon, authenticated;
revoke all on sequence public.planner_rev from public, anon, authenticated;
revoke all on function public.planner_stamp() from public, anon, authenticated;
grant select, insert, update on public.planner_items to authenticated;
grant usage on sequence public.planner_rev to authenticated;

notify pgrst, 'reload schema';
select 'Planner database is ready' as result;
