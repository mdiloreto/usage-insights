import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (file) => readFile(new URL(`../mods/${file}`, import.meta.url), "utf8");

test("the fleet canary carries byte-identical copies of the Insights quota modules", async () => {
  for (const file of ["fleet-quota/protocol.mjs", "fleet-quota/coordinator.mjs", "fleet-quota/enrollments.mjs",
    "quota-projection.mjs"]) {
    assert.equal(await read(`usage-limits-fleet-canary/${file}`), await read(`insights/${file}`), file);
  }
});
