import { useEffect, useState } from "react";

/** Mission clock: one time zone for ten zones. */
export function Clock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);
  return <time className="clock mono" dateTime={now.toISOString()}>{now.toISOString().slice(11, 19)} UTC</time>;
}
