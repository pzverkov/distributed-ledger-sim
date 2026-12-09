import type { Incident, Zone } from "../types";
import { age, type QueueGroup } from "../lib/triage";
import { zoneLabel } from "../zones";
import { fmtRfc3339 } from "../lib/time";
import { Severity } from "./Severity";

type Props = {
  groups: QueueGroup[];
  zones: Zone[];
  selectedId: string;
  showResolved: boolean;
  onShowResolved: (v: boolean) => void;
  onSelect: (incident: Incident) => void;
  detail: React.ReactNode; // shown in place, under the selected row
};

export function TriageQueue({ groups, zones, selectedId, showResolved, onShowResolved, onSelect, detail }: Props) {
  // Arrow keys walk the whole queue across zone groups.
  function walk(e: React.KeyboardEvent<HTMLDivElement>) {
    // Only from a row: arrows inside the open detail belong to its inputs.
    if ((e.key !== "ArrowDown" && e.key !== "ArrowUp") || !(e.target as HTMLElement).classList.contains("qrow")) return;
    e.preventDefault();
    const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button.qrow")];
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    const next = rows[Math.min(rows.length - 1, Math.max(0, at + (e.key === "ArrowDown" ? 1 : -1)))];
    if (!next || next === document.activeElement) return; // a second click would close it
    next.focus();
    next.click();
  }
  return (
    <div className="card queue-card">
      <div className="card-h">
        <h2>Queue</h2>
        <label className="kv">
          <input type="checkbox" checked={showResolved} onChange={e => onShowResolved(e.target.checked)} /> show resolved
        </label>
      </div>
      <div className="card-b queue" onKeyDown={walk}>
        {groups.length === 0 ? <div className="small">Nothing needs action.</div> : null}
        {groups.map(g => {
          const status = zones.find(z => z.id === g.zoneId)?.status ?? "UNKNOWN";
          return (
            <section key={g.zoneId}>
              <h3>
                {zoneLabel(g.zoneId)} <span className={`badge ${status.toLowerCase()}`}>{status}</span>
              </h3>
              {g.items.map(i => (
                <div key={i.id} className={i.id === selectedId ? "qitem open" : "qitem"}>
                  <button type="button" className="qrow" aria-expanded={i.id === selectedId} onClick={() => onSelect(i)}>
                    <Severity level={i.severity} />
                    <span className="qtitle">{i.title}</span>
                    <code className="mono small qid">{i.id}</code>
                    <span className="small qstate">{i.status.toLowerCase()}{i.details?.assignee ? ` | ${i.details.assignee}` : ""}</span>
                    <span className="small" title={fmtRfc3339(i.detected_at)}>{age(i.detected_at)}</span>
                  </button>
                  {i.id === selectedId ? detail : null}
                </div>
              ))}
            </section>
          );
        })}
      </div>
    </div>
  );
}
