-- What an admission is worth to the agency on average, for the revenue estimates on
-- the Reports tab. Optional; owners and admins set it on the facility profile.
alter table public.facility_profiles
  add column revenue_per_admission numeric(10, 2) check (revenue_per_admission >= 0);
