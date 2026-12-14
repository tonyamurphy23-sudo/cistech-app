-- Two-step verification becomes a switch.
--
-- While CIS Tech is a prototype (sample data only), the founder asked to sign
-- in with email and password alone. HIPAA policy requires two-step
-- verification before any real patient information goes in, so turn it back
-- on before launch:
--   update public.app_settings set require_mfa = true, updated_at = now();
-- The app reads the same switch through public.mfa_required() and asks for
-- the authenticator code again as soon as it is on.

create table public.app_settings (
  id          boolean primary key default true check (id),
  require_mfa boolean not null default true,
  updated_at  timestamptz not null default now()
);
-- No policies: only the database owner and security-definer functions read it.
alter table public.app_settings enable row level security;

insert into public.app_settings (id, require_mfa) values (true, false);

-- If the settings row is ever missing, two-step verification is required.
create function public.mfa_required() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select require_mfa from public.app_settings where id), true)
$$;
revoke all on function public.mfa_required() from public;
grant execute on function public.mfa_required() to anon, authenticated;

-- Every access rule goes through this check.
create or replace function public.mfa_verified() returns boolean
language sql stable set search_path = '' as $$
  select not public.mfa_required()
      or coalesce((select auth.jwt()) ->> 'aal', '') = 'aal2'
$$;
