-- Phase 3 + 4: Google Sheet two-way sync, push notification delivery, daily reminders.
create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron;

-- Private schema: not exposed through the API. Holds secrets and integration settings.
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create table private.sheet_links (
  workspace_id    uuid primary key references public.workspaces on delete cascade,
  secret          text not null,                 -- shared with the sheet's Apps Script (Script property SYNC_SECRET)
  apps_script_url text not null,                 -- the sheet's /exec URL; receives database changes
  mode            text not null default 'two_way' check (mode in ('two_way', 'read_only')),
  enabled         boolean not null default true,
  created_at      timestamptz not null default now()
);

create table private.config (key text primary key, value text not null); -- push_url, push_secret

alter table public.workspaces
  add column timezone text not null default 'Asia/Dhaka',
  add column reminder_hour integer not null default 9 check (reminder_hour between 0 and 23);

-- Where a change came from, set per transaction by the sync functions:
--   'sheet'     = a person edited the Google Sheet  → notify, but don't echo back to the sheet
--   'legacy'    = the old app (via Apps Script)      → already notified by the old system; don't echo
--   'reconcile' = periodic/initial sheet comparison  → no notifications, don't echo
create function private.change_source() returns text language sql stable as $$
  select coalesce(nullif(current_setting('bgdx.source', true), ''), 'app');
$$;

-- Notifications: skip for legacy and reconcile/import changes.
create or replace function public.tasks_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  actor text := coalesce(new.updated_by, '');
  label text := new.aid || ' · ' || new.title;
  pri   text[] := array['Highest', 'Medium', 'Low', 'Lowest', 'None'];
  mine  boolean := new.owner <> '' and lower(new.owner) <> lower(actor);
  ch    text[] := '{}';
  ex    text;
  lnk   text := '#/detail/' || new.aid;
begin
  if private.change_source() in ('legacy', 'reconcile') then return null; end if;
  if mine and (tg_op = 'INSERT' or old.owner is distinct from new.owner) then
    insert into inbox (workspace_id, recipient, kind, title, body, link, actor, task_id)
    values (new.workspace_id, new.owner, 'assign', 'New task for you',
            label || case when actor <> '' then E'\nAssigned by ' || actor else '' end, lnk, actor, new.id);
  elsif mine and tg_op = 'UPDATE' then
    if old.status is distinct from new.status then ch := ch || ('Status: ' || old.status || ' → ' || new.status); end if;
    if old.priority is distinct from new.priority then ch := ch || ('Priority: ' || pri[old.priority + 1] || ' → ' || pri[new.priority + 1]); end if;
    if old.due is distinct from new.due then
      ch := ch || ('Due: ' || coalesce(old.due::text, 'none') || ' → ' || coalesce(new.due::text, 'none'));
    end if;
    if array_length(ch, 1) > 0 then
      insert into inbox (workspace_id, recipient, kind, title, body, link, actor, task_id)
      values (new.workspace_id, new.owner, 'change', actor || ' updated your task',
              label || E'\n' || array_to_string(ch, ' · '), lnk, actor, new.id);
    end if;
  end if;
  ex := case when mine then new.owner else '' end;
  if new.status = 'Blocked' and (tg_op = 'INSERT' or old.status <> 'Blocked') then
    insert into inbox (workspace_id, recipient, kind, title, body, link, actor, except_name, task_id)
    values (new.workspace_id, '@admins', 'blocked', 'Task blocked',
            label || E'\nOwner: ' || coalesce(nullif(new.owner, ''), '—') || case when actor <> '' then ' · by ' || actor else '' end,
            lnk, actor, ex, new.id);
  end if;
  if tg_op = 'UPDATE' and new.status = 'Closed' and old.status <> 'Closed' then
    insert into inbox (workspace_id, recipient, kind, title, body, link, actor, except_name, task_id)
    values (new.workspace_id, '@admins', 'closed', 'Task closed',
            label || E'\nOwner: ' || coalesce(nullif(new.owner, ''), '—') || case when actor <> '' then ' · by ' || actor else '' end,
            lnk, actor, ex, new.id);
  end if;
  return null;
