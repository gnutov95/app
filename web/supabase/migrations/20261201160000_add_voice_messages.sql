alter table public.messages add column audio_path text;
alter table public.messages drop constraint messages_check, add constraint messages_content_check check (
  (photo_path is null and audio_path is null and body is not null and length(trim(body)) between 1 and 4000)
  or (body is null and audio_path is null and photo_path is not null
      and photo_path = sender::text || '/' || chat_id::text || '/' || id::text || '.jpg')
  or (body is null and photo_path is null and audio_path is not null
      and audio_path in (
        sender::text || '/' || chat_id::text || '/' || id::text || '.m4a',
        sender::text || '/' || chat_id::text || '/' || id::text || '.webm',
        sender::text || '/' || chat_id::text || '/' || id::text || '.ogg'
      ))
);
grant insert (audio_path) on public.messages to authenticated;
create index messages_audio_path on public.messages (audio_path) where audio_path is not null;

create schema messenger_private;
grant usage on schema messenger_private to authenticated;
create function messenger_private.own_uploaded_voice(path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select split_part(path, '/', 1) = auth.uid()::text and exists (
    select 1 from storage.objects where bucket_id = 'messenger-voice' and name = path
  );
$$;
revoke all on function messenger_private.own_uploaded_voice(text) from public, anon, authenticated;
grant execute on function messenger_private.own_uploaded_voice(text) to authenticated;

alter policy send_messages on public.messages with check (
  sender = (select auth.uid())
  and exists (
    select 1 from public.chats c
    where c.id = messages.chat_id
      and (select auth.uid()) in (c.first_user, c.second_user)
  )
  and (photo_path is null or public.own_uploaded_photo(photo_path))
  and (audio_path is null or messenger_private.own_uploaded_voice(audio_path))
);

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('messenger-voice', 'messenger-voice', false, 5242880, array['audio/mp4', 'audio/webm', 'audio/ogg']);

create policy upload_chat_voice on storage.objects for insert to authenticated
  with check (bucket_id = 'messenger-voice'
    and (storage.foldername(objects.name))[1] = (select auth.uid())::text
    and objects.name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}\.(m4a|webm|ogg)$'
    and exists (
      select 1 from public.chats c
      where c.id::text = (storage.foldername(objects.name))[2]
        and (select auth.uid()) in (c.first_user, c.second_user)
    ));

create policy download_chat_voice on storage.objects for select to authenticated
  using (bucket_id = 'messenger-voice'
    and exists (
      select 1 from public.chats c
      where c.id::text = (storage.foldername(objects.name))[2]
        and (select auth.uid()) in (c.first_user, c.second_user)
    )
    and ((storage.foldername(objects.name))[1] = (select auth.uid())::text
      or exists (select 1 from public.messages m where m.audio_path = objects.name)));

create policy discard_unsent_chat_voice on storage.objects for delete to authenticated
  using (bucket_id = 'messenger-voice'
    and (storage.foldername(objects.name))[1] = (select auth.uid())::text
    and exists (
      select 1 from public.chats c
      where c.id::text = (storage.foldername(objects.name))[2]
        and (select auth.uid()) in (c.first_user, c.second_user)
    )
    and not exists (select 1 from public.messages m where m.audio_path = objects.name));
