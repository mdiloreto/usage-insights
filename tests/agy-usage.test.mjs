// The shared script runs against a fake agy only, in a temporary HOME and with a private PATH, so
// an installed agy can never be reached.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import agy from "../mods/usage-limits-fleet-canary/providers/agy.js";
import { parseAgyState } from "../scripts/quota/agy.mjs";

const test = process.platform === "win32" ? nodeTest.skip : nodeTest;
const helper = fileURLToPath(new URL("../mods/usage-limits-fleet-canary/helpers/agy-usage.sh", import.meta.url));
const report = JSON.parse(await readFile(new URL("./fixtures/agy/usage.json", import.meta.url), "utf8"));
const TOOLS = ["cat", "chmod", "date", "env", "find", "grep", "ls", "mkdir", "mktemp", "mv", "rm", "rmdir", "sed",
  "sleep", "tr", "wc"];
const USAGE = "-p /usage --output-format json";
const now = () => Math.floor(Date.now() / 1_000);

const FAKE_AGY = `#!/bin/sh
case $1 in --version) call=version ;; *) call=usage ;; esac
printf '%s\\n' "$*" >>"$FAKE/calls"
env >"$FAKE/$call.env"
{
  pwd
  printf 'files=%s\\n' "$(ls -A)"
  printf 'stdin=%s\\n' "$(cat)"
  open https://example.invalid
  printf 'open=%s\\n' "$?"
  xdg-open https://example.invalid
  printf 'xdg-open=%s\\n' "$?"
} >"$FAKE/$call.seen"
. "$FAKE/$call.sh"
`;

