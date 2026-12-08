// What needs an operator, in what order, plus the context around one incident.
import type { Incident, Txn } from "../types";

const RANK: Record<string, number> = { CRITICAL: 0, WARN: 1, INFO: 2 };

// Severity, then longest waiting, then id: a refresh never shuffles rows under the cursor.
function urgency(a: Incident, b: Incident): number {
  return (RANK[a.severity] ?? 3) - (RANK[b.severity] ?? 3) || a.detected_at.localeCompare(b.detected_at) || a.id.localeCompare(b.id);
}

export type QueueGroup = { zoneId: string; items: Incident[] };

export function buildQueue(incidents: Incident[], { showResolved = false, keepId = "" } = {}): QueueGroup[] {
  const groups = new Map<string, Incident[]>();
  for (const i of [...incidents].sort(urgency)) {
    if (i.status === "RESOLVED" && !showResolved && i.id !== keepId) continue;
    groups.set(i.zone_id, [...(groups.get(i.zone_id) ?? []), i]);
  }
  return [...groups].map(([zoneId, items]) => ({ zoneId, items }));
}

export function summary(incidents: Incident[]) {
  const open = incidents.filter(i => i.status !== "RESOLVED");
  const count = (severity: string) => open.filter(i => i.severity === severity).length;
  return { open: open.length, critical: count("CRITICAL"), warn: count("WARN"), info: count("INFO") };
}

export function accountHistory(txns: Txn[], account: string, exceptId: string): Txn[] {
  return txns
    .filter(t => t.id !== exceptId && (t.from_account === account || t.to_account === account))
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 5);
}

export function openSteps(incident: Incident): number {
  const list = incident.details?.checklist;
  return Array.isArray(list) ? list.filter((s: { done: boolean }) => !s.done).length : 0;
}

export function age(since: string, now = Date.now()): string {
  const s = Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
