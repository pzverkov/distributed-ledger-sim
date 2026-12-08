import { getLS, setLS } from "./storage";

export const LS_API_BASE = "tlsim:apiBase";
const DEFAULT = import.meta.env.VITE_API_BASE || ""; // empty => same-origin (dev proxy)

export function getApiBase(): string {
  return getLS(LS_API_BASE, DEFAULT);
}

export function setApiBase(v: string) {
  setLS(LS_API_BASE, v);
}

type ReqInit = {
  method?: string;
  body?: any;
  headers?: Record<string, string>;
};

/** The public Pages build runs against an in-browser stand-in until an API address is set. */
export function isDemo(): boolean {
  return import.meta.env.VITE_DEMO === "1" && !getApiBase();
}

let demo: Promise<(method: string, path: string, body?: any, headers?: Record<string, string>) => any> | undefined;

export async function api<T = any>(path: string, init?: ReqInit): Promise<T> {
  if (import.meta.env.VITE_DEMO === "1" && isDemo()) {
    demo ??= import("../demo").then(m => m.createDemo({ seed: true }));
    return (await demo)(init?.method || "GET", path, init?.body, init?.headers) as T;
  }
  const base = getApiBase();
  const url = (base ? base.replace(/\/$/, "") : "") + path;

  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(init?.headers || {}),
  };

  const res = await fetch(url, {
    method: init?.method || "GET",
    headers,
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
  });

  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }

  if (!res.ok) {
    const msg =
      (json && (json.error || json.message)) ? (json.error || json.message) :
      (typeof json?.raw === "string" && !json.raw.startsWith("<") ? json.raw : "") || // a proxy or static host answers in HTML
      `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return json as T;
}
