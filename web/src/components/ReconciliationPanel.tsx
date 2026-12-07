import { Reconciliation } from "../types";
import { fmtRfc3339 } from "../lib/time";

/** `report` is null while loading, "unavailable" when the backend has no reconciliation job. */
export function ReconciliationPanel({ report }: { report: Reconciliation | "unavailable" | null }) {
  const checked = report && report !== "unavailable" ? report.checked_at : null;
  const drifting = report && report !== "unavailable"
    ? report.zones.filter(z => z.drift_accounts > 0 || z.unbalanced_transactions > 0)
    : [];
  return (
    <div className="card inner" style={{ marginTop: 12 }}>
      <div className="card-h">
        <h2>Reconciliation</h2>
        <div className="kv">{checked ? <span className="small">Checked {fmtRfc3339(checked)}</span> : null}</div>
      </div>
      <div className="card-b" role="status">
        {report === "unavailable" ? (
          <div className="small">Not available on this backend.</div>
        ) : !checked ? (
          <div className="small">Waiting for the first check.</div>
        ) : drifting.length === 0 ? (
          <div className="small">Balances match postings in every zone.</div>
        ) : (
          <table className="table">
            <thead><tr><th>Zone</th><th>Drifting accounts</th><th>Unbalanced transactions</th></tr></thead>
            <tbody>
              {drifting.map(z => (
                <tr key={z.zone_id}>
                  <td className="mono">(!) {z.zone_id}</td>
                  <td>{z.drift_accounts}</td>
                  <td>{z.unbalanced_transactions}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
