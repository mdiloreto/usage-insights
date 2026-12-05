// Every run gets a temporary HOME and XDG_CONFIG_HOME and a private PATH whose
// systemctl and systemd-analyze are stubs: the real ones must never be reached.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  access, appendFile, chmod, copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const test = process.platform === "linux" ? nodeTest : nodeTest.skip;
const repo = fileURLToPath(new URL("../", import.meta.url));
const SERVICE = "herdr-fleet-quota-refresh.service";
const TIMER = "herdr-fleet-quota-refresh.timer";
const CODE = ["agy", "frontier", "grant", "host", "main", "normalize", "opencode-go", "providers", "runtime", "state"]
  .map((name) => `scripts/quota/${name}.mjs`)
  .concat(
    "mods/insights/core/util.mjs",
    "mods/usage-limits-fleet-canary/helpers/agy-usage.sh",
    "mods/usage-limits-fleet-canary/helpers/opencode-go-limits.sh",
  );
const SOURCES = [...CODE, "scripts/install-quota.sh", "scripts/quota/install.mjs",
  "scripts/quota/host-install.mjs", "scripts/quota/refresh.py",
  `scripts/quota/systemd/${SERVICE}`, `scripts/quota/systemd/${TIMER}`];
const CALLS = ["systemd-analyze --user verify", "systemctl --user daemon-reload",
  `systemctl --user enable --now ${TIMER}`];

const source = (file) => readFile(path.join(repo, file), "utf8");
const repoTimeout = async () => Number(/^TIMEOUT = (\d+)$/m.exec(await source("scripts/quota/refresh.py"))[1]);
const repoProviders = async () => /^ExecStart=\S+ (.+)$/m
  .exec(await source(`scripts/quota/systemd/${SERVICE}`))[1];
const mode = async (file) => (await lstat(file)).mode & 0o7777;
const missing = (file) => assert.rejects(access(file), { code: "ENOENT" });

async function snapshot(dir, out = []) {
  for (const name of (await readdir(dir)).sort()) {
    const file = path.join(dir, name);
    const info = await lstat(file, { bigint: true });
    out.push([file, info.mode, info.ino, info.mtimeNs,
      info.isFile() ? (await readFile(file)).toString("base64") : null]);
    if (info.isDirectory()) await snapshot(file, out);
  }
  return out;
}

