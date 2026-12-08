export function ConnBanner({ connStatus, lastUpdated }: { connStatus: string; lastUpdated: Date | null }) {
  if (connStatus === "offline" && !lastUpdated) {
    return (
      <div className="conn-banner offline">
        No backend connected, so zone status is unknown. <a href="https://github.com/pzverkov/distributed-ledger-sim#quickstart">Run one locally</a> or set the API address above.
      </div>
    );
  }
  if (connStatus === "offline") {
    return (
      <div className="conn-banner offline">
        Backend unreachable. Last data: {lastUpdated!.toLocaleTimeString()}. Retrying automatically...
      </div>
    );
  }
  if (connStatus === "loading") {
    return <div className="conn-banner loading">Connecting to backend...</div>;
  }
  return null;
}
