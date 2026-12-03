// Synthetic replies only; none of the values come from a real account.
import assert from "node:assert/strict";
import { test } from "node:test";
import claude, { parse } from "../mods/usage-limits-fleet-canary/providers/claude.js";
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
    { id: "spend", short: "$", long: "Usage credits", percent: 25, resetsAt: null, durationSec: null,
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
  assert.deepEqual(got.windows.map((w) => [w.id, w.long]), [["credit:a-b-", "A  B!"], ["credit", "Credit"]]);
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
  assert.equal(moneyDetail({ currency: "USD", usedMinor: 123450, limitMinor: 2000000, exponent: 2 }), "$1,234.50 / $20,000.00 spent");
  assert.equal(moneyDetail({ currency: "EUR", usedMinor: 123450, limitMinor: 2000000, exponent: 2 }), "1,234.50 EUR / 20,000.00 EUR spent");
});
