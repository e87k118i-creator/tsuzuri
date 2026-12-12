create table diary.voice_grants (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  expires_at timestamptz not null default now() + interval '90 days'
);
create index tsuzuri_voice_grants_user on diary.voice_grants (user_id);
alter table diary.voice_grants enable row level security;

create table diary.voice_credentials (
  hash text primary key check (hash ~ '^[a-f0-9]{64}$'),
  grant_id uuid not null references diary.voice_grants(id) on delete cascade,
  kind text not null check (kind in ('code', 'access', 'refresh')),
  expires_at timestamptz not null,
  redirect_uri text,
  challenge text
);
create index tsuzuri_voice_credentials_grant on diary.voice_credentials (grant_id);
alter table diary.voice_credentials enable row level security;
revoke all on diary.voice_grants, diary.voice_credentials from public, anon, authenticated;
grant usage on schema diary to service_role;
grant select, insert, delete on diary.voice_grants, diary.voice_credentials to service_role;

create function public.tsuzuri_voice_issue(p_owner uuid, p_code text, p_redirect text, p_challenge text)
returns void language plpgsql security invoker set search_path = '' as $$
declare new_grant uuid;
begin
  delete from diary.voice_grants where user_id = p_owner and expires_at <= now();
  insert into diary.voice_grants (user_id) values (p_owner) returning id into new_grant;
  insert into diary.voice_credentials (hash, grant_id, kind, expires_at, redirect_uri, challenge)
    values (p_code, new_grant, 'code', now() + interval '5 minutes', p_redirect, p_challenge);
end;
$$;

create function public.tsuzuri_voice_exchange(p_old text, p_kind text, p_redirect text, p_challenge text, p_access text, p_refresh text)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare active_grant uuid;
begin
  if p_kind not in ('code', 'refresh') then return false; end if;
  delete from diary.voice_credentials c using diary.voice_grants g
  where c.hash = p_old and c.kind = p_kind and c.expires_at > now()
    and g.id = c.grant_id and g.expires_at > now()
    and (p_kind = 'refresh' or (c.redirect_uri = p_redirect and c.challenge = p_challenge))
  returning c.grant_id into active_grant;
  if not found then return false; end if;
  delete from diary.voice_credentials where grant_id = active_grant and expires_at <= now();
  insert into diary.voice_credentials (hash, grant_id, kind, expires_at) values
    (p_access, active_grant, 'access', now() + interval '1 hour'),
    (p_refresh, active_grant, 'refresh', now() + interval '90 days');
  return true;
end;
$$;

create function public.tsuzuri_voice_owner(p_token text)
returns uuid language sql stable security invoker set search_path = '' as $$
  select g.user_id from diary.voice_credentials c join diary.voice_grants g on g.id = c.grant_id
  where c.hash = p_token and c.kind = 'access' and c.expires_at > now() and g.expires_at > now();
$$;

create function public.tsuzuri_voice_revoke(p_owner uuid)
returns void language sql security invoker set search_path = '' as $$
  delete from diary.voice_grants where user_id = p_owner;
$$;

create function public.tsuzuri_voice_status(p_owner uuid)
returns boolean language sql stable security invoker set search_path = '' as $$
  select exists (
    select 1 from diary.voice_grants g join diary.voice_credentials c on c.grant_id = g.id
      where g.user_id = p_owner and g.expires_at > now() and c.kind in ('access', 'refresh') and c.expires_at > now()
  );
$$;

grant select on diary.entries, diary.sections, diary.attachments to service_role;
grant insert (user_id, entry_date) on diary.entries to service_role;
grant insert (user_id, entry_id, import_id, heading, body) on diary.sections to service_role;
grant insert (user_id, entry_id, section_id, object_path, caption, display_order) on diary.attachments to service_role;

create function public.tsuzuri_voice_append(p_token text, p_date date, p_import_id uuid, p_heading text, p_body text)
returns uuid language plpgsql security invoker set search_path = '' as $$
declare
  owner_id uuid := public.tsuzuri_voice_owner(p_token);
  diary_id uuid;
  saved diary.sections;
begin
  if owner_id is null then raise exception 'Unauthorized'; end if;
  insert into diary.entries (user_id, entry_date) values (owner_id, p_date)
    on conflict (user_id, entry_date) do nothing;
  select id into strict diary_id from diary.entries where user_id = owner_id and entry_date = p_date;
  insert into diary.sections (user_id, entry_id, import_id, heading, body)
    values (owner_id, diary_id, p_import_id, p_heading, p_body)
    on conflict (user_id, import_id) do nothing;
  select * into strict saved from diary.sections where user_id = owner_id and import_id = p_import_id;
  if saved.entry_id <> diary_id or saved.heading <> p_heading or saved.body <> p_body then
    raise exception 'Conflicting retry';
  end if;
  return saved.id;
end;
$$;

create function public.tsuzuri_voice_reserve(p_token text, p_section uuid, p_sha text, p_caption text, p_order integer)
returns text language plpgsql security invoker set search_path = '' as $$
declare
  owner_id uuid := public.tsuzuri_voice_owner(p_token);
  diary_id uuid;
  image_path text := owner_id || '/' || p_section || '/' || p_sha;
begin
  if owner_id is null then raise exception 'Unauthorized'; end if;
  select entry_id into strict diary_id from diary.sections where user_id = owner_id and id = p_section;
  insert into diary.attachments (user_id, entry_id, section_id, object_path, caption, display_order)
    values (owner_id, diary_id, p_section, image_path, p_caption, p_order)
    on conflict (object_path) do nothing;
  return image_path;
end;
$$;

revoke execute on function public.tsuzuri_voice_issue(uuid, text, text, text),
  public.tsuzuri_voice_exchange(text, text, text, text, text, text), public.tsuzuri_voice_owner(text),
  public.tsuzuri_voice_revoke(uuid), public.tsuzuri_voice_status(uuid),
  public.tsuzuri_voice_append(text, date, uuid, text, text), public.tsuzuri_voice_reserve(text, uuid, text, text, integer)
  from public, anon, authenticated;
grant execute on function public.tsuzuri_voice_issue(uuid, text, text, text),
  public.tsuzuri_voice_exchange(text, text, text, text, text, text), public.tsuzuri_voice_owner(text),
  public.tsuzuri_voice_revoke(uuid), public.tsuzuri_voice_status(uuid),
  public.tsuzuri_voice_append(text, date, uuid, text, text), public.tsuzuri_voice_reserve(text, uuid, text, text, integer)
  to service_role;

create table diary.voice_redirects (uri text primary key);
alter table diary.voice_redirects enable row level security;
revoke all on diary.voice_redirects from public, anon, authenticated;
grant select on diary.voice_redirects to service_role;

create function public.tsuzuri_voice_is_redirect(p_uri text)
returns boolean language sql stable security invoker set search_path = '' as $$
  select exists (select 1 from diary.voice_redirects where uri = p_uri);
$$;

revoke execute on function public.tsuzuri_voice_is_redirect(text) from public, anon, authenticated;
grant execute on function public.tsuzuri_voice_is_redirect(text) to service_role;
