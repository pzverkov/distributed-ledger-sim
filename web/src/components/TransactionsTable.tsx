import { useMemo } from "react";
import { createColumnHelper } from "@tanstack/react-table";
import type { Txn } from "../types";
import { fmtRfc3339, fmtUnits } from "../lib/time";
import { CopyId } from "./CopyId";
import { DataTable, features } from "./DataTable";

const col = createColumnHelper<typeof features, Txn>();

const columns = (onView: (id: string) => void) => col.columns([
  col.accessor("created_at", { header: "Time", cell: c => <span className="small">{fmtRfc3339(c.getValue())}</span> }),
  col.accessor("id", { header: "Transaction", cell: c => <CopyId value={c.getValue()} /> }),
  col.accessor("from_account", { header: "From", cell: c => <span className="mono">{c.getValue()}</span> }),
  col.accessor("to_account", { header: "To", cell: c => <span className="mono">{c.getValue()}</span> }),
  col.accessor("amount_units", { header: "Amount", cell: c => fmtUnits(c.getValue()) }),
  col.accessor("zone_id", { header: "Zone", cell: c => <span className="small mono">{c.getValue()}</span> }),
  col.display({ id: "view", header: "", cell: c => <button className="btn" onClick={() => onView(c.row.original.id)}>View</button> }),
]);

export function TransactionsTable({ txns, onView }: { txns: Txn[]; onView: (id: string) => void }) {
  const cols = useMemo(() => columns(onView), [onView]);
  return <DataTable title="Recent transactions" data={txns} columns={cols} getRowId={t => t.id} empty="No transactions yet." filterHint="Filter by id, account or zone" />;
}
