import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ZoneMap from "./components/ZoneMap";
import { Modal } from "./components/Modal";
import { ToastHost, ToastMsg } from "./components/Toast";
import { api, getApiBase, setApiBase } from "./lib/api";
import { fmtUnits } from "./lib/time";
import { blastRadius, recommendedControlsFor } from "./lib/risk";
import { ZONES, zoneLabel } from "./zones";
import { Zone, ZoneControls, SpoolStats, AuditEntry, Incident, Balance, Txn, TxnDetail, Reconciliation } from "./types";
import { ConnBanner } from "./components/ConnBanner";
import { BalancesTable } from "./components/BalancesTable";
import { TransactionsTable } from "./components/TransactionsTable";
import { TriageQueue } from "./components/TriageQueue";
import { IncidentDetail } from "./components/IncidentDetail";
import { buildQueue, summary } from "./lib/triage";
import { AuditTable } from "./components/AuditTable";
import { TransferForm } from "./components/TransferForm";
import { Annunciator } from "./components/Annunciator";
import { Clock } from "./components/Clock";
import { ZoneBoard } from "./components/ZoneBoard";

// Connect reloads the page. Carry the operator's name and key across once, in this tab only.
const handover = JSON.parse(sessionStorage.getItem("tlsim:handover") || "{}");
sessionStorage.removeItem("tlsim:handover");

function uuidv4(): string {
  return crypto.randomUUID();
}

function secureRandomInt(max: number): number {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return arr[0] % max;
}