async function fixture(t) {
  const base = await mkdtemp(path.join(tmpdir(), "qhi-"));
  const home = path.join(base, "home");
  const config = path.join(base, "config");
  const temp = path.join(base, "tmp");
  const bin = path.join(base, "bin");
  const log = path.join(base, "calls");
  for (const dir of [home, config, temp, bin]) await mkdir(dir, { mode: 0o700 });
  await symlink(process.execPath, path.join(bin, "node"));
  await symlink("/usr/bin/dirname", path.join(bin, "dirname"));
  for (const name of ["systemctl", "systemd-analyze"]) {
    await writeFile(path.join(bin, name), `#!/bin/sh
printf '%s\\n' "${name} $*" >> "$STUB_LOG"
if [ "${name}" = systemd-analyze ]; then
  for unit in "$3" "$4"; do
    while IFS= read -r line; do printf '%s\\n' "$line"; done < "$unit" >> "$STUB_LOG.units"
  done
fi
case " $STUB_FAIL " in *" ${name}:$2 "*) exit 1 ;; esac
exit 0
`, { mode: 0o700 });
  }
  const socket = path.join(base, "core.sock");
  const core = { calls: 0 };
  const server = createServer((connection) => {
    connection.on("error", () => {});
    connection.once("data", () => {
      core.calls++;
      connection.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1,
        result: { version: "0.1.20", pid: process.pid, core: { id: "0".repeat(31) + "1" } } })}\n`);
    });
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(socket, resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(base, { recursive: true, force: true });
  });
  const env = { HOME: home, XDG_CONFIG_HOME: config, TMPDIR: temp, PATH: bin, LANG: "C",
    XDG_RUNTIME_DIR: path.join(base, "run"), HC_SOCKET: socket, STUB_LOG: log, STUB_FAIL: "" };
  const command = async (file, args) => {
    try { return { code: 0, ...await exec(file, args, { env, cwd: base, timeout: 60_000 }) }; }
    catch (error) { return { code: error.code, stdout: error.stdout, stderr: error.stderr }; }
  };
  const admin = (...args) => command("/bin/sh", [path.join(repo, "scripts/install-quota.sh"), ...args]);
  const host = (...args) => admin("host", ...args);
  const apply = async (...args) => {
    const result = await host("--apply", ...args);
    assert.equal(result.code, 0, result.stderr);
    return result;
  };
  const bundle = path.join(home, ".local/lib/herdr-quota-v1");
  const units = path.join(config, "systemd/user");
  const files = {
    launcher: path.join(home, ".local/bin/herdr-quota-v1"),
    helper: path.join(home, ".local/bin/herdr-fleet-quota-refresh"),
    service: path.join(units, SERVICE),
    timer: path.join(units, TIMER),
    stamp: path.join(bundle, "installed.json"),
    lock: path.join(bundle, "grant.lock"),
    grant: path.join(bundle, "grant"),
  };
  const targets = [...CODE.map((file) => path.join(bundle, file)), files.lock, files.launcher,
    files.helper, files.service, files.timer];
  const calls = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean)
    .map((line) => line.startsWith("systemd-analyze ") ? line.split(" ").slice(0, 3).join(" ") : line);
  const state = async () => [await snapshot(home), await snapshot(config), await snapshot(temp)];
  const stamp = async () => JSON.parse(await readFile(files.stamp, "utf8"));
  return { base, home, config, temp, bin, log, env, core, command, admin, host, apply,
    bundle, files, targets, calls, state, stamp };
}

async function refused(f, args, message = /^refuse: /m) {
  const before = await f.state();
  const result = await f.host(...args);
  assert.equal(result.code, 1, `${JSON.stringify(args)}: ${result.stdout}${result.stderr}`);
  assert.match(result.stderr, message);
  assert.equal(result.stdout, "");
  assert.deepEqual(await f.state(), before, `${JSON.stringify(args)} changes nothing`);
  return result;
}

const lines = (result, prefix) => result.stdout.split("\n").filter((line) => line.startsWith(`${prefix}: `))
  .map((line) => line.slice(prefix.length + 2));

test("the default run reports every target, writes nothing and calls no systemd tool", async (t) => {
  const f = await fixture(t);
  const before = await f.state();
  const result = await f.host();
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(lines(result, "missing"), f.targets);
  assert.match(result.stdout, new RegExp(`^providers: ${await repoProviders()}$`, "m"));
  assert.match(result.stdout, /^interval: 60$/m);
  assert.match(result.stdout, /--apply/);
  assert.deepEqual(await f.state(), before);
  assert.deepEqual(await f.calls(), []);
});

test("a fresh apply installs receiver, helper and units, enables the timer and creates no grant", async (t) => {
  const f = await fixture(t);
  const result = await f.apply();
  assert.deepEqual(lines(result, "installed").sort(), [...f.targets].sort());
  assert.deepEqual(lines(result, "updated"), []);
  for (const file of CODE) {
    assert.equal(await readFile(path.join(f.bundle, file), "utf8"), await source(file));
    assert.equal(await mode(path.join(f.bundle, file)), 0o600);
  }
  for (const dir of ["", "scripts", "scripts/quota", "mods", "mods/insights", "mods/insights/core",
    "mods/usage-limits-fleet-canary", "mods/usage-limits-fleet-canary/helpers"]) {
    assert.equal(await mode(path.join(f.bundle, dir)), 0o700, dir);
  }
  assert.equal(await mode(f.files.lock), 0o600);
  assert.equal(await mode(f.files.launcher), 0o700);
  assert.ok((await readFile(f.files.launcher, "utf8")).includes(`exec '${process.execPath}' `));
  assert.equal(await readFile(f.files.helper, "utf8"), await source("scripts/quota/refresh.py"));
  assert.equal(await mode(f.files.helper), 0o755);
  const service = await source(`scripts/quota/systemd/${SERVICE}`);
  const count = (await repoProviders()).split(" ").length;
  assert.equal(await readFile(f.files.service, "utf8"),
    service.replace(/^TimeoutStartSec=\d+$/m, `TimeoutStartSec=${60 + await repoTimeout() * count}`));
  assert.equal(await readFile(f.files.timer, "utf8"), await source(`scripts/quota/systemd/${TIMER}`));
  assert.equal(await mode(f.files.service), 0o644);
  assert.equal(await mode(f.files.timer), 0o644);
  assert.deepEqual(await f.calls(), CALLS);
  assert.ok((await readFile(`${f.log}.units`, "utf8"))
    .includes(`ExecStart="${path.join(repo, "scripts/quota/refresh.py")}" `));
  assert.equal(await mode(f.files.stamp), 0o600);
  assert.equal(await readFile(f.files.stamp, "utf8"),
    `{"commit":null,"providers":${JSON.stringify((await repoProviders()).split(" "))},"interval":60}\n`);
  await missing(f.files.grant);
  assert.deepEqual(await readdir(f.temp), []);
  assert.deepEqual((await readdir(path.dirname(f.files.helper))).sort(),
    ["herdr-fleet-quota-refresh", "herdr-quota-v1"]);
});

test("units go under ~/.config when XDG_CONFIG_HOME is unset", async (t) => {
  const f = await fixture(t);
  delete f.env.XDG_CONFIG_HOME;
  await f.apply();
  await access(path.join(f.home, ".config/systemd/user", SERVICE));
  assert.deepEqual(await readdir(f.config), []);
});

test("a second apply writes nothing but the stamp and still reloads and enables", async (t) => {
  const f = await fixture(t);
  await f.apply();
  const before = await Promise.all(f.targets.map((file) => lstat(file, { bigint: true })));
  const result = await f.apply();
  assert.equal(result.stdout, "");
  for (const [index, file] of f.targets.entries()) {
    const after = await lstat(file, { bigint: true });
    assert.deepEqual([after.ino, after.mtimeNs, after.mode],
      [before[index].ino, before[index].mtimeNs, before[index].mode], file);
  }
  assert.deepEqual(await f.calls(), [...CALLS, ...CALLS]);
  assert.equal((await f.stamp()).interval, 60);
  const report = await f.host();
  assert.deepEqual(lines(report, "same"), f.targets);
});

async function enrolled(t) {
  const f = await fixture(t);
  assert.equal((await f.admin()).code, 0);
  const result = await f.admin("enroll");
  assert.equal(result.code, 0, result.stderr);
  return { f, binding: result.stdout.trim() };
}

const identity = async (file) => {
  const info = await lstat(file, { bigint: true });
  return [info.ino, info.mtimeNs, info.ctimeNs, info.mode, (await readFile(file)).toString("hex")];
};

test("upgrading an enrolled no-argument install keeps the grant and its binding working", async (t) => {
  const { f, binding } = await enrolled(t);
  const stale = path.join(f.bundle, "scripts/quota/normalize.mjs");
  await writeFile(stale, "// stale\n");
  const grant = await identity(f.files.grant);
  const lock = await identity(f.files.lock);
  const report = await f.host();
  assert.deepEqual(lines(report, "differs"), [stale]);
  const result = await f.apply();
  assert.deepEqual(lines(result, "updated"), [stale]);
  assert.deepEqual(lines(result, "installed"), [f.files.helper, f.files.service, f.files.timer]);
  assert.equal(await readFile(stale, "utf8"), await source("scripts/quota/normalize.mjs"));
  assert.equal(await mode(stale), 0o600);
  assert.deepEqual(await identity(f.files.grant), grant);
  assert.deepEqual(await identity(f.files.lock), lock);

  const usage = path.join(f.home, ".local/state/omarchy/agents/usage");
  await mkdir(usage, { recursive: true, mode: 0o700 });
  await writeFile(path.join(usage, "copilot.json"), JSON.stringify({ schemaVersion: 1, id: "copilot",
    ready: true, limitsStale: false, limitsFetchedAt: Date.now(), limits: [{ label: "Monthly allowance",
      percent: 0.5, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] }), { mode: 0o600 });
  const asked = f.core.calls;
  const read = await f.command(f.files.launcher, ["read", "copilot", binding]);
  assert.equal(read.code, 0, read.stderr);
  assert.equal(JSON.parse(read.stdout).status, "fresh");
  assert.equal(f.core.calls, asked + 1);
});

test("an upgrade waits for the grant lock before replacing receiver code", async (t) => {
  const { f } = await enrolled(t);
  await f.apply();
  const stale = path.join(f.bundle, "scripts/quota/normalize.mjs");
  await writeFile(stale, "// stale\n");
  const holder = spawn("/usr/bin/flock", ["-x", f.files.lock, "/bin/sh", "-c", "echo held; read release"],
    { stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => holder.stdin.end());
  await once(holder.stdout, "data");
  let settled = false;
  const upgrade = f.host("--apply").finally(() => { settled = true; });
  // The stamp goes just before the lock is requested.
  while (!settled && await access(f.files.stamp).then(() => true, () => false)) await delay(20);
  await delay(500);
  assert.equal(settled, false);
  assert.equal(await readFile(stale, "utf8"), "// stale\n");
  holder.stdin.end();
  const result = await upgrade;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(await readFile(stale, "utf8"), await source("scripts/quota/normalize.mjs"));
});

test("hand-edited helper and unit are reported and replaced only with --apply", async (t) => {
  const f = await fixture(t);
  await f.apply();
  await appendFile(f.files.helper, "# edited\n");
  await appendFile(f.files.service, "# edited\n");
  await chmod(f.files.timer, 0o600);
  const edited = [f.files.helper, f.files.service, f.files.timer];
  const before = await f.state();
  const report = await f.host();
  assert.deepEqual(lines(report, "differs"), edited);
  assert.deepEqual(await f.state(), before);
  assert.deepEqual(lines(await f.apply(), "updated"), edited);
  assert.equal(await readFile(f.files.helper, "utf8"), await source("scripts/quota/refresh.py"));
  assert.doesNotMatch(await readFile(f.files.service, "utf8"), /edited/);
  assert.equal(await mode(f.files.timer), 0o644);
});

test("symlinked targets or parents and an unusable bundle are refused with nothing changed", async (t) => {
  const f = await fixture(t);
  await f.apply();
  // A pending change elsewhere shows that a refusal happens before the first write.
  await appendFile(f.files.helper, "# edited\n");
  const elsewhere = path.join(f.base, "elsewhere");
  await writeFile(elsewhere, "untouched\n");
  const calls = await f.calls();
  const code = path.join(f.bundle, "scripts/quota/state.mjs");
  for (const file of [f.files.helper, f.files.service, f.files.timer, code, f.files.launcher,
    f.files.stamp, f.files.lock]) {
    const saved = `${file}.saved`;
    await cp(file, saved, { preserveTimestamps: true });
    await unlink(file);
    await symlink(elsewhere, file);
    for (const args of [["--apply"], []]) await refused(f, args);
    await unlink(file);
    await copyFile(saved, file);
    await chmod(file, (await lstat(saved)).mode & 0o7777);
    await unlink(saved);
  }
  for (const dir of [path.dirname(f.files.helper), path.dirname(f.files.service),
    path.join(f.bundle, "mods")]) {
    const moved = path.join(f.base, "moved");
    await exec("/usr/bin/mv", [dir, moved]);
    await symlink(moved, dir);
    await refused(f, ["--apply"]);
    await unlink(dir);
    await exec("/usr/bin/mv", [moved, dir]);
  }
  await chmod(f.bundle, 0o755);
  await refused(f, ["--apply"]);
  await chmod(f.bundle, 0o700);
  await chmod(f.files.lock, 0o644);
  await refused(f, ["--apply"], /^refuse: .*grant\.lock/m);
  await unlink(f.files.lock);
  await refused(f, ["--apply"], /^refuse: .*grant\.lock/m);
  assert.equal(await readFile(elsewhere, "utf8"), "untouched\n");
  assert.deepEqual(await f.calls(), calls);
});

test("invalid options are refused without echoing them", async (t) => {
  const f = await fixture(t);
  const invalid = [["--zzz"], ["zzz"], ["--interval=60"], ["--apply", "--apply"], ["--providers"],
    ["--interval"], ["--providers", "claude", "--providers", "codex"],
    ["--interval", "60", "--interval", "60"], ["--providers", ""], ["--providers", "  "],
    ["--providers", "Zzz"], ["--providers", "claude ../zzz"], ["--providers", "9zzz"],
    ["--providers", "claude\nzzz"], ["--providers", "z".repeat(33)], ["--providers", "claude update"],
    ["--providers", "update"], ["--interval", "29"], ["--interval", "3601"], ["--interval", "60zzz"],
    ["--interval", "90.5"], ["--interval", "-60"]];
  for (const args of invalid) {
    const result = await refused(f, ["--apply", ...args]);
    assert.doesNotMatch(result.stderr, /zzz|3601|90\.5/i);
  }
  assert.deepEqual(await f.calls(), []);
});

test("providers are deduplicated in order and size the timeout; the interval sets the timer", async (t) => {
  const timeout = await repoTimeout();
  const service = await source(`scripts/quota/systemd/${SERVICE}`);
  const timer = await source(`scripts/quota/systemd/${TIMER}`);
  const long = "z".repeat(32);
  for (const [given, expected, interval] of [["codex", ["codex"], 30],
    [` gemini  claude gemini ${long}`, ["gemini", "claude", long], 3600]]) {
    const f = await fixture(t);
    await f.apply("--providers", given, "--interval", String(interval));
    assert.equal(await readFile(f.files.service, "utf8"), service
      .replace(/^(ExecStart=\S+) .+$/m, `$1 ${expected.join(" ")}`)
      .replace(/^TimeoutStartSec=\d+$/m, `TimeoutStartSec=${60 + timeout * expected.length}`));
    assert.equal(await readFile(f.files.timer, "utf8"),
      timer.replace(/^OnUnitInactiveSec=\d+s$/m, `OnUnitInactiveSec=${interval}s`));
    assert.deepEqual(await f.stamp(), { commit: null, providers: expected, interval });
  }
});

test("units that fail verification leave everything unwritten", async (t) => {
  const f = await fixture(t);
  f.env.STUB_FAIL = "systemd-analyze:verify";
  await refused(f, ["--apply"]);
  assert.deepEqual(await f.calls(), [CALLS[0]]);
});

test("a host without systemd-analyze is told and still installed", async (t) => {
  const f = await fixture(t);
  await unlink(path.join(f.bin, "systemd-analyze"));
  assert.match((await f.apply()).stdout, /^note: systemd-analyze not found/m);
  assert.deepEqual(await f.calls(), CALLS.slice(1));
  await access(f.files.stamp);
});

test("a failing systemctl exits nonzero and leaves no stamp, not even the previous one", async (t) => {
  const f = await fixture(t);
  await f.apply();
  for (const step of ["daemon-reload", "enable"]) {
    await writeFile(f.files.stamp, "previous\n");
    f.env.STUB_FAIL = `systemctl:${step}`;
    const result = await f.host("--apply");
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^failed: /m);
    await missing(f.files.stamp);
    f.env.STUB_FAIL = "";
    await f.apply();
    await access(f.files.stamp);
  }
});

test("a launcher is kept only when it matches and names a Node that runs and is new enough", async (t) => {
  const f = await fixture(t);
  await f.apply();
  const launcher = (node) => `#!/bin/sh
unset NODE_OPTIONS NODE_PATH NODE_DEBUG
exec '${node}' "$HOME/.local/lib/herdr-quota-v1/scripts/quota/main.mjs" "$@"
`;
  const current = launcher(process.execPath);
  assert.equal(await readFile(f.files.launcher, "utf8"), current);
  const fake = async (name, version) => {
    const file = path.join(f.base, name);
    await writeFile(file, `#!/bin/sh\necho ${version}\n`, { mode: 0o700 });
    return file;
  };
  const kept = launcher(await fake("node-kept", "v22.15.0"));
  await writeFile(f.files.launcher, kept);
  assert.equal((await f.apply()).stdout, "");
  assert.equal(await readFile(f.files.launcher, "utf8"), kept);
  for (const text of [launcher(path.join(f.base, "no-such-node")),
    launcher(await fake("node-old", "v22.14.0")), `${kept}# edited\n`]) {
    await writeFile(f.files.launcher, text);
    assert.deepEqual(lines(await f.apply(), "updated"), [f.files.launcher]);
    assert.equal(await readFile(f.files.launcher, "utf8"), current);
  }
});

