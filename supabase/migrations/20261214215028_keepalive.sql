-- Keep-alive for the free Supabase plan, which pauses a project after 7 days
-- with no activity. A scheduled GitHub job calls public.keepalive() every few
-- days. The call reads no patient data and returns one yes/no answer: has any
-- real client agency signed in during the last 7 days? Once one has, the job
-- turns itself off, because real use keeps the project awake.
--
-- Sign-ins by internal_users (the founder and test accounts) and anything in
-- internal_agencies (demo accounts) do not count as real clients. To add one:
--   insert into public.internal_users (user_id, note) values ('<user id>', 'test');
--   insert into public.internal_agencies (agency_id, note) values ('<agency id>', 'demo');

create table public.internal_users (
  user_id  uuid primary key references auth.users (id) on delete cascade,
  note     text check (char_length(note) <= 200),
  added_at timestamptz not null default now()
);

create table public.internal_agencies (
  agency_id uuid primary key references public.agencies (id) on delete cascade,
  note      text check (char_length(note) <= 200),
  added_at  timestamptz not null default now()
);

-- No policies: only the database owner and security-definer functions can read them.
alter table public.internal_users enable row level security;
alter table public.internal_agencies enable row level security;

-- Every account and agency that exists before launch is the founder's or a test.
insert into public.internal_users (user_id, note)
select id, 'founder or test account (before launch)' from auth.users;
insert into public.internal_agencies (agency_id, note)
select id, 'prototype or test agency (before launch)' from public.agencies;

create function public.keepalive()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'ok', true,
    'live_clients', exists (
      select 1
      from public.memberships m
      join auth.users u on u.id = m.user_id
      where m.agency_id not in (select agency_id from public.internal_agencies)
        and m.user_id not in (select user_id from public.internal_users)
        and u.last_sign_in_at > now() - interval '7 days'
    )
  );
$$;

revoke all on function public.keepalive() from public;
grant execute on function public.keepalive() to anon, authenticated;
