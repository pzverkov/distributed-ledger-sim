import { isDemo } from "../lib/api";

const QUICKSTART = "https://github.com/pzverkov/distributed-ledger-sim#quickstart";

export function ConnBanner({ connStatus, lastUpdated }: { connStatus: string; lastUpdated: Date | null }) {
  if (isDemo()) {
    return (
      <div className="conn-banner demo">
        Demo: simulated in your browser, reload to reset. <a href={QUICKSTART}>Run the real backends</a>
      </div>
    );
  }
  if (connStatus === "offline" && !lastUpdated) {
    return (
      <div className="conn-banner offline">
        No backend connected, so zone status is unknown. <a href={QUICKSTART}>Run one locally</a> or set the API address above.
      </div>
    );
  }
  if (connStatus === "offline") {
    return (
      <div className="conn-banner offline">
        Backend unreachable. Last data: {lastUpdated!.toISOString().slice(11, 19)} UTC. Retrying automatically...
      </div>
    );
  }
  if (connStatus === "loading") {
    return <div className="conn-banner loading">Connecting to backend...</div>;
  }
  return null;
}
