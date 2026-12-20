-- Service-key-only helpers to manage private settings without exposing the private schema.
create function public.admin_set_config(p_key text, p_value text) returns void
language sql security definer set search_path = public as $$
  insert into private.config (key, value) values (p_key, p_value) on conflict (key) do update set value = excluded.value;
$$;

create function public.admin_link_sheet(p_workspace uuid, p_url text, p_secret text, p_mode text default 'two_way')
returns void language sql security definer set search_path = public as $$
  insert into private.sheet_links (workspace_id, apps_script_url, secret, mode) values (p_workspace, p_url, p_secret, p_mode)
  on conflict (workspace_id) do update set apps_script_url = excluded.apps_script_url, secret = excluded.secret, mode = excluded.mode, enabled = true;
$$;

create function public.admin_sheet_mode(p_workspace uuid, p_mode text) returns void
language sql security definer set search_path = public as $$
  update private.sheet_links set mode = p_mode where workspace_id = p_workspace;
$$;

-- Recent pg_net responses, for diagnosing webhook delivery.
create function public.admin_net_log(p_limit int default 20)
returns table (id bigint, status_code int, error_msg text, created timestamptz) language sql security definer set search_path = public, net as $$
  select id, status_code, error_msg, created from net._http_response order by id desc limit p_limit;
$$;

revoke execute on function public.admin_set_config(text, text), public.admin_link_sheet(uuid, text, text, text),
  public.admin_sheet_mode(uuid, text), public.admin_net_log(int) from public, anon, authenticated;
grant execute on function public.admin_set_config(text, text), public.admin_link_sheet(uuid, text, text, text),
  public.admin_sheet_mode(uuid, text), public.admin_net_log(int) to service_role;
