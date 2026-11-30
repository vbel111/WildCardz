-- This setup can be rerun if an earlier SQL Editor run applied only part of it.
create schema if not exists wildcardz_private;

create table if not exists wildcardz_private.rooms (
  id uuid primary key default gen_random_uuid(),
  code text not null check (code ~ '^[A-HJ-NP-Z]{4}$'),
  host_id uuid not null,
  created_at timestamptz not null default now(),
  closed_at timestamptz,
  state jsonb not null default '{"game":null,"settings":null}'
);
create unique index if not exists wz_open_room_code on wildcardz_private.rooms (code) where closed_at is null;

create table if not exists wildcardz_private.members (
  room_id uuid not null references wildcardz_private.rooms on delete cascade,
  player_id uuid not null,
  name text not null,
  joined_at timestamptz not null default now(),
  seen_at timestamptz,
  removed boolean not null default false,
  primary key (room_id, player_id)
);

create table if not exists wildcardz_private.blocks (
  blocker_id uuid not null,
  blocked_id uuid not null,
  primary key (blocker_id, blocked_id)
);
create index if not exists wz_blocks_reverse on wildcardz_private.blocks (blocked_id, blocker_id);

create table if not exists wildcardz_private.answers (
  room_id uuid not null references wildcardz_private.rooms on delete cascade,
  round_key text not null,
  player_id uuid not null,
  answer text not null,
  primary key (room_id, round_key, player_id)
);

-- Review these two tables from the Supabase dashboard. Mobile roles cannot read them.
create table if not exists public.wz_moderation_reports (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  room_id uuid not null,
  reporter_id uuid not null,
  player_id uuid not null,
  kind text not null check (kind in ('player', 'answer')),
  content_key text not null,
  evidence text not null,
  reviewed_at timestamptz,
  unique (room_id, reporter_id, player_id, content_key)
);

create table if not exists public.wz_online_suspensions (
  player_id uuid primary key,
  suspended_until timestamptz not null
);

alter table public.wz_moderation_reports enable row level security;
alter table public.wz_online_suspensions enable row level security;
revoke all on public.wz_moderation_reports, public.wz_online_suspensions from public, anon, authenticated;

create or replace function wildcardz_private.clean(value text) returns text
language sql immutable set search_path = '' as $$
  select trim(regexp_replace(normalize(coalesce(value, ''), NFKC), '[[:space:]]+', ' ', 'g'));
$$;

create or replace function wildcardz_private.allowed(value text) returns boolean
language sql immutable set search_path = '' as $$
  select not (
    regexp_replace(lower(value), '[^[:alnum:]@!*]+', ' ', 'g')
      ~ '(^| )(f ?[u*] ?c ?k[[:alpha:]]*|sh[i1!]t[[:alpha:]]*|b[i1!]tch[[:alpha:]]*|c[u*]nt[[:alpha:]]*|n[i1!]gg[ae][[:alpha:]]*|f[a@]gg?[o0]t[[:alpha:]]*|wh[o0]re[[:alpha:]]*|sl[u*]t[[:alpha:]]*|r[a@]p(e|es|ist|ists)|kill yourself)( |$)'
    or value ~* '(https?://|www\.|[[:alnum:]_.+%-]+@[[:alnum:].-]+\.[[:alpha:]]{2,}|(^|[[:space:]])@[[:alnum:]_]{2,}|([0-9][ ().+-]*){7})'
    or value ~ U&'[\200B\200C\200D\202A-\202E\2066-\2069\FEFF]'
  );
$$;

create or replace function wildcardz_private.answer_key(value text) returns text
language sql immutable set search_path = '' as $$
  select regexp_replace(lower(value), '[^[:alnum:]]', '', 'g');
$$;

create or replace function wildcardz_private.suspended(player uuid) returns boolean
language sql stable set search_path = '' as $$
  select exists (select 1 from public.wz_online_suspensions s
                 where s.player_id = player and s.suspended_until > now());
$$;

