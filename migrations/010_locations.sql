-- =============================================================================
-- Plant Tracker — Migration 010
-- Managed locations + a separate "group" (category) field on plants.
--
-- Before this, plants.loc mixed three things:
--   - real places          (Family Room, Front Porch)
--   - groupings of plants  (Veggies, Mints, Berries, Culinary Herbs, …)
--   - container names      (Herb Planter — Elevated, Strawberry Planter — Elevated)
--
-- After this:
--   plants.loc       = WHERE the plant is. Matches a row in `locations` by name.
--   plants.category  = WHAT kind of planting it is ("Group" in the UI). Optional.
--
-- `locations` is the managed list the app shows. Each one belongs to a site
-- (Home, Studio, Back Yard, Front Porch) and is indoor or outdoor. Plants keep
-- referencing locations by name (text), so the digest, AI endpoints and chat
-- agent keep working unchanged; the app renames plants when a location is
-- renamed.
--
-- Backfill:
--   - Groupings (Veggies, Mints, …) become categories; those plants move to
--     "Back Yard — Garden". Move patio plants afterwards in the app.
--   - Herb + Strawberry planters (and their plants) move to "Back Yard — Garden".
--   - Any other location string still in use gets a row, so nothing is orphaned.
--
-- HOW TO RUN
-- 1. In Supabase → SQL Editor → paste this whole file → Run. Safe to re-run.
-- =============================================================================

create table if not exists public.locations (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  site        text,                         -- Home, Studio, Back Yard, Front Porch
  indoor      boolean not null default false,
  sort_order  int not null default 0,
  archived_at timestamptz,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- One active location per name (case-insensitive). Archived names can be reused.
create unique index if not exists locations_name_unique_active
  on public.locations (lower(name))
  where archived_at is null;

drop trigger if exists locations_touch on public.locations;
create trigger locations_touch
  before update on public.locations
  for each row execute function public.touch_updated_at();

-- ── RLS: same pattern as plants / pots ───────────────────────────────────────
alter table public.locations enable row level security;

drop policy if exists locations_select on public.locations;
create policy locations_select on public.locations for select using (true);

drop policy if exists locations_insert on public.locations;
create policy locations_insert on public.locations for insert with check (public.plant_key_ok());

drop policy if exists locations_update on public.locations;
create policy locations_update on public.locations for update
  using (public.plant_key_ok()) with check (public.plant_key_ok());

drop policy if exists locations_delete on public.locations;
create policy locations_delete on public.locations for delete using (public.plant_key_ok());

-- ── Group / category on plants ───────────────────────────────────────────────
alter table public.plants add column if not exists category text;

-- ── Backfill ─────────────────────────────────────────────────────────────────
-- 1. Seed the known places.
insert into public.locations (name, site, indoor, sort_order)
select v.name, v.site, v.indoor, v.sort_order
from (values
  ('Family Room',          'Home',        true,  10),
  ('Living Room',          'Home',        true,  20),
  ('Jack''s Office',       'Home',        true,  30),
  ('Studio',               'Studio',      true,  40),
  ('Back Yard — Garden',   'Back Yard',   false, 50),
  ('Back Yard — Patio',    'Back Yard',   false, 60),
  ('Front Porch',          'Front Porch', false, 70)
) as v(name, site, indoor, sort_order)
where not exists (
  select 1 from public.locations l
  where lower(l.name) = lower(v.name) and l.archived_at is null
);

-- 2. Groupings → category, plant moves to the garden.
update public.plants
set category = loc,
    loc      = 'Back Yard — Garden'
where loc in ('Veggies', 'Medicinal & Specialty', 'Ornamentals', 'Mints',
              'Berries', 'Culinary Herbs', 'Citrus Trees');

-- 3. Planters live in the garden; so do the plants inside them.
update public.plants
set loc = 'Back Yard — Garden'
where loc in ('Herb Planter — Elevated', 'Strawberry Planter — Elevated');

update public.containers
set loc = 'Back Yard — Garden'
where loc in ('Herb Planter — Elevated', 'Strawberry Planter — Elevated');

-- 4. Safety net: any other location string still in use gets a row.
insert into public.locations (name, site, indoor, sort_order)
select distinct on (lower(trim(p.loc)))
       trim(p.loc), null, (p.type = 'indoor'), 100
from public.plants p
where p.loc is not null and trim(p.loc) <> ''
  and not exists (
    select 1 from public.locations l
    where lower(l.name) = lower(trim(p.loc)) and l.archived_at is null
  );

-- Verify
select name, site, indoor,
       (select count(*) from public.plants p
         where p.loc = l.name and p.archived_at is null and p.deceased_at is null) as active_plants
from public.locations l
where archived_at is null
order by sort_order, name;
