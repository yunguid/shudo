import type { SupabaseClient } from "jsr:@supabase/supabase-js@2.110.7";
import {
  type Anthropic,
  callClaudeStructured,
  CLAUDE_MODELS,
  ClaudeRefusalError,
  type ClaudeUsage,
} from "./claude.ts";
import {
  allowedFiguresFor,
  avoidOpeners,
  buildCoachBrief,
  buildStatePack,
  type CoachContext,
  coachSystemBlocks,
  loadCoachContext,
  logCompleteness,
  numeric,
  paceOf,
  pickShape,
  recentThreadForPack,
  renderMemoryBlock,
} from "./coach_context.ts";
import {
  type CoachCopyPolicy,
  coachCopyReview,
  coachCopyViolation,
  type CoachRenderOutput,
  splitBubbles,
  stripPreamble,
} from "./coach_copy.ts";
import {
  fallbackReactionCopy,
  fallbackSlotCopy,
  type FallbackSnapshot,
  type ReactionKind,
} from "./coach_fallbacks.ts";
import { openQuestions } from "./coach_memory.ts";
import {
  COACH_DAY_PLAN_INSTRUCTIONS,
  COACH_PERSONA_VERSION,
  type CoachMode,
  humanizePushClock,
} from "./coach_persona.ts";
import {
  addDays,
  type CoachSlotKey,
  formatClock,
  isBehindPace,
  isQuietMinute,
  parseClock,
  planCoachSlots,
  type PlannedSlot,
  SLOT_KEYS,
} from "./coach_policy.ts";
import {
  claimCoachRun,
  type CoachMessageInput,
  type CoachRunSummary,
  completeCoachRun,
  failCoachRun,
  getCoachRuns,
  isClaimed,
} from "./coach_rpc.ts";
import { recordCoachUsage } from "./coach_usage.ts";

/// One Sonnet call per state change: an optional reaction to what Luke just
/// logged plus copy for every remaining slot. Slots come from the pure
/// policy; the model only writes. Every body passes assertCoachCopy or is
/// repaired once, then dropped (slots) or replaced by a template (reaction).
/// Plans write no memory: they run many times a day and could only append,
/// which filled the notes with narration of their own texts and evicted
/// real ones. The nightly digest curates notes; chat's remember tool keeps
/// what he says.

export const COACH_PLAN_MODEL = CLAUDE_MODELS.sonnet;
const PLAN_TIMEOUT_MS = 45_000;
const REPAIR_TIMEOUT_MS = 25_000;

export type CoachPlanTrigger =
  | "foreground"
  | "meal_complete"
  | "meal_corrected"
  | "activity_complete"
  | "checkin"
  | "settings"
  | "bg_refresh"
  | "chat"
  | "daily";

export type CoachPlanRequest = {
  userId: string;
  trigger: CoachPlanTrigger;
  entryId?: string | null;
  activityId?: string | null;
  /// True when the app asked in the foreground: reactions don't notify.
  foreground?: boolean;
  timezone?: string | null;
};

export type CoachPlanDependencies = {
  client?: Anthropic;
  now?: () => Date;
  loadContext?: typeof loadCoachContext;
};

export type CoachPlanOutcome = {
  status: string;
  runId: string | null;
  generated: boolean;
  messageIds: string[];
};

const REACTION_KINDS = ["meal_ack", "workout_ack", "weigh_in_ack"] as const;

export const COACH_PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    reaction: {
      anyOf: [
        {
          type: "object",
          additionalProperties: false,
          properties: {
            kind: { type: "string", enum: [...REACTION_KINDS] },
            body: { type: "string", minLength: 1, maxLength: 600 },
            push_body: { type: ["string", "null"], maxLength: 150 },
          },
          required: ["kind", "body", "push_body"],
        },
        { type: "null" },
      ],
    },
    slots: {
      type: "array",
      maxItems: 10,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          slot_key: { type: "string", enum: [...SLOT_KEYS] },
          deliver_local: { type: "string" },
          day: { type: "string", enum: ["today", "tomorrow"] },
          skip: { type: "boolean" },
          kind: { type: "string", enum: ["checkpoint", "plan", "recap"] },
          body: { type: "string", maxLength: 600 },
          push_body: { type: ["string", "null"], maxLength: 150 },
        },
        required: [
          "slot_key",
          "deliver_local",
          "day",
          "skip",
          "kind",
          "body",
          "push_body",
        ],
      },
    },
    day_theme: { type: ["string", "null"], maxLength: 80 },
  },
  required: ["reaction", "slots", "day_theme"],
} as const;

type PlanOutputSlot = {
  slot_key: string;
  deliver_local: string;
  day: "today" | "tomorrow";
  skip: boolean;
  kind: string;
  body: string;
  push_body: string | null;
};

