// In-browser stand-in for the API, used by the public Pages build.
// It mirrors the rules a visitor can trigger, not the backend's guarantees. test/demo.test.mjs pins it.
import type { AuditEntry, Incident, TxnDetail, Zone, ZoneControls } from "./types";

const LARGE_TRANSFER_UNITS = 3600;

const ZONE_NAMES: [string, string][] = [
  ["zone-na", "North America"], ["zone-sa", "South America"], ["zone-eu", "Europe"], ["zone-uk", "United Kingdom"],
  ["zone-af", "Africa"], ["zone-me", "Middle East"], ["zone-in", "India"], ["zone-cn", "China"],
  ["zone-ap", "Asia Pacific"], ["zone-au", "Australia"],
];

const CHECKLIST = [
  ["confirm-amount", "Confirm the amount with the sender"],
  ["review-history", "Review recent transfers on both accounts"],
  ["decide", "Hold the account or clear the alert"],
];

type Transfer = { request_id: string; from_account: string; to_account: string; amount_units: number; zone_id: string; metadata: any };
type Spooled = Transfer & { id: string; hash: string; status: "PENDING" | "APPLIED" };

/** FNV-1a, same as both backends, so the throttle picks the same requests. */
export function hashPercent(s: string): number {
  let h = 2166136261;
  for (const b of new TextEncoder().encode(s)) h = Math.imul(h ^ b, 16777619) >>> 0;
  return h % 100;
}

