import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseHostRecord } from "../scripts/quota/host.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const helper = path.join(root, "scripts/quota/refresh.py");
const units = path.join(root, "scripts/quota/systemd");

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hfq-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const state = path.join(home, "state");
  const usage = path.join(state, "omarchy/agents/usage");
  const control = path.join(state, "herdr-fleet-quota");
  const omarchy = path.join(home, "omarchy");
  fs.mkdirSync(path.join(omarchy, "bin"), { recursive: true });
  const env = { PATH: process.env.PATH, HOME: home, XDG_STATE_HOME: state,
    XDG_CONFIG_HOME: path.join(home, "config"), XDG_CACHE_HOME: path.join(home, "cache"),
    OMARCHY_PATH: omarchy, TMPDIR: home };
  return { home, state, usage, control, omarchy, env };
}
const CACHED_STATS_SIGNATURES = { codex: "max_age" };
function collector(x, id, body, payload = false) {
  const file = path.join(x.omarchy, "bin", `omarchy-agent-usage-${id}`);
  if (id === "claude") {
    fs.writeFileSync(file, `#!/usr/bin/env python3
import datetime,json,math,os,subprocess,sys,time
from pathlib import Path
AGENT_ID='claude'
def usage_bucket(payload,key):
    value=payload.get(key)
    return value if isinstance(value,dict) else None
def normalize_utilization(value):
    if type(value) not in (int,float) or not math.isfinite(value) or value<0:
        return -1
    return min(1,value/100)
def scoped_limits(payload):
    rows=[]
    for entry in payload.get('limits',[]):
        percent=normalize_utilization(entry.get('percent'))
        model=entry.get('scope',{}).get('model',{})
        if percent>=0 and model.get('display_name'):
            rows.append({'label':model['display_name'],'percent':percent,'resetsAt':''})
    return rows
def local_stats(claude_dir,max_age,use_index=True):
    (Path(os.environ['HOME'])/'history-touched').write_text('must not scan')
    raise RuntimeError('history scan must be bypassed')
def emit(record,sort_keys=False):
    print(json.dumps(record,sort_keys=sort_keys))
def main():
    stats=local_stats(Path(os.environ['HOME']),900,use_index=True)
    assert stats == {}
    with (Path(os.environ['HOME'])/'calls').open('a') as calls:
        calls.write('claude '+' '.join(sys.argv[1:])+'\\n')
    result=subprocess.run(['/bin/sh','-c',${JSON.stringify(body)}],stdout=subprocess.PIPE)
    if result.returncode:
        return result.returncode
    try:
        record=json.loads(result.stdout)
    except (ValueError,UnicodeError):
        sys.stdout.buffer.write(result.stdout)
        return 0
    if ${payload ? "True" : "False"}:
        with (Path(os.environ['HOME'])/'api-calls').open('a') as calls:
            calls.write('one-response\\n')
        limits=[]
        for key in ('five_hour','seven_day'):
            bucket=usage_bucket(record,key)
            if bucket is not None:
                percent=normalize_utilization(bucket.get('utilization'))
                if percent>=0:
                    limits.append({'label':key,'percent':percent,'resetsAt':''})
        limits.extend(scoped_limits(record))
        record={'schemaVersion':1,'ready':True,'id':AGENT_ID,'limits':limits,'limitsFetchedAt':time.time_ns()//1000000 if limits else 0,
                'updatedAt':datetime.datetime.now(datetime.timezone.utc).isoformat()}
    record['hasLocalStats']=True
    emit(record,sort_keys=True)
    return 0
if __name__ == '__main__':
    (Path(os.environ['HOME'])/'cli-fallback').write_text('must not execute CLI')
    raise SystemExit(main())
`, { mode: 0o755 });
    return;
  }
  if (id in CACHED_STATS_SIGNATURES) {
    fs.writeFileSync(file, `#!/usr/bin/env python3
import json,os,subprocess,sys
from pathlib import Path
AGENT_ID='${id}'
def cached_local_stats(${CACHED_STATS_SIGNATURES[id]}):
    (Path(os.environ['HOME'])/'history-touched').write_text('must not scan')
    raise RuntimeError('history scan must be bypassed')
def main():
    stats=cached_local_stats(900)
    assert stats == {'hasLocalStats': False}
    with (Path(os.environ['HOME'])/'calls').open('a') as calls:
        calls.write('${id} '+' '.join(sys.argv[1:])+'\\n')
    result=subprocess.run(['/bin/sh','-c',${JSON.stringify(body)}],stdout=subprocess.PIPE)
    if result.returncode:
        return result.returncode
    record=json.loads(result.stdout)
    record.update(stats)
    print(json.dumps(record))
if __name__ == '__main__':
    (Path(os.environ['HOME'])/'cli-fallback').write_text('must not execute CLI')
    raise SystemExit(main())
`, { mode: 0o755 });
    return;
  }
  if (id === "copilot") {
    fs.writeFileSync(file, `#!/usr/bin/env python3
import os,subprocess,sys
from pathlib import Path
AGENT_ID='copilot'
def blank_stats():
    return {'totalPrompts': 0, 'monthCredits': 0.0}
def cached_scan(agent_id,sources,max_age,scan):
    (Path(os.environ['HOME'])/'history-touched').write_text('must not scan')
    raise RuntimeError('history scan must be bypassed')
def main():
    stats=cached_scan(AGENT_ID,[],900,lambda: (blank_stats(), True))
    assert stats == blank_stats()
    with (Path(os.environ['HOME'])/'calls').open('a') as calls:
        calls.write('copilot '+' '.join(sys.argv[1:])+'\\n')
    result=subprocess.run(['/bin/sh','-c',${JSON.stringify(body)}],stdout=subprocess.PIPE)
    if result.returncode:
        return result.returncode
    sys.stdout.buffer.write(result.stdout)
    return 0
if __name__ == '__main__':
    (Path(os.environ['HOME'])/'cli-fallback').write_text('must not execute CLI')
    raise SystemExit(main())
`, { mode: 0o755 });
    return;
  }
  fs.writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "${id} $*" >> "$HOME/calls"\n${body}\n`, { mode: 0o755 });
}
const record = (id, fields = {}) => ({ schemaVersion: 1, ready: true, id, updatedAt: new Date().toISOString(),
  limitsFetchedAt: Date.now(), limits: [{ label: "Session", percent: 1,
    resetsAt: new Date(Date.now() - 60000).toISOString() }], ...fields });
const json = (value) => `printf '%s' '${JSON.stringify(value)}'`;
// Fetch timestamps are generated inside the fake collector, not at test setup.
const live = (value, accounts = []) => `python3 - <<'PY'
import json,time
data=json.loads(${JSON.stringify(JSON.stringify(value))})
data['limitsFetchedAt']=time.time_ns()//1000000
for account in data.get('accounts',[]):
    if account.get('id') in ${JSON.stringify(accounts)}:
        account['fetchedAt']=data['limitsFetchedAt']
print(json.dumps(data))
PY`;
const run = (x, args = [], opts = {}) => spawnSync("python3", [helper, ...args], { env: x.env, encoding: "utf8", ...opts });
const calls = (x) => fs.existsSync(path.join(x.home, "calls")) ? fs.readFileSync(path.join(x.home, "calls"), "utf8") : "";
const saved = (x, id) => JSON.parse(fs.readFileSync(path.join(x.usage, `${id}.json`)));
function prior(x, id, value) {
  fs.mkdirSync(x.usage, { recursive: true });
  fs.writeFileSync(path.join(x.usage, `${id}.json`), JSON.stringify(value));
}
function eligible(x, id) {
  const file = path.join(x.control, `${id}.state`);
  const state = JSON.parse(fs.readFileSync(file));
  state.next = 0;
  fs.writeFileSync(file, JSON.stringify(state));
}
function harness(x, code, args = ["claude"]) {
  return spawnSync("python3", ["-B", "-c", `import importlib.util,sys\ns=importlib.util.spec_from_file_location('refresh',sys.argv[1])\nm=importlib.util.module_from_spec(s)\ns.loader.exec_module(m)\nsys.argv=sys.argv[1:]\n${code}\nsys.exit(m.main())`, helper, ...args], { env: x.env, encoding: "utf8" });
}

test("clean host refreshes both direct collectors, exporting chosen root, private records", (t) => {
  const x = fixture(t);
  for (const id of ["claude", "copilot"]) collector(x, id,
    `test "$OMARCHY_PATH" = '${x.omarchy}' || exit 9\n${live(record(id))}`);
  assert.equal(run(x).status, 0);
  assert.equal(calls(x), "claude --limits-only\ncopilot --limits-only\n");
  assert.equal(saved(x, "claude").limitsStale, false);
  assert.equal(saved(x, "claude").hasLocalStats, false);
  assert.equal(fs.existsSync(path.join(x.home, "history-touched")), false);
  assert.equal(fs.existsSync(path.join(x.home, "cli-fallback")), false);
  assert.equal(fs.existsSync(path.join(x.omarchy, "bin", "__pycache__")), false);
  assert.equal(fs.statSync(path.join(x.usage, "claude.json")).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(x.usage).sort(), ["claude.json", "copilot.json"]);
});

test("unsupported Claude private interface fails closed without scanning or CLI fallback", (t) => {
  const mutations = [
    source => source.replace("AGENT_ID='claude'", "AGENT_ID='other'"),
    source => source.replace("def main():", "def main(required):"),
    source => source.replace("def local_stats(claude_dir,max_age,use_index=True):", "def local_stats():"),
    source => source.replace("def emit(record,sort_keys=False):", "def emit(record):"),
    source => source + "\nlocal_stats = None\n",
    source => source + "\nmain = None\n",
    source => source + "\nemit = None\n",
    source => source + "\nscoped_limits = None\n",
    source => source.replace("def usage_bucket(payload,key):", "def usage_bucket(payload):"),
    source => source + "\nnormalize_utilization = None\n",
  ];
  for (const mutate of mutations) {
    const x = fixture(t), old = record("claude");
    prior(x, "claude", old);
    collector(x, "claude", live(record("claude")));
    collector(x, "copilot", live(record("copilot")));
    const file = path.join(x.omarchy, "bin", "omarchy-agent-usage-claude");
    fs.writeFileSync(file, mutate(fs.readFileSync(file, "utf8")));
    const r = run(x);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /adapter unavailable or incompatible; no CLI fallback/);
    assert.doesNotMatch(r.stdout + r.stderr, /Traceback|RuntimeError/);
    assert.equal(calls(x), "copilot --limits-only\n");
    assert.deepEqual(saved(x, "claude"), { ...old, limitsStale: true });
    assert.equal(saved(x, "copilot").limitsStale, false);
    assert.equal(fs.existsSync(path.join(x.home, "history-touched")), false);
    assert.equal(fs.existsSync(path.join(x.home, "cli-fallback")), false);
  }
});

test("only exact whitelisted native statuses are logged, without extra probes", (t) => {
  const allowed = ["Limits paused", "Sign-in expired", "Waiting for auth", "Claude limits unavailable"];
  for (const status of [...allowed, "SECRET-status", "Limits paused SECRET-suffix",
    "Limits paused\nSECRET-newline", { token: "SECRET-object" }]) {
    const x = fixture(t);
    collector(x, "claude", json(record("claude", {
      limitsFetchedAt: 0, limits: [], usageStatusText: status,
      authHelpText: "SECRET-auth-help",
      accounts: [{ id: "SECRET-account-id", limits: [], fetchedAt: 0 }],
    })) + "\necho SECRET-stderr >&2");
    const r = run(x, ["claude"]);
    assert.equal(r.status, 1);
    const output = r.stdout + r.stderr;
    if (allowed.includes(status)) assert.ok(output.includes(`native status: ${status}\n`));
    else assert.doesNotMatch(output, /native status:/);
    assert.doesNotMatch(output, /SECRET/);
    assert.equal(calls(x), "claude --limits-only\n");
    const retry = run(x, ["claude"]);
    assert.equal(retry.status, 0);
    assert.match(retry.stdout, /retry deferred/);
    assert.doesNotMatch(retry.stdout + retry.stderr, /native status:|SECRET/);
    assert.equal(calls(x), "claude --limits-only\n");
  }
});

test("Claude help prefixes produce only fixed diagnostics without suffixes or extra probes", (t) => {
  const known = [
    ["Anthropic's usage endpoint is rate limiting checks right now", "rate limited"],
    ["Couldn't reach Anthropic's usage endpoint.", "unreachable"],
    ["Anthropic refused Claude Code's sign-in.", "refused sign-in"],
    ["Anthropic's usage endpoint returned an invalid answer.", "invalid data"],
    ["Anthropic's usage endpoint returned no limits.", "missing quota data"],
    ["Anthropic's usage endpoint returned status ", "rejected request"],
  ];
  for (const [prefix, diagnostic] of known) {
    for (const provider of ["claude", "copilot"]) {
      const x = fixture(t);
      collector(x, provider, live(record(provider, { limits: [],
        authHelpText: `${prefix}599 SECRET-token\nSECRET-body`,
      })));
      const r = run(x, [provider]);
      assert.equal(r.status, 1);
      const output = r.stdout + r.stderr;
      if (provider === "claude") assert.ok(output.includes(`native quota endpoint ${diagnostic}\n`));
      else assert.doesNotMatch(output, /native quota endpoint/);
      assert.doesNotMatch(output, /SECRET|599|Anthropic|Traceback/);
      assert.equal(calls(x), `${provider} --limits-only\n`);
      const retry = run(x, [provider]);
      assert.equal(retry.status, 0);
      assert.match(retry.stdout, /retry deferred/);
      assert.doesNotMatch(retry.stdout + retry.stderr, /native quota endpoint|SECRET/);
      assert.equal(calls(x), `${provider} --limits-only\n`);
    }
  }
});

test("unknown or non-string help never produces a diagnostic or exposes content", (t) => {
  for (const value of ["SECRET-arbitrary", "SECRET-prefix Anthropic's usage endpoint returned no limits.",
    "anthropic's usage endpoint returned no limits.", null, 599, ["SECRET-array"], { token: "SECRET-object" }]) {
    const x = fixture(t);
    collector(x, "claude", live(record("claude", { limits: [], authHelpText: value })));
    const r = run(x, ["claude"]);
    assert.equal(r.status, 1);
    assert.doesNotMatch(r.stdout + r.stderr, /native quota endpoint|SECRET|599|Traceback/);
  }
});

test("default OMARCHY_PATH is exported without invoking a real collector", (t) => {
  const x = fixture(t);
  delete x.env.OMARCHY_PATH;
  const r = harness(x, `def fake(executable, environment, provider):\n assert environment['OMARCHY_PATH']=='/usr/share/omarchy'\n assert str(executable)=='/usr/share/omarchy/bin/omarchy-agent-usage-claude'\n return {'id':provider,'limitsFetchedAt':m.time.time_ns()//1000000,'limits':[{'percent':0}]}\nm.collect=fake`);
  assert.equal(r.status, 0, r.stderr);
});

