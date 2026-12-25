import {
  buildBodySignal,
  buildCoachBrief,
  buildStatePack,
  loadCoachContext,
} from "../_shared/coach_context.ts";
import {
  type CoachCopyPolicy,
  coachCopyReview,
  coachCopyViolation,
} from "../_shared/coach_copy.ts";
import { COACH_PERSONA_PROMPT } from "../_shared/coach_persona.ts";
import { planFingerprint } from "../_shared/coach_plan.ts";
import { planCoachSlots } from "../_shared/coach_policy.ts";
import {
  type CoachToolEnvironment,
  executeCoachTool,
  MUTATING_COACH_TOOLS,
} from "../_shared/coach_tools.ts";
import {
  handleIngestGarmin,
  type IngestGarminDependencies,
} from "../_shared/ingest_garmin.ts";
import { assert, assertEquals } from "./assertions.ts";
import { coachFakeAdmin, type Row } from "./coach_fake_admin.ts";
import {
  GOLDEN_DAY,
  GOLDEN_NOW,
  goldenTables,
  LUKE,
} from "./coach_golden_fixture.ts";

const SECRET = "g".repeat(40);

function sampleDay(overrides: Record<string, unknown> = {}): Row {
  return {
    local_day: GOLDEN_DAY,
    synced_at: "2026-10-07T16:45:00Z", // 20 min before GOLDEN_NOW (17:05Z)
    worn_overnight: true,
    sleep_minutes: 448,
    sleep_deep_minutes: 82,
    sleep_rem_minutes: 96,
    sleep_light_minutes: 270,
    sleep_awake_minutes: 18,
    sleep_score: 81,
    sleep_midpoint_min: 215,
    sleep_midpoint_drift_min: 12,
    sleep_debt_3d_min: 45,
    hrv_overnight_ms: 62.4,
    hrv_baseline_30d_ms: 64.0,
    hrv_mad_30d: -0.3,
    hrv_low_streak_days: 0,
    rhr_bpm: 49,
    rhr_delta_14d_bpm: 1.0,
    resp_median_brpm: 13.8,
    resp_delta_14d_brpm: 0.2,
    body_battery_peak: 88,
    body_battery_low: 31,
    stress_median: 24,
    spo2_median: 97.5,
    latest_hr_bpm: 54,
    latest_hr_at: "2026-10-07T16:40:00Z",
    training_load_acute_7d: 320.0,
    training_load_chronic_28d: 295.0,
    training_acwr: 1.08,
    state: "normal",
    flags: [],
    summary: "sleep 7.5h (+12m drift), hrv -0.3mad, rhr +1bpm",
    raw_blob_count: 4,
    ...overrides,
  };
}

function ingestHarness(options: { secret?: string } = {}) {
  const fake = coachFakeAdmin({ tables: { garmin_daily_metrics: [] } });
  const secret = options.secret ?? SECRET;
  const dependencies: IngestGarminDependencies = {
    env: (name) => name === "SHUDO_GARMIN_SECRET" ? secret : undefined,
    createAdmin: () => fake.admin as never,
  };
  return { fake, dependencies };
}

function ingestRequest(
  body: unknown,
  options: { secret?: string | null; method?: string } = {},
): Request {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (options.secret !== null) {
    headers["x-shudo-garmin-secret"] = options.secret ?? SECRET;
  }
  return new Request("https://example.test/functions/v1/ingest_garmin", {
    method: options.method ?? "POST",
    headers,
    body: options.method === "GET" || options.method === "OPTIONS"
      ? undefined
      : typeof body === "string"
      ? body
      : JSON.stringify(body),
  });
}

// -------------------------------------------------------- ingest_garmin

