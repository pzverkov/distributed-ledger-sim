export function fmtRfc3339(ts?: string): string {
  if (!ts) return "";
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? ts : d.toISOString().replace("T", " ").slice(0, 19) + "Z";
}

export function fmtUnits(units: number): string {
  if (units < 0) return `-${fmtUnits(-units)}`; // accounts can be in debit
  const s = Math.floor(units);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}h ${m}m ${r}s`;
  if (m > 0) return `${m}m ${r}s`;
  return `${r}s`;
}

/** The amounts the API takes: whole seconds, up to its maximum. */
export const sendableAmount = (n: number) => Number.isInteger(n) && n > 0 && n <= 1e12;
