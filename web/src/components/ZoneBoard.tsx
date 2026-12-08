import type { AuditEntry, Incident, Reconciliation, SpoolStats, Zone, ZoneControls } from "../types";
import { recommendedControlsFor } from "../lib/risk";
import { age, buildQueue } from "../lib/triage";
import { zoneNumber } from "../zones";
import { ReconciliationPanel } from "./ReconciliationPanel";
import { Severity } from "./Severity";

type Props = {
  zone: Zone | null;
  controls: ZoneControls | null;
  spool: SpoolStats | null;
  audit: AuditEntry[];
  incidents: Incident[];
  reconciliation: Reconciliation | "unavailable" | null;
  busy: boolean;
  reason: string;
  replayLimit: number;
  onReason: (v: string) => void;
  onReplayLimit: (v: number) => void;
  onStatus: (s: "OK" | "DEGRADED" | "DOWN") => void;
  onControls: (next: Partial<ZoneControls>) => void;
  onPlaybook: () => void;
  onReplay: () => void;
  onIncident: (incident: Incident) => void;
  map: React.ReactNode;
};

/** The selected zone: incidents and log flank the map, command and checks sit below. */
export function ZoneBoard(p: Props) {
  const { zone, controls: c } = p;
  const spool = p.spool?.zone_id === zone?.id ? p.spool : null; // never another zone's queue
  if (!zone) return <p className="small">No zone data.</p>;
  const mine = c?.zone_id === zone.id ? c : null;
  const playbook = recommendedControlsFor(zone.status);
  const off = !!mine && (mine.writes_blocked !== playbook.writes_blocked || mine.cross_zone_throttle !== playbook.cross_zone_throttle || mine.spool_enabled !== playbook.spool_enabled);
  const open = buildQueue(p.incidents.filter(i => i.zone_id === zone.id))[0]?.items ?? [];
  const contained = zone.status === "DOWN" || !!mine?.writes_blocked || mine?.cross_zone_throttle === 0;

  return (
    <>
      <div className="console">
        <section className="tile">
          <h2>Open incidents ({open.length})</h2>
          <div className="scroll">
            {open.length === 0 ? <p className="small">None in this zone.</p> : open.map(i => (
              <button key={i.id} type="button" className="line" onClick={() => p.onIncident(i)}>
                <Severity level={i.severity} />
                <span>{i.title}</span>
                <span className="small">{age(i.detected_at)}</span>
                <code className="mono small">{i.id}</code>
              </button>
            ))}
          </div>
        </section>
        <div className="mapwrap">{p.map}</div>
        <section className="tile">
          <h2>Event log</h2>
          <ol className="log scroll">
            {p.audit.length === 0 ? <li className="small">No actions yet.</li> : p.audit.slice(0, 30).map(a => (
              <li key={a.id}>
                <span className="mono small">{new Date(a.created_at).toISOString().slice(11, 19)}</span> <b>{a.actor}</b> {a.action.replaceAll("_", " ").toLowerCase()}
                {a.reason ? <span className="small"> | {a.reason}</span> : null}
              </li>
            ))}
          </ol>
        </section>
      </div>

      <div className="board">
      <section className="tile">
        <h2>{zone.name} #{zoneNumber(zone.id)} command</h2>
        <div className="segmented" role="group" aria-label="Set zone status">
          {(["OK", "DEGRADED", "DOWN"] as const).map(s => (
            <button key={s} type="button" disabled={p.busy} aria-pressed={zone.status === s} onClick={() => p.onStatus(s)}>{s}</button>
          ))}
        </div>
        <input className="input" value={p.reason} onChange={e => p.onReason(e.target.value)} placeholder="Reason for the audit trail" aria-label="Reason" />
        <label className="row"><input type="checkbox" checked={!!mine?.writes_blocked} disabled={!mine} onChange={e => p.onControls({ writes_blocked: e.target.checked })} /> Writes blocked</label>
        <label className="row"><input type="checkbox" checked={!!mine?.spool_enabled} disabled={!mine} onChange={e => p.onControls({ spool_enabled: e.target.checked })} /> Spool enabled</label>
        <label className="row">
          Throttle
          <input type="range" min={0} max={100} value={mine?.cross_zone_throttle ?? 100} disabled={!mine} onChange={e => p.onControls({ cross_zone_throttle: Number(e.target.value) })} />
          <span className="mono">{mine?.cross_zone_throttle ?? 100}%</span>
        </label>
        {off ? (
          <>
            <p className="small">Playbook for {zone.status}: writes {playbook.writes_blocked ? "blocked" : "open"}, throttle {playbook.cross_zone_throttle}%, spool {playbook.spool_enabled ? "on" : "off"}.</p>
            <button className="btn tonal" disabled={p.busy} onClick={p.onPlaybook}>Apply playbook</button>
          </>
        ) : <p className="small">Controls match the playbook.</p>}
      </section>

      <section className="tile">
        <h2>Spool</h2>
        <div className="readouts">
          <span><b>{spool?.pending ?? "-"}</b> queued</span>
          <span><b>{spool?.applied ?? "-"}</b> applied</span>
          <span><b>{spool?.failed ?? "-"}</b> failed</span>
        </div>
        <div className="row">
          <input className="input narrow" type="number" min={1} max={500} value={p.replayLimit} onChange={e => p.onReplayLimit(Number(e.target.value))} aria-label="Replay limit" />
          <button className="btn" disabled={p.busy || !spool || spool.pending <= 0 || contained} onClick={p.onReplay}>Replay</button>
        </div>
        {contained && spool && spool.pending > 0 ? <p className="small">Replay waits until the zone is OK and unblocked.</p> : null}
      </section>

      <section className="tile">
        <ReconciliationPanel report={p.reconciliation} />
      </section>

      </div>
    </>
  );
}