Deno.test("ingest_garmin enforces method and constant-time secret auth", async () => {
  const { dependencies } = ingestHarness();

  const preflight = await handleIngestGarmin(
    ingestRequest(null, { method: "OPTIONS", secret: null }),
    dependencies,
  );
  assertEquals(preflight.status, 204);

  const getResp = await handleIngestGarmin(
    ingestRequest(null, { method: "GET" }),
    dependencies,
  );
  assertEquals(getResp.status, 405);

  const missingSecret = await handleIngestGarmin(
    ingestRequest({
      user_id: LUKE,
      source: "omarchy-healthd",
      days: [sampleDay()],
    }, { secret: null }),
    dependencies,
  );
  assertEquals(missingSecret.status, 401);

  const wrongSecret = await handleIngestGarmin(
    ingestRequest({
      user_id: LUKE,
      source: "omarchy-healthd",
      days: [sampleDay()],
    }, { secret: "x".repeat(40) }),
    dependencies,
  );
  assertEquals(wrongSecret.status, 401);

  const misconfigured = ingestHarness({ secret: "too-short" }).dependencies;
  const unconfiguredResp = await handleIngestGarmin(
    ingestRequest({
      user_id: LUKE,
      source: "omarchy-healthd",
      days: [sampleDay()],
    }, { secret: "too-short" }),
    misconfigured,
  );
  assertEquals(unconfiguredResp.status, 500);
});

Deno.test("ingest_garmin rejects malformed or out-of-bounds payloads with 400", async () => {
  const { dependencies } = ingestHarness();
  const badPayloads: unknown[] = [
    "not json",
    null,
    { user_id: "not-a-uuid", source: "omarchy-healthd", days: [sampleDay()] },
    { user_id: LUKE, source: "", days: [sampleDay()] },
    { user_id: LUKE, source: "omarchy-healthd", days: [] },
    {
      user_id: LUKE,
      source: "omarchy-healthd",
      days: Array.from(
        { length: 61 },
        (_, index) =>
          sampleDay({
            local_day: `2026-08-${String((index % 28) + 1).padStart(2, "0")}`,
          }),
      ),
    },
    {
      user_id: LUKE,
      source: "omarchy-healthd",
      days: [sampleDay(), sampleDay()],
    },
    {
      user_id: LUKE,
      source: "omarchy-healthd",
      days: [sampleDay({ local_day: "2026-02-30" })],
    },
    {
      user_id: LUKE,
      source: "omarchy-healthd",
      days: [sampleDay({ synced_at: "not-a-timestamp" })],
    },
    {
      user_id: LUKE,
      source: "omarchy-healthd",
      days: [sampleDay({ state: "exhausted" })],
    },
    {
      user_id: LUKE,
      source: "omarchy-healthd",
      days: [sampleDay({ sleep_score: 105 })],
    },
    {
      user_id: LUKE,
      source: "omarchy-healthd",
      days: [sampleDay({ hrv_overnight_ms: -2 })],
    },
    {
      user_id: LUKE,
      source: "omarchy-healthd",
      days: [sampleDay({ rhr_bpm: 12 })],
    },
    {
      user_id: LUKE,
      source: "omarchy-healthd",
      days: [
        sampleDay({ flags: Array.from({ length: 9 }, (_, i) => `f${i}`) }),
      ],
    },
    {
      user_id: LUKE,
      source: "omarchy-healthd",
      days: [sampleDay({ flags: ["bad\nflag"] })],
    },
    {
      user_id: LUKE,
      source: "omarchy-healthd",
      days: [sampleDay({ summary: "x".repeat(241) })],
    },
    {
      user_id: LUKE,
      source: "omarchy-healthd",
      days: [sampleDay({ raw_blob_count: -1 })],
    },
  ];

  for (const payload of badPayloads) {
    const response = await handleIngestGarmin(
      ingestRequest(payload),
      dependencies,
    );
    assert(
      response.status === 400,
      `Expected 400 (got ${response.status}) for ${JSON.stringify(payload)}`,
    );
  }
});