export type PlanOutput = {
  reaction: { kind: string; body: string; push_body: string | null } | null;
  slots: PlanOutputSlot[];
  day_theme: string | null;
};

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function nullableText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Tolerant parse: malformed items are dropped, never thrown. */
export function parsePlanOutput(value: unknown): PlanOutput {
  const object = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const reaction = object.reaction && typeof object.reaction === "object"
    ? object.reaction as Record<string, unknown>
    : null;
  const slots = Array.isArray(object.slots) ? object.slots : [];
  return {
    reaction: reaction && text(reaction.body).trim()
      ? {
        kind: text(reaction.kind),
        body: text(reaction.body),
        push_body: nullableText(reaction.push_body),
      }
      : null,
    slots: slots.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const slot = item as Record<string, unknown>;
      if (!SLOT_KEYS.includes(slot.slot_key as typeof SLOT_KEYS[number])) {
        return [];
      }
      return [{
        slot_key: text(slot.slot_key),
        deliver_local: text(slot.deliver_local),
        day: slot.day === "tomorrow" ? "tomorrow" : "today",
        skip: slot.skip === true,
        kind: text(slot.kind),
        body: text(slot.body),
        push_body: nullableText(slot.push_body),
      }];
    }),
    day_theme: nullableText(object.day_theme),
  };
}

export type ReactionPlan = {
  kind: ReactionKind;
  mode: CoachMode;
  subjectKey: string;
  subject: Record<string, unknown>;
  payload: Record<string, unknown>;
  entryId: string | null;
  activityId: string | null;
  /// The thread day the reaction belongs on: the subject's own day, so it
  /// sits next to the meal or workout card.
  localDay: string;
};

async function hasAck(
  admin: SupabaseClient,
  userId: string,
  kind: string,
  column: "entry_id" | "activity_id" | "local_day",
  value: string,
): Promise<boolean> {
  const { data, error } = await admin.from("coach_messages")
    .select("id")
    .eq("user_id", userId)
    .eq("kind", kind)
    .eq(column, value)
    .limit(1);
  if (error) throw error;
  return Array.isArray(data) && data.length > 0;
}

/// A chat reply already reacted to this meal or workout (he logged it by
/// talking to the coach): the reply was the acknowledgment, so the later
/// automatic reaction would be a second text about the same thing.
export async function ackedInChat(
  admin: SupabaseClient,
  userId: string,
  field: "acked_entry_ids" | "acked_activity_ids",
  id: string,
  now: Date,
): Promise<boolean> {
  const { data, error } = await admin.from("coach_messages")
    .select("id,payload")
    .eq("user_id", userId)
    .eq("role", "coach")
    .eq("kind", "text")
    .gte("created_at", new Date(now.getTime() - 12 * 3_600_000).toISOString())
    .order("created_at", { ascending: false })
    .limit(40);
  if (error) throw error;
  return ((data ?? []) as Array<{ payload: Record<string, unknown> | null }>)
    .some((row) => {
      const ids = row.payload?.[field];
      return Array.isArray(ids) && ids.includes(id);
    });
}

/// The finished subject from the coached day, or (after midnight, when the
/// app files it under the next calendar day) from the day either side.
async function findSubject<T extends { id: string; local_day: string }>(
  admin: SupabaseClient,
  context: CoachContext,
  table: "entries" | "activities",
  columns: string,
  id: string,
  inContext: T | undefined,
): Promise<T | null> {
  if (inContext) return inContext;
  const { data, error } = await admin.from(table)
    .select(columns)
    .eq("user_id", context.userId)
    .eq("id", id)
    .eq("status", "complete")
    .gte("local_day", addDays(context.localDay, -1))
    .lte("local_day", addDays(context.localDay, 1))
    .limit(1);
  if (error) throw error;
  return ((data ?? []) as unknown as T[])[0] ?? null;
}

function crossDayNote(
  context: CoachContext,
  day: string,
): Record<string, unknown> {
  return day === context.localDay ? {} : {
    day_note:
      `Logged under ${day}, not the day in the pack: react to the item itself and cite no totals.`,
  };
}

