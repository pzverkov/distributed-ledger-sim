import {
  columnFilteringFeature, createFilteredRowModel, createSortedRowModel, filterFn_includesString, globalFilteringFeature,
  rowSortingFeature, sortFn_alphanumeric, tableFeatures, useTable, type ColumnDef,
} from "@tanstack/react-table";

export const features = tableFeatures({
  columnFilteringFeature,
  globalFilteringFeature,
  rowSortingFeature,
  filteredRowModel: createFilteredRowModel(),
  sortedRowModel: createSortedRowModel(),
  filterFns: { includesString: filterFn_includesString },
  sortFns: { alphanumeric: sortFn_alphanumeric },
});

type Props<T extends object> = { title: string; data: T[]; columns: ColumnDef<typeof features, T, any>[]; empty: string; getRowId: (row: T) => string; filterHint: string };

/** Sortable, filterable table. Headless TanStack underneath, our markup and styles on top. */
export function DataTable<T extends object>({ title, data, columns, empty, getRowId, filterHint }: Props<T>) {
  const table = useTable({ features, columns, data, getRowId, globalFilterFn: "includesString" });
  const rows = table.getRowModel().rows;
  const filter = String(table.state.globalFilter ?? "");
  return (
    <div className="card">
      <div className="card-h">
        <h2>{title}</h2>
        <div className="kv">
          <input className="input" type="search" value={filter} onChange={e => table.setGlobalFilter(e.target.value)} placeholder={filterHint} aria-label={`Filter ${title}`} />
          <span className="small">{rows.length === data.length ? `${data.length} rows` : `${rows.length} of ${data.length}`}</span>
        </div>
      </div>
      <div className="card-b scroll">
        <table className="table">
          <thead>
            {table.getHeaderGroups().map(group => (
              <tr key={group.id}>
                {group.headers.map(header => {
                  const sorted = header.column.getIsSorted();
                  return (
                    <th key={header.id} aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined}>
                      {header.column.getCanSort() ? (
                        <button type="button" className="sort" onClick={header.column.getToggleSortingHandler()}>
                          <table.FlexRender header={header} />{sorted === "asc" ? " ^" : sorted === "desc" ? " v" : ""}
                        </button>
                      ) : <table.FlexRender header={header} />}
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>
          <tbody>
            {rows.map(row => (
              <tr key={row.id}>
                {row.getAllCells().map(cell => <td key={cell.id}><table.FlexRender cell={cell} /></td>)}
              </tr>
            ))}
            {rows.length === 0 ? <tr><td colSpan={columns.length} className="small">{data.length ? "Nothing matches the filter." : empty}</td></tr> : null}
          </tbody>
        </table>
      </div>
    </div>
  );
}
