import { useState } from "react";

/** An identifier in full, one click to copy. Operators paste these into logs and tickets. */
export function CopyId({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="copyId">
      <code className="mono">{value}</code>
      <button
        type="button"
        className="copy"
        aria-label={`Copy ${value}`}
        onClick={e => {
          e.stopPropagation();
          navigator.clipboard.writeText(value).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }, () => {});
        }}
      >
        {copied ? "copied" : "copy"}
      </button>
    </span>
  );
}
