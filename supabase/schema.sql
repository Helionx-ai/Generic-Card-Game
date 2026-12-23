create table if not exists public.trio_profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  callsign text,
  elo integer not null default 1200,
  wins integer not null default 0,
  games_played integer not null default 0,
  shards integer not null default 75,
  owned_cosmetics text[] not null default array['name-default']::text[],
  equipped_name text not null default 'name-default',
  equipped_badge text not null default '',
  equipped_back text not null default '',
  accuracy numeric(5,2) not null default 0,
  best_combo integer not null default 0,
  play_time_seconds integer not null default 0,
  updated_at timestamptz not null default now()
);

alter table public.trio_profiles add column if not exists shards integer not null default 75;
alter table public.trio_profiles add column if not exists owned_cosmetics text[] not null default array['name-default']::text[];
alter table public.trio_profiles add column if not exists equipped_name text not null default 'name-default';
alter table public.trio_profiles add column if not exists equipped_badge text not null default '';
alter table public.trio_profiles add column if not exists equipped_back text not null default '';
alter table public.trio_profiles add column if not exists accuracy numeric(5,2) not null default 0;
alter table public.trio_profiles add column if not exists best_combo integer not null default 0;
alter table public.trio_profiles add column if not exists play_time_seconds integer not null default 0;

create or replace function public.handle_new_trio_user()
returns trigger language plpgsql security definer set search_path=public as $$
begin
  insert into public.trio_profiles(id,callsign)
  values(new.id,coalesce(new.raw_user_meta_data->>'callsign','Player_'||substr(new.id::text,1,8)))
  on conflict(id) do nothing;
  return new;
end $$;
drop trigger if exists on_auth_user_created_trio on auth.users;
create trigger on_auth_user_created_trio
after insert on auth.users for each row execute function public.handle_new_trio_user();

create table if not exists public.trio_daily_scores (
  player_id uuid not null references auth.users(id) on delete cascade,
  day date not null default (timezone('utc', now()))::date,
  elo_delta integer not null default 0,
  wins integer not null default 0,
  games_played integer not null default 0,
  primary key(player_id, day)
);
alter table public.trio_daily_scores enable row level security;
drop policy if exists "daily scores readable" on public.trio_daily_scores;
create policy "daily scores readable" on public.trio_daily_scores for select using (true);

alter table public.trio_profiles enable row level security;
create policy "profiles are readable" on public.trio_profiles for select using (true);
drop policy if exists "users update own profile" on public.trio_profiles;

create table if not exists public.rooms (
  id text primary key,
  name text not null,
  host_id uuid not null references auth.users(id),
  max_seats integer not null check(max_seats between 3 and 6),
  is_private boolean not null default false,
  status text not null default 'WAITING' check(status in ('WAITING','IN_PROGRESS','FULL','CLOSED')),
  updated_at timestamptz not null default now()
);
alter table public.rooms enable row level security;
drop policy if exists "rooms readable" on public.rooms;
create policy "rooms readable" on public.rooms for select using (not is_private or auth.uid()=host_id);
drop policy if exists "hosts manage rooms" on public.rooms;
create policy "hosts manage rooms" on public.rooms for all using (auth.uid()=host_id) with check(auth.uid()=host_id);

create table if not exists public.matches (
  id uuid primary key default gen_random_uuid(),
  round_id text not null unique,
  room_id text,
  host_id uuid references auth.users(id),
  winner_id uuid references auth.users(id),
  commit_hash text not null,
  canonical jsonb not null,
  status text not null default 'completed',
  created_by uuid not null references auth.users(id),
  completed_at timestamptz not null default now()
);
alter table public.matches enable row level security;
drop policy if exists "matches readable" on public.matches;
create policy "matches readable" on public.matches for select using (
  auth.uid()=created_by or auth.uid()=host_id or auth.uid()=winner_id
);

create table if not exists public.round_audit_logs (
  id uuid primary key default gen_random_uuid(),
  round_id text not null,
  player_id uuid not null references auth.users(id),
  score integer,
  won boolean not null default false,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique(round_id, player_id)
);
alter table public.round_audit_logs enable row level security;
drop policy if exists "audit own rows" on public.round_audit_logs;
create policy "audit own rows" on public.round_audit_logs for select using (auth.uid()=player_id);