test("a half-present receiver is completed without removing what exists", async (t) => {
  const { f } = await enrolled(t);
  await unlink(f.files.launcher);
  const grant = await identity(f.files.grant);
  assert.ok(lines(await f.apply(), "installed").includes(f.files.launcher));
  assert.deepEqual(await identity(f.files.grant), grant);
  await rm(f.bundle, { recursive: true });
  const launcher = await identity(f.files.launcher);
  const result = await f.apply();
  assert.ok(lines(result, "installed").includes(f.files.lock));
  assert.deepEqual(await identity(f.files.launcher), launcher);
  await missing(f.files.grant);
});

test("the no-argument install still refuses an existing bundle", async (t) => {
  const f = await fixture(t);
  await f.apply();
  const before = await f.state();
  assert.deepEqual(await f.admin(), { code: 1, stdout: "",
    stderr: "Quota helper operation refused; check installation and existing Core socket context.\n" });
  assert.deepEqual(await f.state(), before);
});

async function checkout(dir) {
  for (const file of SOURCES) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await copyFile(path.join(repo, file), path.join(dir, file));
  }
  return dir;
}

test("a no-argument install killed during the copy is completed by a host apply", async (t) => {
  const f = await fixture(t);
  const dir = await checkout(path.join(f.base, "interrupted"));
  // Copying from a FIFO blocks, which holds the install part way through the bundle.
  const blocked = path.join(dir, "scripts/quota/main.mjs");
  await unlink(blocked);
  await exec("/usr/bin/mkfifo", [blocked]);
  const child = spawn("/bin/sh", [path.join(dir, "scripts/install-quota.sh")],
    { env: f.env, stdio: "ignore" });
  const exited = once(child, "exit");
  t.after(() => child.kill("SIGKILL"));
  const copied = path.join(f.bundle, "scripts/quota/host.mjs");
  while (await access(copied).then(() => false, () => true)) {
    assert.equal(child.exitCode, null, "the install ended before it blocked");
    await delay(20);
  }
  child.kill("SIGKILL");
  await exited;
  await missing(f.files.launcher);
  const lock = await identity(f.files.lock);
  await f.apply();
  assert.deepEqual(await identity(f.files.lock), lock);
  for (const file of CODE) {
    assert.equal(await readFile(path.join(f.bundle, file), "utf8"), await source(file));
  }
  await access(f.files.launcher);
});

