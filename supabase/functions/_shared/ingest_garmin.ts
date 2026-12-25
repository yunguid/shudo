import {
  createClient,
  type SupabaseClient,
} from "jsr:@supabase/supabase-js@2.110.7";
import { CORS_HEADERS, isUuid, json } from "./http.ts";
import { secretMatches } from "./secrets.ts";

/// ingest_garmin: maintenance-only endpoint (verify_jwt=false, authenticated
/// via x-shudo-garmin-secret) that upserts daily Garmin recovery metrics
/// computed by omarchy-healthd into public.garmin_daily_metrics.

export const GARMIN_STATES = [
  "normal",
  "taxed",
  "depleted",
  "recovering",
  "stale",
] as const;
export type GarminState = typeof GARMIN_STATES[number];

const MAX_DAYS_PER_REQUEST = 60;
const MAX_FLAGS = 8;
const MAX_FLAG_LENGTH = 48;
const MAX_SUMMARY_LENGTH = 240;
const MAX_SOURCE_LENGTH = 64;
const MIN_SECRET_LENGTH = 32;
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/u;

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export type GarminDailyMetricInsert = {
  user_id: string;
  local_day: string;
  synced_at: string;
  source: string;
  worn_overnight: boolean | null;
  sleep_minutes: number | null;
  sleep_deep_minutes: number | null;
  sleep_rem_minutes: number | null;
  sleep_light_minutes: number | null;
  sleep_awake_minutes: number | null;
  sleep_score: number | null;
  sleep_midpoint_min: number | null;
  sleep_midpoint_drift_min: number | null;
  sleep_debt_3d_min: number | null;
  hrv_overnight_ms: number | null;
  hrv_baseline_30d_ms: number | null;
  hrv_mad_30d: number | null;
  hrv_low_streak_days: number | null;
  rhr_bpm: number | null;
  rhr_delta_14d_bpm: number | null;
  resp_median_brpm: number | null;
  resp_delta_14d_brpm: number | null;
  body_battery_peak: number | null;
  body_battery_low: number | null;
  stress_median: number | null;
  spo2_median: number | null;
  latest_hr_bpm: number | null;
  latest_hr_at: string | null;
  training_load_acute_7d: number | null;
  training_load_chronic_28d: number | null;
  training_acwr: number | null;
  state: GarminState;
  flags: string[];
  summary: string;
  raw_blob_count: number;
};

export type IngestGarminDependencies = {
  env: (name: string) => string | undefined;
  createAdmin: () => SupabaseClient;
};

export function defaultIngestGarminDependencies(): IngestGarminDependencies {
  const env = (name: string) => Deno.env.get(name)?.trim() || undefined;
  return {
    env,
    createAdmin: () =>
      createClient(
        env("SUPABASE_URL") ?? "",
        env("SUPABASE_SERVICE_ROLE_KEY") ?? "",
        {
          auth: { persistSession: false, autoRefreshToken: false },
        },
      ),
  };
}

class ValidationError extends Error {}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseLocalDay(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new ValidationError(`${field} must use YYYY-MM-DD`);
  }
  const day = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) {
    throw new ValidationError(`${field} must use YYYY-MM-DD`);
  }
  const parsed = new Date(`${day}T00:00:00Z`);
  if (
    !Number.isFinite(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== day ||
    day < "2020-01-01" ||
    day > "2100-12-31"
  ) {
    throw new ValidationError(`${field} is not a valid calendar date`);
  }
  return day;
}

function parseIsoTimestamp(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new ValidationError(`${field} must be an ISO-8601 timestamp`);
  }
  const trimmed = value.trim();
  if (!ISO_TIMESTAMP_PATTERN.test(trimmed)) {
    throw new ValidationError(`${field} must be an ISO-8601 timestamp`);
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new ValidationError(`${field} is not a valid timestamp`);
  }
  return new Date(ms).toISOString();
}

function parseNullableTimestamp(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  return parseIsoTimestamp(value, field);
}

function parseNullableBoolean(value: unknown, field: string): boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "boolean") {
    throw new ValidationError(`${field} must be a boolean`);
  }
  return value;
}

function parseRequiredInt(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== "number" || !Number.isInteger(value) || value < min ||
    value > max
  ) {
    throw new ValidationError(
      `${field} must be an integer between ${min} and ${max}`,
    );
  }
  return value;
}