end $$;

-- ───────────── Database → Sheet ─────────────
create function private.push_to_sheet() returns trigger
language plpgsql security definer set search_path = public, extensions as $$
declare l private.sheet_links;
begin
  if private.change_source() in ('sheet', 'legacy', 'reconcile') then return null; end if;
  select * into l from private.sheet_links where workspace_id = coalesce(new.workspace_id, old.workspace_id) and enabled;
  if not found then return null; end if;
  perform net.http_post(
    url := l.apps_script_url,
    body := jsonb_build_object('action', 'db_change', 'secret', l.secret, 'op', tg_op,
                               'task', case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end),
    headers := '{"Content-Type": "application/json"}'::jsonb,
    timeout_milliseconds := 15000);
  return null;
end $$;
create trigger tasks_push_to_sheet after insert or update or delete on public.tasks
  for each row execute function private.push_to_sheet();

-- ───────────── Sheet → Database (called only by the sheet-sync function with the service key) ─────────────
create function public.sheet_link_for_secret(p_secret text)
returns table (workspace_id uuid, mode text) language sql stable security definer set search_path = public as $$
  select workspace_id, mode from private.sheet_links where secret = p_secret and enabled;
$$;

-- p_tasks: [{aid?, title, domain, owner, status, priority, cost_required, cost, due, start_date, end_date, notes, checklist, pr, branch, updated_at, updated_by}]
-- Rows without aid are created (database assigns A-NNN). Older versions never overwrite newer ones.
create function public.sheet_apply(p_workspace uuid, p_source text, p_tasks jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare t jsonb; r tasks; res jsonb := '[]'::jsonb; st text; pr smallint;
begin
  if p_source not in ('sheet', 'legacy', 'reconcile') then raise exception 'bad source'; end if;
  perform set_config('bgdx.source', p_source, true);
  for t in select * from jsonb_array_elements(coalesce(p_tasks, '[]'::jsonb)) loop
    st := case when t->>'status' in ('Backlog', 'In Progress', 'Blocked', 'Parked', 'Closed') then t->>'status' else 'Backlog' end;
    pr := case when (t->>'priority') ~ '^[0-4]$' then (t->>'priority')::smallint else 4 end;
    r := null;
    insert into tasks as x (workspace_id, aid, title, domain, owner, status, priority, cost_required, cost, due, start_date, end_date,
                            notes, checklist, pr, branch, updated_at, updated_by)
    values (p_workspace, coalesce(t->>'aid', ''), coalesce(t->>'title', ''), coalesce(t->>'domain', ''), coalesce(t->>'owner', ''), st, pr,
            coalesce((t->>'cost_required')::boolean, false), nullif(t->>'cost', '')::numeric,
            nullif(t->>'due', '')::date, nullif(t->>'start_date', '')::date, nullif(t->>'end_date', '')::date,
            coalesce(t->>'notes', ''), coalesce(t->'checklist', '[]'::jsonb), coalesce(t->>'pr', ''), coalesce(t->>'branch', ''),
            coalesce(nullif(t->>'updated_at', '')::timestamptz, now()), coalesce(t->>'updated_by', ''))
    on conflict (workspace_id, aid) do update set
      title = excluded.title, domain = excluded.domain, owner = excluded.owner, status = excluded.status, priority = excluded.priority,
      cost_required = excluded.cost_required, cost = excluded.cost, due = excluded.due, start_date = excluded.start_date,
      end_date = excluded.end_date, notes = excluded.notes, checklist = excluded.checklist, pr = excluded.pr, branch = excluded.branch,
      updated_at = excluded.updated_at, updated_by = excluded.updated_by
      where x.updated_at < excluded.updated_at
    returning * into r;
    if r.id is null then select * into r from tasks where workspace_id = p_workspace and aid = t->>'aid'; end if;
    res := res || jsonb_build_object('aid', r.aid, 'ref', t->>'ref');
  end loop;
  return res;
end $$;

create function public.sheet_add_owners(p_workspace uuid, p_names text[]) returns void
language sql security definer set search_path = public as $$
  insert into owners (workspace_id, name, sort)
  select p_workspace, trim(n), ord from unnest(p_names) with ordinality as u(n, ord) where trim(n) <> ''
  on conflict (workspace_id, name) do update set sort = excluded.sort;
$$;

revoke execute on function public.sheet_link_for_secret(text), public.sheet_apply(uuid, text, jsonb), public.sheet_add_owners(uuid, text[]) from public, anon, authenticated;
grant execute on function public.sheet_link_for_secret(text), public.sheet_apply(uuid, text, jsonb), public.sheet_add_owners(uuid, text[]) to service_role;

-- ───────────── Push delivery: every new notification is handed to the push function ─────────────
create function private.push_notify() returns trigger
language plpgsql security definer set search_path = public, extensions as $$
declare u text; s text;
begin
  select value into u from private.config where key = 'push_url';
  select value into s from private.config where key = 'push_secret';
  if u is null or s is null then return null; end if;
  perform net.http_post(url := u, body := jsonb_build_object('id', new.id),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-bgdx-secret', s), timeout_milliseconds := 15000);
  return null;
end $$;
create trigger inbox_push after insert on public.inbox for each row execute function private.push_notify();

-- Devices of the people who should receive one notification (used by the push function).
create function public.push_targets(p_inbox bigint)
returns table (token text, platform text, app_url text) language sql stable security definer set search_path = public as $$
  select d.token, d.platform, d.app_url
  from inbox n
  join members m on m.workspace_id = n.workspace_id and m.active
  join devices d on d.user_id = m.user_id and d.workspace_id = n.workspace_id
  where n.id = p_inbox
    and ((n.recipient <> '@admins' and lower(m.owner_name) = lower(n.recipient))
      or (n.recipient = '@admins' and m.role = 'admin'
          and lower(m.owner_name) <> lower(n.actor) and lower(m.owner_name) <> lower(n.except_name)));
$$;
revoke execute on function public.push_targets(bigint) from public, anon, authenticated;
grant execute on function public.push_targets(bigint) to service_role;

-- ───────────── Daily reminder (runs hourly; fires at each workspace's local reminder hour) ─────────────
create function private.daily_reminders() returns void
language plpgsql security definer set search_path = public as $$
declare w record; o record; local_day date; head text; body text;
begin
  for w in select * from workspaces where extract(hour from now() at time zone timezone)::int = reminder_hour loop
    local_day := (now() at time zone w.timezone)::date;
    for o in
      select owner, count(*) filter (where due = local_day) as today_n, count(*) filter (where due < local_day) as late_n,
             string_agg(aid || ' ' || title, E'\n' order by priority, due) filter (where true) as lines, count(*) as n
      from tasks where workspace_id = w.id and status <> 'Closed' and due is not null and due <= local_day and owner <> ''
      group by owner
    loop
      if exists (select 1 from inbox where workspace_id = w.id and recipient = o.owner and kind = 'daily'
                 and (created_at at time zone w.timezone)::date = local_day) then continue; end if;
      head := concat_ws(' · ', case when o.today_n > 0 then o.today_n || ' due today' end, case when o.late_n > 0 then o.late_n || ' overdue' end);
      body := array_to_string((string_to_array(o.lines, E'\n'))[1:3], E'\n') || case when o.n > 3 then E'\n+' || (o.n - 3) || ' more' else '' end;
      insert into inbox (workspace_id, recipient, kind, title, body, link) values (w.id, o.owner, 'daily', head, body, '#/today');
    end loop;
  end loop;
end $$;

select cron.schedule('bgdx-daily-reminders', '0 * * * *', 'select private.daily_reminders()');
