-- Intake checklist on each referral: patient contact, insurance and clinical
-- screening (intake), and who signed off on each section (verification).
-- Kept as JSON objects so the checklist can grow without a migration each time.

alter table public.referrals
  add column intake jsonb not null default '{}'::jsonb
    check (jsonb_typeof(intake) = 'object' and pg_column_size(intake) <= 16000),
  add column verification jsonb not null default '{}'::jsonb
    check (jsonb_typeof(verification) = 'object' and pg_column_size(verification) <= 4000);
