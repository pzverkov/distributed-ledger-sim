import { useEffect, useState } from "react";
import type { AuditEntry, Balance, Incident, SpoolStats, Txn, TxnDetail, Zone, ZoneControls } from "../types";
import { api } from "../lib/api";
import { accountHistory, age, openSteps } from "../lib/triage";
import { blastRadius, recommendedControlsFor } from "../lib/risk";
import { fmtRfc3339, fmtUnits } from "../lib/time";
import { zoneLabel } from "../zones";
import { CopyId } from "./CopyId";

type Props = {
  incident: Incident;
  zones: Zone[];
  controls: ZoneControls | null;
  spool: SpoolStats | null;
  audit: AuditEntry[];
  balances: Balance[];
  txns: Txn[];
  busy: boolean;
  onAction: (action: "ACK" | "ASSIGN" | "RESOLVE", assignee: string, note: string) => Promise<boolean>;
  onStep: (step: string, done: boolean) => void;
  onPlaybook: () => void;
};

type Step = { id: string; label: string; done: boolean; by?: string };

/** Everything needed to decide on one incident. Mount with key={incident.id} so no state carries over. */
export function IncidentDetail({ incident, zones, controls, spool, audit, balances, txns, busy, onAction, onStep, onPlaybook }: Props) {
  const [txn, setTxn] = useState<TxnDetail | "loading" | "failed" | null>(incident.related_txn_id ? "loading" : null);
  const [assignee, setAssignee] = useState(String(incident.details?.assignee || ""));
  const [note, setNote] = useState("");

  useEffect(() => {
    if (!incident.related_txn_id) return;
    let current = true; // a slow answer for a previous selection is dropped
    api<TxnDetail>(`/v1/transactions/${incident.related_txn_id}`)
      .then(t => current && setTxn(t))
      .catch(() => current && setTxn("failed"));
    return () => { current = false; };
  }, [incident.related_txn_id]);

  const zone = zones.find(z => z.id === incident.zone_id);
  const mine = controls?.zone_id === incident.zone_id ? controls : null;
  const queued = spool?.zone_id === incident.zone_id ? spool : null;
  const dependants = blastRadius(incident.zone_id).filter(id => id !== incident.zone_id);
  const playbook = zone && zone.status !== "OK" ? recommendedControlsFor(zone.status) : null;
  const offPlaybook = !!(playbook && mine && (mine.writes_blocked !== playbook.writes_blocked || mine.cross_zone_throttle !== playbook.cross_zone_throttle || mine.spool_enabled !== playbook.spool_enabled));
  const history = audit.filter(a => a.target_id === incident.id || a.target_id === incident.zone_id).slice(0, 12);
  const steps: Step[] = Array.isArray(incident.details?.checklist) ? incident.details.checklist : [];
  const resolved = incident.status === "RESOLVED";

  async function act(action: "ACK" | "ASSIGN" | "RESOLVE") {
    const left = openSteps(incident);
    if (action === "RESOLVE" && left > 0 && !window.confirm(`Runbook steps still unchecked: ${left}. Resolve anyway?`)) return;
    if (await onAction(action, assignee, note)) setNote("");
  }

  return (
    <div className="detail">
        <p className="small">
          {zoneLabel(incident.zone_id)} | detected {fmtRfc3339(incident.detected_at)} ({age(incident.detected_at)} ago)
        </p>
        {resolved ? <p className="small">Resolved. No further action.</p> : (
          <div className="actions">
            <input className="input" value={assignee} onChange={e => setAssignee(e.target.value)} placeholder="Assignee" aria-label="Assignee" />
            <input className="input" value={note} onChange={e => setNote(e.target.value)} placeholder="Note for the record" aria-label="Note" />
            <button className="btn" disabled={busy || incident.status === "ACK"} onClick={() => act("ACK")}>Acknowledge</button>
            <button className="btn" disabled={busy || !assignee} onClick={() => act("ASSIGN")}>Assign</button>
            <button className="btn primary" disabled={busy} onClick={() => act("RESOLVE")}>Resolve</button>
          </div>
        )}

        <div className="board">
        <section className="tile">
        <h3>Identifiers</h3>
        <dl className="ids">
          <dt>Incident</dt><dd><CopyId value={incident.id} /></dd>
          {incident.related_txn_id ? <><dt>Transaction</dt><dd><CopyId value={incident.related_txn_id} /></dd></> : null}
          {typeof txn === "object" && txn ? <><dt>Request</dt><dd><CopyId value={txn.request_id} /></dd></> : null}
          <dt>Zone</dt><dd><CopyId value={incident.zone_id} /></dd>
          {incident.details?.reason ? <><dt>Reason</dt><dd>{incident.details.reason}</dd></> : null}
          {incident.details?.actor ? <><dt>Raised by</dt><dd>{incident.details.actor}</dd></> : null}
          {incident.details?.assignee ? <><dt>Assigned to</dt><dd>{incident.details.assignee}</dd></> : null}
        </dl>
        </section>

        {steps.length ? (
          <fieldset className="tile runbook">
            <legend>Runbook</legend>
            {steps.map(s => (
              <label key={s.id}>
                <input type="checkbox" checked={s.done} disabled={busy || resolved} onChange={e => onStep(s.id, e.target.checked)} />
                <span>{s.label}{s.done && s.by ? <span className="small"> ({s.by})</span> : null}</span>
              </label>
            ))}
          </fieldset>
        ) : null}

        <section className="tile">
        <h3>Money involved</h3>
        {txn === null ? <p className="small">No transaction is linked to this incident.</p>
          : txn === "loading" ? <p className="small">Loading the transaction...</p>
          : txn === "failed" ? <p className="small">The linked transaction could not be loaded.</p>
          : (
            <>
              <p><strong>{fmtUnits(txn.amount_units)}</strong> ({txn.amount_units.toLocaleString()} units) from <code className="mono">{txn.from_account}</code> to <code className="mono">{txn.to_account}</code></p>
              <div className="accounts">
                {[txn.from_account, txn.to_account].map(account => {
                  const past = accountHistory(txns, account, txn.id);
                  const balance = balances.find(b => b.account_id === account);
                  return (
                    <div key={account}>
                      <div><code className="mono">{account}</code> | balance now <strong>{balance ? balance.balance_units.toLocaleString() : "unknown"}</strong></div>
                      {past.length === 0 ? <div className="small">No other transfers found.</div> : (
                        <ul className="plain">
                          {past.map(t => (
                            <li key={t.id}>
                              <span className="small">{age(t.created_at)} ago</span> {t.from_account === account ? "sent" : "received"} {t.amount_units.toLocaleString()} {t.from_account === account ? "to" : "from"} <code className="mono">{t.from_account === account ? t.to_account : t.from_account}</code>
                              <div><CopyId value={t.id} /></div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  );
                })}
              </div>
              <div className="small">History covers the latest transactions only ({txns.length} loaded).</div>
            </>
          )}

        </section>

        <section className="tile">
        <h3>Zone</h3>
        <p>
          <span className={`badge ${(zone?.status ?? "unknown").toLowerCase()}`}>{zone?.status ?? "UNKNOWN"}</span>{" "}
          {mine ? `writes ${mine.writes_blocked ? "blocked" : "open"} | throttle ${mine.cross_zone_throttle}% | spool ${mine.spool_enabled ? "on" : "off"}` : "controls loading..."}
          {queued ? ` | ${queued.pending} queued` : ""}
        </p>
        <p className="small">{dependants.length ? `Depends on this zone: ${dependants.map(zoneLabel).join(", ")}.` : "No other zone depends on this one."}</p>
        {offPlaybook ? (
          <p>
            {playbook!.rationale} <button className="btn tonal" disabled={busy} onClick={onPlaybook}>Apply playbook</button>
          </p>
        ) : null}

        </section>

        <section className="tile">
        <h3>History</h3>
        {history.length === 0 ? <p className="small">No operator actions yet.</p> : (
          <ul className="plain scroll">
            {history.map(a => (
              <li key={a.id}>
                <span className="small">{fmtRfc3339(a.created_at)}</span> <strong>{a.actor}</strong> {a.action.replaceAll("_", " ").toLowerCase()}
                {a.reason ? ` | ${a.reason}` : ""}{a.details?.note ? ` | "${a.details.note}"` : ""}
              </li>
            ))}
          </ul>
        )}

        </section>
        </div>

        <details>
          <summary className="small">Raw record</summary>
          <pre className="mono">{JSON.stringify(incident, null, 2)}</pre>
        </details>
    </div>
  );
}
