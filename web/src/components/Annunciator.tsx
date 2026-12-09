import type { Zone } from "../types";
import { ZONES } from "../zones";

type Props = {
  zones: Zone[];
  open: Map<string, { info: number; warn: number; crit: number }>;
  selectedId: string;
  radius: string[];
  onSelect: (zoneId: string) => void;
};

/** Caution-and-warning strip: all ten zones on every view. A cell lights only for trouble. */
export function Annunciator({ zones, open, selectedId, radius, onSelect }: Props) {
  return (
    <div className="annunciator" role="group" aria-label="Zone status">
      {ZONES.map(meta => {
        const status = zones.find(z => z.id === meta.id)?.status ?? "UNKNOWN";
        const c = open.get(meta.id);
        const lamp = status === "DOWN" || c?.crit ? "down" : status === "DEGRADED" || c?.warn ? "degraded" : status === "OK" ? "ok" : "unknown";
        const count = c ? c.crit + c.warn + c.info : 0;
        return (
          <button
            key={meta.id}
            type="button"
            className={`cell ${lamp} ${radius.includes(meta.id) ? "radius" : ""}`}
            aria-pressed={meta.id === selectedId}
            aria-label={`${meta.label}: ${status}, ${count} open incidents`}
            title={meta.label}
            onClick={() => onSelect(meta.id)}
          >
            <span className="code">{meta.id.slice(5).toUpperCase()}</span>
            <span className="state">{status}</span>
            <span className={count ? "count" : "count none"}>{count ? `${count} open` : "-"}</span>
          </button>
        );
      })}
    </div>
  );
}