create or replace function public.upsert_callsign(p_callsign text)
returns public.trio_profiles language plpgsql security definer set search_path=public as $$
declare result public.trio_profiles;
begin
  insert into public.trio_profiles(id,callsign) values(auth.uid(),p_callsign)
  on conflict(id) do update set callsign=excluded.callsign,updated_at=now()
  returning * into result;
  return result;
end $$;

create or replace function public.record_trio_round(p_won boolean,p_delta integer)
returns public.trio_profiles language plpgsql security definer set search_path=public as $$
declare result public.trio_profiles;
begin
  insert into public.trio_profiles(id,wins,games_played,elo,shards) values(auth.uid(),case when p_won then 1 else 0 end,1,greatest(100,1200+coalesce(p_delta,0)),75)
  on conflict(id) do update set wins=trio_profiles.wins+case when p_won then 1 else 0 end,games_played=trio_profiles.games_played+1,
    elo=greatest(100,trio_profiles.elo+coalesce(p_delta,0)),shards=trio_profiles.shards+(case when p_won then 30 else 10 end),updated_at=now()
  returning * into result;
  insert into public.trio_daily_scores(player_id,day,elo_delta,wins,games_played)
    values(auth.uid(),(timezone('utc',now()))::date,coalesce(p_delta,0),case when p_won then 1 else 0 end,1)
  on conflict(player_id,day) do update set
    elo_delta=trio_daily_scores.elo_delta+excluded.elo_delta,
    wins=trio_daily_scores.wins+excluded.wins,
    games_played=trio_daily_scores.games_played+excluded.games_played;
  return result;
end $$;

create or replace function public.purchase_cosmetic(p_item text)
returns public.trio_profiles language plpgsql security definer set search_path=public as $$
declare
  price integer;
  result public.trio_profiles;
begin
  price := case p_item
    when 'name-cyan' then 120 when 'name-pink' then 120 when 'name-gold' then 180
    when 'gradient-candy' then 260 when 'gradient-sun' then 260 when 'gradient-mint' then 260
    when 'badge-star' then 90 when 'badge-crown' then 220
    when 'card-back-neon' then 300 when 'card-back-sunset' then 300
    else null end;
  if price is null then raise exception 'Unknown cosmetic'; end if;
  update public.trio_profiles set shards=shards-price,owned_cosmetics=array_append(owned_cosmetics,p_item),updated_at=now()
    where id=auth.uid() and shards>=price and not (p_item=any(owned_cosmetics))
    returning * into result;
  if result.id is null then raise exception 'Cosmetic unavailable'; end if;
  return result;
end $$;

create or replace function public.equip_cosmetic(p_item text)
returns public.trio_profiles language plpgsql security definer set search_path=public as $$
declare result public.trio_profiles;
begin
  if not exists(select 1 from public.trio_profiles where id=auth.uid() and p_item=any(owned_cosmetics)) then raise exception 'Cosmetic not owned'; end if;
  update public.trio_profiles set
    equipped_name=case when p_item like 'name-%' or p_item like 'gradient-%' then p_item else equipped_name end,
    equipped_badge=case when p_item like 'badge-%' then p_item else equipped_badge end,
    equipped_back=case when p_item like 'card-back-%' then p_item else equipped_back end,
    updated_at=now()
    where id=auth.uid()
    returning * into result;
  return result;
end $$;

revoke all on function public.upsert_callsign(text) from public;
grant execute on function public.upsert_callsign(text) to authenticated;
revoke all on function public.record_trio_round(boolean,integer) from public;
grant execute on function public.record_trio_round(boolean,integer) to authenticated;
revoke all on function public.purchase_cosmetic(text) from public;
grant execute on function public.purchase_cosmetic(text) to authenticated;
revoke all on function public.equip_cosmetic(text) from public;
grant execute on function public.equip_cosmetic(text) to authenticated;
