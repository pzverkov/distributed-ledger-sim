export const SEVERITY_CLASS: Record<string, string> = { CRITICAL: "down", WARN: "degraded", INFO: "unknown" };

/** Shape plus word, so severity never rests on colour alone. */
export function Severity({ level }: { level: string }) {
  return (
    <span className={`sev ${SEVERITY_CLASS[level] ?? "unknown"}`}>
      <i aria-hidden="true" />{level}
    </span>
  );
}