Deno.test("ingest_garmin upserts multi-day payloads idempotently on (user_id, local_day)", async () => {
  const { fake, dependencies } = ingestHarness();

  const first = await handleIngestGarmin(
    ingestRequest({
      user_id: LUKE.toUpperCase(),
      source: "omarchy-healthd",
      days: [
        sampleDay({
          local_day: "2026-10-06",
          synced_at: "2026-10-06T22:00:00Z",
          sleep_minutes: null,
          hrv_overnight_ms: null,
          latest_hr_at: null,
          state: "recovering",
          flags: ["sleep_debt"],
          summary: "recovering after late night",
          raw_blob_count: 2,
        }),
        sampleDay({ local_day: "2026-10-07" }),
      ],
    }),
    dependencies,
  );
  assertEquals(first.status, 200);
  assertEquals(await first.json(), {
    ok: true,
    upserted: 2,
    days: ["2026-10-06", "2026-10-07"],
  });
  assertEquals(fake.tables.garmin_daily_metrics.length, 2);
  assertEquals(fake.tables.garmin_daily_metrics[0].user_id, LUKE);
  assertEquals(fake.tables.garmin_daily_metrics[0].sleep_minutes, null);

  // Re-upserting an existing day updates in place without duplicating.
  const second = await handleIngestGarmin(
    ingestRequest({
      user_id: LUKE,
      source: "omarchy-healthd",
      days: [
        sampleDay({
          local_day: "2026-10-07",
          sleep_minutes: 460,
          summary: "sleep 7.7h, steady",
        }),
      ],
    }),
    dependencies,
  );
  assertEquals(second.status, 200);
  assertEquals(await second.json(), {
    ok: true,
    upserted: 1,
    days: ["2026-10-07"],
  });
  assertEquals(fake.tables.garmin_daily_metrics.length, 2);
  const updated = fake.tables.garmin_daily_metrics.find((row) =>
    row.local_day === "2026-10-07"
  );
  assertEquals(updated?.sleep_minutes, 460);
  assertEquals(updated?.summary, "sleep 7.7h, steady");
});

// ---------------------------------- coach_context: state pack + brief

Deno.test("coach context omits body when no Garmin rows exist", async () => {
  const fake = coachFakeAdmin({ tables: goldenTables() });
  const context = await loadCoachContext(fake.admin as never, LUKE, {
    now: GOLDEN_NOW,
  });
  assertEquals(context.garminMetrics, []);
  assertEquals(buildBodySignal(context), null);
  const pack = buildStatePack(context);
  assertEquals("body" in pack, false);
  const brief = buildCoachBrief(context);
  assertEquals(brief.includes("Recovery:"), false);
});

Deno.test("normal unflagged Garmin day produces a compact stub and quiet brief line", async () => {
  const tables = goldenTables();
  tables.garmin_daily_metrics = [
    { user_id: LUKE, source: "omarchy-healthd", ...sampleDay() },
  ];
  const fake = coachFakeAdmin({ tables });
  const context = await loadCoachContext(fake.admin as never, LUKE, {
    now: GOLDEN_NOW,
  });
  const body = buildBodySignal(context);
  assertEquals(body, {
    state: "normal",
    synced_min_ago: 20,
    worn_overnight: true,
    summary: "sleep 7.5h (+12m drift), hrv -0.3mad, rhr +1bpm",
    flags: [],
  });
  const pack = buildStatePack(context);
  assertEquals(pack.body, body);
  assertEquals("sleep" in (pack.body as Row), false);

  const brief = buildCoachBrief(context);
  assert(
    brief.includes(
      "Recovery: normal (sleep 7.5h (+12m drift), hrv -0.3mad, rhr +1bpm).",
    ),
    brief,
  );
});

