// Installs or upgrades the receiver and the refresh timer from this checkout.
// Not part of the installed bundle. The grant authorizes remote quota reads, so
// nothing here ever touches it: an upgrade must keep the enrollment as it is.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, unlink, writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readOwnedFile, withGrant } from "./grant.mjs";
import { directory, homeDirectory } from "./state.mjs";

export const root = fileURLToPath(new URL("../../", import.meta.url));
const BUNDLE_FILES = ["agy", "frontier", "grant", "host", "main", "normalize", "opencode-go", "providers", "runtime", "state"]
  .map((name) => `scripts/quota/${name}.mjs`)
  .concat(
    "mods/insights/core/util.mjs",
    "mods/usage-limits-fleet-canary/helpers/agy-usage.sh",
    "mods/usage-limits-fleet-canary/helpers/opencode-go-limits.sh",
  );
const HELPER = "scripts/quota/refresh.py";
const SERVICE = "herdr-fleet-quota-refresh.service";
const TIMER = "herdr-fleet-quota-refresh.timer";
const UNITS = "scripts/quota/systemd";
const INSTALLED_HELPER = "%h/.local/bin/herdr-fleet-quota-refresh";
const PROVIDER = /^[a-z][a-z0-9]{0,31}$/;
// Omarchy's batch updater, not a collector; the helper refuses it too.
const BATCH_UPDATER = "update";

class Refusal extends Error {}
const refuse = (message) => { throw new Refusal(message); };

export function supportedRuntime(version = process.versions.node) {
  const [major, minor] = version.split(".").map(Number);
  return process.platform === "linux" && (major > 22 || (major === 22 && minor >= 15));
}

const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

export const launcherScript = (node) => `#!/bin/sh
unset NODE_OPTIONS NODE_PATH NODE_DEBUG
exec ${shellQuote(node)} "\$HOME/.local/lib/herdr-quota-v1/scripts/quota/main.mjs" "$@"
`;

export async function createBundle(bundle, mode) {
  await mkdir(bundle, { mode: 0o700 }); // Never replace an existing bundle.
  try {
    // The lock comes first so an interrupted copy leaves a bundle a later host apply can complete.
    await writeFile(path.join(bundle, "grant.lock"), "", { mode: 0o600, flag: "wx" });
    for (const file of BUNDLE_FILES) {
      const target = path.join(bundle, file);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await copyFile(path.join(root, file), target);
      if (mode !== undefined) await chmod(target, mode);
    }
  } catch (error) {
    await rm(bundle, { recursive: true, force: true });
    throw error;
  }
}

function options(args) {
  const values = new Map();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (!["--providers", "--interval", "--apply"].includes(flag) || values.has(flag) ||
      (flag !== "--apply" && index + 1 >= args.length)) {
      refuse('unknown, repeated or valueless option; use [--providers "<ids>"] [--interval <seconds>] [--apply]');
    }
    values.set(flag, flag === "--apply" ? true : args[++index]);
  }
  const seconds = values.get("--interval") ?? "60";
  if (!/^\d{2,4}$/.test(seconds) || Number(seconds) < 30 || Number(seconds) > 3_600) {
    refuse("--interval takes whole seconds from 30 to 3600");
  }
  return { providers: values.get("--providers"), interval: Number(seconds), apply: values.has("--apply") };
}

function providerList(text) {
  const ids = [...new Set(text.split(" ").filter(Boolean))];
  if (!ids.length || !ids.every((id) => PROVIDER.test(id))) {
    refuse("--providers takes space-separated ids, each matching ^[a-z][a-z0-9]{0,31}$");
  }
  if (ids.includes(BATCH_UPDATER)) refuse("'update' is Omarchy's batch updater, not a provider");
  return ids;
}

function replaceLine(text, pattern, line) {
  if (!pattern.test(text)) refuse("a repository unit or the helper lacks a line the installer renders");
  return text.replace(pattern, () => line);
}

async function renderSources({ providers, interval }) {
  const read = (file) => readFile(path.join(root, file), "utf8");
  const helper = await read(HELPER);
  const service = await read(`${UNITS}/${SERVICE}`);
  const exec = /^ExecStart=%h\/\.local\/bin\/herdr-fleet-quota-refresh (.+)$/m;
  const timeout = /^TIMEOUT = (\d+)$/m.exec(helper)?.[1];
  const defaults = exec.exec(service)?.[1];
  if (!timeout || !defaults) refuse("a repository unit or the helper lacks a line the installer renders");
  const ids = providerList(providers ?? defaults);
  // The service has to outlast every collector the helper may run in turn.
  const limit = 60 + Number(timeout) * ids.length;
  return {
    providers: ids,
    helper,
    service: replaceLine(replaceLine(service, exec, `ExecStart=${INSTALLED_HELPER} ${ids.join(" ")}`),
      /^TimeoutStartSec=\d+$/m, `TimeoutStartSec=${limit}`),
    timer: replaceLine(await read(`${UNITS}/${TIMER}`), /^OnUnitInactiveSec=\d+s$/m,
      `OnUnitInactiveSec=${interval}s`),
    bundle: await Promise.all(BUNDLE_FILES.map(async (file) => [file, await readFile(path.join(root, file))])),
  };
}