// A record that must not be served: flagged stale on disk and never current to the consumer.
function assertUnknown(x, status = "ok") {
  const output = saved(x, "claude");
  assert.equal(output.limitsStale, true);
  for (const account of output.accounts ?? []) assert.equal(account.stale, true);
  const got = parseHostRecord("claude", JSON.stringify(output), Math.floor(Date.now() / 1000));
  assert.equal(got.status, status);
  assert.equal(got.current, false);
  if (status !== "ok") assert.equal(got.reading, null);
}

// The consumer does not classify these window labels, so usable capacity is checked on the written record.
function assertCapacity(x, expected) {
  const output = saved(x, "claude");
  assert.equal(output.limitsStale, false);
  assert.ok(Math.abs(Date.now() - output.limitsFetchedAt) < 60000);
  assert.ok(output.limits.length);
  for (const window of output.limits) {
    assert.ok(Number.isFinite(window.percent) && window.percent >= 0);
    assert.ok(window.resetsAt === "" || Date.parse(window.resetsAt) > Date.now());
    assert.notEqual(window.estimated, true);
  }
  assert.equal(output.limits.some(window => window.percent >= 1) ? "exhausted" : "available", expected);
}

test("extra-only monthly spend uses the same response, preserving zero and overage without invented reset", (t) => {
  for (const used of [0, 0.001, 25, 100, 125]) {
    const x = fixture(t);
    collector(x, "claude", json({ extra_usage: {
      is_enabled: true, monthly_limit: 100, used_credits: used, utilization: 99,
    } }), true);
    const r = run(x, ["claude"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const output = saved(x, "claude");
    assert.deepEqual(output.limits, [{ label: "Monthly spend", percent: used / 100, resetsAt: "" }]);
    assert.equal(output.hasLocalStats, false);
    assert.equal(fs.readFileSync(path.join(x.home, "api-calls"), "utf8"), "one-response\n");
    assert.equal(calls(x), "claude --limits-only\n");
    assert.equal(fs.existsSync(path.join(x.home, "history-touched")), false);
    assertCapacity(x, used >= 100 ? "exhausted" : "available");
  }
});

test("monthly fallback ignores disabled, missing, malformed, nonfinite and zero-cap fields", (t) => {
  const valid = { is_enabled: true, monthly_limit: 100, used_credits: 25 };
  const extras = [null, [], {}, { ...valid, is_enabled: false }, { ...valid, is_enabled: 1 },
    ...[0, -1, true, "100", null].map(monthly_limit => ({ ...valid, monthly_limit })),
    ...[-1, true, "25", null].map(used_credits => ({ ...valid, used_credits })),
    { is_enabled: true, monthly_limit: 100, utilization: 25 },
    { is_enabled: true, used_credits: 0 },
  ];
  const bodies = extras.map(extra_usage => json({ extra_usage }));
  for (const field of ["monthly_limit", "used_credits"]) {
    for (const value of ["NaN", "Infinity", "-Infinity"]) {
      bodies.push(`printf '%s' '${JSON.stringify({ extra_usage: { ...valid, [field]: "NONFINITE" } }).replace('"NONFINITE"', value)}'`);
    }
  }
  for (const body of bodies) {
    const x = fixture(t);
    collector(x, "claude", body, true);
    assert.equal(run(x, ["claude"]).status, 1);
    assert.deepEqual(saved(x, "claude").limits, []);
    assert.equal(saved(x, "claude").limitsStale, true);
    assert.equal(fs.readFileSync(path.join(x.home, "api-calls"), "utf8"), "one-response\n");
    assertUnknown(x, "unavailable");
  }
});

test("native session, weekly or scoped quota suppresses optional monthly fallback", (t) => {
  const scopes = [{ percent: 40, scope: { model: { display_name: "Model weekly" } } }];
  for (const native of [{ five_hour: { utilization: 0 } }, { seven_day: { utilization: 20 } }, { limits: scopes }]) {
    const x = fixture(t);
    collector(x, "claude", json({ ...native,
      extra_usage: { is_enabled: true, monthly_limit: 100, used_credits: 150 },
    }), true);
    assert.equal(run(x, ["claude"]).status, 0);
    const windows = saved(x, "claude").limits;
    assert.equal(windows.length, 1);
    assert.equal(windows[0].label, native.five_hour ? "five_hour" : native.seven_day ? "seven_day" : "Model weekly");
    assert.equal(windows[0].percent, native.five_hour ? 0 : native.seven_day ? 0.2 : 0.4);
    assert.equal(fs.readFileSync(path.join(x.home, "api-calls"), "utf8"), "one-response\n");
    assertCapacity(x, "available");
  }
});

test("monthly reset is only a valid provider timestamp, never a computed next month", (t) => {
  for (const reset of ["2030-03-04T05:06:07Z", "2030-03-04", "invalid", null]) {
    const x = fixture(t);
    collector(x, "claude", json({ extra_usage: {
      is_enabled: true, monthly_limit: 100, used_credits: 1, resets_at: reset,
    } }), true);
    assert.equal(run(x, ["claude"]).status, 0);
    assert.equal(saved(x, "claude").limits[0].resetsAt,
      reset === "2030-03-04T05:06:07Z" ? "2030-03-04T05:06:07+00:00" : "");
  }
});

test("5s cached 429/reset rewrite preserves exhausted values and remains unknown", (t) => {
  const x = fixture(t);
  const old = record("claude", { limitsFetchedAt: Date.now() - 5000,
    limits: [{ label: "Session", percent: 1, resetsAt: new Date(Date.now() - 1000).toISOString() }] });
  prior(x, "claude", old);
  collector(x, "claude", json({ ...old, limitsStale: false,
    limits: [{ label: "Session", percent: 0, resetsAt: "" }] }));
  const r = run(x, ["claude"]);
  assert.equal(r.status, 1);
  assert.deepEqual(saved(x, "claude"), { ...old, limitsStale: true });
  assertUnknown(x);
});

test("advancing but pre-invocation 30s cache cannot certify availability", (t) => {
  for (const hasPrior of [false, true]) {
    const x = fixture(t);
    const old = record("claude", { limitsFetchedAt: Date.now() - 60000 });
    if (hasPrior) prior(x, "claude", old);
    collector(x, "claude", json(record("claude", { limitsFetchedAt: Date.now() - 30000,
      limits: [{ label: "Session", percent: 0, resetsAt: "" }] })));
    assert.equal(run(x, ["claude"]).status, 1);
    if (hasPrior) assert.deepEqual(saved(x, "claude"), { ...old, limitsStale: true });
    assertUnknown(x);
  }
});

test("fresh-stamped empty root and matching account preserve historical quota", (t) => {
  for (const isAccount of [false, true]) {
    const x = fixture(t);
    const old = record("claude", isAccount ? { accounts: [{ id: "a", fetchedAt: Date.now() - 5000,
      active: true, limits: [{ label: "Session", percent: 1 }] }] } : {});
    prior(x, "claude", old);
    collector(x, "claude", live(record("claude", { limits: [],
      ...(isAccount ? { accounts: [{ id: "a", active: true, limits: [] }] } : {}) }), ["a"]));
    assert.equal(run(x, ["claude"]).status, 1);
    const output = saved(x, "claude");
    assert.deepEqual(output.limits, old.limits);
    assert.equal(output.limitsFetchedAt, old.limitsFetchedAt);
    if (isAccount) assert.deepEqual(output.accounts[0], { ...old.accounts[0], stale: true });
    assertUnknown(x, isAccount ? "unsupported" : "ok");
  }
});

test("probe measured during invocation accepts zero percentage and zero balance", (t) => {
  for (const fields of [{ limits: [{ percent: 0 }] }, { limits: [], balance: { remaining: 0 } }]) {
    const x = fixture(t);
    collector(x, "claude", live(record("claude", fields)));
    assert.equal(run(x, ["claude"]).status, 0);
    const output = saved(x, "claude");
    assert.equal(output.limitsStale, false);
    assert.deepEqual(output.limits, fields.limits);
    if (fields.balance) assert.deepEqual(output.balance, fields.balance);
  }
});

test("measurement proof is bounded by invocation milliseconds and must advance", (t) => {
  const x = fixture(t);
  const r = harness(x, `for fetched,old,expected in [(1000,0,False),(1001,0,True),(1003,0,True),(1004,0,False),(1001,1001,False)]:\n value={'limitsFetchedAt':fetched,'limits':[{'percent':0}]}\n assert m.fresh(value,{'limitsFetchedAt':old},'limitsFetchedAt','limitsStale',1001,1003) is expected\nsys.exit(0)`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls(x), "");
});

test("valid empty or absent quota never destroys previous historical quota", (t) => {
  for (const extra of [{ limits: [], limitsFetchedAt: 0 }, { limits: [] }]) {
    const x = fixture(t), old = record("claude");
    prior(x, "claude", old);
    collector(x, "claude", json({ id: "claude", ...extra }));
    assert.equal(run(x, ["claude"]).status, 1);
    assert.deepEqual(saved(x, "claude"), { ...old, limitsStale: true });
  }
});

test("process failures, wrong id, invalid/oversize JSON preserve quota and mark stale", (t) => {
  for (const body of ["echo SECRET >&2; exit 3", "echo not-json", json({ id: "copilot" }),
    'python3 -c "print(\'x\'*262145)"', 'echo \'{"id":"claude","n":NaN}\'']) {
    const x = fixture(t), old = record("claude");
    prior(x, "claude", old);
    collector(x, "claude", body);
    const r = run(x, ["claude"]);
    assert.equal(r.status, 1);
    assert.deepEqual(saved(x, "claude"), { ...old, limitsStale: true });
    assert.doesNotMatch(r.stdout + r.stderr, /SECRET|Traceback/);
  }
});

test("missing Claude does not prevent Copilot refreshing", (t) => {
  const x = fixture(t), old = record("claude");
  prior(x, "claude", old);
  collector(x, "copilot", live(record("copilot")));
  assert.equal(run(x).status, 1);
  assert.equal(saved(x, "claude").limitsStale, true);
  assert.equal(saved(x, "copilot").limitsStale, false);
  assert.equal(calls(x), "copilot --limits-only\n");
});

test("Codex runs through the quota-only adapter and never scans local history", (t) => {
  const x = fixture(t);
  collector(x, "codex", live(record("codex")));
  const r = run(x, ["codex"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(calls(x), "codex --limits-only\n");
  const output = saved(x, "codex");
  assert.equal(output.id, "codex");
  assert.equal(output.limitsStale, false);
  assert.equal(output.hasLocalStats, false);
  assert.equal(output.limits[0].percent, 1);
  assert.equal(fs.statSync(path.join(x.usage, "codex.json")).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(x.home, "history-touched")), false);
  assert.equal(fs.existsSync(path.join(x.home, "cli-fallback")), false);
});

test("any installed collector, not just the built-in ids, refreshes through its native path", (t) => {
  const x = fixture(t);
  collector(x, "gemini", live(record("gemini")));
  assert.equal(run(x, ["gemini"]).status, 0);
  assert.equal(calls(x), "gemini --limits-only\n");
  const output = saved(x, "gemini");
  assert.equal(output.id, "gemini");
  assert.equal(output.limitsStale, false);
  assert.equal(output.limits[0].percent, 1);
  assert.equal(fs.statSync(path.join(x.usage, "gemini.json")).mode & 0o777, 0o600);
});

test("invalid provider names are rejected before any directory, lock or collector call", (t) => {
  const x = fixture(t);
  for (const id of ["claude", "copilot"]) collector(x, id, live(record(id)));
  for (const provider of ["../claude", "Claude", "claude-2", "claude_2", "-claude", "", "a".repeat(33)]) {
    const r = run(x, [provider]);
    assert.equal(r.status, 2);
    assert.match(r.stdout, /invalid provider name; allowed: \[a-z\]\[a-z0-9\]\*, at most 32 characters\n/);
    if (provider) assert.equal((r.stdout + r.stderr).includes(provider), false);
    assert.equal(fs.existsSync(x.state), false);
    assert.equal(calls(x), "");
  }
  assert.deepEqual(fs.readdirSync(x.home), ["omarchy"]);
});

test("--list prints only sorted installed collector ids without creating state or calling them", (t) => {
  const x = fixture(t);
  const bin = path.join(x.omarchy, "bin");
  for (const name of ["omarchy-agent-usage-gemini", "omarchy-agent-usage-claude",
    "omarchy-agent-usage-", "other"]) {
    fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 9\n", { mode: 0o755 });
  }
  const r = run(x, ["--list"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "claude\ngemini\n");
  assert.equal(fs.existsSync(x.state), false);
  assert.equal(fs.existsSync(x.control), false);
  assert.equal(calls(x), "");
});

test("--list exits zero with empty output when no collectors are installed", (t) => {
  const x = fixture(t);
  const empty = run(x, ["--list"]);
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout, "");
  fs.rmdirSync(path.join(x.omarchy, "bin"));
  const missing = run(x, ["--list"]);
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(missing.stdout, "");
  assert.equal(fs.existsSync(x.state), false);
});

test("--list survives a reader that closes early, without a traceback", (t) => {
  const x = fixture(t);
  const bin = path.join(x.omarchy, "bin");
  for (const name of ["omarchy-agent-usage-claude", "omarchy-agent-usage-copilot",
    "omarchy-agent-usage-gemini"]) {
    fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 9\n", { mode: 0o755 });
  }
  // The listing is documented as pipeable, so a reader that quits after one
  // line must not surface a BrokenPipeError traceback on stderr.
  const r = spawnSync("sh", ["-c", `python3 ${JSON.stringify(helper)} --list | head -1`],
    { env: x.env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "claude\n");
  assert.equal(r.stderr, "");
});

test("--list omits the batch updater shipped beside the real collectors", (t) => {
  const x = fixture(t);
  const bin = path.join(x.omarchy, "bin");
  for (const name of ["omarchy-agent-usage-update", "omarchy-agent-usage-claude",
    "omarchy-agent-usage-copilot", "omarchy-agent-usage-local", "omarchy-agent-usage-ollama",
    "omarchy-agent-usage-opencode", "omarchy-agent-usage-deepseek"]) {
    fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 9\n", { mode: 0o755 });
  }
  const r = run(x, ["--list"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "claude\ncopilot\ndeepseek\nlocal\nollama\nopencode\n");
  assert.doesNotMatch(r.stdout, /^update$/m);
  assert.equal(fs.existsSync(x.state), false);
  assert.equal(fs.existsSync(x.control), false);
  assert.equal(calls(x), "");
});

test("naming the batch updater is refused before any directory, lock or collector call", (t) => {
  const x = fixture(t);
  for (const id of ["claude", "update"]) collector(x, id, live(record(id)));
  for (const args of [["update"], ["claude", "update"]]) {
    const r = run(x, args);
    assert.equal(r.status, 2);
    assert.equal(r.stdout,
      "herdr-fleet-quota-refresh: arguments: refusing the batch updater; name a provider such as claude or copilot\n");
    assert.equal(r.stderr, "");
    assert.equal(fs.existsSync(x.state), false);
    assert.equal(calls(x), "");
  }
  assert.deepEqual(fs.readdirSync(x.home), ["omarchy"]);
});

test("--list combined with provider names is a stderr usage error", (t) => {
  const x = fixture(t);
  collector(x, "gemini", live(record("gemini")));
  const r = run(x, ["--list", "gemini"]);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /herdr-fleet-quota-refresh: arguments: --list takes no provider names\n/);
  assert.equal(fs.existsSync(x.state), false);
  assert.equal(calls(x), "");
});

test("failing Codex collector is reported without overwriting the previous reading", (t) => {
  const x = fixture(t), old = record("codex");
  prior(x, "codex", old);
  collector(x, "codex", "echo SECRET >&2; exit 3");
  const r = run(x, ["codex"]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /codex: collector failed \(exit 3\)\n/);
  assert.deepEqual(saved(x, "codex"), { ...old, limitsStale: true });
  assert.doesNotMatch(r.stdout + r.stderr, /SECRET|Traceback/);
  assert.equal(calls(x), "codex --limits-only\n");
});

test("partial accounts refresh only the independently fresh accounts", (t) => {
  const x = fixture(t);
  const old = record("claude", { accounts: ["a", "b"].map(id => ({ id,
    active: id === "a", fetchedAt: Date.now() - 60000, limits: [{ percent: 1 }] })) });
  prior(x, "claude", old);
  const newer = record("claude", { accounts: [
    { ...old.accounts[0], fetchedAt: Date.now(), limits: [{ percent: 0.1 }] },
    { ...old.accounts[1], stale: false, limits: [{ percent: 0 }] },
  ] });
  collector(x, "claude", live(newer, ["a"]));
  assert.equal(run(x, ["claude"]).status, 1);
  const accounts = saved(x, "claude").accounts;
  assert.equal(accounts[0].stale, false);
  assert.deepEqual(accounts[0].limits, [{ percent: 0.1 }]);
  assert.equal(accounts[1].stale, true);
  assert.deepEqual(accounts[1].limits, old.accounts[1].limits);
  assert.equal(accounts[1].fetchedAt, old.accounts[1].fetchedAt);
});

test("unidentifiable or omitted accounts never borrow freshness from active account", (t) => {
  const x = fixture(t);
  prior(x, "claude", record("claude", { accounts: [{ id: "old", fetchedAt: 123, limits: [{ percent: 1 }] }] }));
  collector(x, "claude", json(record("claude", { accounts: [{ fetchedAt: Date.now(), limits: [{ percent: 0 }] }] })));
  assert.equal(run(x, ["claude"]).status, 1);
  assert.ok(saved(x, "claude").accounts.every(a => a.stale));
  assert.equal(saved(x, "claude").accounts.find(a => a.id === "old").limits[0].percent, 1);
});

test("unchanged cache preserves untouched windows as stale even under 15 seconds", (t) => {
  for (const age of [1000, 20000]) {
    const x = fixture(t), value = record("claude", { limitsFetchedAt: Date.now() - age });
    prior(x, "claude", value);
    collector(x, "claude", json(value));
    assert.equal(run(x, ["claude"]).status, 1);
    assert.deepEqual(saved(x, "claude"), { ...value, limitsStale: true });
    assertUnknown(x);
  }
});

test("unwritable durable control state prevents all calls on repeated invocations", (t) => {
  const x = fixture(t);
  collector(x, "claude", live(record("claude")));
  const fail = `def fail(*args):\n raise OSError('secret disk error')\nm.os.replace=fail`;
  for (let i = 0; i < 2; i++) {
    const r = harness(x, fail);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /no collector called/);
    assert.doesNotMatch(r.stdout + r.stderr, /secret disk error|retry deferred/);
  }
  assert.equal(calls(x), "");
  assert.deepEqual(fs.readdirSync(x.control), ["refresh.lock"]);
});

test("post-call write failure leaves reserved backoff, explicit failure, and no retry call", (t) => {
  const x = fixture(t);
  collector(x, "claude", live(record("claude")));
  const r = harness(x, `original=m.atomic\ndef fail(path,value):\n if path.name=='claude.state' and value['failures']==0: raise OSError('secret')\n original(path,value)\nm.atomic=fail`);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /write failed/);
  assert.doesNotMatch(r.stdout, /fresh quota published|retry deferred/);
  assert.equal(run(x, ["claude"]).status, 0);
  assert.equal(calls(x).trim().split("\n").length, 1);
});

test("backoff doubles to 15m independently, and skips collector until eligible", (t) => {
  const x = fixture(t);
  collector(x, "claude", "exit 1");
  collector(x, "copilot", live(record("copilot")));
  assert.equal(run(x).status, 1);
  assert.equal(saved(x, "claude").limitsStale, true);
  assert.equal(run(x, ["claude"]).status, 0);
  assert.equal(calls(x).trim().split("\n").length, 2);
  for (const delay of [120, 240, 480, 900, 900]) {
    eligible(x, "claude");
    assert.match(run(x, ["claude"]).stdout, new RegExp(`deferred ${delay}s`));
  }
  eligible(x, "claude");
  collector(x, "claude", live(record("claude")));
  assert.equal(run(x, ["claude"]).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(x.control, "claude.state"))).failures, 0);
});