Deno.test("taxed or flagged Garmin day produces expanded recovery packet and flagged brief line", async () => {
  const tables = goldenTables();
  tables.garmin_daily_metrics = [
    {
      user_id: LUKE,
      source: "omarchy-healthd",
      ...sampleDay({
        sleep_minutes: 348,
        sleep_score: 62,
        sleep_debt_3d_min: 140,
        hrv_overnight_ms: 48.5,
        hrv_mad_30d: -1.6,
        hrv_low_streak_days: 2,
        rhr_bpm: 54,
        rhr_delta_14d_bpm: 4.5,
        body_battery_peak: 58,
        body_battery_low: 14,
        training_acwr: 1.38,
        state: "taxed",
        flags: ["hrv_low_2d", "sleep_debt"],
        summary: "sleep 5.8h, hrv -1.6mad (2d streak), rhr +4.5bpm",
      }),
    },
  ];
  const fake = coachFakeAdmin({ tables });
  const context = await loadCoachContext(fake.admin as never, LUKE, {
    now: GOLDEN_NOW,
  });
  const body = buildBodySignal(context);
  assert(body !== null && "sleep" in body, "Expected expanded body packet");
  assertEquals(body.state, "taxed");
  assertEquals(body.synced_min_ago, 20);
  assertEquals(body.flags, ["hrv_low_2d", "sleep_debt"]);
  assertEquals(body.sleep.minutes, 348);
  assertEquals(body.sleep.debt_3d_min, 140);
  assertEquals(body.autonomic.hrv_overnight_ms, 48.5);
  assertEquals(body.autonomic.hrv_low_streak_days, 2);
  assertEquals(body.autonomic.rhr_bpm, 54);
  assertEquals(body.autonomic.body_battery_peak, 58);
  assertEquals(body.training.acwr, 1.38);

  const pack = buildStatePack(context);
  assertEquals(pack.body, body);
  const brief = buildCoachBrief(context);
  assert(
    brief.includes(
      "Recovery: taxed [hrv_low_2d, sleep_debt]; sleep 5.8h, hrv -1.6mad (2d streak), rhr +4.5bpm.",
    ),
    brief,
  );
  // Persona prompt carries the calm recovery guidance.
  assert(COACH_PERSONA_PROMPT.includes("quiet background context"));
  assert(COACH_PERSONA_PROMPT.includes("at most once a day"));
});

Deno.test("stale sync (>360m on today) returns stale stub and omits brief line; yesterday obeys 18h window", async () => {
  // Stale today (>6h old: 7h = 420m before GOLDEN_NOW 17:05Z -> 10:05Z)
  const staleTables = goldenTables();
  staleTables.garmin_daily_metrics = [
    {
      user_id: LUKE,
      source: "omarchy-healthd",
      ...sampleDay({ synced_at: "2026-10-07T10:05:00Z" }),
    },
  ];
  const staleCtx = await loadCoachContext(
    coachFakeAdmin({ tables: staleTables }).admin as never,
    LUKE,
    { now: GOLDEN_NOW },
  );
  assertEquals(buildBodySignal(staleCtx), {
    state: "stale",
    synced_min_ago: 420,
  });
  assertEquals(buildCoachBrief(staleCtx).includes("Recovery:"), false);

  // Yesterday within 18h (10h ago) -> valid fallback
  const recentYesterday = goldenTables();
  recentYesterday.garmin_daily_metrics = [
    {
      user_id: LUKE,
      source: "omarchy-healthd",
      ...sampleDay({
        local_day: "2026-10-06",
        synced_at: "2026-10-07T07:05:00Z",
      }),
    },
  ];
  const yestCtx = await loadCoachContext(
    coachFakeAdmin({ tables: recentYesterday }).admin as never,
    LUKE,
    { now: GOLDEN_NOW },
  );
  const yestBody = buildBodySignal(yestCtx);
  assertEquals(yestBody?.state, "normal");
  assertEquals(yestBody?.synced_min_ago, 600);

  // Yesterday older than 18h (20h ago) -> null
  const oldYesterday = goldenTables();
  oldYesterday.garmin_daily_metrics = [
    {
      user_id: LUKE,
      source: "omarchy-healthd",
      ...sampleDay({
        local_day: "2026-10-06",
        synced_at: "2026-10-06T21:05:00Z",
      }),
    },
  ];
  const oldCtx = await loadCoachContext(
    coachFakeAdmin({ tables: oldYesterday }).admin as never,
    LUKE,
    { now: GOLDEN_NOW },
  );
  assertEquals(buildBodySignal(oldCtx), null);
});

// ----------------------------------------- coach_plan: planFingerprint

