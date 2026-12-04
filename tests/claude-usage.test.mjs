// Synthetic replies only; none of the values come from a real account.
import assert from "node:assert/strict";
import { test } from "node:test";
import claude, { parse } from "../mods/usage-limits-fleet-canary/providers/claude.js";
import { projectLocal } from "../mods/usage-limits-fleet-canary/fleet-quota/protocol.mjs";
import { moneyDetail } from "../mods/usage-limits-fleet-canary/lib/format.js";
import { cardModel, segmentView } from "../mods/usage-limits-fleet-canary/lib/view.js";
import { effectivePrefs } from "../mods/usage-limits-fleet-canary/lib/prefs.js";

const NOW = Math.floor(Date.parse("2030-01-01T00:00:00Z") / 1000);
const RESET = "2030-01-10T12:00:00+00:00";
const RESET_EPOCH = Math.floor(Date.parse(RESET) / 1000);

const credit = (fields = {}) => ({
  label: "Frontier model credit", utilization: 12.5, limit_dollars: 1000, used_dollars: 125,
  resets_at: RESET, locked_reason: null, ...fields,
});
const spend = (fields = {}) => ({
  used: { amount_minor: 2500, currency: "USD", exponent: 2 },
  limit: { amount_minor: 10000, currency: "USD", exponent: 2 },
  percent: 25, enabled: true, ...fields,
});
const extra = (fields = {}) => ({
  is_enabled: true, monthly_limit: 10000, used_credits: 2500, utilization: 25, currency: "USD", decimal_places: 2, ...fields,
});
const reply = (rateLimits, subscription_type = "enterprise") => JSON.stringify({
  type: "control_response",
  response: { subtype: "success", response: { subscription_type, rate_limits: rateLimits } },
});
const PLAN = [
  { kind: "session", percent: 40, resets_at: RESET },
  { kind: "weekly_all", percent: 60, resets_at: RESET },
];

test("a budget-only login reads the credit and then the spend window", () => {
  const got = parse(reply({ limits: [], promo_credits: [credit()], spend: spend(), extra_usage: extra() }), NOW);
  assert.equal(got.status, "ok");
  assert.equal(got.plan, "enterprise");
  assert.deepEqual(got.windows, [
    { id: "credit:frontier-model-credit", short: "cr", long: "Frontier model credit", percent: 13, resetsAt: RESET_EPOCH, durationSec: null,
      money: { currency: "USD", usedMinor: 12500, limitMinor: 100000, exponent: 2 } },
    { id: "spend", short: "usd", long: "Usage credits", percent: 25, resetsAt: null, durationSec: null,
      money: { currency: "USD", usedMinor: 2500, limitMinor: 10000, exponent: 2 } },
  ]);
});

test("a plan-only login keeps its windows and gains no money field", () => {
  const got = parse(reply({ limits: PLAN }), NOW);
  assert.deepEqual(got.windows.map((w) => w.id), ["session", "weekly_all"]);
  assert.ok(got.windows.every((w) => !("money" in w)));
});

test("plan windows come first, then spend", () => {
  const got = parse(reply({ limits: PLAN, spend: spend() }), NOW);
  assert.deepEqual(got.windows.map((w) => w.id), ["session", "weekly_all", "spend"]);
});

test("extra_usage stands in when spend is absent", () => {
  const got = parse(reply({ limits: [], extra_usage: extra({ utilization: undefined, currency: "EUR" }) }), NOW);
  assert.deepEqual(got.windows.map((w) => [w.id, w.percent, w.money]), [
    ["spend", 25, { currency: "EUR", usedMinor: 2500, limitMinor: 10000, exponent: 2 }],
  ]);
});

test("disabled spend, a zero limit and a locked credit are skipped", () => {
  const rl = {
    limits: [],
    promo_credits: [credit({ locked_reason: "expired" }), credit({ label: "Zero", limit_dollars: 0 })],
  };
  assert.equal(parse(reply({ ...rl, spend: spend({ enabled: false }) }), NOW).status, "unavailable");
  assert.equal(parse(reply({ ...rl, spend: spend({ limit: { amount_minor: 0 } }) }), NOW).status, "unavailable");
});

test("credit ids are slugged and the first duplicate wins", () => {
  const got = parse(reply({ limits: [], promo_credits: [credit({ label: "A  B!" }), credit({ label: "a b!", used_dollars: 1 }), credit({ label: undefined })] }), NOW);
  assert.deepEqual(got.windows.map((w) => [w.id, w.long]), [["credit:a-b", "A B"], ["credit", "Credit"]]);
  assert.equal(got.windows[0].money.usedMinor, 12500);
});