test("unsupported args make no writes or calls, no account-state/update invocation", (t) => {
  const x = fixture(t);
  for (const id of ["claude", "copilot", "update", "account-state"]) collector(x, id, live(record(id)));
  for (const args of [["--force"], ["claude", "Gemini"], ["account-state"], ["OpenRouter"]]) {
    assert.equal(run(x, args).status, 2);
    assert.equal(fs.existsSync(x.state), false);
  }
  assert.equal(run(x).status, 0);
  assert.doesNotMatch(calls(x), /update|account-state|force/);
});

test("symlink records, control files and state directory nodes are refused", (t) => {
  for (const which of ["record", "control", "directory", "lock"]) {
    const x = fixture(t);
    fs.mkdirSync(x.usage, { recursive: true });
    fs.mkdirSync(x.control, { recursive: true });
    const victim = path.join(x.home, "victim");
    fs.writeFileSync(victim, "UNCHANGED");
    let dest = which === "record" ? path.join(x.usage, "claude.json") :
      which === "control" ? path.join(x.control, "claude.state") :
      which === "lock" ? path.join(x.control, "refresh.lock") : x.usage;
    if (which === "directory") fs.rmdirSync(dest);
    fs.symlinkSync(victim, dest);
    collector(x, "claude", live(record("claude")));
    assert.notEqual(run(x, ["claude"]).status, 0);
    assert.equal(calls(x), "");
    assert.equal(fs.readFileSync(victim, "utf8"), "UNCHANGED");
  }
});

