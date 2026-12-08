import { test } from "node:test";
import assert from "node:assert/strict";
import { accountHistory, age, buildQueue, openSteps, summary } from "../src/lib/triage.ts";

const inc = (id, zone_id, severity, minute, status = "OPEN", details = {}) =>
  ({ id, zone_id, severity, status, title: id, details, detected_at: `2026-01-01T00:${String(minute).padStart(2, "0")}:00Z` });

const all = [
  inc("warn-eu", "zone-eu", "WARN", 1),
  inc("crit-na-new", "zone-na", "CRITICAL", 9),
  inc("crit-na-old", "zone-na", "CRITICAL", 5),
  inc("info-na", "zone-na", "INFO", 0),
  inc("done", "zone-eu", "CRITICAL", 0, "RESOLVED"),
];

test("the worst zone comes first and the longest-waiting incident leads its severity", () => {
  const q = buildQueue(all);
  assert.deepEqual(q.map(g => g.zoneId), ["zone-na", "zone-eu"]);
  assert.deepEqual(q[0].items.map(i => i.id), ["crit-na-old", "crit-na-new", "info-na"]);
  assert.deepEqual(q[1].items.map(i => i.id), ["warn-eu"]);
});

test("order does not depend on the order the server sends", () => {
  const ids = q => q.flatMap(g => g.items.map(i => i.id));
  assert.deepEqual(ids(buildQueue([...all].reverse())), ids(buildQueue(all)));
});

test("resolved incidents show only on request, and a selected one never vanishes", () => {
  const has = q => q.some(g => g.items.some(i => i.id === "done"));
  assert.equal(has(buildQueue(all)), false);
  assert.equal(has(buildQueue(all, { showResolved: true })), true);
  assert.equal(has(buildQueue(all, { keepId: "done" })), true);
});

test("the summary counts only what still needs someone", () => {
  assert.deepEqual(summary(all), { open: 4, critical: 2, warn: 1, info: 1 });
});

test("account history is newest first, leaves out the transaction in question and stops at five", () => {
  const txns = Array.from({ length: 8 }, (_, n) => ({ id: `t${n}`, from_account: "a", to_account: "b", created_at: `2026-01-01T00:0${n}:00Z` }));
  txns.push({ id: "other", from_account: "c", to_account: "d", created_at: "2026-01-01T01:00:00Z" });
  assert.deepEqual(accountHistory(txns, "b", "t7").map(t => t.id), ["t6", "t5", "t4", "t3", "t2"]);
});

test("unchecked runbook steps are counted", () => {
  assert.equal(openSteps(inc("x", "z", "WARN", 0, "OPEN", { checklist: [{ done: true }, { done: false }] })), 1);
  assert.equal(openSteps(inc("x", "z", "WARN", 0)), 0);
});

test("age reads in the largest useful unit", () => {
  const now = Date.parse("2026-01-03T00:00:00Z");
  assert.deepEqual(["2026-01-02T23:59:30Z", "2026-01-02T23:56:00Z", "2026-01-02T21:00:00Z", "2026-01-01T00:00:00Z"].map(t => age(t, now)), ["30s", "4m", "3h", "2d"]);
});