export function createDemo({ seed = false } = {}) {
  const now = () => new Date().toISOString();
  const zones: Zone[] = ZONE_NAMES.map(([id, name]) => ({ id, name, status: "OK", updated_at: now() }));
  const controls = new Map<string, ZoneControls>(
    zones.map(z => [z.id, { zone_id: z.id, writes_blocked: false, cross_zone_throttle: 100, spool_enabled: false, updated_at: now() }]),
  );
  const accounts = new Map<string, { zone_id: string; balance_units: number; updated_at: string }>();
  const txns: (TxnDetail & { hash: string })[] = [];
  const spool: Spooled[] = [];
  const incidents: Incident[] = [];
  const audit: AuditEntry[] = [];

  function record(actor: string, action: string, target_type: string, target_id: string, reason: string, details: any) {
    audit.unshift({ id: crypto.randomUUID(), actor, action, target_type, target_id, reason, details, created_at: now() });
  }

  function open(zone_id: string, severity: Incident["severity"], title: string, details: any, related_txn_id: string | null = null) {
    incidents.unshift({ id: crypto.randomUUID(), zone_id, related_txn_id, severity, status: "OPEN", title, details, detected_at: now() });
  }

  function zone(id: string): Zone {
    const z = zones.find(x => x.id === id);
    if (!z) throw new Error("zone not found");
    return z;
  }

  function apply(t: Transfer, hash: string) {
    const id = crypto.randomUUID();
    const at = now();
    const { request_id, from_account, to_account, amount_units, zone_id, metadata } = t;
    for (const [account, delta] of [[from_account, -amount_units], [to_account, amount_units]] as const) {
      const a = accounts.get(account) ?? { zone_id, balance_units: 0, updated_at: at };
      accounts.set(account, { ...a, balance_units: a.balance_units + delta, updated_at: at });
    }
    txns.unshift({
      id, hash, request_id, from_account, to_account, amount_units, zone_id, metadata, created_at: at,
      postings: [
        { account_id: from_account, direction: "DEBIT", amount_units },
        { account_id: to_account, direction: "CREDIT", amount_units },
      ],
    });
    if (amount_units >= LARGE_TRANSFER_UNITS) {
      const checklist = CHECKLIST.map(([step, label]) => ({ id: step, label, done: false }));
      open(zone_id, "WARN", "Large time transfer", { amount_units, rule: "large_transfer", checklist }, id);
    }
    return { status: "APPLIED", transaction_id: id, request_id, created_at: at };
  }

  function gate(zoneId: string, requestId: string) {
    const z = zone(zoneId), c = controls.get(zoneId)!;
    const reason =
      z.status === "DOWN" ? "zone down"
      : c.writes_blocked ? "writes blocked"
      : c.cross_zone_throttle < 100 && (c.cross_zone_throttle <= 0 || hashPercent(requestId) >= c.cross_zone_throttle) ? "throttled"
      : null;
    return { reason, spool: c.spool_enabled };
  }

  function held(zoneId: string) {
    return zone(zoneId).status === "DOWN" || controls.get(zoneId)!.writes_blocked || controls.get(zoneId)!.cross_zone_throttle === 0;
  }

  function transfer(t: Transfer) {
    if (!(Number.isInteger(t.amount_units) && t.amount_units > 0) || !t.request_id || !t.zone_id || !t.from_account || !t.to_account) {
      throw new Error("missing required fields or invalid amount");
    }
    if (t.amount_units > 1e12) throw new Error("amount_units over the maximum");
    zone(t.zone_id);
    const hash = JSON.stringify([t.from_account, t.to_account, t.amount_units, t.zone_id, t.metadata ?? {}]);
    const done = txns.find(x => x.request_id === t.request_id);
    const queued = spool.find(x => x.request_id === t.request_id);
    const seen = done ?? queued;
    if (seen && seen.hash !== hash) throw new Error("idempotency conflict: same request_id, different payload");
    if (done) return { status: "APPLIED", transaction_id: done.id, request_id: t.request_id, created_at: done.created_at };
    if (queued) return { status: "SPOOLED", spool_id: queued.id, request_id: t.request_id };

    let { reason: blocked, spool: queue } = gate(t.zone_id, t.request_id);
    // A debit also answers to the sender's own zone. A blocked zone still receives.
    const home = accounts.get(t.from_account)?.zone_id;
    if (!blocked && home && home !== t.zone_id) {
      ({ reason: blocked, spool: queue } = gate(home, t.request_id));
    }
    if (!blocked) return apply(t, hash);
    if (!queue) throw new Error(blocked === "zone down" ? blocked : `zone blocked: ${blocked}`);
    const id = crypto.randomUUID();
    spool.push({ ...t, id, hash, status: "PENDING" });
    record("system", "SPOOL_TRANSFER", "zone", t.zone_id, blocked, { request_id: t.request_id, spool_id: id });
    return { status: "SPOOLED", spool_id: id, request_id: t.request_id };
  }

  function replay(zoneId: string, limit: number, actor: string, reason: string) {
    if (held(zoneId)) throw new Error("zone not ready for replay");
    // A transfer waits while its sender's zone is held.
    const due = spool.filter(s => s.zone_id === zoneId && s.status === "PENDING" && !held(accounts.get(s.from_account)?.zone_id ?? zoneId)).slice(0, Math.min(Math.max(limit || 1, 1), 500));
    for (const s of due) {
      apply(s, s.hash);
      s.status = "APPLIED";
    }
    record(actor, "REPLAY_SPOOL", "zone", zoneId, reason, { applied: due.length, failed: 0, limit });
    return { zone_id: zoneId, applied: due.length, failed: 0 };
  }

  function act(id: string, body: any, actor: string) {
    const { action, assignee = "", note = "", step = "", reason = "" } = body;
    if (!["ACK", "ASSIGN", "RESOLVE", "CHECK_STEP", "UNCHECK_STEP"].includes(action)) throw new Error("unknown action");
    if (action === "ASSIGN" && !assignee) throw new Error("assignee required for ASSIGN");
    const inc = incidents.find(i => i.id === id);
    if (!inc) throw new Error("incident not found");
    if (action.endsWith("_STEP")) {
      const s = inc.details.checklist?.find((x: any) => x.id === step);
      if (!s) throw new Error("unknown checklist step");
      Object.assign(s, { done: action === "CHECK_STEP", by: actor, at: now() });
    }
    if (action === "ASSIGN") inc.details.assignee = assignee;
    if (note) (inc.details.notes ??= []).push({ at: now(), actor, note, action });
    if (action === "ACK") inc.status = "ACK";
    if (action === "RESOLVE") inc.status = "RESOLVED";
    record(actor, `INCIDENT_${action}`, "incident", id, reason, { assignee, note, status: inc.status, step });
    return inc;
  }

  function reconcile() {
    const net = new Map<string, number>();
    for (const t of txns) {
      for (const p of t.postings) net.set(p.account_id, (net.get(p.account_id) ?? 0) + (p.direction === "CREDIT" ? p.amount_units : -p.amount_units));
    }
    return {
      checked_at: now(),
      zones: zones.map(z => ({
        zone_id: z.id,
        drift_accounts: [...accounts].filter(([id, a]) => a.zone_id === z.id && a.balance_units !== (net.get(id) ?? 0)).length,
        unbalanced_transactions: 0,
      })),
    };
  }

  function route(method: string, path: string, body: any, actor: string): unknown {
    const url = new URL(path, "http://demo");
    const [, resource, id, sub, verb] = url.pathname.split("/").filter(Boolean); // the first part is "v1"
    const limit = Number(url.searchParams.get("limit")) || (resource === "transactions" ? 100 : 200); // the backends' default page
    const get = method === "GET";

    if (get && resource === "version") return { service: "demo", language: "demo", version: "browser" };
    if (get && resource === "reconciliation") return reconcile();
    if (get && resource === "balances") {
      return { balances: [...accounts].map(([account_id, a]) => ({ account_id, balance_units: a.balance_units, updated_at: a.updated_at })) };
    }
    if (resource === "transfers" && !get) return transfer(body);
    if (get && resource === "transactions") {
      if (!id) return { transactions: txns.slice(0, limit) };
      const t = txns.find(x => x.id === id);
      if (!t) throw new Error("transaction not found");
      return t;
    }
    if (resource === "incidents") {
      if (!get && id && sub === "action") return act(id, body, actor);
      if (!id) return { incidents: incidents.slice(0, limit) };
      const inc = incidents.find(i => i.id === id);
      if (!inc) throw new Error("incident not found");
      return inc;
    }
    if (resource === "sim") throw new Error("snapshots are not available in the demo");
    if (resource === "zones") {
      if (!id) return { zones };
      const z = zone(id);
      const c = controls.get(id)!;
      if (sub === "status" && !get) {
        if (!["OK", "DEGRADED", "DOWN"].includes(body.status)) throw new Error("status must be OK, DEGRADED, or DOWN");
        Object.assign(z, { status: body.status, updated_at: now() });
        record(actor, "SET_ZONE_STATUS", "zone", id, body.reason ?? "", { status: body.status });
        if (body.status === "DOWN") open(id, "CRITICAL", "Zone marked DOWN", { reason: body.reason ?? "", actor });
        return z;
      }
      if (sub === "controls") {
        if (get) return c;
        const { writes_blocked = c.writes_blocked, cross_zone_throttle = c.cross_zone_throttle, spool_enabled = c.spool_enabled } = body;
        if (cross_zone_throttle < 0 || cross_zone_throttle > 100) throw new Error("invalid cross_zone_throttle");
        Object.assign(c, { writes_blocked, cross_zone_throttle, spool_enabled, updated_at: now() });
        record(actor, "SET_ZONE_CONTROLS", "zone", id, body.reason ?? "", { writes_blocked, cross_zone_throttle, spool_enabled });
        return c;
      }
      if (sub === "spool") {
        if (verb === "replay" && !get) return replay(id, body.limit, actor, body.reason ?? "");
        const mine = spool.filter(s => s.zone_id === id);
        return { zone_id: id, pending: mine.filter(s => s.status === "PENDING").length, applied: mine.filter(s => s.status === "APPLIED").length, failed: 0 };
      }
      if (get && sub === "incidents") return { incidents: incidents.filter(i => i.zone_id === id) };
      if (get && sub === "audit") return { audit: audit.filter(a => a.target_id === id || incidents.some(i => i.id === a.target_id && i.zone_id === id)).slice(0, limit) };
    }
    throw new Error(`no demo route for ${method} ${url.pathname}`);
  }

  // Copies go out so React sees a new object after every change.
  function handle(method: string, path: string, body: any = {}, headers: Record<string, string> = {}): any {
    return structuredClone(route(method, path, body, headers["X-Actor"]?.trim() || "operator"));
  }

  if (seed) {
    const pairs: [string, string, number, string][] = [
      ["acct-A", "acct-B", 600, "zone-eu"], ["acct-C", "acct-D", 1200, "zone-na"], ["acct-B", "acct-E", 300, "zone-eu"],
      ["acct-F", "acct-A", 120, "zone-ap"], ["acct-D", "acct-F", 5400, "zone-me"],
    ];
    pairs.forEach(([from_account, to_account, amount_units, zone_id], n) =>
      transfer({ request_id: `seed-${n}`, from_account, to_account, amount_units, zone_id, metadata: {} }));
    handle("POST", "/v1/zones/zone-me/status", { status: "DEGRADED", reason: "latency to dependants" });
  }

  return handle;
}