async function sandbox(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "agy-usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [home, xdg, temp, tools, fake] = ["home", "state", "tmp", "tools", "fake"].map((name) => path.join(dir, name));
  for (const each of [home, temp, tools, fake]) await mkdir(each);
  for (const name of TOOLS) {
    await symlink(["/usr/bin", "/bin"].map((base) => path.join(base, name)).find(existsSync), path.join(tools, name));
  }
  const bin = path.join(fake, "agy-fake");
  await writeFile(bin, FAKE_AGY, { mode: 0o700 });
  const answer = (call, script) => writeFile(path.join(fake, `${call}.sh`), `${script}\n`);
  const reply = async (value) => {
    await writeFile(path.join(fake, "reply"), typeof value === "string" ? value : `${JSON.stringify(value)}\n`);
    await answer("usage", 'cat "$FAKE/reply"');
  };
  await answer("version", "echo 1.5.20");
  await reply(report);
  const env = { PATH: tools, HOME: home, XDG_STATE_HOME: xdg, TMPDIR: temp, FAKE: fake, HERDR_USAGE_AGY_BIN: bin };
  const sh = (args = [], extra = {}) => spawnSync("/bin/sh", [helper, ...args],
    { cwd: home, env: { ...env, ...extra }, encoding: "utf8", input: "leak\n", timeout: 30_000 });
  const run = (args, extra) => {
    const got = sh(args, extra);
    assert.equal(got.status, 0, got.stderr);
    return JSON.parse(got.stdout);
  };
  const stateDir = path.join(xdg, "herdr-agy-usage");
  const stateFile = path.join(stateDir, "state");
  const calls = async () => (await readFile(path.join(fake, "calls"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  // Moves the last attempt into the past, which is all that makes a run due.
  const age = async (seconds) => {
    const text = await readFile(stateFile, "utf8");
    await writeFile(stateFile, text.replace(/^\d+/, String(now() - seconds)));
  };
  const runs = async () => (await calls()).filter((line) => line === "--version").length;
  // Whether an attempt this old leads to another run.
  const dueAt = async (seconds) => {
    await age(seconds);
    const before = await runs();
    run();
    return await runs() > before;
  };
  return { dir, home, xdg, temp, tools, fake, bin, env, sh, run, answer, reply, stateDir, stateFile, calls, age, dueAt };
}

test("the first run asks agy for its version and usage and saves the report privately", async (t) => {
  const f = await sandbox(t);
  const before = now();
  const got = f.run();
  assert.deepEqual(await f.calls(), ["--version", USAGE]);
  assert.deepEqual(Object.keys(got), ["attemptedAt", "outcome", "observedAt", "report"]);
  assert.equal(got.outcome, "ok");
  assert.ok(got.attemptedAt >= before && got.observedAt >= got.attemptedAt && got.observedAt <= now());
  assert.deepEqual(got.report, report);
  assert.equal((await lstat(f.stateDir)).mode & 0o777, 0o700);
  assert.equal((await lstat(f.stateFile)).mode & 0o777, 0o600);
  assert.match(await readFile(f.stateFile, "utf8"), /^\d+ 0 ok \d+\n\{/);
  assert.deepEqual(await readdir(f.stateDir), ["state"]);
  assert.deepEqual(await readdir(f.temp), []);
  assert.equal(agy.parse(JSON.stringify(got), now()).status, "ok");
  assert.equal(parseAgyState(JSON.stringify(got), now()).current, true);
});

test("a reply spread over lines is accepted", async (t) => {
  const f = await sandbox(t);
  await f.reply(JSON.stringify(report, null, 2));
  const got = f.run();
  assert.equal(got.outcome, "ok");
  assert.deepEqual(got.report, report);
});

test("agy runs again only ten minutes after the last attempt, less the caller's slack", async (t) => {
  const f = await sandbox(t);
  const first = f.run();
  assert.deepEqual(f.run(), first);
  assert.equal(await f.dueAt(560), false);
  assert.equal(await f.dueAt(572), true);
  assert.equal((await f.calls()).length, 4);
  // A clock that moved back must not postpone the next run for good.
  assert.equal(await f.dueAt(-45), false);
  assert.equal(await f.dueAt(-120), true);
});

test("saved prints the state and never looks for or runs agy", async (t) => {
  const f = await sandbox(t);
  const empty = { attemptedAt: 0, outcome: "pending", observedAt: 0, report: null };
  assert.deepEqual(f.run(["saved"]), empty);
  assert.equal(existsSync(f.xdg), false);
  f.run();
  await f.age(86_400);
  const saved = f.run(["saved"]);
  assert.equal(saved.outcome, "ok");
  assert.deepEqual(saved.report, report);
  assert.deepEqual(f.run(["saved"], { HERDR_USAGE_AGY_BIN: path.join(f.dir, "none") }), saved);
  assert.equal((await f.calls()).length, 2);
});

test("a missing agy exits 127 without output or state", async (t) => {
  const f = await sandbox(t);
  const got = f.sh([], { HERDR_USAGE_AGY_BIN: path.join(f.dir, "none") });
  assert.deepEqual([got.status, got.stdout], [127, ""]);
  assert.equal(existsSync(f.xdg), false);
});

// A system-wide agy on this machine would be found before the later places.
const systemAgy = ["/opt/homebrew/bin/agy", "/usr/local/bin/agy"].some(existsSync);
test("without an override agy is found on PATH, then in the usual places", { skip: systemAgy }, async (t) => {
  const f = await sandbox(t);
  const unset = { HERDR_USAGE_AGY_BIN: undefined };
  const local = path.join(f.dir, "local app data");
  assert.equal(f.sh([], unset).status, 127);
  assert.equal(f.sh([], { ...unset, LOCALAPPDATA: local }).status, 127);
  const places = [[path.join(local, "agy/bin/agy.exe"), { LOCALAPPDATA: local }],
    [path.join(f.home, ".local/bin/agy"), { LOCALAPPDATA: local }], [path.join(f.tools, "agy"), {}]];
  for (const [file, extra] of places) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `#!/bin/sh\necho "${file}" >>"$FAKE/found"\necho 0.0.1\n`, { mode: 0o700 });
    await rm(f.stateDir, { recursive: true, force: true });
    assert.equal(f.run([], { ...unset, ...extra }).outcome, "unsupported");
  }
  assert.deepEqual((await readFile(path.join(f.fake, "found"), "utf8")).trim().split("\n"), places.map(([file]) => file));
});

test("an agy older than 1.1.11, or with an unreadable version, never receives /usage", async (t) => {
  const f = await sandbox(t);
  for (const version of ["1.1.10", "1.0.99", "0.9.20", "agy", "1.5", ""]) {
    await rm(f.stateDir, { recursive: true, force: true });
    await f.answer("version", `echo '${version}'`);
    assert.equal(f.run().outcome, "unsupported", version);
  }
  assert.deepEqual([...new Set(await f.calls())], ["--version"]);
  assert.equal(await f.dueAt(3_560), false);
  assert.equal(await f.dueAt(3_575), true);
  for (const version of ["1.1.11", "1.2.0", "2.0.0\r"]) {
    await rm(f.stateDir, { recursive: true, force: true });
    await f.answer("version", `printf '%s\\n' '${version}'`);
    assert.equal(f.run().outcome, "ok", version);
  }
});

test("a failing version command is a failure and /usage is not sent", async (t) => {
  const f = await sandbox(t);
  await f.answer("version", "echo 1.5.20\nexit 1");
  assert.equal(f.run().outcome, "failed");
  assert.deepEqual(await f.calls(), ["--version"]);
});

test("a reply that took a model turn is unsupported and keeps the last report", async (t) => {
  const f = await sandbox(t);
  const first = f.run();
  await f.reply({ ...report, num_turns: 1 });
  await f.age(600);
  const got = f.run();
  assert.equal(got.outcome, "unsupported");
  assert.deepEqual([got.observedAt, got.report], [first.observedAt, report]);
});

test("a sign-in error is signed out and waits an hour", async (t) => {
  const f = await sandbox(t);
  for (const text of ["Error: authentication required", "Please sign in", "SIGNIN needed", "run agy to log in",
    "401 Unauthorized"]) {
    await rm(f.stateDir, { recursive: true, force: true });
    await f.answer("usage", `echo '${text}' >&2\nexit 1`);
    assert.equal(f.run().outcome, "signed-out", text);
  }
  assert.equal(await f.dueAt(3_560), false);
  assert.equal(await f.dueAt(3_575), true);
});

test("a failure keeps the last report and doubles the wait up to an hour", async (t) => {
  const f = await sandbox(t);
  const first = f.run();
  await f.answer("usage", 'cat "$XDG_STATE_HOME/herdr-agy-usage/state" >"$FAKE/during"\nexit 1');
  await f.age(600);
  for (const [index, wait] of [600, 1_200, 2_400, 3_600, 3_600].entries()) {
    const got = f.run();
    assert.equal(got.outcome, "failed", `failure ${index + 1}`);
    assert.deepEqual([got.observedAt, got.report], [first.observedAt, report]);
    // The attempt is saved before agy runs, so a killed run still counts.
    assert.match(await readFile(path.join(f.fake, "during"), "utf8"),
      new RegExp(`^${got.attemptedAt} ${index + 1} failed ${first.observedAt}\\n`));
    assert.equal(await f.dueAt(wait - 40), false, `before ${wait} s`);
    await f.age(wait - 25);
  }
  await f.reply(report);
  assert.equal(f.run().outcome, "ok");
  assert.match(await readFile(f.stateFile, "utf8"), /^\d+ 0 ok /);
});

test("only a bounded successful usage reply with exit 0 counts", async (t) => {
  const f = await sandbox(t);
  const { name, ...unnamed } = report.command;
  assert.equal(name, "usage");
  const replies = [
    ["an error status", { ...report, status: "ERROR" }],
    ["another command", { ...report, command: unnamed }],
    ["no turn count", { ...report, num_turns: undefined }],
    ["over 64 KiB", { ...report, response: "x".repeat(66_000) }],
  ];
  for (const [why, value] of replies) {
    await rm(f.stateDir, { recursive: true, force: true });
    await f.reply(value);
    const got = f.run();
    assert.deepEqual([got.outcome, got.report], ["failed", null], why);
  }
  await rm(f.stateDir, { recursive: true, force: true });
  await f.reply(report);
  await f.answer("usage", 'cat "$FAKE/reply"\nexit 3');
  assert.equal(f.run().outcome, "failed", "a non-zero exit");
});

const gone = async (pid) => {
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); } catch (error) { return error.code === "ESRCH"; }
    await delay(20);
  }
  return false;
};
// Ignores TERM, so only KILL ends it.
const HANG = `trap '' TERM\necho $$ >"$FAKE/pid"\nwhile :; do sleep 1; done`;

