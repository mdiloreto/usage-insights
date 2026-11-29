import { randomBytes } from "node:crypto";
import { link, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { manageGrant } from "./grant.mjs";
import { createBundle, hostInstall, launcherScript, supportedRuntime } from "./host-install.mjs";
import { directory, homeDirectory } from "./state.mjs";

async function install() {
  if (!supportedRuntime()) throw new Error("unsupported runtime");
  const home = await homeDirectory();
  const local = await directory(path.join(home, ".local"), { create: true });
  const bin = await directory(path.join(local, "bin"), { create: true });
  const lib = await directory(path.join(local, "lib"), { create: true });
  const bundle = path.join(lib, "herdr-quota-v1");
  const entry = path.join(bin, "herdr-quota-v1");
  const staging = path.join(bin, `.herdr-quota-${randomBytes(16).toString("hex")}`);

  await createBundle(bundle);
  try {
    await writeFile(staging, launcherScript(process.execPath), { mode: 0o700, flag: "wx" });
    await link(staging, entry);
  } catch (error) {
    await rm(bundle, { recursive: true, force: true });
    throw error;
  } finally {
    await unlink(staging).catch(() => {});
  }
}

try {
  const [, , operation, ...rest] = process.argv;
  if (operation === "host") process.exitCode = await hostInstall(rest);
  else if (rest.length) throw new Error("invalid arguments");
  else if (operation === undefined) await install();
  else if (["enroll", "revoke"].includes(operation)) {
    const binding = await manageGrant(operation);
    if (binding !== null) process.stdout.write(`${binding}\n`);
  } else throw new Error("invalid arguments");
} catch {
  process.stderr.write("Quota helper operation refused; check installation and existing Core socket context.\n");
  process.exitCode = 1;
}
