// Antigravity's host source: the state saved by the shared script, which alone runs agy. It reads
// the same state as the bar's parser (mods/usage-limits-fleet-canary/providers/agy.js) and must
// agree with it.
import { fileURLToPath } from "node:url";
import { HISTORY, object, STALE, validReading } from "./normalize.mjs";
import { ProbeError, runCli } from "./runtime.mjs";

// The same relative place in a checkout and in the installed bundle.
const SCRIPT = fileURLToPath(new URL("../../mods/usage-limits-fleet-canary/helpers/agy-usage.sh", import.meta.url));
const CLOCK_SKEW = 60;
const MAX_ENTRIES = 8;
const FIVE_HOURS = 5 * 3_600;
const WEEK = 7 * 86_400;
// Bucket id, window id and duration, in the order shown.
const WINDOWS = [
  ["gemini-5h", "session", FIVE_HOURS], ["gemini-weekly", "weekly_all", WEEK],
  ["3p-5h", "3p_session", FIVE_HOURS], ["3p-weekly", "3p_weekly", WEEK],
];
const OUTCOMES = new Set(["ok", "failed", "signed-out", "unsupported", "pending"]);
// What an outcome means when there is no reading to serve; any other is just unavailable.
const NO_READING = new Map([["signed-out", "auth-expired"], ["unsupported", "unsupported"]]);
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const unreadable = (status) => ({ status, reading: null, current: false });
const isList = (value) => Array.isArray(value) && value.length <= MAX_ENTRIES;

// A used fraction becomes an integer percent that never reads 100 while capacity is left.
const percentOf = (remaining) => (remaining === 0 ? 100 : Math.min(99, Math.round((1 - remaining) * 100)));

// Null means no reset time; undefined means an unreadable one.
function resetOf(value) {
  if (value === undefined) return null;
  const seconds = typeof value === "string" && ISO_TIME.test(value) ? Math.floor(Date.parse(value) / 1000) : NaN;
  if (Number.isNaN(seconds)) return undefined;
  return seconds > 0 ? seconds : null;
}

function bucketsOf(report) {
  if (report?.status !== "SUCCESS" || report.num_turns !== 0 || report.command?.name !== "usage") return null;
  const groups = report.command.data?.groups;
  if (!isList(groups) || !groups.every((group) => isList(group?.buckets))) return null;
  const buckets = groups.flatMap((group) => group.buckets);
  return buckets.every(object) ? buckets : null;
}

function windowsOf(report) {
  const buckets = bucketsOf(report);
  if (!buckets) return null;
  const windows = [];
  for (const [bucketId, id, durationSec] of WINDOWS) {
    const found = buckets.filter((bucket) => bucket.id === bucketId);
    if (found.length > 1) return null;
    const [bucket] = found;
    if (!bucket || bucket.disabled === true) continue;
    const remaining = bucket.remaining_fraction;
    const resetsAt = resetOf(bucket.reset_time);
    if (typeof remaining !== "number" || !(remaining >= 0 && remaining <= 1) || resetsAt === undefined) return null;
    windows.push({ id, percent: percentOf(remaining), resetsAt, durationSec });
  }
  return windows.length ? windows : null;
}

/** Pure projection of the script's output, in the shape of `readHostRecord`. */
export function parseAgyState(text, now) {
  let saved;
  try { saved = JSON.parse(text); } catch { return unreadable("malformed"); }
  const observedAt = saved?.observedAt;
  if (!OUTCOMES.has(saved?.outcome) || !Number.isSafeInteger(observedAt) || observedAt < 0) {
    return unreadable("malformed");
  }
  const none = unreadable(NO_READING.get(saved.outcome) ?? "unavailable");
  if (saved.report === null) return none;
  const windows = windowsOf(saved.report);
  if (!windows) return unreadable("malformed");
  if (observedAt === 0 || observedAt > now + CLOCK_SKEW || now - observedAt >= HISTORY) return none;
  // The viewer refuses an observation later than the reply, so a slightly fast clock reads as now.
  const reading = validReading("agy", { observedAt: Math.min(observedAt, now), source: "host", account: null,
    plan: null, windows });
  if (!reading) return unreadable("malformed");
  const current = now - observedAt < STALE && windows.some((w) => w.resetsAt === null || w.resetsAt > now);
  return { status: "ok", reading, current };
}

/** Reads the saved state only: a run of agy can outlast what the viewer waits. */
export async function readAgyState(now, context) {
  try {
    const { value, code } = await runCli("/bin/sh", [SCRIPT, "saved"], context, { input: "ignore", json: true });
    return code === 0 ? parseAgyState(JSON.stringify(value), now) : unreadable("unavailable");
  } catch (error) {
    if (error instanceof ProbeError) return unreadable(error.status);
    throw error;
  }
}