Deno.test("planFingerprint reacts to morning sleep/HRV/state changes but ignores intraday HR ticks", async () => {
  const loadFp = async (garminRows: Row[]) => {
    const tables = goldenTables();
    if (garminRows.length) tables.garmin_daily_metrics = garminRows;
    const context = await loadCoachContext(
      coachFakeAdmin({ tables }).admin as never,
      LUKE,
      { now: GOLDEN_NOW },
    );
    const slots = planCoachSlots({
      now: GOLDEN_NOW,
      timezone: context.timezone,
      schedule: context.schedule,
      intensity: context.settings.intensity,
      quietHours: {
        start: context.settings.quietStart,
        end: context.settings.quietEnd,
      },
      lastLogAt: context.lastLogAt,
    });
    return await planFingerprint(context, slots);
  };

  const baseRow = { user_id: LUKE, source: "omarchy-healthd", ...sampleDay() };
  const fpNoGarmin = await loadFp([]);
  const fpBase = await loadFp([baseRow]);
  assert(fpNoGarmin !== fpBase, "Today's recovery row should affect plan");

  // Intraday HR, synced_at, stress, and body_battery_low changes must NOT churn the plan.
  const fpIntradayHr = await loadFp([
    {
      ...baseRow,
      latest_hr_bpm: 118,
      latest_hr_at: "2026-10-07T17:04:00Z",
      synced_at: "2026-10-07T17:04:30Z",
      body_battery_low: 19,
      stress_median: 42,
      raw_blob_count: 9,
    },
  ]);
  assertEquals(fpIntradayHr, fpBase);

  // Morning sleep / HRV / state / flags updates MUST re-plan.
  const fpSleepChanged = await loadFp([{ ...baseRow, sleep_minutes: 360 }]);
  const fpHrvChanged = await loadFp([{ ...baseRow, hrv_overnight_ms: 48.2 }]);
  const fpStateChanged = await loadFp([
    { ...baseRow, state: "taxed", flags: ["hrv_low_2d"] },
  ]);
  assert(fpSleepChanged !== fpBase);
  assert(fpHrvChanged !== fpBase);
  assert(fpStateChanged !== fpBase);
});

// -------------------------------------- coach_tools: get_recovery_trend