/// Which logged thing, if any, deserves an immediate reaction. A subject
/// that already has an ack (an earlier plan reacted, or the chat reply that
/// logged it) is never acknowledged twice.
export async function resolveReaction(
  admin: SupabaseClient,
  context: CoachContext,
  request: CoachPlanRequest,
): Promise<ReactionPlan | null> {
  if (
    (request.trigger === "meal_complete" ||
      request.trigger === "meal_corrected") && request.entryId
  ) {
    const meal = await findSubject(
      admin,
      context,
      "entries",
      "id,local_day,occurred_at,created_at,updated_at,title,status,calories_kcal,protein_g,carbs_g,fat_g",
      request.entryId,
      context.meals.find((row) =>
        row.id === request.entryId && row.status === "complete"
      ),
    );
    if (!meal) return null;
    if (await hasAck(admin, context.userId, "meal_ack", "entry_id", meal.id)) {
      return null;
    }
    if (
      request.trigger === "meal_complete" &&
      await ackedInChat(
        admin,
        context.userId,
        "acked_entry_ids",
        meal.id,
        context.now,
      )
    ) return null;
    return {
      kind: "meal_ack",
      mode: "meal_ack",
      subjectKey: `meal:${meal.id}`,
      subject: {
        title: meal.title,
        calories_kcal: numeric(meal.calories_kcal),
        protein_g: numeric(meal.protein_g),
        corrected: request.trigger === "meal_corrected",
        ...crossDayNote(context, meal.local_day),
      },
      payload: { entry_id: meal.id },
      entryId: meal.id,
      activityId: null,
      localDay: meal.local_day,
    };
  }
  if (request.trigger === "activity_complete" && request.activityId) {
    const activity = await findSubject(
      admin,
      context,
      "activities",
      "id,local_day,occurred_at,updated_at,title,kind,status,duration_min,active_kcal,details",
      request.activityId,
      context.activities.find((row) =>
        row.id === request.activityId && row.status === "complete"
      ),
    );
    if (!activity) return null;
    if (
      await hasAck(
        admin,
        context.userId,
        "workout_ack",
        "activity_id",
        activity.id,
      ) ||
      await ackedInChat(
        admin,
        context.userId,
        "acked_activity_ids",
        activity.id,
        context.now,
      )
    ) return null;
    const details = activity.details ?? {};
    const prs = Array.isArray(details.prs) ? details.prs.slice(0, 5) : [];
    return {
      kind: "workout_ack",
      mode: "workout_ack",
      subjectKey: `activity:${activity.id}`,
      subject: {
        title: activity.title,
        kind: activity.kind,
        duration_min: activity.duration_min,
        active_kcal: activity.active_kcal,
        exercises: Array.isArray(details.exercises)
          ? details.exercises.slice(0, 8)
          : [],
        prs,
        ...crossDayNote(context, activity.local_day),
      },
      payload: { activity_id: activity.id, prs },
      entryId: null,
      activityId: activity.id,
      localDay: activity.local_day,
    };
  }
  if (request.trigger === "checkin" && context.checkin) {
    if (
      await hasAck(
        admin,
        context.userId,
        "weigh_in_ack",
        "local_day",
        context.localDay,
      )
    ) return null;
    const weight = context.checkin.weight_kg === null
      ? null
      : numeric(context.checkin.weight_kg);
    return {
      kind: "weigh_in_ack",
      mode: "checkin_ack",
      subjectKey: `checkin:${context.checkin.id}`,
      subject: {
        weight_kg: weight,
        photo_attached: Boolean(context.checkin.progress_photo_path),
        pose_match: "unknown",
      },
      payload: {
        local_day: context.localDay,
        ...(context.checkin.progress_photo_path
          ? { photo_path: context.checkin.progress_photo_path }
          : {}),
        ...(weight !== null ? { weight_kg: weight } : {}),
      },
      entryId: null,
      activityId: null,
      localDay: context.localDay,
    };
  }
  return null;
}

/// Slots that may carry an open question, most expendable topic first.
const ASK_SLOT_PREFERENCE: readonly CoachSlotKey[] = [
  "mid_morning",
  "afternoon",
  "lunch",
  "dinner",
  "breakfast",
];
const ASK_COOLDOWN_MS = 36 * 3_600_000;