create or replace function wildcardz_private.roster(room wildcardz_private.rooms) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', m.player_id, 'name', m.name,
    'host', m.player_id = room.host_id, 'joinedAt', extract(epoch from m.joined_at) * 1000)
    order by m.joined_at, m.player_id), '[]'::jsonb)
  from wildcardz_private.members m
  where m.room_id = room.id and not m.removed and m.seen_at > now() - interval '22 seconds'
    and not wildcardz_private.suspended(m.player_id);
$$;

create or replace function wildcardz_private.emit(room_id uuid, player_id uuid, kind text, payload jsonb) returns void
language sql set search_path = '' as $$
  select realtime.send(payload, kind, 'wz-online:' || room_id || ':' || player_id, true);
$$;

create or replace function wildcardz_private.publish(room wildcardz_private.rooms, kind text, payload jsonb) returns void
language plpgsql set search_path = '' as $$
declare recipient uuid;
begin
  for recipient in select (member->>'id')::uuid from jsonb_array_elements(wildcardz_private.roster(room)) member
  loop
    if kind <> 'state' or recipient <> room.host_id then
      if kind = 'state' and payload #>> '{game,kind}' = 'bluff' and payload #>> '{game,phase}' = 'write' then
        -- Other players see who is ready, but only their own answer during writing.
        perform wildcardz_private.emit(room.id, recipient, kind, jsonb_set(
          jsonb_set(payload, '{game,answer}', '""'), '{game,fakes}', coalesce((
            select jsonb_object_agg(key, case when key = recipient::text then value else '" "'::jsonb end)
            from jsonb_each(payload #> '{game,fakes}')
          ), '{}'::jsonb)));
      else
        perform wildcardz_private.emit(room.id, recipient, kind, payload);
      end if;
    end if;
  end loop;
end;
$$;

do $$
begin
  if not exists (
    select 1 from pg_policies where schemaname = 'realtime' and tablename = 'messages'
      and policyname = 'wz_receive_own_room_events'
  ) then
    create policy wz_receive_own_room_events on realtime.messages for select to authenticated
      using (extension = 'broadcast' and split_part(realtime.topic(), ':', 1) = 'wz-online'
        and split_part(realtime.topic(), ':', 3) = (select auth.uid())::text);
  end if;
end;
$$;

create or replace function public.wz_online_enter(p_code text, p_name text, p_host boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  player uuid := auth.uid();
  stage_name text := wildcardz_private.clean(p_name);
  room wildcardz_private.rooms;
begin
  if player is null then
    raise exception 'Online play is unavailable for this player.' using errcode = 'P0001';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(player::text, 0));
  if not exists (select 1 from auth.users where id = player) or wildcardz_private.suspended(player) then
    raise exception 'Online play is unavailable for this player.' using errcode = 'P0001';
  end if;
  if char_length(stage_name) not between 1 and 14 or not wildcardz_private.allowed(stage_name) then
    raise exception 'Choose a different stage name.' using errcode = 'P0001';
  end if;
  if p_code is null or p_code !~ '^[A-HJ-NP-Z]{4}$' then
    raise exception 'Check the room code and try again.' using errcode = 'P0001';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_code, 0));
  select * into room from wildcardz_private.rooms where code = p_code and closed_at is null for update;
  if found and (room.created_at < now() - interval '6 hours' or not exists (
    select 1 from wildcardz_private.members m where m.room_id = room.id and m.player_id = room.host_id
      and m.seen_at > now() - interval '22 seconds' and not wildcardz_private.suspended(m.player_id)
  )) then
    update wildcardz_private.rooms set closed_at = now() where id = room.id;
    room.id := null;
  end if;

  if p_host then
    if room.id is not null then
      raise exception 'Room code already in use.' using errcode = 'P0001';
    end if;
    insert into wildcardz_private.rooms (code, host_id) values (p_code, player) returning * into room;
  elsif room.id is null then
    raise exception 'That room is closed or the code is wrong.' using errcode = 'P0001';
  end if;

  if exists (select 1 from wildcardz_private.members m where m.room_id = room.id and m.player_id = player and m.removed) then
    raise exception 'You cannot rejoin this room.' using errcode = 'P0001';
  end if;
  if exists (
    select 1 from wildcardz_private.members m join wildcardz_private.blocks b
      on (b.blocker_id = player and b.blocked_id = m.player_id) or (b.blocked_id = player and b.blocker_id = m.player_id)
    where m.room_id = room.id and not m.removed and m.seen_at > now() - interval '22 seconds'
  ) then
    raise exception 'You cannot join this room.' using errcode = 'P0001';
  end if;
  if (select count(*) from wildcardz_private.members m where m.room_id = room.id
      and m.player_id <> player and not m.removed and m.seen_at > now() - interval '22 seconds') >= 12 then
    raise exception 'That room is full.' using errcode = 'P0001';
  end if;
  insert into wildcardz_private.members (room_id, player_id, name, seen_at)
    values (room.id, player, stage_name, now())
    on conflict (room_id, player_id) do update set name = excluded.name, seen_at = excluded.seen_at;
  return jsonb_build_object('id', room.id, 'playerId', player, 'name', stage_name);