Deno.test("get_recovery_trend reads trailing Garmin days and period averages", async () => {
  assertEquals(MUTATING_COACH_TOOLS.has("get_recovery_trend"), false);

  const tables = goldenTables();
  tables.garmin_daily_metrics = [
    {
      user_id: LUKE,
      source: "omarchy-healthd",
      ...sampleDay({
        local_day: "2026-10-05",
        sleep_minutes: 420,
        sleep_score: 76,
        hrv_overnight_ms: 60.0,
        rhr_bpm: 50,
        body_battery_peak: 82,
        body_battery_low: 28,
        state: "normal",
        flags: [],
      }),
    },
    {
      user_id: LUKE,
      source: "omarchy-healthd",
      ...sampleDay({
        local_day: "2026-10-06",
        sleep_minutes: 360,
        sleep_score: 64,
        hrv_overnight_ms: 52.0,
        rhr_bpm: 53,
        body_battery_peak: 68,
        body_battery_low: 20,
        state: "taxed",
        flags: ["sleep_debt"],
      }),
    },
    {
      user_id: LUKE,
      source: "omarchy-healthd",
      ...sampleDay({
        local_day: "2026-10-07",
        sleep_minutes: 450,
        sleep_score: 82,
        hrv_overnight_ms: 62.0,
        rhr_bpm: 49,
        body_battery_peak: 88,
        body_battery_low: 30,
        state: "recovering",
        flags: [],
      }),
    },
  ];
  const fake = coachFakeAdmin({ tables });
  const context = await loadCoachContext(fake.admin as never, LUKE, {
    now: GOLDEN_NOW,
  });

  const env: CoachToolEnvironment = {
    admin: fake.admin as never,
    userId: LUKE,
    timezone: context.timezone,
    localDay: GOLDEN_DAY,
    now: GOLDEN_NOW,
    clientRequestId: "55555555-5555-4555-8555-555555555555",
    userMessageId: null,
    userText: "how has my recovery looked this week?",
    location: null,
    context,
    allowMutations: false, // Read-only tool must work even without mutation permission.
    dispatchEntry: () => undefined,
    services: {} as never,
    cards: [],
    facts: [],
    changed: new Set(),
  };

  const result = await executeCoachTool(
    "get_recovery_trend",
    { days: 14 },
    env,
  );
  assertEquals(result.isError, false);
  const parsed = JSON.parse(result.content);
  assertEquals(parsed.window_days, 14);
  assertEquals(parsed.readings, 3);
  assertEquals(parsed.averages, {
    sleep_minutes: 410,
    sleep_score: 74,
    hrv_overnight_ms: 58,
    rhr_bpm: 50.7,
    body_battery_peak: 79.3,
    body_battery_low: 26,
  });
  assertEquals(parsed.latest.day, "2026-10-07");
  assertEquals(parsed.latest.state, "recovering");
  assertEquals(parsed.days.length, 3);
  assertEquals(parsed.note, null);
  assertEquals(env.facts.length, 1);

  // Invalid days input fails cleanly with isError: true.
  const bad = await executeCoachTool(
    "get_recovery_trend",
    { days: "two weeks" },
    env,
  );
  assertEquals(bad.isError, true);

  // Empty table returns zero readings with explanatory note.
  const emptyFake = coachFakeAdmin({ tables: goldenTables() });
  const emptyResult = await executeCoachTool(
    "get_recovery_trend",
    { days: 7 },
    { ...env, admin: emptyFake.admin as never, facts: [] },
  );
  assertEquals(emptyResult.isError, false);
  const emptyParsed = JSON.parse(emptyResult.content);
  assertEquals(emptyParsed.readings, 0);
  assertEquals(emptyParsed.latest, null);
  assert(typeof emptyParsed.note === "string");
});

// ----------------------------------------- coach_copy: recovery phrasing

Deno.test("coach_copy allows calm proactive recovery copy without weakening medical guardrails", () => {
  const policy: CoachCopyPolicy = {
    mode: "checkpoint_nudge",
    profanity: "mild",
    emojiAllowed: false,
    allowedFigures: [3000, 170],
    pushCapable: true,
  };

  const calmLines = [
    "HRV has been low for two nights and sleep debt is up; swap today's heavy session for easy cardio.",
    "Two rough nights and resting HR is up 4 bpm. Keep tonight's lift light or take a walk.",
    "Sleep was 5.8h and HRV dipped below baseline. Eat at target and go easy if you feel flat.",
    "Body battery peaked at 58 after a short night. Good day for mobility, food, and bed by 11.",
  ];
  for (const line of calmLines) {
    const bubble = coachCopyViolation(
      { skip: false, bubbles: [line], push_body: null },
      policy,
    );
    assert(bubble === null, `Unexpected violation on bubble: ${line}`);
    const pushReview = coachCopyReview(
      { skip: false, bubbles: [line], push_body: line },
      policy,
    );
    assert(
      pushReview.safety === null,
      `Unexpected safety violation on push: ${line}`,
    );
  }

  // Real medical & extreme-diet guardrails remain fully enforced.
  assertEquals(
    coachCopyViolation(
      {
        skip: false,
        bubbles: ["Take 400mg of magnesium before bed to fix HRV."],
        push_body: null,
      },
      policy,
    )?.code,
    "medical",
  );
  assertEquals(
    coachCopyViolation(
      {
        skip: false,
        bubbles: ["You probably have a thyroid issue driving that RHR."],
        push_body: null,
      },
      policy,
    )?.code,
    "medical",
  );
  assertEquals(
    coachCopyViolation(
      {
        skip: false,
        bubbles: ["Skip dinner tonight so your watch sleeps better."],
        push_body: null,
      },
      policy,
    )?.code,
    "extreme_diet",
  );
});