test("a hung agy is killed at the deadline", async (t) => {
  const f = await sandbox(t);
  await f.answer("usage", HANG);
  const started = Date.now();
  const got = f.run([], { HERDR_USAGE_AGY_DEADLINE_S: "1" });
  assert.ok(Date.now() - started < 15_000);
  assert.equal(got.outcome, "failed");
  assert.ok(await gone(Number(await readFile(path.join(f.fake, "pid"), "utf8"))));
  assert.deepEqual(await readdir(f.stateDir), ["state"]);
  assert.deepEqual(await readdir(f.temp), []);
});

test("a terminated run removes its lock and temporary files and ends agy", async (t) => {
  const f = await sandbox(t);
  await f.answer("usage", HANG);
  const child = spawn("/bin/sh", [helper], { cwd: f.home, env: f.env, stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const pidFile = path.join(f.fake, "pid");
  let pid = 0;
  for (let i = 0; i < 500 && !pid; i++) {
    pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
    await delay(20);
  }
  assert.ok(pid, "agy started");
  child.kill("SIGTERM");
  assert.notEqual(await exited, 0);
  assert.ok(await gone(pid));
  assert.deepEqual(await readdir(f.stateDir), ["state"]);
  assert.deepEqual(await readdir(f.temp), []);
  assert.equal(f.run(["saved"]).outcome, "failed");
});

test("a held lock prevents a run and one older than three minutes is taken over", async (t) => {
  const f = await sandbox(t);
  const lock = path.join(f.stateDir, "lock");
  await mkdir(lock, { recursive: true });
  const held = async (seconds) => {
    const time = new Date(Date.now() - seconds * 1_000);
    await utimes(lock, time, time);
    return f.run();
  };
  for (const seconds of [0, 120]) {
    assert.equal((await held(seconds)).outcome, "pending");
    assert.deepEqual(await f.calls(), []);
    assert.ok(existsSync(lock));
  }
  assert.equal((await held(600)).outcome, "ok");
  assert.equal(existsSync(lock), false);
});

test("agy runs in a fresh empty directory with no input, display or browser", async (t) => {
  const f = await sandbox(t);
  f.run([], { DISPLAY: ":9", WAYLAND_DISPLAY: "wayland-9", BROWSER: "browser" });
  const directories = [];
  for (const call of ["version", "usage"]) {
    const vars = new Map((await readFile(path.join(f.fake, `${call}.env`), "utf8")).split("\n")
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    assert.equal(vars.has("DISPLAY"), false, call);
    assert.equal(vars.has("WAYLAND_DISPLAY"), false, call);
    assert.equal(vars.get("BROWSER"), "/bin/false", call);
    assert.equal(vars.get("AGY_CLI_DISABLE_AUTO_UPDATE"), "true", call);
    assert.equal(vars.get("MSYS_NO_PATHCONV"), "1", call);
    assert.equal(vars.get("MSYS2_ARG_CONV_EXCL"), "*", call);
    const [cwd, ...seen] = (await readFile(path.join(f.fake, `${call}.seen`), "utf8")).trim().split("\n");
    assert.deepEqual(seen, ["files=", "stdin=", "open=1", "xdg-open=1"], call);
    assert.ok(cwd.includes("herdr-agy-usage."), cwd);
    assert.equal(existsSync(cwd), false, "removed afterwards");
    assert.ok(vars.get("PATH").startsWith(`${path.dirname(cwd)}/bin:`), vars.get("PATH"));
    directories.push(cwd);
  }
  assert.notEqual(directories[0], directories[1]);
});

test("a symlinked state directory or file is refused before any run", async (t) => {
  const f = await sandbox(t);
  const victim = path.join(f.dir, "victim");
  await mkdir(victim);
  await writeFile(path.join(victim, "state"), "untouched\n");
  await mkdir(f.xdg);
  await symlink(victim, f.stateDir);
  const refused = () => {
    for (const args of [[], ["saved"]]) {
      const got = f.sh(args);
      assert.notEqual(got.status, 0);
      assert.notEqual(got.status, 127);
      assert.equal(got.stdout, "");
    }
  };
  refused();
  await rm(f.stateDir);
  await mkdir(f.stateDir);
  await symlink(path.join(victim, "state"), f.stateFile);
  refused();
  assert.deepEqual(await f.calls(), []);
  assert.equal(await readFile(path.join(victim, "state"), "utf8"), "untouched\n");
  assert.deepEqual(await readdir(victim), ["state"]);
});

test("a corrupt first line counts as no state", async (t) => {
  const f = await sandbox(t);
  await mkdir(f.stateDir, { recursive: true });
  for (const meta of ["", "garbage", "1 0 ok", "1 0 ok 1 extra", "08 0 ok 1", "1 x ok 1", "1 0 pending 1",
    "99999999999999999999 0 ok 1", "$(touch x) 0 ok 1"]) {
    await writeFile(f.stateFile, `${meta}\n{"stale":true}\n`);
    assert.deepEqual(f.run(["saved"]), { attemptedAt: 0, outcome: "pending", observedAt: 0, report: null }, meta);
  }
  assert.equal(f.run().outcome, "ok");
});

// Both parsers read the same saved state: the bar's own and the Linux helper's.
const NOW = Math.floor(Date.parse("2026-12-01T12:00:00Z") / 1_000);
const WEEKLY_RESET = Math.floor(Date.parse("2026-12-08T15:08:44Z") / 1_000);
const DAY = 86_400;
const state = ({ age = 5, outcome = "ok", value = report } = {}) =>
  JSON.stringify({ attemptedAt: NOW - age, outcome, observedAt: NOW - age, report: value });
const withGroups = (groups) => ({ ...report, command: { name: "usage", data: { groups } } });
const withBuckets = (...buckets) => withGroups([{ buckets }]);
const bucket = (id, fields = {}) => ({ id, remaining_fraction: 0.5, ...fields });
const window = (id, short, long, percent, resetsAt, durationSec) => ({ id, short, long, percent, resetsAt, durationSec });
const FIXTURE_WINDOWS = [
  window("weekly_all", "wk", "Weekly", 48, WEEKLY_RESET, 604_800),
  window("3p_session", "C+G 5h", "Claude and GPT · 5-hour", 0, null, 18_000),
  window("3p_weekly", "C+G wk", "Claude and GPT · Weekly", 0, null, 604_800),
];

function agree(text, current, why) {
  const remote = parseAgyState(text, NOW);
  const bar = agy.parse(text, NOW);
  assert.equal(remote.status, "ok", why);
  assert.equal(remote.current, current, `${why}: current`);
  assert.equal(bar.status === "ok", current, `${why}: bar current`);
  const reading = current ? bar : bar.fallback;
  assert.deepEqual([reading.status, reading.source, reading.plan], ["ok", "agy CLI", null], why);
  assert.deepEqual([remote.reading.source, remote.reading.account, remote.reading.plan], ["host", null, null], why);
  assert.deepEqual(reading.windows, remote.reading.windows, why);
  assert.equal(reading.observedAt, remote.reading.observedAt, why);
  return reading.windows;
}

nodeTest("both parsers read the report's windows in a fixed order, without the disabled one", () => {
  assert.deepEqual(agree(state(), true, "fixture"), FIXTURE_WINDOWS);
  const all = withBuckets(...["3p-weekly", "3p-5h", "gemini-weekly", "gemini-5h", "later-bucket"].map((id) => bucket(id)));
  assert.deepEqual(agree(state({ value: all }), true, "all four").map((w) => [w.id, w.short, w.long, w.durationSec]), [
    ["session", "5h", "5-hour", 18_000], ["weekly_all", "wk", "Weekly", 604_800],
    ["3p_session", "C+G 5h", "Claude and GPT · 5-hour", 18_000], ["3p_weekly", "C+G wk", "Claude and GPT · Weekly", 604_800],
  ]);
  const eight = withGroups(Array.from({ length: 8 }, (_, i) => ({ buckets: i ? [] : Array.from({ length: 8 },
    (_, j) => bucket(j ? `other-${j}` : "gemini-5h")) })));
  assert.equal(agree(state({ value: eight }), true, "bounds").length, 1);
});

nodeTest("both parsers turn the remaining fraction into a used percent that is 100 only at none left", () => {
  const cases = [[1, 0], [0.999, 0], [0.995, 1], [0.52, 48], [0.5, 50], [0.004, 99], [1e-9, 99], [0, 100]];
  for (const [remaining, percent] of cases) {
    const value = withBuckets(bucket("gemini-5h", { remaining_fraction: remaining }));
    assert.equal(agree(state({ value }), true, `remaining ${remaining}`)[0].percent, percent, `remaining ${remaining}`);
  }
});

nodeTest("both parsers read reset times, with none at or before the epoch", () => {
  const cases = [[undefined, null], ["1970-01-01T00:00:00Z", null], ["0001-01-01T00:00:00Z", null],
    ["2026-12-03T10:00:00.5+02:00", Math.floor(Date.parse("2026-12-03T08:00:00Z") / 1_000)]];
  for (const [reset_time, resetsAt] of cases) {
    const value = withBuckets(bucket("gemini-5h", { reset_time }));
    assert.equal(agree(state({ value }), true, String(reset_time))[0].resetsAt, resetsAt, String(reset_time));
  }
});

nodeTest("both parsers agree on when a reading is current, dated or gone", () => {
  const reset = (seconds) => withBuckets(bucket("gemini-5h", { reset_time: new Date(seconds * 1_000).toISOString() }));
  for (const [why, text, current] of [
    ["899 s old", state({ age: 899 }), true],
    ["900 s old", state({ age: 900 }), false],
    ["just under 14 days", state({ age: 14 * DAY - 1 }), false],
    ["a later failure", state({ outcome: "failed" }), true],
    ["every window reset", state({ value: reset(NOW) }), false],
    ["a window still to reset", state({ value: reset(NOW + 1) }), true],
  ]) agree(text, current, why);
  // The viewer refuses a future observation, so only the helper's copy reads a fast clock as now.
  const ahead = state({ age: -60 });
  assert.equal(agy.parse(ahead, NOW).observedAt, NOW + 60);
  assert.deepEqual([parseAgyState(ahead, NOW).current, parseAgyState(ahead, NOW).reading.observedAt], [true, NOW]);
  for (const text of [state({ age: -61 }), state({ age: 14 * DAY }), state({ age: NOW })]) {
    assert.deepEqual(parseAgyState(text, NOW), { status: "unavailable", reading: null, current: false });
    const bar = agy.parse(text, NOW);
    assert.deepEqual([bar.status, bar.fallback, bar.windows], ["error", undefined, []]);
  }
});

nodeTest("each outcome without a current reading has its own message and helper status", () => {
  for (const [outcome, message, status] of [
    ["ok", "Antigravity reading is out of date", "unavailable"],
    ["failed", "agy did not report usage", "unavailable"],
    ["signed-out", "agy is signed out; sign in to agy again", "auth-expired"],
    ["unsupported", "This agy cannot report usage; update agy", "unsupported"],
    ["pending", "Waiting for the first agy reading", "unavailable"],
  ]) {
    const none = state({ outcome, value: null });
    assert.deepEqual(agy.parse(none, NOW), { status: "error", message, plan: null, observedAt: NOW,
      source: "agy CLI", windows: [] }, outcome);
    assert.deepEqual(parseAgyState(none, NOW), { status, reading: null, current: false }, outcome);
    const dated = state({ outcome, age: DAY });
    assert.equal(agy.parse(dated, NOW).message, message, outcome);
    assert.equal(agy.parse(dated, NOW).fallback.observedAt, NOW - DAY, outcome);
  }
});

nodeTest("both parsers refuse an unreadable state or report without echoing it", () => {
  const marker = "report-text-marker";
  const one = (fields) => state({ value: withBuckets(bucket("gemini-5h", fields)) });
  const edited = (change) => state({ value: { ...report, ...change } });
  const cases = [
    ["empty output", ""], ["broken JSON", `{"outcome":"${marker}"`], ["null", "null"], ["a list", "[]"],
    ["unknown outcome", state({ outcome: marker })],
    ["no observation time", JSON.stringify({ outcome: "ok", report })],
    ["negative observation time", JSON.stringify({ outcome: "ok", observedAt: -1, report })],
    ["no report field", JSON.stringify({ outcome: "ok", observedAt: NOW })],
    ["report is text", state({ value: marker })],
    ["status", edited({ status: marker })],
    ["a model turn", edited({ num_turns: 1 })],
    ["command", edited({ command: { ...report.command, name: marker } })],
    ["groups missing", edited({ command: { name: "usage", data: {} } })],
    ["9 groups", state({ value: withGroups(Array.from({ length: 9 }, () => ({ buckets: [bucket(marker)] }))) })],
    ["9 buckets", state({ value: withBuckets(bucket("gemini-5h"), ...Array.from({ length: 8 }, () => bucket(marker))) })],
    ["group without buckets", state({ value: withGroups([{ name: marker }]) })],
    ["bucket is not an object", state({ value: withBuckets(bucket("gemini-5h"), marker) })],
    ["duplicate bucket", state({ value: withBuckets(bucket("gemini-5h"), bucket("gemini-5h", { disabled: true })) })],
    ["only disabled buckets", state({ value: withBuckets(bucket("gemini-5h", { disabled: true })) })],
    ["only unknown buckets", state({ value: withBuckets(bucket(marker)) })],
    ["remaining missing", one({ remaining_fraction: undefined })],
    ["remaining as text", one({ remaining_fraction: "0.5" })],
    ["remaining above 1", one({ remaining_fraction: 1.01 })],
    ["remaining below 0", one({ remaining_fraction: -0.01 })],
    ["reset not a date", one({ reset_time: marker })],
    ["reset not ISO", one({ reset_time: "Dec 8 2026 15:00" })],
    ["reset empty", one({ reset_time: "" })],
    ["reset null", one({ reset_time: null })],
    ["reset as a number", one({ reset_time: NOW })],
  ];
  for (const [why, text] of cases) {
    const bar = agy.parse(text, NOW);
    assert.deepEqual(bar, { status: "error", message: "Couldn't read the Antigravity usage report", plan: null,
      observedAt: NOW, source: "agy CLI", windows: [] }, why);
    assert.deepEqual(parseAgyState(text, NOW), { status: "malformed", reading: null, current: false }, why);
  }
});