test("malformed previous record is not trusted", (t) => {
  const x = fixture(t);
  prior(x, "claude", { id: "copilot", limits: [{ percent: 0.9 }] });
  collector(x, "claude", "exit 1");
  assert.equal(run(x, ["claude"]).status, 1);
  assert.deepEqual(saved(x, "claude"), { id: "claude", limits: [], limitsFetchedAt: 0, limitsStale: true });
});

async function waitFor(file) {
  for (let i = 0; i < 100 && !fs.existsSync(file); i++) await new Promise(r => setTimeout(r, 20));
  assert.ok(fs.existsSync(file));
}
test("lock prevents duplicates; SIGTERM kills collector process group and cleans temps", async (t) => {
  const x = fixture(t);
  collector(x, "claude", 'sleep 30 &\necho $! > "$HOME/child"\nwait');
  const p = spawn("python3", [helper, "claude"], { env: x.env });
  const done = new Promise(resolve => p.on("close", resolve));
  await waitFor(path.join(x.home, "child"));
  assert.match(run(x, ["claude"]).stdout, /another refresh/);
  p.kill("SIGTERM");
  assert.equal(await done, 130);
  const pid = fs.readFileSync(path.join(x.home, "child"), "utf8").trim();
  const proc = `/proc/${pid}/stat`;
  if (fs.existsSync(proc)) assert.match(fs.readFileSync(proc, "utf8"), /\) Z /);
  assert.deepEqual(fs.readdirSync(x.usage), []);
  assert.equal(calls(x).trim().split("\n").length, 1);
});

