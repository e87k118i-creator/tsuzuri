create table diary.sections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  entry_id uuid not null,
  import_id uuid not null,
  heading text not null check (char_length(btrim(heading)) between 1 and 120),
  body text not null default '' check (char_length(body) <= 20000),
  created_at timestamptz not null default now(),
  foreign key (user_id, entry_id) references diary.entries(user_id, id) on delete cascade,
  unique (user_id, import_id),
  unique (user_id, entry_id, id)
);
alter table diary.sections enable row level security;
create policy tsuzuri_sections_read on diary.sections for select to authenticated
  using (user_id = (select auth.uid()));
create policy tsuzuri_sections_add on diary.sections for insert to authenticated
  with check (user_id = (select auth.uid()));
grant select on diary.sections to authenticated;
grant insert (user_id, entry_id, import_id, heading, body) on diary.sections to authenticated;
grant insert (user_id, entry_date) on diary.entries to authenticated;

alter table diary.attachments
  add column section_id uuid,
  add column display_order integer not null default 0 check (display_order >= 0),
  add constraint tsuzuri_attachment_section foreign key (user_id, entry_id, section_id)
    references diary.sections(user_id, entry_id, id) on delete cascade,
  add constraint tsuzuri_attachment_path check (section_id is null or (
    object_path ~ ('^' || user_id || '/' || section_id || '/[0-9a-f]{64}$')
    and char_length(caption) <= 300
  ));
create index tsuzuri_attachments_by_section
  on diary.attachments (user_id, entry_id, section_id, display_order, created_at);

grant select on diary.attachments to authenticated;
grant insert (user_id, entry_id, section_id, object_path, caption, display_order),
  update (caption), delete on diary.attachments to authenticated;

create policy tsuzuri_attachment_add on diary.attachments as restrictive for insert to authenticated
  with check (section_id is not null);
create policy tsuzuri_attachment_edit on diary.attachments as restrictive for update to authenticated
  using (section_id is not null) with check (section_id is not null);
create policy tsuzuri_attachment_remove on diary.attachments as restrictive for delete to authenticated
  using (section_id is not null);

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('tsuzuri-private', 'tsuzuri-private', false, 12582912,
  array['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

create policy tsuzuri_media_read on storage.objects for select to authenticated
  using (bucket_id = 'tsuzuri-private' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy tsuzuri_media_insert on storage.objects for insert to authenticated
  with check (
    bucket_id = 'tsuzuri-private'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and exists (select 1 from diary.attachments a
      where a.user_id = (select auth.uid()) and a.section_id is not null and a.object_path = name)
  );
create policy tsuzuri_media_delete on storage.objects for delete to authenticated
  using (bucket_id = 'tsuzuri-private' and (storage.foldername(name))[1] = (select auth.uid())::text);

create function public.tsuzuri_add_section(p_date date, p_import_id uuid, p_heading text, p_body text)
returns uuid language plpgsql security invoker set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  diary_id uuid;
  section diary.sections;
begin
  insert into diary.entries (user_id, entry_date) values (owner_id, p_date)
    on conflict (user_id, entry_date) do nothing;
  select id into strict diary_id from diary.entries where user_id = owner_id and entry_date = p_date;
  insert into diary.sections (user_id, entry_id, import_id, heading, body)
    values (owner_id, diary_id, p_import_id, p_heading, p_body)
    on conflict (user_id, import_id) do nothing;
  select * into strict section from diary.sections where user_id = owner_id and import_id = p_import_id;
  if section.entry_id <> diary_id or section.heading <> p_heading or section.body <> p_body then
    raise exception 'Import ID already used with different diary content';
  end if;
  return section.id;
end;
$$;

create function public.tsuzuri_day_sections(p_date date)
returns table(id uuid, heading text, body text, images jsonb)
language sql stable security invoker set search_path = '' as $$
  select s.id, s.heading, s.body, coalesce((
    select jsonb_agg(jsonb_build_object('id', a.id, 'path', a.object_path, 'caption', a.caption,
      'created_at', a.created_at, 'display_order', a.display_order)
      order by a.display_order, a.created_at, a.id)
    from diary.attachments a where a.user_id = s.user_id and a.entry_id = s.entry_id and a.section_id = s.id
  ), '[]'::jsonb)
  from diary.entries e join diary.sections s on (s.user_id, s.entry_id) = (e.user_id, e.id)
  where e.user_id = (select auth.uid()) and e.entry_date = p_date
  order by s.created_at, s.id;
$$;

create function public.tsuzuri_read_journal(p_start date, p_end date)
returns table(entry_date date, body text, status text, tags text[])
language sql stable security invoker set search_path = '' as $$
  select e.entry_date, concat_ws(E'\n\n', nullif(e.body, ''), (
    select string_agg(concat_ws(E'\n', s.heading, nullif(s.body, '')), E'\n\n' order by s.created_at, s.id)
    from diary.sections s where s.user_id = e.user_id and s.entry_id = e.id
  )), e.status, e.tags
  from diary.entries e where e.user_id = (select auth.uid()) and e.entry_date between p_start and p_end
  order by e.entry_date desc;
$$;

create function public.tsuzuri_reserve_image(p_section uuid, p_sha text, p_caption text, p_order integer)
returns text language plpgsql security invoker set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  diary_id uuid;
  image_path text := owner_id || '/' || p_section || '/' || p_sha;
begin
  select entry_id into strict diary_id from diary.sections where user_id = owner_id and id = p_section;
  insert into diary.attachments (user_id, entry_id, section_id, object_path, caption, display_order)
    values (owner_id, diary_id, p_section, image_path, p_caption, p_order)
    on conflict (object_path) do nothing;
  return image_path;
end;
$$;

create function public.tsuzuri_caption_image(p_image uuid, p_caption text)
returns boolean language sql security invoker set search_path = '' as $$
  with changed as (
    update diary.attachments set caption = p_caption
      where id = p_image and user_id = (select auth.uid()) and section_id is not null returning id
  ) select exists (select 1 from changed);
$$;

create function public.tsuzuri_forget_image(p_image uuid)
returns boolean language sql security invoker set search_path = '' as $$
  with removed as (
    delete from diary.attachments where id = p_image and user_id = (select auth.uid())
      and section_id is not null returning id
  ) select exists (select 1 from removed);
$$;

revoke execute on function public.tsuzuri_add_section(date, uuid, text, text),
  public.tsuzuri_day_sections(date), public.tsuzuri_read_journal(date, date),
  public.tsuzuri_reserve_image(uuid, text, text, integer), public.tsuzuri_caption_image(uuid, text),
  public.tsuzuri_forget_image(uuid) from public, anon;
grant execute on function public.tsuzuri_add_section(date, uuid, text, text),
  public.tsuzuri_day_sections(date), public.tsuzuri_read_journal(date, date),
  public.tsuzuri_reserve_image(uuid, text, text, integer), public.tsuzuri_caption_image(uuid, text),
  public.tsuzuri_forget_image(uuid) to authenticated;
