begin;

create table public.profiles (
  id uuid primary key references auth.users on delete cascade,
  username text not null unique check (username ~ '^[a-z0-9_]{3,24}$')
);
create table public.chats (
  id uuid primary key default gen_random_uuid(),
  first_user uuid not null references public.profiles on delete cascade,
  second_user uuid not null references public.profiles on delete cascade,
  first_name text not null,
  second_name text not null,
  updated_at timestamptz not null default now(),
  unique (first_user, second_user),
  check (first_user < second_user)
);
create table public.messages (
  id uuid primary key,
  chat_id uuid not null references public.chats on delete cascade,
  sender uuid not null references public.profiles on delete cascade,
  body text,
  photo_path text,
  created_at timestamptz not null default now(),
  check (
    (photo_path is null and body is not null and length(trim(body)) between 1 and 4000)
    or (body is null and photo_path is not null and photo_path = sender::text || '/' || chat_id::text || '/' || id::text || '.jpg')
  )
);
create index chats_first_user on public.chats (first_user);
create index chats_second_user on public.chats (second_user);
create index messages_by_chat on public.messages (chat_id, created_at desc, id desc);
create table public.push_devices (
  endpoint text primary key,
  user_id uuid not null references public.profiles on delete cascade,
  p256dh text not null,
  auth text not null,
  check (length(endpoint) <= 1500 and length(p256dh) between 60 and 120 and length(auth) between 16 and 40)
);
create index push_devices_by_user on public.push_devices (user_id);
create table public.push_sent (
  message_id uuid primary key references public.messages on delete cascade
);

alter table public.profiles enable row level security;
alter table public.chats enable row level security;
alter table public.messages enable row level security;
alter table public.push_devices enable row level security;
alter table public.push_sent enable row level security;
revoke all on public.profiles, public.chats, public.messages, public.push_devices, public.push_sent from anon, authenticated;
grant select on public.profiles, public.chats, public.messages to authenticated;
grant insert (id, chat_id, sender, body, photo_path) on public.messages to authenticated;
grant select, insert, delete on public.push_devices to authenticated;
grant all on public.profiles, public.chats, public.messages, public.push_devices, public.push_sent to service_role;
create policy own_profile on public.profiles for select to authenticated using (id = (select auth.uid()));
create policy chat_members on public.chats for select to authenticated
  using ((select auth.uid()) in (first_user, second_user));
create policy read_messages on public.messages for select to authenticated
  using (exists (
    select 1 from public.chats c
    where c.id = messages.chat_id
      and (select auth.uid()) in (c.first_user, c.second_user)
  ));
create function public.own_uploaded_photo(path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select split_part(path, '/', 1) = auth.uid()::text and exists (
    select 1 from storage.objects where bucket_id = 'messenger-photos' and name = path
  );
$$;
revoke all on function public.own_uploaded_photo(text) from public, anon, authenticated;
grant execute on function public.own_uploaded_photo(text) to authenticated;
create policy send_messages on public.messages for insert to authenticated
  with check (
    sender = (select auth.uid())
    and exists (
    select 1 from public.chats c
    where c.id = messages.chat_id
      and (select auth.uid()) in (c.first_user, c.second_user)
  )
    and (photo_path is null or public.own_uploaded_photo(photo_path))
  );
create policy read_devices on public.push_devices for select to authenticated using (user_id = (select auth.uid()));
create policy add_devices on public.push_devices for insert to authenticated with check (user_id = (select auth.uid()));
create policy remove_devices on public.push_devices for delete to authenticated using (user_id = (select auth.uid()));

create function public.claim_username(chosen text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not exists (
    select 1 from auth.users where id = auth.uid() and email_confirmed_at is not null
  ) then raise exception 'Подтвердите почту.'; end if;
  if chosen is null or chosen !~ '^[a-z0-9_]{3,24}$' then
    raise exception 'Используйте 3–24 латинские буквы, цифры или подчёркивания.';
  end if;
  insert into public.profiles (id, username) values (auth.uid(), chosen)
    on conflict (id) do nothing;
exception when unique_violation then
  raise exception 'Это имя уже занято.';
end;
$$;

create function public.open_chat(chosen text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  mine public.profiles%rowtype;
  peer public.profiles%rowtype;
  chat_id uuid;
begin
  select * into mine from public.profiles where id = auth.uid();
  select * into peer from public.profiles where username = chosen;
  if mine.id is null or peer.id is null or mine.id = peer.id then
    raise exception 'Собеседник не найден.';
  end if;
  insert into public.chats (first_user, second_user, first_name, second_name)
  values (
    least(mine.id, peer.id), greatest(mine.id, peer.id),
    case when mine.id < peer.id then mine.username else peer.username end,
    case when mine.id < peer.id then peer.username else mine.username end
  ) on conflict (first_user, second_user) do nothing
  returning id into chat_id;
  if chat_id is null then
    select id into chat_id from public.chats
    where first_user = least(mine.id, peer.id) and second_user = greatest(mine.id, peer.id);
  end if;
  return chat_id;
end;
$$;

create function public.update_chat_timestamp() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.chats set updated_at = new.created_at where id = new.chat_id and updated_at < new.created_at;
  return new;
end;
$$;
create trigger update_chat_timestamp after insert on public.messages
for each row execute function public.update_chat_timestamp();
revoke all on function public.claim_username(text), public.open_chat(text), public.update_chat_timestamp()
  from public, anon, authenticated;
grant execute on function public.claim_username(text), public.open_chat(text) to authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('messenger-photos', 'messenger-photos', false, 5242880, array['image/jpeg']);

create policy upload_chat_photo on storage.objects for insert to authenticated
  with check (bucket_id = 'messenger-photos'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}\.jpg$'
    and exists (
      select 1 from public.chats c
      where c.id::text = (storage.foldername(objects.name))[2]
        and (select auth.uid()) in (c.first_user, c.second_user)
    ));
create policy download_chat_photo on storage.objects for select to authenticated
  using (bucket_id = 'messenger-photos'
    and exists (
      select 1 from public.chats c
      where c.id::text = (storage.foldername(objects.name))[2]
        and (select auth.uid()) in (c.first_user, c.second_user)
    )
    and ((storage.foldername(name))[1] = (select auth.uid())::text
      or exists (select 1 from public.messages m where m.photo_path = objects.name)));

alter publication supabase_realtime add table public.chats, public.messages;
commit;