export default function App() {
  const [apiBase, setApiBaseState] = useState<string>(getApiBase());
  const [apiVersion, setApiVersion] = useState<any | null>(null);

  const [zones, setZones] = useState<Zone[]>([]);
  const [selectedZoneId, setSelectedZoneId] = useState<string>(ZONES[0].id);

  const [controls, setControls] = useState<ZoneControls | null>(null);
  const [spool, setSpool] = useState<SpoolStats | null>(null);
  const [audit, setAudit] = useState<AuditEntry[]>([]);

  const [reconciliation, setReconciliation] = useState<Reconciliation | "unavailable" | null>(null);

  const [allIncidents, setAllIncidents] = useState<Incident[]>([]);

  const [balances, setBalances] = useState<Balance[]>([]);
  const [txns, setTxns] = useState<Txn[]>([]);

  const [connStatus, setConnStatus] = useState<"loading" | "connected" | "offline">("loading");
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [toasts, setToasts] = useState<ToastMsg[]>([]);
  const [modal, setModal] = useState<{ title: string; body: any } | null>(null);

  const [actor, setActor] = useState<string>(handover.actor ?? "operator-1");
  const [reason, setReason] = useState("sim action");
  // Defaults to the local dev key (infra/docker-compose.yml) so the demo's
  // operator actions work one-click; override for any other backend.
  const [adminKey, setAdminKey] = useState<string>(handover.adminKey ?? "dev-admin-key");

  // The previous zone's log must not show under the next one.
  useEffect(() => { setAudit([]); }, [selectedZoneId]);

  const [transferFrom, setTransferFrom] = useState("acct-A");
  const [transferTo, setTransferTo] = useState("acct-B");
  const [transferAmount, setTransferAmount] = useState(120);

  const [autoTraffic, setAutoTraffic] = useState(false);
  const autoRef = useRef<number | null>(null);

  const [replayLimit, setReplayLimit] = useState(50);

  const [selectedIncidentId, setSelectedIncidentId] = useState("");
  const [showResolved, setShowResolved] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [view, setView] = useState<"zones" | "incidents" | "ledger">("zones");
  const zoneRef = useRef(selectedZoneId);
  const autoSelected = useRef(false);

  const selectedZone = useMemo(() => zones.find(z => z.id === selectedZoneId) || null, [zones, selectedZoneId]);

  function toast(title: string, message?: string) {
    setToasts((t) => [{ id: uuidv4(), title, message }, ...t].slice(0, 6));
  }

  // Auth + actor headers for operator mutations. The server records the audit
  // actor from X-Actor (trusted only because X-Admin-Key validated), not the body.
  function opsHeaders(): Record<string, string> {
    return { "X-Admin-Key": adminKey, "X-Actor": actor };
  }

  async function refreshAll() {
    const results = await Promise.allSettled([
      loadVersion(),
      loadZones(),
      loadBalances(),
      loadTxns(),
      loadAllIncidents(),
      loadZoneDrilldown(selectedZoneId),
      loadReconciliation(),
    ]);
    const allFailed = results.every(r => r.status === "rejected");
    if (allFailed) {
      setConnStatus("offline");
    } else {
      setConnStatus("connected");
      setLastUpdated(new Date());
    }
  }

  async function loadReconciliation() {
    try {
      setReconciliation(await api<Reconciliation>("/v1/reconciliation"));
    } catch (e: any) {
      if (!String(e?.message).includes("not available")) throw e;
      setReconciliation("unavailable");
    }
  }

  async function loadVersion() {
    try {
      const v = await api<any>("/v1/version");
      setApiVersion(v);
    } catch (e) {
      setApiVersion(null);
      throw e; // swallowing this kept refreshAll from ever seeing an offline backend
    }
  }

  async function loadZones() {
    const res = await api<{ zones: Zone[] }>("/v1/zones");
    setZones(res.zones);
  }

  async function loadZoneDrilldown(zoneId: string) {
    await Promise.all([
      loadControls(zoneId),
      loadSpool(zoneId),
      loadAudit(zoneId),
    ]);
  }

  async function loadControls(zoneId: string) {
    const res = await api<ZoneControls>(`/v1/zones/${zoneId}/controls`);
    if (zoneId === zoneRef.current) setControls(res);
  }

  async function loadSpool(zoneId: string) {
    const res = await api<SpoolStats>(`/v1/zones/${zoneId}/spool`);
    if (zoneId === zoneRef.current) setSpool(res);
  }

  async function loadAudit(zoneId: string) {
    const res = await api<{ audit: AuditEntry[] }>(`/v1/zones/${zoneId}/audit?limit=80`);
    if (zoneId === zoneRef.current) setAudit(res.audit);
  }

  async function loadAllIncidents() {
    const res = await api<{ incidents: Incident[] }>(`/v1/incidents?limit=2000`);
    setAllIncidents(res.incidents);
  }

  async function loadBalances() {
    const res = await api<{ balances: Balance[] }>("/v1/balances");
    setBalances(res.balances);
  }

  async function loadTxns() {
    const res = await api<{ transactions: Txn[] }>("/v1/transactions");
    setTxns(res.transactions);
  }

  useEffect(() => {
    refreshAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    zoneRef.current = selectedZoneId;
    if (!selectedZoneId) return;
    loadZoneDrilldown(selectedZoneId).catch((e: any) => toast("Zone drilldown failed", String(e?.message || e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedZoneId]);

  useEffect(() => {
    let id: number;
    function schedule() {
      id = window.setTimeout(async () => {
        if (!document.hidden) {
          await refreshAll().catch(() => {});
        }
        schedule();
      }, connStatus === "offline" ? 5000 : 10000);
    }
    schedule();
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connStatus, selectedZoneId]);

  useEffect(() => {
    if (!autoTraffic) {
      if (autoRef.current) window.clearInterval(autoRef.current);
      autoRef.current = null;
      return;
    }
    autoRef.current = window.setInterval(() => {
      const z = selectedZoneId;
      const from = `acct-${String.fromCharCode(65 + secureRandomInt(6))}`;
      const to = `acct-${String.fromCharCode(65 + secureRandomInt(6))}`;
      if (from === to) return;
      const amt = [30, 60, 120, 300, 600, 1200, 3600][secureRandomInt(7)];
      createTransfer(from, to, amt, z, { mode: "auto" }).catch(() => {});
    }, 1300);
    return () => { if (autoRef.current) window.clearInterval(autoRef.current); autoRef.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoTraffic, selectedZoneId]);

  async function setZoneStatus(status: "OK" | "DEGRADED" | "DOWN") {
    if (!selectedZone) return;
    if (status === "DOWN" && !window.confirm(`Mark ${selectedZone.name} DOWN? Writes there stop.`)) return;
    setBusy(true);
    try {
      await api(`/v1/zones/${selectedZone.id}/status`, { method: "POST", headers: opsHeaders(), body: { status, reason } });
      toast("Zone status updated", `${selectedZone.name} -> ${status}`);
      await refreshAll();
    } catch (e: any) {
      toast("Zone status failed", String(e?.message || e));
    } finally {
      setBusy(false);
    }
  }

  async function saveControls(next: Partial<ZoneControls>) {
    if (!selectedZone) return;
    const current = controls;
    if (!current) return;

    const payload = {
      writes_blocked: next.writes_blocked ?? current.writes_blocked,
      cross_zone_throttle: next.cross_zone_throttle ?? current.cross_zone_throttle,
      spool_enabled: next.spool_enabled ?? current.spool_enabled,
      reason,
    };

    setBusy(true);
    try {
      await api(`/v1/zones/${selectedZone.id}/controls`, { method: "POST", headers: opsHeaders(), body: payload });
      toast("Controls updated", `${selectedZone.id}`);
      await loadZoneDrilldown(selectedZone.id);
    } catch (e: any) {
      toast("Controls update failed", String(e?.message || e));
    } finally {
      setBusy(false);
    }
  }

  async function applyRecommendedControls() {
    if (!selectedZone) return;
    const rec = recommendedControlsFor(selectedZone.status);
    toast("Playbook suggestion", rec.rationale);
    await saveControls({
      writes_blocked: rec.writes_blocked,
      cross_zone_throttle: rec.cross_zone_throttle,
      spool_enabled: rec.spool_enabled,
    });
  }

  async function replaySpool() {
    if (!selectedZone) return;
    setBusy(true);
    try {
      const res = await api<any>(`/v1/zones/${selectedZone.id}/spool/replay`, {
        method: "POST",
        headers: opsHeaders(),
        body: { limit: replayLimit, reason },
      });
      toast("Spool replayed", `Applied ${res.applied}, failed ${res.failed}`);
      await loadZoneDrilldown(selectedZone.id);
      await Promise.all([loadBalances(), loadTxns()]);
    } catch (e: any) {
      toast("Replay failed", String(e?.message || e));
    } finally {
      setBusy(false);
    }
  }

  async function createTransfer(from: string, to: string, amount: number, zoneId: string, metadata?: any) {
    try {
      const res = await api<any>(`/v1/transfers`, {
        method: "POST",
        body: {
          request_id: uuidv4(),
          from_account: from,
          to_account: to,
          amount_units: amount,
          zone_id: zoneId,
          metadata: metadata || {},
        },
      });

      if (res?.status === "SPOOLED") {
        toast("Transfer spooled", `zone blocked; queued as ${res.spool_id}`);
      } else {
        toast("Transfer applied", `${fmtUnits(amount)} ${from} -> ${to}`);
      }

      await Promise.all([loadBalances(), loadTxns(), loadAllIncidents(), loadZoneDrilldown(zoneId)]);
    } catch (e: any) {
      toast("Transfer failed", String(e?.message || e));
      throw e;
    }
  }

  const viewTxn = useCallback(async (id: string) => {
    try {
      const res = await api<TxnDetail>(`/v1/transactions/${id}`);
      setModal({ title: `Transaction ${id}`, body: res });
    } catch (e: any) {
      toast("Failed to load transaction", String(e?.message || e));
    }
  }, []);

  async function tickStep(step: string, done: boolean) {
    setBusy(true);
    try {
      await api(`/v1/incidents/${selectedIncidentId}/action`, {
        method: "POST",
        headers: opsHeaders(),
        body: { action: done ? "CHECK_STEP" : "UNCHECK_STEP", step, reason },
      });
      await Promise.all([loadAllIncidents(), loadZoneDrilldown(selectedZoneId)]);
    } catch (e: any) {
      toast("Checklist update failed", String(e?.message || e));
    } finally {
      setBusy(false);
    }
  }

  async function incidentAction(action: "ACK" | "ASSIGN" | "RESOLVE", assignee: string, note: string) {
    setBusy(true);
    try {
      await api(`/v1/incidents/${selectedIncidentId}/action`, {
        method: "POST",
        headers: opsHeaders(),
        body: { action, assignee, note, reason },
      });
      toast("Incident updated", action);
      await Promise.all([loadAllIncidents(), loadZoneDrilldown(selectedZoneId)]);
      return true;
    } catch (e: any) {
      toast("Incident action failed", String(e?.message || e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function exportSnapshot() {
    if (!adminKey) {
      toast("Admin key required", "Set Admin Key to export snapshot.");
      return;
    }
    try {
      const snap = await api<any>(`/v1/sim/snapshot`, { method: "POST", headers: { "X-Admin-Key": adminKey } });
      const blob = new Blob([JSON.stringify(snap, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `tlsim-snapshot-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      toast("Snapshot exported");
    } catch (e: any) {
      toast("Snapshot export failed", String(e?.message || e));
    }
  }

  async function importSnapshot(file: File) {
    if (!adminKey) {
      toast("Admin key required", "Set Admin Key to restore snapshot.");
      return;
    }
    if (!window.confirm(`Replace all ledger data with ${file.name}?`)) return;
    try {
      const txt = await file.text();
      const snap = JSON.parse(txt);
      await api(`/v1/sim/restore`, { method: "POST", headers: { "X-Admin-Key": adminKey }, body: snap });
      toast("Snapshot restored");
      await refreshAll();
    } catch (e: any) {
      toast("Snapshot restore failed", String(e?.message || e));
    }
  }

  // Map badges and tiles count only unresolved incidents.
  const openIncidentCounts = useMemo(() => {
    const map = new Map<string, { info: number; warn: number; crit: number }>();
    for (const inc of allIncidents) {
      if (inc.status === "RESOLVED") continue;
      const c = map.get(inc.zone_id) || { info: 0, warn: 0, crit: 0 };
      if (inc.severity === "CRITICAL") c.crit += 1;
      else if (inc.severity === "WARN") c.warn += 1;
      else c.info += 1;
      map.set(inc.zone_id, c);
    }
    return map;
  }, [allIncidents]);

  const highlightIds = useMemo(() => {
    const st = selectedZone?.status || "OK";
    const c = controls;
    const isContained = c?.writes_blocked || (c?.cross_zone_throttle ?? 100) === 0;
    if (st === "DOWN" || st === "DEGRADED" || isContained) {
      return blastRadius(selectedZoneId);
    }
    return [];
  }, [selectedZoneId, selectedZone?.status, controls]);

  const queue = useMemo(() => buildQueue(allIncidents, { showResolved, keepId: selectedIncidentId }), [allIncidents, showResolved, selectedIncidentId]);
  const totals = useMemo(() => summary(allIncidents), [allIncidents]);
  const selectedIncident = allIncidents.find(x => x.id === selectedIncidentId) || null;
  function selectIncident(incident: Incident) {
    setSelectedIncidentId(incident.id === selectedIncidentId ? "" : incident.id);
    setSelectedZoneId(incident.zone_id);
  }

  // Picking a zone shows its most urgent incident, so the panel never describes another zone.
  function selectZone(zoneId: string) {
    setSelectedZoneId(zoneId);
    setSelectedIncidentId(queue.find(g => g.zoneId === zoneId)?.items[0]?.id ?? "");
  }

  // Open on the most urgent incident, once. Later refreshes never move the selection.
  useEffect(() => {
    if (autoSelected.current || !queue.length) return;
    autoSelected.current = true;
    selectIncident(queue[0].items[0]);
  }, [queue]);

  return (
    <div>
      <header className="header">
        <div className="container bar">
          <h1>TIME LEDGER <span>OPS</span></h1>
          <nav className="segmented" aria-label="Views">
            {(["zones", "incidents", "ledger"] as const).map(v => (
              <button key={v} type="button" aria-pressed={view === v} onClick={() => setView(v)}>
                {v[0].toUpperCase() + v.slice(1)}{v === "incidents" && totals.open ? ` (${totals.open})` : ""}
              </button>
            ))}
          </nav>
          <p className="overview" role="status">
            {connStatus !== "connected" ? "Status unknown" : totals.open ? (
              <>
                <b className={totals.critical ? "down" : ""}>{totals.critical} CRIT</b> <b className={totals.warn ? "degraded" : ""}>{totals.warn} WARN</b> <b>{totals.info} INFO</b>
              </>
            ) : <b>NOTHING NEEDS ACTION</b>}
          </p>
          <div className="toolbar">
            <Clock />
            <span className="small mono" title="Backend build info">{apiVersion ? `${apiVersion.language}@${apiVersion.version}${apiVersion.revision ? " (" + apiVersion.revision + ")" : ""}` : "backend unknown"}</span>
            <label className="row small">
              <input type="checkbox" checked={autoTraffic} onChange={(e) => setAutoTraffic(e.target.checked)} /> Auto traffic
            </label>
            <button className="btn" disabled={busy} onClick={() => refreshAll().catch(() => {})}>Refresh</button>
            <button className="btn" onClick={() => setSettingsOpen(true)}>Settings</button>
          </div>
        </div>
      </header>

      <ConnBanner connStatus={connStatus} lastUpdated={lastUpdated} />

      <main className="container">
        <Annunciator zones={zones} open={openIncidentCounts} selectedId={selectedZoneId} radius={highlightIds} onSelect={selectZone} />

        {view === "incidents" ? (
          <TriageQueue
            groups={queue}
            zones={zones}
            selectedId={selectedIncidentId}
            showResolved={showResolved}
            onShowResolved={setShowResolved}
            onSelect={selectIncident}
            detail={selectedIncident ? (
              <IncidentDetail
                key={selectedIncident.id}
                incident={selectedIncident}
                zones={zones}
                controls={controls}
                spool={spool}
                audit={audit}
                balances={balances}
                txns={txns}
                busy={busy}
                onAction={incidentAction}
                onStep={tickStep}
                onPlaybook={applyRecommendedControls}
              />
            ) : null}
          />
        ) : null}

        {view === "zones" ? (
          <>
            <ZoneBoard
              map={<ZoneMap zones={zones} selectedId={selectedZoneId} highlightIds={highlightIds} incidentCounts={openIncidentCounts} onSelect={selectZone} />}
              zone={selectedZone}
              controls={controls}
              spool={spool}
              audit={audit}
              incidents={allIncidents}
              reconciliation={reconciliation}
              busy={busy}
              reason={reason}
              replayLimit={replayLimit}
              onReason={setReason}
              onReplayLimit={setReplayLimit}
              onStatus={setZoneStatus}
              onControls={saveControls}
              onPlaybook={applyRecommendedControls}
              onReplay={replaySpool}
              onIncident={(i) => { setSelectedIncidentId(i.id); setView("incidents"); }}
            />
          </>
        ) : null}

        {view === "ledger" ? (
          <div className="stack">
            <p className="small">New transfers go to {zoneLabel(selectedZoneId)}. Pick another zone in the strip above.</p>
              <TransferForm
                from={transferFrom}
                to={transferTo}
                amount={transferAmount}
                busy={busy || sending}
                onFromChange={setTransferFrom}
                onToChange={setTransferTo}
                onAmountChange={setTransferAmount}
                onSend={() => {
                  // A second click while this one is out would move the time twice.
                  setSending(true);
                  createTransfer(transferFrom, transferTo, transferAmount, selectedZoneId, { mode: "manual" })
                    .catch(() => {})
                    .finally(() => setSending(false));
                }}
              />
            <TransactionsTable txns={txns} onView={viewTxn} />
            <BalancesTable balances={balances} />
            <AuditTable audit={audit} />
          </div>
        ) : null}
      </main>

      {modal ? (
        <Modal title={modal.title} onClose={() => setModal(null)}>
          <pre className="mono" style={{ whiteSpace: "pre-wrap", margin: 0 }}>{JSON.stringify(modal.body, null, 2)}</pre>
        </Modal>
      ) : null}

      {settingsOpen ? (
        <Modal title="Settings" onClose={() => setSettingsOpen(false)}>
          <label className="field">
            <span>API address (empty uses this site)</span>
            <input className="input" type="url" value={apiBase} onChange={(e) => setApiBaseState(e.target.value)} />
          </label>
          {/* Reload so data from two backends never mixes on screen. */}
          <button className="btn" onClick={() => { setApiBase(apiBase.trim()); sessionStorage.setItem("tlsim:handover", JSON.stringify({ actor, adminKey })); window.location.reload(); }}>Connect</button>
          <label className="field">
            <span>Your name in the audit trail</span>
            <input className="input" value={actor} onChange={(e) => setActor(e.target.value)} />
          </label>
          <label className="field">
            <span>Admin key</span>
            <input className="input" type="password" value={adminKey} onChange={(e) => setAdminKey(e.target.value)} />
          </label>
          <div className="formRow">
            <button className="btn" onClick={() => exportSnapshot()}>Export snapshot</button>
            <label className="btn">
              Import snapshot
              <input
                type="file"
                accept="application/json"
                style={{ display: "none" }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) importSnapshot(f);
                  e.currentTarget.value = "";
                }}
              />
            </label>
          </div>
        </Modal>
      ) : null}

      <ToastHost items={toasts} onRemove={(id) => setToasts(t => t.filter(x => x.id !== id))} />
    </div>
  );
}
