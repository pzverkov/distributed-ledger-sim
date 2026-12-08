import { createColumnHelper } from "@tanstack/react-table";
import type { AuditEntry } from "../types";
import { fmtRfc3339 } from "../lib/time";
import { CopyId } from "./CopyId";
import { DataTable, features } from "./DataTable";

const col = createColumnHelper<typeof features, AuditEntry>();

const columns = col.columns([
  col.accessor("created_at", { header: "Time", cell: c => <span className="small">{fmtRfc3339(c.getValue())}</span> }),
  col.accessor("actor", { header: "Actor", cell: c => <span className="mono">{c.getValue()}</span> }),
  col.accessor("action", { header: "Action" }),
  col.accessor("target_id", { header: "Target", cell: c => <CopyId value={c.getValue()} /> }),
  col.accessor(a => a.reason ?? "", { id: "reason", header: "Reason" }),
]);

export function AuditTable({ audit }: { audit: AuditEntry[] }) {
  return <DataTable title="Audit trail (zone)" data={audit} columns={columns} getRowId={a => a.id} empty="No audit entries yet." filterHint="Filter by actor, action or id" />;
}
