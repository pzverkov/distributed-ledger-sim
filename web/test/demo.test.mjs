// The public demo mirrors backend rules a visitor can trigger. These pin the mirror.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createDemo, hashPercent } from "../src/demo.ts";

const send = (demo, over = {}) => demo("POST", "/v1/transfers", {
  request_id: "r1", from_account: "x", to_account: "y", amount_units: 10, zone_id: "zone-eu", metadata: {}, ...over,
});
const balance = (demo, id) => demo("GET", "/v1/balances").balances.find(b => b.account_id === id)?.balance_units ?? 0;

test("throttle hash matches the backends", () => {
  assert.deepEqual(["req-0001", "test-req-001", "abc", ""].map(hashPercent), [73, 22, 31, 61]);
});

test("a repeated request applies once and a changed one conflicts", () => {
  const demo = createDemo();
  const first = send(demo);
  assert.equal(send(demo).transaction_id, first.transaction_id);
  assert.equal(balance(demo, "y"), 10);
  assert.throws(() => send(demo, { amount_units: 11 }), /idempotency conflict/);
});

test("bad transfers are refused", () => {
  const demo = createDemo();
  for (const over of [{ amount_units: 0 }, { from_account: "" }, { zone_id: "zone-nowhere" }]) {
    assert.throws(() => send(demo, over));
  }
});

test("a down zone rejects, spools when asked and replays after recovery", () => {
  const demo = createDemo();
  demo("POST", "/v1/zones/zone-eu/status", { status: "DOWN", reason: "drill" });
  assert.ok(demo("GET", "/v1/zones/zone-eu/incidents").incidents.some(i => i.title === "Zone marked DOWN"));
  assert.throws(() => send(demo), /zone down/);

  demo("POST", "/v1/zones/zone-eu/controls", { spool_enabled: true });
  assert.equal(send(demo).status, "SPOOLED");
  assert.equal(balance(demo, "y"), 0);
  assert.throws(() => demo("POST", "/v1/zones/zone-eu/spool/replay", { limit: 50 }), /not ready/);

  demo("POST", "/v1/zones/zone-eu/status", { status: "OK" });
  assert.equal(demo("POST", "/v1/zones/zone-eu/spool/replay", { limit: 50 }).applied, 1);
  assert.equal(balance(demo, "y"), 10);
  assert.equal(demo("GET", "/v1/zones/zone-eu/spool").pending, 0);
});

test("an amount the backends refuse is refused here", () => {
  assert.throws(() => send(createDemo(), { amount_units: 1.5 }), /invalid amount/);
  assert.throws(() => send(createDemo(), { amount_units: 1e12 + 1 }), /over the maximum/);
  assert.equal(send(createDemo(), { amount_units: 1e12 }).status, "APPLIED");
});

test("a blocked zone holds its accounts through any zone, and still receives", () => {
  const demo = createDemo();
  send(demo); // opens x in zone-eu
  demo("POST", "/v1/zones/zone-eu/controls", { writes_blocked: true });
  const viaNa = { request_id: "r2", zone_id: "zone-na" };
  assert.throws(() => send(demo, viaNa), /writes blocked/);
  assert.equal(send(demo, { ...viaNa, request_id: "r3", from_account: "z", to_account: "x" }).status, "APPLIED");

  demo("POST", "/v1/zones/zone-eu/controls", { spool_enabled: true });
  assert.equal(send(demo, viaNa).status, "SPOOLED");
  const replay = () => demo("POST", "/v1/zones/zone-na/spool/replay", { limit: 50 }).applied;
  assert.equal(replay(), 0);
  demo("POST", "/v1/zones/zone-eu/controls", { writes_blocked: false });
  assert.equal(replay(), 1);
});

test("a partial controls update keeps the rest, and zero throttle blocks", () => {
  const demo = createDemo();
  demo("POST", "/v1/zones/zone-eu/controls", { writes_blocked: true });
  const c = demo("POST", "/v1/zones/zone-eu/controls", { cross_zone_throttle: 0 });
  assert.equal(c.writes_blocked, true);
  demo("POST", "/v1/zones/zone-eu/controls", { writes_blocked: false });
  assert.throws(() => send(demo), /throttled/);
});

test("a large transfer opens a runbook incident that can be worked", () => {
  const demo = createDemo();
  send(demo, { amount_units: 3600 });
  const [inc] = demo("GET", "/v1/zones/zone-eu/incidents").incidents;
  const act = body => demo("POST", `/v1/incidents/${inc.id}/action`, body, { "X-Actor": "visitor" });
  assert.equal(act({ action: "CHECK_STEP", step: "decide" }).details.checklist.find(s => s.id === "decide").by, "visitor");
  assert.throws(() => act({ action: "CHECK_STEP", step: "nope" }), /unknown checklist step/);
  assert.throws(() => act({ action: "ASSIGN" }), /assignee required/);
  assert.equal(act({ action: "RESOLVE" }).status, "RESOLVED");
  assert.ok(demo("GET", "/v1/zones/zone-eu/audit?limit=80").audit.some(a => a.action === "INCIDENT_RESOLVE"));
});

test("balances reconcile with postings", () => {
  const demo = createDemo({ seed: true });
  const report = demo("GET", "/v1/reconciliation");
  assert.ok(report.checked_at);
  assert.ok(report.zones.every(z => z.drift_accounts === 0 && z.unbalanced_transactions === 0));
});

test("the first view has a degraded zone with an open incident", () => {
  const demo = createDemo({ seed: true });
  const degraded = demo("GET", "/v1/zones").zones.filter(z => z.status === "DEGRADED");
  assert.equal(degraded.length, 1);
  assert.ok(demo("GET", `/v1/zones/${degraded[0].id}/incidents`).incidents.some(i => i.status === "OPEN"));
});

test("every path the console calls has a demo answer", () => {
  const src = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const paths = [...src.matchAll(/api(?:<[^(]*>)?\(\s*[`"](\/v1[^`"]*)[`"]/g)].map(m => m[1]);
  assert.ok(paths.length > 10, "path scan found too little");
  const demo = createDemo({ seed: true });
  for (const raw of paths) {
    const zoneScoped = raw.startsWith("/v1/zones/");
    const id = zoneScoped ? "zone-eu" : raw.includes("incidents") ? demo("GET", "/v1/incidents").incidents[0].id : demo("GET", "/v1/transactions").transactions[0].id;
    const path = raw.replace(/\$\{[^}]*\}/g, id);
    const answered = ["GET", "POST"].some(method => {
      try { demo(method, path, {}); return true; } catch (e) { return !/no demo route/.test(e.message); }
    });
    assert.ok(answered, raw);
  }
});