end;
$$;

create or replace function public.wz_online_command(p_room uuid, p_kind text, p_data jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  player uuid := auth.uid();
  room wildcardz_private.rooms;
  member wildcardz_private.members;
  target uuid;
  current_round_key text;
  answer_text text;
  game jsonb;
  report_count integer;
  eligible_reports integer;
begin
  select * into room from wildcardz_private.rooms where id = p_room for update;
  select * into member from wildcardz_private.members where room_id = p_room and player_id = player;
  if member.player_id is null or member.removed or wildcardz_private.suspended(player) then
    raise exception 'You no longer have access to this room.' using errcode = 'P0001';
  end if;

  if p_kind = 'report' then
    select count(*) into report_count from public.wz_moderation_reports r
      where r.reporter_id = player and r.created_at > now() - interval '1 hour';
    if report_count >= 20 then
      raise exception 'Too many reports. Please contact support.' using errcode = 'P0001';
    end if;
    if p_data->>'kind' = 'player' then
      select count(*) into eligible_reports from wildcardz_private.members m
        where m.room_id = p_room and m.player_id = (p_data->>'target')::uuid and m.player_id <> player;
      insert into public.wz_moderation_reports (room_id, reporter_id, player_id, kind, content_key, evidence)
        select p_room, player, m.player_id, 'player', 'player', m.name from wildcardz_private.members m
        where m.room_id = p_room and m.player_id = (p_data->>'target')::uuid and m.player_id <> player
        on conflict do nothing;
    elsif p_data->>'kind' = 'answer' then
      select count(*) into eligible_reports from wildcardz_private.answers a
        where a.room_id = p_room and a.round_key = p_data->>'roundKey' and a.player_id <> player
          and wildcardz_private.answer_key(a.answer) = wildcardz_private.answer_key(p_data->>'text');
      insert into public.wz_moderation_reports (room_id, reporter_id, player_id, kind, content_key, evidence)
        select p_room, player, a.player_id, 'answer', a.round_key, a.answer from wildcardz_private.answers a
        where a.room_id = p_room and a.round_key = p_data->>'roundKey' and a.player_id <> player
          and wildcardz_private.answer_key(a.answer) = wildcardz_private.answer_key(p_data->>'text')
        on conflict do nothing;
    end if;
    if coalesce(eligible_reports, 0) = 0 then
      raise exception 'This content is no longer available to report.' using errcode = 'P0001';
    end if;
    return '{}'::jsonb;
  end if;

  if room.closed_at is not null or room.created_at < now() - interval '6 hours' then
    raise exception 'The room has closed.' using errcode = 'P0001';
  end if;
  if member.seen_at is null or (p_kind not in ('hello', 'sync', 'leave') and member.seen_at <= now() - interval '22 seconds') then
    raise exception 'You no longer have access to this room.' using errcode = 'P0001';
  end if;
  if p_kind <> 'leave' and player <> room.host_id and not exists (
    select 1 from wildcardz_private.members m where m.room_id = p_room and m.player_id = room.host_id
      and not m.removed and m.seen_at > now() - interval '22 seconds' and not wildcardz_private.suspended(m.player_id)
  ) then
    raise exception 'The host left, so the room has closed.' using errcode = 'P0001';
  end if;

  if p_kind = 'leave' then
    if player = room.host_id then
      perform wildcardz_private.publish(room, 'ended', '{"reason":"The host closed the room."}');
      update wildcardz_private.rooms set closed_at = now(), state = '{}' where id = p_room;
    else
      update wildcardz_private.members set seen_at = null where room_id = p_room and player_id = player;
    end if;
  elsif p_kind in ('remove', 'block') then
    target := (p_data->>'target')::uuid;
    if target = player or not exists (select 1 from wildcardz_private.members m where m.room_id = p_room and m.player_id = target)
       or (p_kind = 'remove' and player <> room.host_id) then
      raise exception 'This player action is unavailable.' using errcode = 'P0001';
    end if;
    if p_kind = 'block' then
      insert into wildcardz_private.blocks values (player, target) on conflict do nothing;
    end if;
    if player = room.host_id then
      update wildcardz_private.members set removed = true where room_id = p_room and player_id = target;
      perform wildcardz_private.emit(p_room, target, 'ended', '{"reason":"You were removed from this room."}');
    else
      update wildcardz_private.members set seen_at = null where room_id = p_room and player_id = player;
    end if;
  elsif p_kind in ('sync', 'hello') then
    if exists (
      select 1 from wildcardz_private.members m join wildcardz_private.blocks b
        on (b.blocker_id = player and b.blocked_id = m.player_id) or (b.blocked_id = player and b.blocker_id = m.player_id)
      where m.room_id = p_room and not m.removed and m.seen_at > now() - interval '22 seconds'
    ) then
      raise exception 'You no longer have access to this room.' using errcode = 'P0001';
    end if;
    update wildcardz_private.members set seen_at = now() where room_id = p_room and player_id = player;
    if p_kind = 'hello' and player <> room.host_id then
      perform wildcardz_private.emit(p_room, room.host_id, 'hello', '{}'::jsonb);
    end if;
  elsif p_kind = 'state' and player = room.host_id then
    game := p_data->'game';
    if octet_length(p_data::text) > 16000 then
      raise exception 'Invalid game state.' using errcode = 'P0001';
    end if;
    if exists (
      select 1 from (
        select game->>'prompt' as value union all select game->>'answer'
        union all select game #>> '{question,q}' union all select game #>> '{question,category}'
        union all select game #>> '{question,fact}'
        union all select jsonb_array_elements_text(game #> '{question,options}')
        union all select option->>'text' from jsonb_array_elements(game->'options') option
      ) visible_text where not wildcardz_private.allowed(visible_text.value)
    ) then
      raise exception 'This round contains text that cannot be shared.' using errcode = 'P0001';
    end if;
    if game->>'kind' = 'bluff' and (
      exists (select 1 from jsonb_each_text(game->'fakes') f where not exists (
        select 1 from wildcardz_private.answers a where a.room_id = p_room and a.round_key = game->>'roundKey'
          and a.player_id::text = f.key and a.answer = f.value
      )) or exists (select 1 from jsonb_array_elements(game->'options') opt where opt->>'real' = 'false' and not exists (
        select 1 from wildcardz_private.answers a where a.room_id = p_room and a.round_key = game->>'roundKey' and a.answer = opt->>'text'
      ))
    ) then
      raise exception 'Invalid Bluff answer.' using errcode = 'P0001';
    end if;
    update wildcardz_private.rooms set state = p_data where id = p_room;
    perform wildcardz_private.publish(room, 'state', p_data);
  elsif p_kind = 'action' then
    game := room.state->'game';
    current_round_key := game->>'roundKey';
    if current_round_key is null or current_round_key is distinct from p_data->>'roundKey' then
      raise exception 'This round is closed.' using errcode = 'P0001';
    end if;
    if p_data->>'type' = 'fake' then
      answer_text := wildcardz_private.clean(p_data->>'text');
      if game->>'kind' is distinct from 'bluff' or game->>'phase' is distinct from 'write' or game->>'deadline' is null
         or (game->>'deadline')::numeric < extract(epoch from clock_timestamp()) * 1000 then
        raise exception 'This Bluff round is closed.' using errcode = 'P0001';
      end if;
      if char_length(answer_text) not between 1 and 40 or wildcardz_private.answer_key(answer_text) = ''
         or not wildcardz_private.allowed(answer_text) then
        raise exception 'Try a different answer.' using errcode = 'P0001';
      end if;
      if wildcardz_private.answer_key(answer_text) = wildcardz_private.answer_key(game->>'answer') then
        raise exception 'You found the real answer! Write a fake one instead.' using errcode = 'P0001';
      end if;
      insert into wildcardz_private.answers values (p_room, current_round_key, player, answer_text) on conflict do nothing;
      select a.answer into answer_text from wildcardz_private.answers a
        where a.room_id = p_room and a.round_key = current_round_key and a.player_id = player;
      p_data := jsonb_build_object('type', 'fake', 'roundKey', current_round_key, 'text', answer_text);
    elsif p_data->>'type' = 'answer' and game->>'kind' = 'trivia' and game->>'phase' = 'question' and p_data->>'i' in ('0', '1', '2', '3') then
      p_data := jsonb_build_object('type', 'answer', 'roundKey', current_round_key, 'i', (p_data->>'i')::integer);
    elsif p_data->>'type' = 'vote' and game->>'kind' = 'bluff' and game->>'phase' = 'vote' and p_data->>'optionId' ~ '^[a-z0-9]{1,32}$' then
      p_data := jsonb_build_object('type', 'vote', 'roundKey', current_round_key, 'optionId', p_data->>'optionId');
    else
      raise exception 'Invalid game action.' using errcode = 'P0001';
    end if;
    if player <> room.host_id then
      perform wildcardz_private.emit(p_room, room.host_id, 'action', jsonb_build_object('from', player, 'action', p_data));
    end if;
    return p_data;
  else
    raise exception 'This room action is unavailable.' using errcode = 'P0001';
  end if;

  if p_kind in ('hello', 'leave', 'block', 'remove') and (p_kind <> 'leave' or player <> room.host_id) then
    perform wildcardz_private.publish(room, 'roster', wildcardz_private.roster(room));
  end if;
  return wildcardz_private.roster(room);
end;
$$;

create or replace function public.wz_online_delete_guest() returns void
language plpgsql security definer set search_path = '' as $$
declare
  player uuid := auth.uid();
  room wildcardz_private.rooms;
begin
  if player is null then return; end if;
  perform pg_advisory_xact_lock(hashtextextended(player::text, 0));
  if not exists (select 1 from auth.users where id = player and is_anonymous) then return; end if;
  for room in
    select r.* from wildcardz_private.rooms r
    where r.host_id = player or exists (
      select 1 from wildcardz_private.members m where m.room_id = r.id and m.player_id = player
    ) order by r.id for update
  loop
    if room.host_id = player then
      if room.closed_at is null then
        perform wildcardz_private.publish(room, 'ended', '{"reason":"The host closed the room."}');
      end if;
      delete from wildcardz_private.rooms where id = room.id;
    else
      if exists (select 1 from wildcardz_private.answers a where a.room_id = room.id and a.player_id = player) then
        update wildcardz_private.rooms set state = '{}' where id = room.id;
      end if;
      delete from wildcardz_private.answers where room_id = room.id and player_id = player;
      delete from wildcardz_private.members where room_id = room.id and player_id = player;
      if room.closed_at is null then
        perform wildcardz_private.emit(room.id, room.host_id, 'player_deleted', jsonb_build_object('target', player));
        perform wildcardz_private.publish(room, 'roster', wildcardz_private.roster(room));
      end if;
    end if;
  end loop;
  delete from wildcardz_private.blocks where blocker_id = player or blocked_id = player;
  delete from public.wz_moderation_reports where reporter_id = player or player_id = player;
  delete from public.wz_online_suspensions where player_id = player;
  delete from auth.users where id = player and is_anonymous;
end;
$$;

revoke all on function public.wz_online_enter(text, text, boolean) from public, anon, authenticated;
revoke all on function public.wz_online_command(uuid, text, jsonb) from public, anon, authenticated;
revoke all on function public.wz_online_delete_guest() from public, anon, authenticated;
grant execute on function public.wz_online_enter(text, text, boolean), public.wz_online_command(uuid, text, jsonb) to authenticated;
grant execute on function public.wz_online_delete_guest() to authenticated;

notify pgrst, 'reload schema';