async function gitFixture(t) {
  const f = await fixture(t);
  await symlink("/usr/bin/git", path.join(f.bin, "git"));
  const git = async (dir, ...args) => (await exec("/usr/bin/git", ["-C", dir, "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { env: { HOME: f.base, GIT_CONFIG_NOSYSTEM: "1" } })).stdout.trim();
  const commit = async (dir) => {
    await git(dir, "init", "-q");
    await git(dir, "add", "-A");
    await git(dir, "commit", "-q", "-m", "fixture");
    return git(dir, "rev-parse", "HEAD");
  };
  const stamped = async (dir) => {
    const result = await f.command("/bin/sh", [path.join(dir, "scripts/install-quota.sh"), "host", "--apply"]);
    assert.equal(result.code, 0, result.stderr);
    return (await f.stamp()).commit;
  };
  return { f, git, commit, stamped };
}

test("the stamp names HEAD only for a clean checkout that is its own git top level", async (t) => {
  const { f, git, commit, stamped } = await gitFixture(t);
  const clean = await checkout(path.join(f.base, "clean"));
  assert.equal(await stamped(clean), null);
  const head = await commit(clean);
  await writeFile(path.join(clean, "unrelated"), "not installed\n");
  assert.equal(await stamped(clean), head);
  for (const [file, comment] of [["scripts/quota/refresh.py", "#"], ["scripts/quota/install.mjs", "//"],
    ["scripts/quota/host-install.mjs", "//"]]) {
    await appendFile(path.join(clean, file), `${comment} local change\n`);
    assert.equal(await stamped(clean), null, file);
    await git(clean, "checkout", "-q", "--", file);
    assert.equal(await stamped(clean), head, file);
  }

  const outer = path.join(f.base, "outer");
  await checkout(path.join(outer, "inner"));
  await commit(outer);
  assert.equal(await stamped(path.join(outer, "inner")), null);
});

test("a checkout that moves during an apply is stamped with no commit", async (t) => {
  const { f, git, commit, stamped } = await gitFixture(t);
  const dir = await checkout(path.join(f.base, "moving"));
  const head = await commit(dir);
  await writeFile(path.join(f.bin, "systemctl"), `#!/bin/sh
if [ "$2" = daemon-reload ]; then
  echo "# moved" >> "${dir}/scripts/quota/refresh.py"
  GIT_CONFIG_NOSYSTEM=1 /usr/bin/git -C "${dir}" -c user.name=Fixture \\
    -c user.email=fixture@example.invalid -c commit.gpgsign=false commit -q -a -m moved
fi
`, { mode: 0o700 });
  assert.equal(await stamped(dir), null);
  assert.notEqual(await git(dir, "rev-parse", "HEAD"), head);
  assert.equal(await git(dir, "status", "--porcelain"), "");
});
