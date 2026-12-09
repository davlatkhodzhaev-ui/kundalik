-- Security hardening (audit 2026-12-10). Apply only with the owner's yes; it does not change any stored data.
-- 1) The kv table stays reachable only by the server function (service role): no grants for the public roles,
--    row level security on and forced, no policies ("RLS Enabled No Policy" in Security Advisor is expected).
alter table public.kv enable row level security;
alter table public.kv force row level security;
revoke all on table public.kv from anon, authenticated;

-- 2) public.rls_auto_enable() (reported by Security Advisor as callable by anon/authenticated) is closed to them.
do $$ begin
  if to_regprocedure('public.rls_auto_enable()') is not null then
    revoke execute on function public.rls_auto_enable() from public, anon, authenticated;
  end if;
end $$;

-- 3) Wrong-code counter used by the sign-in limit: one atomic step, so many tries sent at the same moment are all
--    counted. Returns the count inside the window (win_s seconds); the window starts again after it has passed.
create or replace function public.fail_hit(k text, win_s int) returns int
language sql security invoker set search_path = public as $$
  insert into public.kv(coll, id, data, updated_at) values ('fails', k, '{"n":1}'::jsonb, now())
  on conflict (coll, id) do update set
    data = case when kv.updated_at < now() - make_interval(secs => win_s) then '{"n":1}'::jsonb
                else jsonb_build_object('n', coalesce((kv.data->>'n')::int, 0) + 1) end,
    updated_at = case when kv.updated_at < now() - make_interval(secs => win_s) then now() else kv.updated_at end
  returning (data->>'n')::int
$$;
revoke execute on function public.fail_hit(text, int) from public, anon, authenticated;
grant execute on function public.fail_hit(text, int) to service_role;

-- 4) Parents' and visitors' reads filter marks by date in the database.
create index if not exists kv_coll_date on public.kv (coll, (data->>'date'));