test("timeout preserves old quota as stale and kills owned group", (t) => {
  const x = fixture(t), old = record("claude");
  prior(x, "claude", old);
  collector(x, "claude", 'sleep 30 &\necho $! > "$HOME/child"\nwait');
  const r = harness(x, "assert m.TIMEOUT == 100\nm.TIMEOUT=0.5");
  assert.equal(r.status, 1);
  assert.deepEqual(saved(x, "claude"), { ...old, limitsStale: true });
  const proc = `/proc/${fs.readFileSync(path.join(x.home, "child"), "utf8").trim()}/stat`;
  if (fs.existsSync(proc)) assert.match(fs.readFileSync(proc, "utf8"), /\) Z /);
});

test("the collector bound clears a measured cold scan and a slow collector still publishes", (t) => {
  const x = fixture(t);
  const bound = harness(x, "print(m.TIMEOUT); sys.exit(0)");
  const seconds = Number(bound.stdout.trim());
  // 48 s is a measured cold scan on Codex's native path, while a warm
  // probe takes 1 s. A bound below that turns a native collector's reading
  // stale every 15 minutes, when the --limits-only scan cache expires.
  assert.ok(seconds >= 48, `collector bound ${seconds}s cannot clear a 48 s cold scan`);
  collector(x, "copilot", `sleep 2\n${live(record("copilot"))}`);
  const r = run(x, ["copilot"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(saved(x, "copilot").limitsStale, false);
  assert.equal(saved(x, "copilot").limits[0].percent, 1);
});

test("atomic write interruptions clean only owned staging files", (t) => {
  const x = fixture(t);
  fs.mkdirSync(x.usage, { recursive: true });
  fs.writeFileSync(path.join(x.usage, ".unrelated"), "keep");
  collector(x, "claude", live(record("claude")));
  const r = harness(x, `original=m.os.replace\ndef interrupt(source,dest):\n if dest.name=='claude.json': raise KeyboardInterrupt\n original(source,dest)\nm.os.replace=interrupt`);
  assert.notEqual(r.status, 0);
  assert.deepEqual(fs.readdirSync(x.usage), [".unrelated"]);
});

test("a closed stdout never turns a refresh into a silent failure", (t) => {
  const x = fixture(t);
  collector(x, "copilot", `test "$OMARCHY_PATH" = '${x.omarchy}' || exit 9\n${live(record("copilot"))}`);
  // The helper's diagnostics go to the journal. When that pipe is gone, the
  // refresh must still happen and the exit status must still say what it means.
  const script = `import importlib.util, os, sys
sys.stdout.close()
sys.argv = [${JSON.stringify(helper)}, 'copilot']
spec = importlib.util.spec_from_file_location('refresh', ${JSON.stringify(helper)})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
sys.exit(module.main())`;
  const r = spawnSync("python3", ["-B", "-c", script], {
    env: x.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(r.status, 0, `closed stdout must not fail the run: ${r.stderr}`);
  assert.equal(saved(x, "copilot").limitsStale, false, "the refresh still happened");
  assert.equal(calls(x), "copilot --limits-only\n");
});

test("user units are bounded oneshot with no credentials or global writes", () => {
  const service = fs.readFileSync(path.join(units, "herdr-fleet-quota-refresh.service"), "utf8");
  const timer = fs.readFileSync(path.join(units, "herdr-fleet-quota-refresh.timer"), "utf8");
  assert.match(service, /^Type=oneshot$/m);
  assert.match(service, /^UMask=0077$/m);
  assert.match(service, /^TimeoutStartSec=360$/m);
  assert.match(service, /^ExecStart=%h\/\.local\/bin\/herdr-fleet-quota-refresh claude copilot codex agy$/m);
  assert.match(timer, /^OnBootSec=30s$/m);
  assert.match(timer, /^OnUnitInactiveSec=60s$/m);
  assert.doesNotMatch(service + timer, /Environment=|TOKEN|sudo|\/home\//);
});

test("success spacing is 150 s for Claude and 60 s for other providers", (t) => {
  const x = fixture(t);
  for (const id of ["claude", "copilot"]) collector(x, id, live(record(id)));
  assert.equal(run(x).status, 0);
  const next = (id) => JSON.parse(fs.readFileSync(path.join(x.control, `${id}.state`))).next - Date.now() / 1000;
  assert.ok(Math.abs(next("claude") - 150) < 10, String(next("claude")));
  assert.ok(Math.abs(next("copilot") - 60) < 10, String(next("copilot")));
});

// The installed bundle's script is the real one; agy is always a fake or a path that does not exist.
const AGY_SCRIPT = fileURLToPath(new URL("../mods/usage-limits-fleet-canary/helpers/agy-usage.sh", import.meta.url));
function agyHost(x, body) {
  const script = path.join(x.home, ".local/lib/herdr-quota-v1/mods/usage-limits-fleet-canary/helpers/agy-usage.sh");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.copyFileSync(AGY_SCRIPT, script);
  const bin = path.join(x.home, "fake-agy");
  if (body !== null) fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "agy $*" >> "$HOME/calls"\n${body}\n`, { mode: 0o755 });
  x.env.HERDR_USAGE_AGY_BIN = bin;
  return script;
}
const agyReport = fs.readFileSync(new URL("./fixtures/agy/usage.json", import.meta.url), "utf8").trim();
const agyOk = `case $1 in --version) echo 1.5.20 ;; *) cat <<'EOF'\n${agyReport}\nEOF\n;; esac`;

test("agy refresh runs the shared script, which asks agy once and paces itself", (t) => {
  const x = fixture(t);
  agyHost(x, agyOk);
  const r = run(x, ["agy"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /agy: ok/);
  assert.equal(calls(x), "agy --version\nagy -p /usage --output-format json\n");
  assert.equal(run(x, ["agy"]).status, 0);
  assert.equal(calls(x).split("\n").length, 3, "the second pass is not due");
  assert.equal(fs.existsSync(path.join(x.usage, "agy.json")), false);
  assert.equal(fs.existsSync(path.join(x.control, "agy.state")), false);
});

test("agy refresh: not installed is success, a failed run or a missing script is not", (t) => {
  const x = fixture(t);
  assert.equal(fs.existsSync(agyHost(x, null)), true);
  const r = run(x, ["agy"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /agy: not installed/);
  const failing = fixture(t);
  agyHost(failing, "echo broken >&2\nexit 1");
  const f = run(failing, ["agy"]);
  assert.equal(f.status, 1);
  assert.match(f.stdout, /agy: failed/);
  const signedOut = fixture(t);
  agyHost(signedOut, "case $1 in --version) echo 1.5.20; exit 0 ;; esac\necho 'please sign in' >&2\nexit 1");
  assert.match(run(signedOut, ["agy"]).stdout, /agy: signed-out/);
  assert.equal(run(signedOut, ["agy"]).status, 1);
  const missing = fixture(t);
  const m = run(missing, ["agy"]);
  assert.equal(m.status, 1);
  assert.match(m.stdout, /agy: usage script missing/);
});

for (const [id, otherId, otherSignature] of [["codex", "agy", "root,max_age"]]) {
  test(`unsupported ${id} private interface fails closed without scanning or CLI fallback`, (t) => {
    const definition = `def cached_local_stats(${CACHED_STATS_SIGNATURES[id]}):`;
    const mutations = [
      source => source.replace(`AGENT_ID='${id}'`, `AGENT_ID='${otherId}'`),
      source => source.replace("def main():", "def main(required):"),
      source => source.replace(definition, "def cached_local_stats():"),
      source => source.replace(definition, `def cached_local_stats(${otherSignature}):`),
      source => source + "\ncached_local_stats = None\n",
      source => source + "\nmain = None\n",
      source => source.replace("stats=cached_local_stats(", "stats=dict(").replace("assert stats == {'hasLocalStats': False}", "stats={}"),
    ];
    for (const mutate of mutations) {
      const x = fixture(t), old = record(id);
      prior(x, id, old);
      collector(x, id, live(record(id)));
      const file = path.join(x.omarchy, "bin", `omarchy-agent-usage-${id}`);
      fs.writeFileSync(file, mutate(fs.readFileSync(file, "utf8")));
      const r = run(x, [id]);
      assert.equal(r.status, 1);
      assert.match(r.stdout, new RegExp(`${id}: quota-only adapter unavailable or incompatible; no CLI fallback \\(exit 78\\)`));
      assert.doesNotMatch(r.stdout + r.stderr, /Traceback|RuntimeError/);
      assert.equal(calls(x), "");
      assert.deepEqual(saved(x, id), { ...old, limitsStale: true });
      assert.equal(fs.existsSync(path.join(x.home, "history-touched")), false);
      assert.equal(fs.existsSync(path.join(x.home, "cli-fallback")), false);
    }
  });
}

function copilotPlugin(x, body, configHome = x.env.XDG_CONFIG_HOME) {
  const dir = path.join(configHome, "omarchy/plugins/mateod.agents");
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  fs.chmodSync(dir, 0o755);
  const providerFile = path.join(dir, "agent-usage-opencode-provider.py");
  fs.writeFileSync(providerFile, `import os
from pathlib import Path
def cached_probe_models(provider_id, auth_help, force):
    (Path(os.environ['HOME'])/'probe-touched').write_text('must not probe')
    raise RuntimeError('model probe must be bypassed')
`, { mode: 0o644 });
  const pluginFile = path.join(dir, "agent-usage-copilot");
  fs.writeFileSync(pluginFile, `#!/usr/bin/env python3
from importlib.machinery import SourceFileLoader
import importlib.util, os, subprocess, sys
from pathlib import Path
from types import ModuleType

def load_module(name, p):
    loader = SourceFileLoader(name, str(p))
    spec = importlib.util.spec_from_loader(name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod

OPENCODE = load_module('agent_usage_opencode_provider', Path(__file__).with_name('agent-usage-opencode-provider.py'))
UPSTREAM = ModuleType('omarchy_agent_usage_copilot')
UPSTREAM.AGENT_ID = 'copilot'
def blank_stats():
    return {'totalPrompts': 0, 'monthCredits': 0.0}
def cached_scan(agent_id, sources, max_age, scan):
    (Path(os.environ['HOME'])/'history-touched').write_text('must not scan')
    raise RuntimeError('history scan must be bypassed')
def main():
    stats = UPSTREAM.cached_scan(UPSTREAM.AGENT_ID, [], 900, lambda: (UPSTREAM.blank_stats(), True))
    assert stats == {**UPSTREAM.blank_stats(), 'nativeHasStats': False, 'opencodeHasStats': False}
    probe = OPENCODE.cached_probe_models('github-copilot', '', False)
    assert probe == {'ready': False}
    with (Path(os.environ['HOME'])/'calls').open('a') as calls:
        calls.write('copilot-plugin ' + ' '.join(sys.argv[1:]) + '\\n')
    result = subprocess.run(['/bin/sh', '-c', ${JSON.stringify(body)}], stdout=subprocess.PIPE)
    if result.returncode:
        return result.returncode
    sys.stdout.buffer.write(result.stdout)
    return 0
UPSTREAM.blank_stats = blank_stats
UPSTREAM.cached_scan = cached_scan
UPSTREAM.main = main
if __name__ == '__main__':
    (Path(os.environ['HOME'])/'cli-fallback').write_text('must not execute CLI')
    raise SystemExit(UPSTREAM.main())
`, { mode: 0o755 });
  return { dir, pluginFile, providerFile };
}

test("Copilot prefers safe mateod.agents plugin, bypasses scan and model probe, and publishes fresh quota", (t) => {
  const x = fixture(t);
  collector(x, "copilot", live(record("copilot", { tierLabel: "Free" })));
  const pluginRecord = record("copilot", {
    tierLabel: "Enterprise",
    limits: [{ label: "Premium AI credits", title: "Premium AI credits", percent: 0.25, resetsAt: "2030-05-01T00:00:00+00:00" }],
  });
  copilotPlugin(x, live(pluginRecord));
  const r = run(x, ["copilot"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, /mateod\.agents plugin rejected/);
  assert.equal(calls(x), "copilot-plugin --limits-only\n");
  const output = saved(x, "copilot");
  assert.equal(output.limitsStale, false);
  assert.equal(output.tierLabel, "Enterprise");
  assert.equal(output.limits[0].label, "Premium AI credits");
  assert.equal(fs.existsSync(path.join(x.home, "history-touched")), false);
  assert.equal(fs.existsSync(path.join(x.home, "probe-touched")), false);
  assert.equal(fs.existsSync(path.join(x.home, "cli-fallback")), false);
  const parsed = parseHostRecord("copilot", JSON.stringify(output), Math.floor(Date.now() / 1000) + 1);
  assert.equal(parsed.status, "ok");
  assert.equal(parsed.current, true);
  assert.equal(parsed.reading.plan, "enterprise");
  assert.deepEqual(parsed.reading.windows.map((w) => [w.id, w.percent, w.durationSec]), [["monthly", 25, null]]);
});

test("Copilot falls back to upstream collector when plugin is missing, symlinked, or writable", (t) => {
  // A foreign-owned directory cannot be tested without root, so the st_uid branch has no regression test.
  const rejectedLog = "herdr-fleet-quota-refresh: copilot: mateod.agents plugin rejected (symlinked, foreign-owned, group/world-writable, or non-executable path); using the Omarchy collector\n";
  const cases = [
    { name: "missing", rejected: false, setup: () => {} },
    {
      name: "plugin-symlink",
      setup: (x) => {
        const { dir, pluginFile } = copilotPlugin(x, live(record("copilot", { tierLabel: "Plugin" })));
        const target = path.join(dir, "real-plugin");
        fs.renameSync(pluginFile, target);
        fs.symlinkSync(target, pluginFile);
      },
    },
    {
      name: "plugin-group-writable",
      setup: (x) => {
        const { pluginFile } = copilotPlugin(x, live(record("copilot", { tierLabel: "Plugin" })));
        fs.chmodSync(pluginFile, 0o775);
      },
    },
    {
      name: "plugin-world-writable",
      setup: (x) => {
        const { pluginFile } = copilotPlugin(x, live(record("copilot", { tierLabel: "Plugin" })));
        fs.chmodSync(pluginFile, 0o757);
      },
    },
    {
      name: "plugin-not-executable",
      setup: (x) => {
        const { pluginFile } = copilotPlugin(x, live(record("copilot", { tierLabel: "Plugin" })));
        fs.chmodSync(pluginFile, 0o644);
      },
    },
    {
      name: "parent-dir-group-writable",
      setup: (x) => {
        const { dir } = copilotPlugin(x, live(record("copilot", { tierLabel: "Plugin" })));
        fs.chmodSync(dir, 0o775);
      },
    },
    {
      name: "parent-dir-symlink",
      setup: (x) => {
        const { dir } = copilotPlugin(x, live(record("copilot", { tierLabel: "Plugin" })));
        const realDir = path.join(x.home, "real-mateod-agents");
        fs.renameSync(dir, realDir);
        fs.symlinkSync(realDir, dir);
      },
    },
    {
      name: "plugins-dir-symlink",
      setup: (x) => {
        copilotPlugin(x, live(record("copilot", { tierLabel: "Plugin" })));
        const pluginsDir = path.join(x.env.XDG_CONFIG_HOME, "omarchy/plugins");
        const realPlugins = path.join(x.home, "real-plugins");
        fs.renameSync(pluginsDir, realPlugins);
        fs.symlinkSync(realPlugins, pluginsDir);
      },
    },
    {
      name: "omarchy-dir-symlink",
      setup: (x) => {
        copilotPlugin(x, live(record("copilot", { tierLabel: "Plugin" })));
        const omarchyDir = path.join(x.env.XDG_CONFIG_HOME, "omarchy");
        const realOmarchy = path.join(x.home, "real-omarchy");
        fs.renameSync(omarchyDir, realOmarchy);
        fs.symlinkSync(realOmarchy, omarchyDir);
      },
    },
    {
      name: "omarchy-dir-world-writable",
      setup: (x) => {
        copilotPlugin(x, live(record("copilot", { tierLabel: "Plugin" })));
        fs.chmodSync(path.join(x.env.XDG_CONFIG_HOME, "omarchy"), 0o777);
      },
    },
    {
      name: "plugins-dir-world-writable",
      setup: (x) => {
        copilotPlugin(x, live(record("copilot", { tierLabel: "Plugin" })));
        fs.chmodSync(path.join(x.env.XDG_CONFIG_HOME, "omarchy/plugins"), 0o777);
      },
    },
    {
      name: "plugins-dir-group-writable",
      setup: (x) => {
        copilotPlugin(x, live(record("copilot", { tierLabel: "Plugin" })));
        fs.chmodSync(path.join(x.env.XDG_CONFIG_HOME, "omarchy/plugins"), 0o775);
      },
    },
    {
      name: "config-home-symlink",
      setup: (x) => {
        copilotPlugin(x, live(record("copilot", { tierLabel: "Plugin" })));
        const cfg = x.env.XDG_CONFIG_HOME;
        const realCfg = path.join(x.home, "real-config");
        fs.renameSync(cfg, realCfg);
        fs.symlinkSync(realCfg, cfg);
      },
    },
    {
      name: "config-home-group-writable",
      setup: (x) => {
        copilotPlugin(x, live(record("copilot", { tierLabel: "Plugin" })));
        fs.chmodSync(x.env.XDG_CONFIG_HOME, 0o775);
      },
    },
    {
      name: "config-home-dotdot",
      expectedCalls: "copilot-plugin --limits-only\n",
      expectedTier: "HomePlugin",
      rejected: false,
      setup: (x) => {
        copilotPlugin(x, live(record("copilot", { tierLabel: "Plugin" })));
        copilotPlugin(x, live(record("copilot", { tierLabel: "HomePlugin" })), path.join(x.home, ".config"));
        const cfg = x.env.XDG_CONFIG_HOME;
        fs.mkdirSync(path.join(cfg, "sub"), { mode: 0o755 });
        x.env.XDG_CONFIG_HOME = `${cfg}/sub/..`;
      },
    },
    {
      name: "config-home-trailing-slash",
      expectedCalls: "copilot-plugin --limits-only\n",
      expectedTier: "HomePlugin",
      rejected: false,
      setup: (x) => {
        copilotPlugin(x, live(record("copilot", { tierLabel: "Plugin" })));
        copilotPlugin(x, live(record("copilot", { tierLabel: "HomePlugin" })), path.join(x.home, ".config"));
        x.env.XDG_CONFIG_HOME = `${x.env.XDG_CONFIG_HOME}/`;
      },
    },
    {
      name: "config-home-relative",
      expectedCalls: "copilot-plugin --limits-only\n",
      expectedTier: "HomePlugin",
      rejected: false,
      cwd: (x) => x.home,
      setup: (x) => {
        copilotPlugin(x, live(record("copilot", { tierLabel: "Plugin" })));
        copilotPlugin(x, live(record("copilot", { tierLabel: "HomePlugin" })), path.join(x.home, ".config"));
        x.env.XDG_CONFIG_HOME = "config";
      },
    },
  ];
  for (const c of cases) {
    const x = fixture(t);
    collector(x, "copilot", live(record("copilot", { tierLabel: "Upstream" })));
    c.setup(x);
    const r = run(x, ["copilot"], c.cwd ? { cwd: c.cwd(x) } : {});
    assert.equal(r.status, 0, `${c.name}: ${r.stdout + r.stderr}`);
    assert.equal(calls(x), c.expectedCalls ?? "copilot --limits-only\n", c.name);
    assert.equal(saved(x, "copilot").tierLabel, c.expectedTier ?? "Upstream", c.name);
    if (c.rejected === false) {
      assert.doesNotMatch(r.stdout + r.stderr, /mateod\.agents plugin rejected/, c.name);
    } else {
      assert.ok(r.stdout.includes(rejectedLog), c.name);
    }
    assert.equal((r.stdout + r.stderr).includes(x.home), false, c.name);
    assert.equal(fs.existsSync(path.join(x.home, "history-touched")), false, c.name);
    assert.equal(fs.existsSync(path.join(x.home, "probe-touched")), false, c.name);
  }
});

test("Copilot bootstrap works with upstream-shaped collector without scanning", (t) => {
  const x = fixture(t);
  collector(x, "copilot", live(record("copilot", {
    tierLabel: "Pro",
    limits: [{ label: "Monthly allowance", percent: 0.5, resetsAt: "2030-05-01T00:00:00+00:00" }],
  })));
  const r = run(x, ["copilot"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(calls(x), "copilot --limits-only\n");
  assert.equal(saved(x, "copilot").limitsStale, false);
  assert.equal(fs.existsSync(path.join(x.home, "history-touched")), false);
  assert.equal(fs.existsSync(path.join(x.home, "cli-fallback")), false);
});

test("unsupported Copilot private interface exits 78 without scanning or CLI fallback", (t) => {
  const upstreamMutations = [
    source => source.replace("AGENT_ID='copilot'", "AGENT_ID='other'"),
    source => source.replace("def main():", "def main(required):"),
    source => source.replace("def cached_scan(agent_id,sources,max_age,scan):", "def cached_scan():"),
    source => source + "\nblank_stats = None\n",
    source => source + "\nmain = None\n",
    () => "#!/bin/sh\necho not python\n",
  ];
  for (const mutate of upstreamMutations) {
    const x = fixture(t), old = record("copilot");
    prior(x, "copilot", old);
    collector(x, "copilot", live(record("copilot")));
    const file = path.join(x.omarchy, "bin", "omarchy-agent-usage-copilot");
    fs.writeFileSync(file, mutate(fs.readFileSync(file, "utf8")));
    const r = run(x, ["copilot"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /copilot: quota-only adapter unavailable or incompatible; no CLI fallback \(exit 78\)/);
    assert.doesNotMatch(r.stdout + r.stderr, /Traceback|RuntimeError/);
    assert.equal(calls(x), "");
    assert.deepEqual(saved(x, "copilot"), { ...old, limitsStale: true });
    assert.equal(fs.existsSync(path.join(x.home, "history-touched")), false);
    assert.equal(fs.existsSync(path.join(x.home, "cli-fallback")), false);
  }

  const pluginMutations = [
    source => source.replace("UPSTREAM.AGENT_ID = 'copilot'", "UPSTREAM.AGENT_ID = 'other'"),
    source => source + "\nOPENCODE.cached_probe_models = None\n",
    source => source + "\nUPSTREAM.blank_stats = None\n",
  ];
  for (const mutate of pluginMutations) {
    const x = fixture(t), old = record("copilot");
    prior(x, "copilot", old);
    const { pluginFile } = copilotPlugin(x, live(record("copilot")));
    fs.writeFileSync(pluginFile, mutate(fs.readFileSync(pluginFile, "utf8")));
    const r = run(x, ["copilot"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /copilot: quota-only adapter unavailable or incompatible; no CLI fallback \(exit 78\)/);
    assert.doesNotMatch(r.stdout + r.stderr, /Traceback|RuntimeError/);
    assert.equal(calls(x), "");
    assert.deepEqual(saved(x, "copilot"), { ...old, limitsStale: true });
    assert.equal(fs.existsSync(path.join(x.home, "history-touched")), false);
    assert.equal(fs.existsSync(path.join(x.home, "probe-touched")), false);
    assert.equal(fs.existsSync(path.join(x.home, "cli-fallback")), false);
  }
});