function parseNullableInt(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number | null {
  if (value === null || value === undefined) return null;
  return parseRequiredInt(value, field, min, max);
}

function parseNullableNumber(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number | null {
  if (value === null || value === undefined) return null;
  if (
    typeof value !== "number" || !Number.isFinite(value) || value < min ||
    value > max
  ) {
    throw new ValidationError(
      `${field} must be a number between ${min} and ${max}`,
    );
  }
  return value;
}

function parseState(value: unknown, field: string): GarminState {
  if (
    typeof value === "string" &&
    GARMIN_STATES.includes(value as GarminState)
  ) {
    return value as GarminState;
  }
  throw new ValidationError(
    `${field} must be one of ${GARMIN_STATES.join(", ")}`,
  );
}

function parseFlags(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    throw new ValidationError(`${field} must be an array`);
  }
  if (value.length > MAX_FLAGS) {
    throw new ValidationError(`${field} may contain at most ${MAX_FLAGS} tags`);
  }
  const result: string[] = [];
  for (const [index, item] of value.entries()) {
    if (typeof item !== "string") {
      throw new ValidationError(`${field}[${index}] must be a string`);
    }
    const trimmed = item.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > MAX_FLAG_LENGTH ||
      hasControlChars(trimmed)
    ) {
      throw new ValidationError(
        `${field}[${index}] must be 1..${MAX_FLAG_LENGTH} printable characters`,
      );
    }
    result.push(trimmed);
  }
  return result;
}

function parseSummary(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new ValidationError(`${field} must be a string`);
  }
  const trimmed = value.trim();
  if (
    trimmed.length > MAX_SUMMARY_LENGTH || hasControlChars(trimmed)
  ) {
    throw new ValidationError(
      `${field} must be at most ${MAX_SUMMARY_LENGTH} printable characters`,
    );
  }
  return trimmed;
}

export function parseIngestGarminPayload(
  body: unknown,
): GarminDailyMetricInsert[] {
  if (!isPlainObject(body)) {
    throw new ValidationError("Expected a JSON object");
  }
  const rawUserId = typeof body.user_id === "string"
    ? body.user_id.trim().toLowerCase()
    : "";
  if (!isUuid(rawUserId)) {
    throw new ValidationError("user_id must be a valid UUID");
  }
  const source = typeof body.source === "string" ? body.source.trim() : "";
  if (
    source.length === 0 ||
    source.length > MAX_SOURCE_LENGTH ||
    hasControlChars(source)
  ) {
    throw new ValidationError(
      `source must be 1..${MAX_SOURCE_LENGTH} printable characters`,
    );
  }
  if (!Array.isArray(body.days) || body.days.length === 0) {
    throw new ValidationError("days must be a non-empty array");
  }
  if (body.days.length > MAX_DAYS_PER_REQUEST) {
    throw new ValidationError(
      `days may contain at most ${MAX_DAYS_PER_REQUEST} entries`,
    );
  }

  const seenDays = new Set<string>();
  const rows: GarminDailyMetricInsert[] = [];

  for (const [index, entry] of body.days.entries()) {
    const prefix = `days[${index}]`;
    if (!isPlainObject(entry)) {
      throw new ValidationError(`${prefix} must be an object`);
    }
    const localDay = parseLocalDay(entry.local_day, `${prefix}.local_day`);
    if (seenDays.has(localDay)) {
      throw new ValidationError(`Duplicate local_day ${localDay} in batch`);
    }
    seenDays.add(localDay);

    rows.push({
      user_id: rawUserId,
      local_day: localDay,
      synced_at: parseIsoTimestamp(entry.synced_at, `${prefix}.synced_at`),
      source,
      worn_overnight: parseNullableBoolean(
        entry.worn_overnight,
        `${prefix}.worn_overnight`,
      ),
      sleep_minutes: parseNullableInt(
        entry.sleep_minutes,
        `${prefix}.sleep_minutes`,
        0,
        1440,
      ),
      sleep_deep_minutes: parseNullableInt(
        entry.sleep_deep_minutes,
        `${prefix}.sleep_deep_minutes`,
        0,
        1440,
      ),
      sleep_rem_minutes: parseNullableInt(
        entry.sleep_rem_minutes,
        `${prefix}.sleep_rem_minutes`,
        0,
        1440,
      ),
      sleep_light_minutes: parseNullableInt(
        entry.sleep_light_minutes,
        `${prefix}.sleep_light_minutes`,
        0,
        1440,
      ),
      sleep_awake_minutes: parseNullableInt(
        entry.sleep_awake_minutes,
        `${prefix}.sleep_awake_minutes`,
        0,
        1440,
      ),
      sleep_score: parseNullableInt(
        entry.sleep_score,
        `${prefix}.sleep_score`,
        0,
        100,
      ),
      sleep_midpoint_min: parseNullableInt(
        entry.sleep_midpoint_min,
        `${prefix}.sleep_midpoint_min`,
        -720,
        1440,
      ),
      sleep_midpoint_drift_min: parseNullableInt(
        entry.sleep_midpoint_drift_min,
        `${prefix}.sleep_midpoint_drift_min`,
        -720,
        720,
      ),
      sleep_debt_3d_min: parseNullableInt(
        entry.sleep_debt_3d_min,
        `${prefix}.sleep_debt_3d_min`,
        -1440,
        4320,
      ),
      hrv_overnight_ms: parseNullableNumber(
        entry.hrv_overnight_ms,
        `${prefix}.hrv_overnight_ms`,
        0,
        500,
      ),
      hrv_baseline_30d_ms: parseNullableNumber(
        entry.hrv_baseline_30d_ms,
        `${prefix}.hrv_baseline_30d_ms`,
        0,
        500,
      ),
      hrv_mad_30d: parseNullableNumber(
        entry.hrv_mad_30d,
        `${prefix}.hrv_mad_30d`,
        -50,
        50,
      ),
      hrv_low_streak_days: parseNullableInt(
        entry.hrv_low_streak_days,
        `${prefix}.hrv_low_streak_days`,
        0,
        365,
      ),
      rhr_bpm: parseNullableInt(entry.rhr_bpm, `${prefix}.rhr_bpm`, 20, 220),
      rhr_delta_14d_bpm: parseNullableNumber(
        entry.rhr_delta_14d_bpm,
        `${prefix}.rhr_delta_14d_bpm`,
        -100,
        100,
      ),
      resp_median_brpm: parseNullableNumber(
        entry.resp_median_brpm,
        `${prefix}.resp_median_brpm`,
        4,
        60,
      ),
      resp_delta_14d_brpm: parseNullableNumber(
        entry.resp_delta_14d_brpm,
        `${prefix}.resp_delta_14d_brpm`,
        -30,
        30,
      ),
      body_battery_peak: parseNullableInt(
        entry.body_battery_peak,
        `${prefix}.body_battery_peak`,
        0,
        100,
      ),
      body_battery_low: parseNullableInt(
        entry.body_battery_low,
        `${prefix}.body_battery_low`,
        0,
        100,
      ),
      stress_median: parseNullableInt(
        entry.stress_median,
        `${prefix}.stress_median`,
        0,
        100,
      ),
      spo2_median: parseNullableNumber(
        entry.spo2_median,
        `${prefix}.spo2_median`,
        50,
        100,
      ),
      latest_hr_bpm: parseNullableInt(
        entry.latest_hr_bpm,
        `${prefix}.latest_hr_bpm`,
        20,
        250,
      ),
      latest_hr_at: parseNullableTimestamp(
        entry.latest_hr_at,
        `${prefix}.latest_hr_at`,
      ),
      training_load_acute_7d: parseNullableNumber(
        entry.training_load_acute_7d,
        `${prefix}.training_load_acute_7d`,
        0,
        20000,
      ),
      training_load_chronic_28d: parseNullableNumber(
        entry.training_load_chronic_28d,
        `${prefix}.training_load_chronic_28d`,
        0,
        20000,
      ),
      training_acwr: parseNullableNumber(
        entry.training_acwr,
        `${prefix}.training_acwr`,
        0,
        10,
      ),
      state: parseState(entry.state, `${prefix}.state`),
      flags: parseFlags(entry.flags, `${prefix}.flags`),
      summary: parseSummary(entry.summary, `${prefix}.summary`),
      raw_blob_count: parseRequiredInt(
        entry.raw_blob_count,
        `${prefix}.raw_blob_count`,
        0,
        10000,
      ),
    });
  }

  return rows;
}

