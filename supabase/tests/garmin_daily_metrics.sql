-- Garmin daily recovery metrics: owner-readable via RLS, service_role-only
-- writes, PK (user_id, local_day), bounded columns and state enum.

do $$
begin
  if has_table_privilege('anon', 'public.garmin_daily_metrics', 'select') then
    raise exception 'anon unexpectedly reads garmin_daily_metrics';
  end if;
  if not has_table_privilege('authenticated', 'public.garmin_daily_metrics', 'select') then
    raise exception 'authenticated is missing garmin_daily_metrics SELECT';
  end if;
  if has_table_privilege('authenticated', 'public.garmin_daily_metrics', 'insert')
    or has_table_privilege('authenticated', 'public.garmin_daily_metrics', 'update')
    or has_table_privilege('authenticated', 'public.garmin_daily_metrics', 'delete') then
    raise exception 'authenticated unexpectedly has write privilege on garmin_daily_metrics';
  end if;
  if not has_table_privilege(
    'service_role',
    'public.garmin_daily_metrics',
    'select,insert,update,delete'
  ) then
    raise exception 'service_role is missing garmin_daily_metrics privileges';
  end if;
  if not exists (
    select 1 from pg_indexes
    where schemaname = 'public'
      and tablename = 'garmin_daily_metrics'
      and indexname = 'garmin_daily_metrics_user_day_desc_idx'
  ) then
    raise exception 'garmin_daily_metrics_user_day_desc_idx is missing';
  end if;
end;
$$;

-- Service-role upsert + bounds enforcement.
do $$
declare
  owner_id constant uuid := '00000000-0000-4000-8000-000000000001';
  other_id constant uuid := '00000000-0000-4000-8000-000000000002';
  rejected boolean := false;
  stored_sleep integer;
begin
  insert into public.garmin_daily_metrics (
    user_id, local_day, synced_at, source, worn_overnight,
    sleep_minutes, sleep_score, hrv_overnight_ms, hrv_baseline_30d_ms,
    hrv_mad_30d, rhr_bpm, body_battery_peak, body_battery_low,
    state, flags, summary, raw_blob_count
  ) values (
    owner_id, '2026-12-25', '2026-12-25T12:00:00Z', 'omarchy-healthd', true,
    448, 81, 62.4, 64.0, -0.3, 49, 88, 31,
    'normal', '{}', 'sleep 7.5h, hrv -0.3mad, rhr +1bpm', 4
  );

  insert into public.garmin_daily_metrics (
    user_id, local_day, synced_at, source, sleep_minutes,
    state, flags, summary, raw_blob_count
  ) values (
    owner_id, '2026-12-25', '2026-12-25T13:00:00Z', 'omarchy-healthd', 452,
    'normal', '{}', 'updated summary', 5
  )
  on conflict (user_id, local_day)
  do update set
    synced_at = excluded.synced_at,
    sleep_minutes = excluded.sleep_minutes,
    summary = excluded.summary,
    raw_blob_count = excluded.raw_blob_count;

  select sleep_minutes into stored_sleep
  from public.garmin_daily_metrics
  where user_id = owner_id and local_day = '2026-12-25';
  if stored_sleep <> 452 then
    raise exception 'garmin_daily_metrics upsert kept sleep_minutes=%', stored_sleep;
  end if;

  -- Add a second user's row if user 2 exists (fresh_schema has both users).
  if exists (select 1 from auth.users where id = other_id) then
    insert into public.garmin_daily_metrics (
      user_id, local_day, synced_at, source, state, flags, summary, raw_blob_count
    ) values (
      other_id, '2026-12-25', '2026-12-25T12:00:00Z', 'omarchy-healthd',
      'taxed', array['sleep_debt'], 'short night', 2
    );
  end if;

  begin
    insert into public.garmin_daily_metrics (
      user_id, local_day, synced_at, source, state, flags, summary, raw_blob_count
    ) values (
      owner_id, '2026-12-24', '2026-12-24T12:00:00Z', 'omarchy-healthd',
      'invalid_state', '{}', '', 0
    );
  exception when check_violation then
    rejected := true;
  end;
  if not rejected then
    raise exception 'garmin_daily_metrics accepted invalid state';
  end if;

  rejected := false;
  begin
    insert into public.garmin_daily_metrics (
      user_id, local_day, synced_at, source, hrv_overnight_ms,
      state, flags, summary, raw_blob_count
    ) values (
      owner_id, '2026-12-24', '2026-12-24T12:00:00Z', 'omarchy-healthd',
      'NaN'::double precision, 'normal', '{}', '', 0
    );
  exception when check_violation then
    rejected := true;
  end;
  if not rejected then
    raise exception 'garmin_daily_metrics accepted NaN hrv_overnight_ms';
  end if;
end;
$$;

-- Authenticated owner reads only their own rows and cannot write.
set role authenticated;
select set_config(
  'request.jwt.claim.sub',
  '00000000-0000-4000-8000-000000000001',
  false
);

do $$
declare
  visible_count integer;
  write_rejected boolean := false;
begin
  select count(*) into visible_count from public.garmin_daily_metrics;
  if visible_count <> 1 then
    raise exception 'garmin_daily_metrics RLS exposed % rows', visible_count;
  end if;

  begin
    insert into public.garmin_daily_metrics (
      user_id, local_day, synced_at, source, state, flags, summary, raw_blob_count
    ) values (
      '00000000-0000-4000-8000-000000000001',
      '2026-12-24',
      '2026-12-24T12:00:00Z',
      'client-attempt',
      'normal',
      '{}',
      '',
      0
    );
  exception when insufficient_privilege then
    write_rejected := true;
  end;
  if not write_rejected then
    raise exception 'authenticated unexpectedly inserted into garmin_daily_metrics';
  end if;
end;
$$;

reset role;

delete from public.garmin_daily_metrics
where user_id in (
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002'
);
