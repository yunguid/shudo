-- Daily Garmin physiological recovery metrics pushed from omarchy-healthd via
-- the service-role ingest_garmin Edge Function. Clients read their own rows
-- through RLS; all writes happen server-side via service_role.

create table if not exists public.garmin_daily_metrics (
  user_id uuid not null references auth.users(id) on delete cascade,
  local_day date not null,
  synced_at timestamptz not null,
  source text not null,
  worn_overnight boolean,
  sleep_minutes integer,
  sleep_deep_minutes integer,
  sleep_rem_minutes integer,
  sleep_light_minutes integer,
  sleep_awake_minutes integer,
  sleep_score integer,
  sleep_midpoint_min integer,
  sleep_midpoint_drift_min integer,
  sleep_debt_3d_min integer,
  hrv_overnight_ms double precision,
  hrv_baseline_30d_ms double precision,
  hrv_mad_30d double precision,
  hrv_low_streak_days integer,
  rhr_bpm integer,
  rhr_delta_14d_bpm double precision,
  resp_median_brpm double precision,
  resp_delta_14d_brpm double precision,
  body_battery_peak integer,
  body_battery_low integer,
  stress_median integer,
  spo2_median double precision,
  latest_hr_bpm integer,
  latest_hr_at timestamptz,
  training_load_acute_7d double precision,
  training_load_chronic_28d double precision,
  training_acwr double precision,
  state text not null,
  flags text[] not null default '{}'::text[],
  summary text not null default '',
  raw_blob_count integer not null default 0,
  updated_at timestamptz not null default now(),
  primary key (user_id, local_day),
  constraint garmin_daily_metrics_local_day_check
    check (local_day between date '2020-01-01' and date '2100-12-31'),
  constraint garmin_daily_metrics_source_check
    check (char_length(btrim(source)) between 1 and 64),
  constraint garmin_daily_metrics_state_check
    check (state in ('normal', 'taxed', 'depleted', 'recovering', 'stale')),
  constraint garmin_daily_metrics_flags_check
    check (cardinality(flags) <= 8),
  constraint garmin_daily_metrics_summary_check
    check (char_length(summary) <= 240),
  constraint garmin_daily_metrics_raw_blob_count_check
    check (raw_blob_count between 0 and 10000),
  constraint garmin_daily_metrics_sleep_check check (
    (sleep_minutes is null or sleep_minutes between 0 and 1440)
    and (sleep_deep_minutes is null or sleep_deep_minutes between 0 and 1440)
    and (sleep_rem_minutes is null or sleep_rem_minutes between 0 and 1440)
    and (sleep_light_minutes is null or sleep_light_minutes between 0 and 1440)
    and (sleep_awake_minutes is null or sleep_awake_minutes between 0 and 1440)
    and (sleep_score is null or sleep_score between 0 and 100)
    and (sleep_midpoint_min is null or sleep_midpoint_min between -720 and 1440)
    and (sleep_midpoint_drift_min is null or sleep_midpoint_drift_min between -720 and 720)
    and (sleep_debt_3d_min is null or sleep_debt_3d_min between -1440 and 4320)
  ),
  constraint garmin_daily_metrics_autonomic_check check (
    (hrv_overnight_ms is null or hrv_overnight_ms between 0 and 500)
    and (hrv_baseline_30d_ms is null or hrv_baseline_30d_ms between 0 and 500)
    and (hrv_mad_30d is null or hrv_mad_30d between -50 and 50)
    and (hrv_low_streak_days is null or hrv_low_streak_days between 0 and 365)
    and (rhr_bpm is null or rhr_bpm between 20 and 220)
    and (rhr_delta_14d_bpm is null or rhr_delta_14d_bpm between -100 and 100)
    and (resp_median_brpm is null or resp_median_brpm between 4 and 60)
    and (resp_delta_14d_brpm is null or resp_delta_14d_brpm between -30 and 30)
    and (body_battery_peak is null or body_battery_peak between 0 and 100)
    and (body_battery_low is null or body_battery_low between 0 and 100)
    and (stress_median is null or stress_median between 0 and 100)
    and (spo2_median is null or spo2_median between 50 and 100)
    and (latest_hr_bpm is null or latest_hr_bpm between 20 and 250)
  ),
  constraint garmin_daily_metrics_training_check check (
    (training_load_acute_7d is null or training_load_acute_7d between 0 and 20000)
    and (training_load_chronic_28d is null or training_load_chronic_28d between 0 and 20000)
    and (training_acwr is null or training_acwr between 0 and 10)
  )
);

comment on table public.garmin_daily_metrics is
  'Daily Garmin recovery, sleep, autonomic, and training-load summary per user, written by ingest_garmin via service_role and readable by its owner.';

create index if not exists garmin_daily_metrics_user_day_desc_idx
  on public.garmin_daily_metrics (user_id, local_day desc);

drop trigger if exists garmin_daily_metrics_set_updated_at
  on public.garmin_daily_metrics;
create trigger garmin_daily_metrics_set_updated_at
before update on public.garmin_daily_metrics
for each row execute function private.set_updated_at();

alter table public.garmin_daily_metrics enable row level security;

drop policy if exists garmin_daily_metrics_select_own
  on public.garmin_daily_metrics;
create policy garmin_daily_metrics_select_own on public.garmin_daily_metrics
for select to authenticated
using ((select auth.uid()) = user_id);

revoke all on public.garmin_daily_metrics
  from public, anon, authenticated, service_role;
grant select on public.garmin_daily_metrics to authenticated;
grant select, insert, update, delete on public.garmin_daily_metrics
  to service_role;