export async function handleIngestGarmin(
  req: Request,
  dependencies: IngestGarminDependencies,
): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return json({ error: "Method not allowed" }, 405);
  }
  try {
    const expected = dependencies.env("SHUDO_GARMIN_SECRET") ?? "";
    if (expected.length < MIN_SECRET_LENGTH) {
      console.error("ingest_garmin_misconfigured", { reason: "garmin_secret" });
      return json({ error: "Garmin ingest is not configured" }, 500);
    }
    const supplied = req.headers.get("x-shudo-garmin-secret")?.trim() ?? "";
    if (!supplied || !await secretMatches(supplied, expected)) {
      return json({ error: "Authentication required" }, 401);
    }

    const body = await req.json().catch(() => null);
    let rows: GarminDailyMetricInsert[];
    try {
      rows = parseIngestGarminPayload(body);
    } catch (error) {
      if (error instanceof ValidationError) {
        return json({ error: error.message }, 400);
      }
      throw error;
    }

    const admin = dependencies.createAdmin();
    const { error } = await admin
      .from("garmin_daily_metrics")
      .upsert(rows, { onConflict: "user_id,local_day" });
    if (error) {
      const code = (error as { code?: string }).code;
      if (code === "23503") {
        return json({ error: "Unknown user_id" }, 400);
      }
      console.error("ingest_garmin_upsert_failed", {
        code: code ?? null,
        message: String((error as { message?: string }).message ?? error).slice(
          0,
          300,
        ),
      });
      return json({ error: "Garmin ingest failed" }, 500);
    }

    return json({
      ok: true,
      upserted: rows.length,
      days: rows.map((row) => row.local_day),
    }, 200);
  } catch (error) {
    console.error("ingest_garmin_failed", {
      message: String((error as Error)?.message ?? error).slice(0, 300),
    });
    return json({ error: "Garmin ingest failed" }, 500);
  }
}