test("nothing usable is unavailable", () => {
  for (const rl of [{}, { limits: [] }, { limits: [], promo_credits: [], spend: null }]) {
    const got = parse(reply(rl), NOW);
    assert.deepEqual([got.status, got.message], ["unavailable", "No subscription limits"]);
  }
});

test("a money window shows what was spent on the card and a percent on the bar", () => {
  const report = parse(reply({ limits: [], spend: spend() }), NOW);
  const states = { claude: { report, installed: true } };
  const row = cardModel(states, NOW, [claude], effectivePrefs()).groups[0].rows[0];
  assert.equal(row.detail, "$25.00 / $100.00 spent");
  assert.equal(segmentView(report.windows[0], NOW).text, "25%");
});

test("the money formatter groups thousands and names other currencies", () => {
  assert.equal(moneyDetail({ currency: "USD", usedMinor: 123450, limitMinor: 1500000, exponent: 2 }), "$1,234.50 / $15,000.00 spent");
  assert.equal(moneyDetail({ currency: "EUR", usedMinor: 123450, limitMinor: 1500000, exponent: 2 }), "1,234.50 EUR / 15,000.00 EUR spent");
});

const ready = (rl) => {
  const report = parse(reply(rl), NOW);
  const entry = projectLocal({ claude: { report, installed: true } }, NOW).find((e) => e.provider === "claude");
  assert.equal(entry.status, "ready");
  return entry.current.windows;
};

test("the fleet projection keeps every window of a budget-only login", () => {
  const windows = ready({ limits: [], promo_credits: [credit()], spend: spend() });
  assert.deepEqual(windows.map((w) => w.id), ["credit:frontier-model-credit", "spend"]);
});

test("the fleet projection keeps plan windows beside spend", () => {
  assert.deepEqual(ready({ limits: PLAN, spend: spend() }).map((w) => w.id), ["session", "weekly_all", "spend"]);
});

test("overspend is clamped to 100 percent", () => {
  const windows = ready({ limits: PLAN, spend: spend({ percent: 150 }) });
  assert.equal(windows.find((w) => w.id === "spend").percent, 100);
});

test("a credit label outside the display alphabet is cleaned", () => {
  const windows = ready({ limits: PLAN, promo_credits: [credit({ label: "Promo (50% off)! €" })] });
  assert.equal(windows.find((w) => w.id.startsWith("credit")).long, "Promo (50 off)");
});

test("a very long credit label stays within the id and display limits", () => {
  const windows = ready({ limits: PLAN, promo_credits: [credit({ label: "Long label ".repeat(11).slice(0, 120) })] });
  const w = windows.find((x) => x.id.startsWith("credit"));
  assert.ok(w.id.length <= 64 && w.long.length <= 64, `${w.id.length} ${w.long.length}`);
});

test("the fleet projection survives more credits than the protocol allows", () => {
  const credits = Array.from({ length: 40 }, (_, i) => credit({ label: `Credit ${i}` }));
  const windows = ready({ limits: PLAN, promo_credits: credits, spend: spend() });
  assert.equal(windows.length, 32);
  assert.deepEqual(windows.slice(0, 2).map((w) => w.id), ["session", "weekly_all"]);
  assert.equal(windows.at(-1).id, "spend");
});

test("a credit reset beyond year 9999 becomes no reset", () => {
  const windows = ready({ limits: PLAN, promo_credits: [credit({ resets_at: 1e20 })] });
  assert.equal(windows.find((w) => w.id.startsWith("credit")).resetsAt, null);
});

test("plan windows named spend or credit do not collide with the new windows", () => {
  const limits = [...PLAN, { kind: "spend", percent: 5 }, { kind: "credit", percent: 6 }];
  const windows = ready({ limits, promo_credits: [credit({ label: undefined })], spend: spend() });
  assert.deepEqual(windows.map((w) => w.id), ["session", "weekly_all", "spend", "credit"]);
  assert.equal(windows[2].money, undefined);
});

test("odd currency or exponent never breaks the projection or the card", () => {
  const odd = parse(reply({ limits: PLAN, spend: spend({ limit: { amount_minor: 10000, currency: 5, exponent: 2 } }) }), NOW);
  assert.equal(odd.windows.at(-1).money.currency, "USD");
  for (const exponent of [-1, 7, 1.5, "2"]) {
    assert.deepEqual(parse(reply({ limits: PLAN, spend: spend({ limit: { amount_minor: 10000, currency: "USD", exponent } }) }), NOW)
      .windows.map((w) => w.id), ["session", "weekly_all"]);
  }
  ready({ limits: PLAN, extra_usage: extra({ decimal_places: 0, currency: "" }) });
  const zero = parse(reply({ limits: PLAN, extra_usage: extra({ decimal_places: 0 }) }), NOW).windows;
  assert.equal(moneyDetail(zero.at(-1).money), "$2,500 / $10,000 spent");
});