/// First run: memory holds questions the coach still needs answered
/// (scale? gym? lift days?). One slot today asks the next one, and only
/// when no question went out in the last 36 hours, so he is never quizzed.
export function pickAskSlot(
  context: CoachContext,
  slots: PlannedSlot[],
): { slotKey: CoachSlotKey; day: "today"; question: string } | null {
  if (context.wellbeingHold || !context.memory) return null;
  const question = openQuestions(context.memory.sections)[0];
  if (!question) return null;
  const askedRecently = context.thread.some((row) =>
    row.role === "coach" && typeof row.payload?.asks === "string" &&
    context.now.getTime() - Date.parse(row.deliver_at) < ASK_COOLDOWN_MS
  );
  if (askedRecently) return null;
  for (const key of ASK_SLOT_PREFERENCE) {
    const slot = slots.find((item) =>
      item.day === "today" && item.slot_key === key
    );
    if (slot) return { slotKey: key, day: "today", question };
  }
  return null;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest)).map((byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

/// What the day's texts are written from. A slot passing, a text going
/// out, or a memory version bump changes none of it, so none of them
/// re-plans the day; a finished meal or workout, a check-in, his own words,
/// a goal, schedule or settings change, morning sleep/HRV recovery state,
/// or a new coach day does. Intraday heart-rate ticks are deliberately
/// excluded so they never cause re-plan churn. Meals and workouts count
/// once they're finished: the completion re-plans.
export function planFingerprint(
  context: CoachContext,
  slots: PlannedSlot[],
): Promise<string> {
  const finished = (row: { status: string }) => row.status === "complete";
  const optNum = (value: number | string | null | undefined): number | null => {
    if (value === null || value === undefined || value === "") return null;
    const parsed = typeof value === "number" ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const todayRecovery =
    context.garminMetrics.find((row) => row.local_day === context.localDay) ??
      null;
  return sha256Hex(JSON.stringify({
    v: COACH_PERSONA_VERSION,
    day: context.localDay,
    timezone: context.timezone,
    meals: context.meals.filter(finished).map((meal) => [
      meal.id,
      meal.updated_at,
    ]),
    activities: context.activities.filter(finished).map((activity) => [
      activity.id,
      activity.updated_at,
    ]),
    checkin: context.checkin
      ? [context.checkin.id, context.checkin.updated_at]
      : null,
    said: context.recentUserMessages.at(-1)?.id ?? null,
    schedule: context.schedule,
    questions: context.memory ? openQuestions(context.memory.sections) : [],
    digest: context.digests.at(-1)?.local_day ?? null,
    goal: [
      context.profile.goal_type,
      context.profile.target_weight_kg,
      context.profile.goal_date,
    ],
    training_plan: context.trainingPlan?.id ?? null,
    settings: context.settings,
    targets: context.targets,
    wellbeing: context.wellbeingHold,
    tomorrow: slots.some((slot) => slot.day === "tomorrow"),
    ...(todayRecovery
      ? {
        body: [
          todayRecovery.local_day,
          todayRecovery.state,
          [...(todayRecovery.flags ?? [])].sort(),
          optNum(todayRecovery.sleep_minutes),
          optNum(todayRecovery.hrv_overnight_ms),
        ],
      }
      : {}),
  }));
}

/// The day's newest plan run: the texts out there are its texts.
async function latestPlanRun(
  admin: SupabaseClient,
  userId: string,
  localDay: string,
): Promise<CoachRunSummary | null> {
  try {
    const [run] = await getCoachRuns(admin, {
      userId,
      localDay,
      operation: "coach_checkpoint",
      limit: 1,
    });
    return run ?? null;
  } catch (error) {
    console.warn("coach_plan_latest_run_failed", { message: String(error) });
    return null;
  }
}

/// The run key for this plan. Nothing new since the latest plan (however
/// many of its slots have passed): that run's key, so the claim returns it
/// and no model is called. Otherwise a key chained past the latest run, so
/// a state that comes back (a meal logged, then deleted) still re-plans,
/// and concurrent triggers for one state still share a run.
async function planCheckpointKey(
  fingerprint: string,
  reaction: ReactionPlan | null,
  latest:
    | Pick<CoachRunSummary, "id" | "checkpoint_key" | "input_fingerprint">
    | null,
): Promise<string> {
  if (!reaction && latest && latest.input_fingerprint === fingerprint) {
    return latest.checkpoint_key;
  }
  const chained = await sha256Hex(
    [fingerprint, reaction?.subjectKey ?? "", latest?.id ?? ""].join(":"),
  );
  return `plan:${chained.slice(0, 16)}`;
}

function fallbackSnapshot(context: CoachContext): FallbackSnapshot {
  return {
    name: context.profile.display_name?.trim().split(/\s+/u)[0] ?? null,
    mealsLogged:
      context.meals.filter((meal) => meal.status === "complete").length,
    minutesSinceLastLog: context.lastLogAt
      ? Math.round(
        (context.now.getTime() - context.lastLogAt.getTime()) / 60_000,
      )
      : null,
    calories: {
      logged: context.totals.calories_kcal,
      target: context.targets.calories_kcal,
      remaining: context.remaining.calories_kcal,
    },
    protein: {
      logged: context.totals.protein_g,
      target: context.targets.protein_g,
      remaining: context.remaining.protein_g,
    },
    wellbeingHold: context.wellbeingHold,
  };
}

type WrittenMessage = { key: string; message: CoachMessageInput };

type CopyCandidate = {
  key: string;
  mode: CoachMode;
  bubbles: string[];
  push: string | null;
  dayTheme: string | null;
};

function copyPolicy(
  context: CoachContext,
  mode: CoachMode,
  allowedFigures: number[],
  pushCapable: boolean,
): CoachCopyPolicy {
  return {
    mode,
    profanity: context.settings.profanity,
    emojiAllowed: context.settings.emoji,
    allowedFigures: context.wellbeingHold ? [] : allowedFigures,
    pushCapable,
  };
}

function candidateOutput(candidate: CopyCandidate): CoachRenderOutput {
  return {
    skip: false,
    bubbles: candidate.bubbles,
    push_body: candidate.push,
    day_theme: candidate.dayTheme,
  };
}

function shiftedMinutes(planned: string, proposed: string): number | null {
  const plannedMinutes = parseClock(planned);
  const proposedMinutes = parseClock(proposed);
  if (plannedMinutes === null || proposedMinutes === null) return null;
  let delta = ((proposedMinutes - plannedMinutes) % 1440 + 1440) % 1440;
  if (delta > 720) delta -= 1440;
  return Math.abs(delta) <= 30 ? delta : null;
}

/// Turns validated copy into persisted messages, with card payloads.
function slotMessage(
  context: CoachContext,
  slot: PlannedSlot,
  bubbles: string[],
  push: string | null,
  dayTheme: string | null,
  shiftMinutes: number,
  extraPayload: Record<string, unknown>,
): CoachMessageInput {
  let deliverAt = slot.deliver_at;
  if (shiftMinutes !== 0) {
    const shifted = new Date(
      Date.parse(slot.deliver_at) + shiftMinutes * 60_000,
    );
    if (shifted.getTime() > context.now.getTime() + 2 * 60_000) {
      deliverAt = shifted.toISOString();
    }
  }
  const notify = slot.notify && push !== null;
  const remaining = slot.day === "tomorrow"
    ? context.targets
    : context.remaining;
  const payload: Record<string, unknown> = {
    slot_key: slot.slot_key,
    topic: slot.topic,
    mode: slot.mode,
    as_of: context.now.toISOString(),
    persona_version: COACH_PERSONA_VERSION,
    ...extraPayload,
    ...(notify ? { push_body: push } : {}),
  };
  if (slot.kind === "plan") {
    // The game plan's focus is today's. Tomorrow's comes with the digest
    // of today, and the 5 am plan puts it on tomorrow's card.
    const focus = slot.day === "today" && Array.isArray(context.gamePlan?.focus)
      ? (context.gamePlan.focus as unknown[]).filter((item): item is string =>
        typeof item === "string"
      ).slice(0, 3)
      : [];
    Object.assign(payload, { theme: dayTheme, remaining, actions: focus });
  } else if (slot.kind === "recap") {
    Object.assign(payload, {
      kind: "day",
      kcal: context.totals.calories_kcal,
      protein_g: context.totals.protein_g,
      kcal_target: context.targets.calories_kcal,
      protein_target_g: context.targets.protein_g,
      headline: bubbles[0] ?? "",
      log_completeness: logCompleteness(context),
    });
  } else {
    Object.assign(payload, {
      remaining,
      on_track: !isBehindPace(paceOf(context), context.clock.coachMinutes),
    });
  }
  return {
    kind: slot.kind,
    body: bubbles.join("\n\n"),
    payload,
    deliver_at: deliverAt,
    local_day: slot.local_day,
    slot_key: slot.slot_key,
    notify,
  };
}

function reactionMessage(
  context: CoachContext,
  reaction: ReactionPlan,
  bubbles: string[],
  push: string | null,
  notifyAllowed: boolean,
): CoachMessageInput {
  const notify = notifyAllowed && push !== null &&
    reaction.kind !== "weigh_in_ack";
  return {
    kind: reaction.kind,
    body: bubbles.join("\n\n"),
    payload: {
      ...reaction.payload,
      mode: reaction.mode,
      persona_version: COACH_PERSONA_VERSION,
      ...(notify ? { push_body: push } : {}),
    },
    deliver_at: context.now.toISOString(),
    local_day: reaction.localDay,
    notify,
    entry_id: reaction.entryId,
    activity_id: reaction.activityId,
  };
}

function pushFor(bubbles: string[], proposed: string | null): string | null {
  if (proposed && !/[\r\n]/u.test(proposed)) {
    return humanizePushClock(stripPreamble(proposed));
  }
  const first = bubbles.length === 1 ? bubbles[0] : null;
  return first && Array.from(first).length <= 150
    ? humanizePushClock(first)
    : null;
}

/// Bubbles with any assistant throat-clearing dropped from the first one.
function cleanBubbles(body: string, max: number): string[] {
  const bubbles = splitBubbles(body, max);
  if (bubbles.length) bubbles[0] = stripPreamble(bubbles[0]);
  return bubbles.filter(Boolean);
}

type ModelCopy = {
  messages: WrittenMessage[];
  dayTheme: string | null;
  model: string | null;
  responseId: string | null;
  fallbackUsed: boolean;
  dropped: string[];
};

function templateCopy(
  context: CoachContext,
  slots: PlannedSlot[],
  reaction: ReactionPlan | null,
  reactionNotify: boolean,
  allowedFigures: number[],
): ModelCopy {
  const snapshot = fallbackSnapshot(context);
  const messages: WrittenMessage[] = [];
  const dropped: string[] = [];
  if (reaction) {
    const copy = fallbackReactionCopy(reaction.kind, snapshot);
    messages.push({
      key: "reaction",
      message: reactionMessage(
        context,
        reaction,
        [copy.body],
        copy.push_body,
        reactionNotify,
      ),
    });
  }
  for (const slot of slots) {
    const copy = fallbackSlotCopy(slot.topic, snapshot);
    const violation = copy
      ? coachCopyViolation(
        {
          skip: false,
          bubbles: [copy.body],
          push_body: slot.notify ? copy.push_body : null,
        },
        copyPolicy(context, slot.mode, allowedFigures, slot.notify),
      )
      : null;
    if (!copy || violation) {
      dropped.push(slot.slot_key);
      continue;
    }
    messages.push({
      key: `${slot.day}:${slot.slot_key}`,
      message: slotMessage(
        context,
        slot,
        [copy.body],
        slot.notify ? copy.push_body : null,
        null,
        0,
        { fallback: true },
      ),
    });
  }
  return {
    messages,
    dayTheme: null,
    model: null,
    responseId: null,
    fallbackUsed: true,
    dropped,
  };
}

/** Writes and validates the batch; falls back to templates on refusal. */
export async function writePlanCopy(
  context: CoachContext,
  slots: PlannedSlot[],
  reaction: ReactionPlan | null,
  options: {
    reactionNotify: boolean;
    seed: string;
    client?: Anthropic;
    onUsage?: (usage: ClaudeUsage) => void;
    /// The slot that asks the next open question, if any.
    ask?: ReturnType<typeof pickAskSlot>;
  },
): Promise<ModelCopy> {
  const allowedFigures = allowedFiguresFor(context, reaction?.subject ?? null);
  const usedOpeners: string[] = [];
  const isAskSlot = (slot: { slot_key: string; day: string }) =>
    options.ask?.slotKey === slot.slot_key && options.ask.day === slot.day;
  const requestSlots = slots.map((slot) => {
    const shape = pickShape(
      `${options.seed}:${slot.day}:${slot.slot_key}`,
      usedOpeners,
    );
    usedOpeners.push(shape.opener);
    return {
      slot_key: slot.slot_key,
      day: slot.day,
      deliver_local: slot.deliver_local,
      kind: slot.kind,
      topic: slot.topic,
      mode: slot.mode,
      push: slot.notify,
      shape,
      ...(isAskSlot(slot) ? { ask: options.ask!.question } : {}),
    };
  });
  const pack = buildStatePack(context, {
    thread: {
      recent: recentThreadForPack(context),
      avoid_openers: avoidOpeners(context),
      pushes_sent_today: context.proactiveDeliveredToday,
    },
    request: {
      reaction: reaction
        ? {
          kind: reaction.kind,
          mode: reaction.mode,
          subject: reaction.subject,
          push: options.reactionNotify && reaction.kind !== "weigh_in_ack",
        }
        : null,
      slots: requestSlots,
    },
  });
  const system = coachSystemBlocks(
    context.profile.goal_type,
    COACH_DAY_PLAN_INSTRUCTIONS,
    renderMemoryBlock(context),
  );
  const brief = buildCoachBrief(context, {
    includeTomorrow: slots.some((slot) => slot.day === "tomorrow"),
  });
  const userContent = `<brief>\n${brief}\n</brief>\n\n<context_pack>\n${
    JSON.stringify(pack)
  }\n</context_pack>\n\nWrite the batch described in request: the reaction (if requested) and one entry per requested slot, in the same order.`;

  let output: PlanOutput;
  let model: string | null = null;
  let responseId: string | null = null;
  try {
    const result = await callClaudeStructured({
      workload: "coach_plan",
      model: COACH_PLAN_MODEL,
      effort: "low",
      system,
      messages: [{ role: "user", content: userContent }],
      schema: COACH_PLAN_SCHEMA,
      schemaName: "submit_coach_plan",
      maxTokens: 8_000,
      timeoutMs: PLAN_TIMEOUT_MS,
      client: options.client,
    });
    options.onUsage?.(result.usage);
    output = parsePlanOutput(result.output);
    model = result.model;
    responseId = result.messageId;
  } catch (error) {
    console.warn("coach_plan_model_failed", {
      refusal: error instanceof ClaudeRefusalError,
      message: String((error as Error)?.message ?? error),
    });
    return templateCopy(
      context,
      slots,
      reaction,
      options.reactionNotify,
      allowedFigures,
    );
  }

  // One day_theme per batch: it belongs to the first morning plan in it
  // (today's at 5 am, otherwise tomorrow's).
  const themed = slots.find((slot) => slot.kind === "plan");
  const collect = (candidateOutput: PlanOutput) => {
    const candidates = new Map<string, CopyCandidate>();
    if (reaction && candidateOutput.reaction) {
      const bubbles = cleanBubbles(candidateOutput.reaction.body, 1);
      candidates.set("reaction", {
        key: "reaction",
        mode: reaction.mode,
        bubbles,
        push: options.reactionNotify && reaction.kind !== "weigh_in_ack"
          ? pushFor(bubbles, candidateOutput.reaction.push_body)
          : null,
        dayTheme: null,
      });
    }
    for (const slot of slots) {
      const written = candidateOutput.slots.find((item) =>
        item.slot_key === slot.slot_key && item.day === slot.day
      );
      if (!written || written.skip || !written.body.trim()) continue;
      const bubbles = cleanBubbles(written.body, 2);
      if (bubbles.length === 0) continue;
      candidates.set(`${slot.day}:${slot.slot_key}`, {
        key: `${slot.day}:${slot.slot_key}`,
        mode: slot.mode,
        bubbles,
        push: slot.notify ? pushFor(bubbles, written.push_body) : null,
        dayTheme: slot === themed ? candidateOutput.day_theme : null,
      });
    }
    return candidates;
  };

  /// Safety problems drop a slot; voice problems (machinery, preamble, too
  /// long, tics) get one repair, and a safe original is kept if it fails.
  const review = (candidate: CopyCandidate) =>
    coachCopyReview(
      candidateOutput(candidate),
      copyPolicy(
        context,
        candidate.mode,
        allowedFigures,
        candidate.push !== null,
      ),
    );
  const validate = (candidates: Map<string, CopyCandidate>) => {
    const failures = new Map<string, string>();
    for (const candidate of candidates.values()) {
      const result = review(candidate);
      const violation = result.safety ?? result.voice;
      if (violation) failures.set(candidate.key, violation.message);
    }
    return failures;
  };

  const candidates = collect(output);
  let failures = validate(candidates);
  if (failures.size > 0) {
    try {
      const repair = await callClaudeStructured({
        workload: "coach_plan_repair",
        model: COACH_PLAN_MODEL,
        effort: "low",
        system,
        messages: [{
          role: "user",
          content: `${userContent}\n\n<previous_output>\n${
            JSON.stringify(output)
          }\n</previous_output>\n\nThese items broke the copy rules: ${
            [...failures.entries()].map(([key, reason]) => `${key} (${reason})`)
              .join("; ")
          }. Rewrite only those items so they follow every rule (use only figures from the pack). Return the same JSON shape containing just the rewritten items; reaction null unless it is one of them.`,
        }],
        schema: COACH_PLAN_SCHEMA,
        schemaName: "submit_coach_plan",
        maxTokens: 4_000,
        timeoutMs: REPAIR_TIMEOUT_MS,
        client: options.client,
      });
      options.onUsage?.(repair.usage);
      const repaired = collect(parsePlanOutput(repair.output));
      for (const key of failures.keys()) {
        const replacement = repaired.get(key);
        if (!replacement) continue;
        // Keep the original when the rewrite is less safe than it was.
        const original = candidates.get(key);
        if (
          original && !review(original).safety && review(replacement).safety
        ) continue;
        candidates.set(key, replacement);
      }
    } catch (error) {
      console.warn("coach_plan_repair_failed", {
        message: String((error as Error)?.message ?? error),
      });
    }
  }
  // Only safety failures block copy now; voice-only misses ship as written.
  failures = new Map();
  for (const candidate of candidates.values()) {
    const result = review(candidate);
    if (result.safety) failures.set(candidate.key, result.safety.message);
    else if (result.voice) {
      console.info("coach_plan_voice_kept", {
        key: candidate.key,
        code: result.voice.code,
      });
    }
  }

  const messages: WrittenMessage[] = [];
  const dropped: string[] = [];
  if (reaction) {
    const candidate = candidates.get("reaction");
    if (candidate && !failures.has("reaction")) {
      messages.push({
        key: "reaction",
        message: reactionMessage(
          context,
          reaction,
          candidate.bubbles,
          candidate.push,
          options.reactionNotify,
        ),
      });
    } else {
      const copy = fallbackReactionCopy(
        reaction.kind,
        fallbackSnapshot(context),
      );
      messages.push({
        key: "reaction",
        message: {
          ...reactionMessage(
            context,
            reaction,
            [copy.body],
            copy.push_body,
            options.reactionNotify,
          ),
        },
      });
    }
  }
  for (const slot of slots) {
    const key = `${slot.day}:${slot.slot_key}`;
    const candidate = candidates.get(key);
    if (!candidate || failures.has(key)) {
      if (candidate) dropped.push(slot.slot_key);
      continue;
    }
    const written = output.slots.find((item) =>
      item.slot_key === slot.slot_key && item.day === slot.day
    );
    messages.push({
      key,
      message: slotMessage(
        context,
        slot,
        candidate.bubbles,
        candidate.push,
        candidate.dayTheme,
        written
          ? shiftedMinutes(slot.deliver_local, written.deliver_local) ?? 0
          : 0,
        {
          shape: requestSlots.find((item) =>
            item.slot_key === slot.slot_key && item.day === slot.day
          )?.shape,
          ...(isAskSlot(slot) ? { asks: options.ask!.question } : {}),
        },
      ),
    });
  }
  return {
    messages,
    dayTheme: output.day_theme,
    model,
    responseId,
    fallbackUsed: false,
    dropped,
  };
}

/**
 * Plans the rest of the coach day for one user. Idempotent per state: the
 * run key is the state fingerprint, so concurrent or repeated triggers with
 * nothing new collapse onto one run.
 */
export async function runCoachPlan(
  admin: SupabaseClient,
  request: CoachPlanRequest,
  dependencies: CoachPlanDependencies = {},
): Promise<CoachPlanOutcome> {
  const now = dependencies.now?.() ?? new Date();
  const context = await (dependencies.loadContext ?? loadCoachContext)(
    admin,
    request.userId,
    { now, timezone: request.timezone ?? null },
  );
  if (!context.settings.enabled) {
    return {
      status: "disabled",
      runId: null,
      generated: false,
      messageIds: [],
    };
  }
  const slots = planCoachSlots({
    now,
    timezone: context.timezone,
    schedule: context.schedule,
    intensity: context.settings.intensity,
    quietHours: {
      start: context.settings.quietStart,
      end: context.settings.quietEnd,
    },
    lastLogAt: context.lastLogAt,
    lastProactiveAt: context.lastProactiveAt,
    deliveredToday: context.proactiveDeliveredToday,
    mealsLoggedToday: context.meals.length,
    pace: paceOf(context),
    wellbeingHold: context.wellbeingHold,
  });
  const reaction = await resolveReaction(admin, context, request);
  const fingerprint = await planFingerprint(context, slots);
  const checkpointKey = await planCheckpointKey(
    fingerprint,
    reaction,
    await latestPlanRun(admin, request.userId, context.localDay),
  );
  const claim = await claimCoachRun(admin, {
    userId: request.userId,
    operation: "coach_checkpoint",
    localDay: context.localDay,
    checkpointKey,
    triggerSource: request.trigger === "daily"
      ? "schedule"
      : request.foreground
      ? "user"
      : "event",
    scheduledFor: now,
    fingerprint,
    leaseSeconds: 150,
  });
  if (!isClaimed(claim)) {
    return {
      status: claim.status,
      runId: claim.run_id,
      generated: false,
      messageIds: [],
    };
  }

  try {
    const quiet = {
      start: parseClock(context.settings.quietStart) ?? 23 * 60,
      end: parseClock(context.settings.quietEnd) ?? 7 * 60,
    };
    const reactionNotify = !request.foreground &&
      !isQuietMinute(context.clock.minutes, quiet);
    const usageEvents: Array<ClaudeUsage> = [];
    const written = slots.length === 0 && !reaction
      ? {
        messages: [],
        dayTheme: null,
        model: null,
        responseId: null,
        fallbackUsed: false,
        dropped: [],
      } satisfies ModelCopy
      : await writePlanCopy(context, slots, reaction, {
        reactionNotify,
        seed: checkpointKey,
        client: dependencies.client,
        onUsage: (usage) => usageEvents.push(usage),
        ask: pickAskSlot(context, slots),
      });
    for (const usage of usageEvents) {
      await recordCoachUsage(
        admin,
        request.userId,
        "coach_checkpoint",
        usage,
        claim.run_id,
      );
    }

    const messages = written.messages.map((item) => item.message);
    const completion = await completeCoachRun(admin, {
      runId: claim.run_id,
      claimToken: claim.claim_token,
      status: messages.length > 0 ? "complete" : "skipped",
      result: {
        trigger: request.trigger,
        fingerprint,
        persona_version: COACH_PERSONA_VERSION,
        slots: slots.map((slot) => ({
          slot_key: slot.slot_key,
          day: slot.day,
          deliver_local: slot.deliver_local,
          notify: slot.notify,
        })),
        written: written.messages.map((item) => item.key),
        dropped: written.dropped,
        reaction: reaction?.subjectKey ?? null,
        fallback: written.fallbackUsed,
        day_theme: written.dayTheme,
        generated_local_time: formatClock(context.clock.minutes),
      },
      messages,
      supersedeSlotKeys: [...SLOT_KEYS],
      model: written.model,
      providerResponseId: written.responseId,
    });
    if (completion.status !== "complete" && completion.status !== "skipped") {
      return {
        status: completion.status,
        runId: claim.run_id,
        generated: false,
        messageIds: [],
      };
    }
    return {
      status: completion.status,
      runId: claim.run_id,
      generated: messages.length > 0,
      messageIds: completion.message_ids,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("coach_plan_failed", { userId: request.userId, message });
    await failCoachRun(admin, claim.run_id, claim.claim_token, message).catch(
      () => undefined,
    );
    return {
      status: "failed",
      runId: claim.run_id,
      generated: false,
      messageIds: [],
    };
  }
}

/// Reaction notify decision exposed for tests.
export function reactionMayNotify(
  context: CoachContext,
  foreground: boolean,
): boolean {
  const quiet = {
    start: parseClock(context.settings.quietStart) ?? 23 * 60,
    end: parseClock(context.settings.quietEnd) ?? 7 * 60,
  };
  return !foreground && !isQuietMinute(context.clock.minutes, quiet);
}