const optionalStat = (file) => lstat(file).catch((error) => {
  if (error.code === "ENOENT") return null;
  throw error;
});

// A launcher is kept only if it is exactly ours and the Node it names still qualifies.
function usableLauncher(text) {
  const node = /^exec '(.*)' "/m.exec(text)?.[1].replaceAll("'\\''", "'");
  if (!node || !path.isAbsolute(node) || launcherScript(node) !== text) return false;
  const result = spawnSync(node, ["--version"], { env: {}, encoding: "utf8", timeout: 5_000 });
  return result.status === 0 && supportedRuntime(result.stdout.trim().replace(/^v/, ""));
}

const exactly = (file, data, mode) => ({ file, data, mode,
  matches: (current, currentMode) => currentMode === mode && current.equals(Buffer.from(data)) });

function layout(home, sources) {
  const local = path.join(home, ".local");
  const bin = path.join(local, "bin");
  const lib = path.join(local, "lib");
  const bundle = path.join(lib, "herdr-quota-v1");
  const xdg = process.env.XDG_CONFIG_HOME;
  const config = xdg && path.isAbsolute(xdg) ? path.resolve(xdg) : path.join(home, ".config");
  const systemd = path.join(config, "systemd");
  const units = path.join(systemd, "user");
  // The bundle directory is private, so the modes a first no-argument install leaves are current.
  const code = sources.bundle.map(([file, data]) => ({ file: path.join(bundle, file), data, mode: 0o600,
    matches: (current, mode) => (mode & ~0o644) === 0 && current.equals(data) }));
  const subdirectories = new Set(BUNDLE_FILES.flatMap((file) => {
    const parts = file.split("/").slice(0, -1);
    return parts.map((_, index) => path.join(bundle, ...parts.slice(0, index + 1)));
  }));
  return {
    local, bin, lib, bundle, config, systemd, units, code,
    subdirectories: [...subdirectories].sort(),
    lock: path.join(bundle, "grant.lock"),
    stamp: path.join(bundle, "installed.json"),
    launcher: { file: path.join(bin, "herdr-quota-v1"), data: launcherScript(process.execPath), mode: 0o700,
      matches: (current, mode) => mode === 0o700 && usableLauncher(current.toString("utf8")) },
    others: [
      exactly(path.join(bin, "herdr-fleet-quota-refresh"), sources.helper, 0o755),
      exactly(path.join(units, SERVICE), sources.service, 0o644),
      exactly(path.join(units, TIMER), sources.timer, 0o644),
    ],
  };
}

async function status({ file, matches }) {
  const info = await optionalStat(file);
  if (!info) return "missing";
  if (!info.isFile()) refuse(`not a regular file: ${file}`);
  return matches(await readFile(file), info.mode & 0o7777) ? "same" : "differs";
}

/** Checks every target and parent before the first write; returns the report lines. */
async function preflight(paths) {
  const parents = [paths.local, paths.bin, paths.lib, paths.bundle, ...paths.subdirectories,
    paths.config, paths.systemd, paths.units];
  for (const dir of parents) {
    if (!await optionalStat(dir)) continue;
    const privateDir = dir === paths.bundle || paths.subdirectories.includes(dir);
    await directory(dir, { privateDir }).catch(() => refuse(`unsafe directory: ${dir}`));
  }
  const installed = Boolean(await optionalStat(paths.bundle));
  if (installed) {
    await readOwnedFile(paths.lock, 0).then((handle) => handle.close())
      .catch(() => refuse(`the existing bundle has no usable grant.lock: ${paths.bundle}`));
  }
  await status({ file: paths.stamp, matches: () => true });
  const lines = [];
  for (const target of [...paths.code, paths.launcher, ...paths.others]) {
    lines.push(`${await status(target)}: ${target.file}`);
  }
  lines.splice(paths.code.length, 0, `${installed ? "same" : "missing"}: ${paths.lock}`);
  return lines;
}

