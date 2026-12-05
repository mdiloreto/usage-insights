// OpenCode Go's host source: invokes the shared helper against the local OpenCode server.
// Parses the same JSON-lines reply as mods/usage-limits-fleet-canary/providers/opencode-go.js
// and must agree with it.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { object, validReading } from "./normalize.mjs";
import { ProbeError, runCli } from "./runtime.mjs";

// The same relative place in a checkout and in the installed bundle.
const SCRIPT = fileURLToPath(new URL("../../mods/usage-limits-fleet-canary/helpers/opencode-go-limits.sh", import.meta.url));
const FIVE_HOURS = 5 * 3_600;
const WEEK = 7 * 86_400;
const UNAVAILABLE = new Set(["server-stopped", "limits-unavailable"]);
const METERS = [
  ["rolling", "session", FIVE_HOURS],
  ["weekly", "weekly_all", WEEK],
  ["monthly", "monthly", null],
];

const unreadable = (status) => ({ status, reading: null, current: false });
const isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);

function jsonLines(text) {
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const value = JSON.parse(trimmed);
      if (object(value)) out.push(value);
    } catch { /* ignore non-JSON lines */ }
  }
  return out;
}

function windowFrom(meter, id, durationSec) {
  if (!object(meter)) return null;
  const { percent, resetsAt } = meter;
  if (!isFiniteNumber(percent) || percent < 0 || percent > 100 || !isFiniteNumber(resetsAt) || resetsAt <= 0) {
    return null;
  }
  return { id, percent: Math.round(percent), resetsAt: Math.floor(resetsAt / 1000), durationSec };
}

function withOpenCodePath(context) {
  const home = context.env?.HOME;
  if (!home || home === "/" || !path.isAbsolute(home)) return context;
  const dirs = (context.env.PATH ?? "").split(":").filter(Boolean);
  const extras = [path.join(home, ".local/bin"), path.join(home, ".opencode/bin")]
    .filter((dir) => !dirs.includes(dir));
  if (!extras.length) return context;
  return { ...context, env: { ...context.env, PATH: [...dirs, ...extras].join(":") } };
}

/** Pure projection of the helper's stdout, in the shape of `readHostRecord`. */
export function parseOpenCodeGoReply(text, now) {
  const reply = jsonLines(text).find((m) => UNAVAILABLE.has(m.herdr) || Object.hasOwn(m, "data"));
  if (!reply) return unreadable("malformed");
  if (UNAVAILABLE.has(reply.herdr)) return unreadable("unavailable");
  const { data } = reply;
  if (data === null) return unreadable("auth-expired");
  if (!object(data)) return unreadable("malformed");
  if (data.go == null) return unreadable("unsupported");
  if (!object(data.go)) return unreadable("malformed");
  const windows = METERS.map(([key, id, durationSec]) => windowFrom(data.go[key], id, durationSec));
  if (windows.includes(null)) return unreadable("malformed");
  const reading = validReading("opencode-go", {
    observedAt: now, source: "host", account: null, plan: null, windows,
  });
  if (!reading) return unreadable("malformed");
  const current = windows.some((w) => w.resetsAt === null || w.resetsAt > now);
  return { status: "ok", reading, current };
}

/** Reads live OpenCode Go limits from the local OpenCode server via the shared helper. */
export async function readOpenCodeGoState(now, context, script = SCRIPT) {
  try {
    const { stdout, code } = await runCli("/bin/sh", [script], withOpenCodePath(context), { input: "ignore", raw: true });
    if (code === 127) return unreadable("missing-cli");
    if (code !== 0) return unreadable("unavailable");
    return parseOpenCodeGoReply(stdout, now);
  } catch (error) {
    if (error instanceof ProbeError) return unreadable(error.status);
    throw error;
  }
}
