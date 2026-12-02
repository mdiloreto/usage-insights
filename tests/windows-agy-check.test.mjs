// A static check only: PowerShell is not available where this runs, so the script's behavior has not
// been exercised. These guard the contract it documents (check names, no prompt, agy never started
// interactively, exit code).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const text = await readFile(new URL("../scripts/windows/check-agy-quota.ps1", import.meta.url), "utf8");
const code = text.replace(/<#[\s\S]*?#>/, "").replace(/^\s*#.*$/gm, "");

test("reports every check by name as PASS or FAIL", () => {
  for (const name of ["agy-version", "git-sh", "mod-installed", "agy-signed-in", "bar-reading"]) {
    assert.match(code, new RegExp(`Pass '${name}'`), `${name} can pass`);
    assert.match(code, new RegExp(`Fail '${name}'`), `${name} can fail`);
  }
  assert.match(code, /Write-Output "PASS \$name"/);
  assert.match(code, /Write-Output "FAIL \$\{name\}: \$todo"/);
});

test("exits nonzero when any check failed, zero otherwise", () => {
  assert.match(code, /if \(\$failures -gt 0\) \{[\s\S]*?exit 1\s*\}/);
  assert.match(code, /exit 0\s*$/);
});

test("never prompts and never starts agy interactively", () => {
  assert.doesNotMatch(code, /Read-Host|Start-Process|-Confirm|\bpause\b/i);
  assert.doesNotMatch(code, /Invoke-Capped \$agy(?! @\('--version'\))/);
  assert.doesNotMatch(code, /-p \/usage|--output-format/);
  assert.match(code, /RedirectStandardInput = \$true/);
  assert.match(code, /\$env:BROWSER = '\/bin\/false'/);
});

test("runs the shared helper through sh and installs only on request", () => {
  assert.match(code, /Invoke-Capped \$sh @\(\(\$helper -replace/);
  assert.match(code, /if \(\$problem -and \$Install\)/);
  assert.match(code, /\[switch\]\$Install/);
});

test("mirrors the bar's window rules", () => {
  for (const id of ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly", "session", "weekly_all", "3p_session", "3p_weekly"]) {
    assert.ok(code.includes(`'${id}'`), id);
  }
  assert.match(code, /\$STALE_AFTER_S = 15 \* 60/);
  assert.match(code, /disabled -eq \$true/);
  assert.match(code, /\$seconds -gt 0/);
});

test("is plain ASCII so Windows PowerShell 5.1 reads it without a BOM", () => {
  assert.doesNotMatch(text, /[^\x00-\x7f]/);
});