async function replace(file, data, mode) {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.new-${randomBytes(8).toString("hex")}`);
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(data);
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

const written = (state, file) => process.stdout.write(`${state === "missing" ? "installed" : "updated"}: ${file}\n`);

async function publish(target) {
  const state = await status(target);
  if (state === "same") return;
  await replace(target.file, target.data, target.mode);
  written(state, target.file);
}

const systemTool = (command, args) => spawnSync(command, args, { stdio: ["ignore", 2, 2], timeout: 60_000 });

async function verifyUnits({ service, timer }) {
  const temp = await mkdtemp(path.join(tmpdir(), "herdr-quota-units-"));
  try {
    // The installed helper may not exist yet, so ExecStart points at the source for this check.
    const source = path.join(root, HELPER).replace(/[\\"]/g, "\\$&").replaceAll("%", "%%");
    const files = [path.join(temp, SERVICE), path.join(temp, TIMER)];
    await writeFile(files[0], service.replace(INSTALLED_HELPER, () => `"${source}"`));
    await writeFile(files[1], timer);
    const result = systemTool("systemd-analyze", ["--user", "verify", ...files]);
    if (result.error?.code === "ENOENT") {
      process.stdout.write("note: systemd-analyze not found; the units were not verified\n");
    } else if (result.status !== 0) refuse("systemd-analyze did not verify the units");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function installReceiver(paths) {
  for (const dir of [paths.local, paths.bin, paths.lib]) await directory(dir, { create: true });
  if (!await optionalStat(paths.bundle)) {
    await createBundle(paths.bundle, 0o600);
    for (const file of [...paths.code.map((target) => target.file), paths.lock]) written("missing", file);
  } else {
    let locked = false;
    // The exclusive lock keeps a running quota read from overlapping the replacement.
    await withGrant(true, async () => {
      locked = true;
      for (const dir of paths.subdirectories) await directory(dir, { create: true, privateDir: true });
      for (const target of paths.code) await publish(target);
    }).catch((error) => {
      if (locked) throw error;
      refuse("the grant lock is busy or unusable; no receiver file was written");
    });
  }
  await publish(paths.launcher);
}

// A commit is claimed only when it describes exactly the sources that were installed.
async function sourceCommit() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const git = (...args) => {
    const result = spawnSync("git", ["--no-optional-locks", "-C", root, ...args],
      { env, encoding: "utf8", timeout: 20_000 });
    return result.status === 0 ? result.stdout.trim() : null;
  };
  const top = git("rev-parse", "--show-toplevel");
  if (!top || await realpath(top) !== await realpath(root)) return null;
  // The installer's own files count too: they render what gets installed.
  const sources = [...BUNDLE_FILES, HELPER, `${UNITS}/${SERVICE}`, `${UNITS}/${TIMER}`,
    "scripts/quota/install.mjs", "scripts/quota/host-install.mjs"];
  if (git("status", "--porcelain", "--untracked-files=all", "--", ...sources) !== "") return null;
  const head = git("rev-parse", "--verify", "HEAD");
  return /^[0-9a-f]{40}$/.test(head) ? head : null;
}

export async function hostInstall(args) {
  let changing = false;
  try {
    if (!supportedRuntime()) refuse("Linux and Node 22.15 or newer are required");
    const chosen = options(args);
    // Taken on both sides of the apply: a checkout that moves in between names neither commit.
    const commit = chosen.apply ? await sourceCommit() : null;
    const sources = await renderSources(chosen);
    const paths = layout(await homeDirectory(), sources);
    const report = await preflight(paths);
    if (!chosen.apply) {
      process.stdout.write(`${report.join("\n")}\nproviders: ${sources.providers.join(" ")}\n` +
        `interval: ${chosen.interval}\nNothing was changed. To apply, run the same command with --apply.\n`);
      return 0;
    }
    await verifyUnits(sources);
    changing = true;
    // Without a stamp, an apply that stops part way never claims to be current.
    await rm(paths.stamp, { force: true });
    await installReceiver(paths);
    await mkdir(paths.config, { recursive: true, mode: 0o700 });
    for (const dir of [paths.systemd, paths.units]) await directory(dir, { create: true });
    for (const target of paths.others) await publish(target);
    for (const command of [["daemon-reload"], ["enable", "--now", TIMER]]) {
      if (systemTool("systemctl", ["--user", ...command]).status !== 0) {
        throw new Error(`systemctl --user ${command[0]} did not succeed`);
      }
    }
    await replace(paths.stamp, `${JSON.stringify({ commit: await sourceCommit() === commit ? commit : null,
      providers: sources.providers, interval: chosen.interval })}\n`, 0o600);
    return 0;
  } catch (error) {
    if (error instanceof Refusal) process.stderr.write(`refuse: ${error.message}\n`);
    else if (!changing) process.stderr.write("refuse: the installation context could not be checked\n");
    else process.stderr.write(`failed: host install stopped part way (${error.code ?? error.message}); run it again\n`);
    return 1;
  }
}
