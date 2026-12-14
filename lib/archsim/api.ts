"use client";
/** Thin client for the session REST API (lib/server/api.ts). */
import type { SessionMeta, SessionPatch } from "./protocol";
import { backendMode, localApi } from "./local";

async function call<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const r = await fetch(`/api/sessions${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  const isJson = r.headers.get("content-type")?.includes("application/json");
  // Next.js alone (next dev / next start) has no session backend and answers 404 with an HTML page
  if (!isJson && r.status === 404)
    throw new Error(
      "No session server behind this site. Locally, start it with `npm run dev`. When hosting, deploy to a platform that runs a long-lived Node server with WebSockets (Render, Railway, Fly.io — see README › Deploying); static/serverless hosts such as Vercel cannot run it.",
    );
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${r.status}`);
  return data as T;
}

export interface ServerStats {
  onDisk: number;
  mode?: "local";
  loaded: number;
  ttlHours: number;
  maxSaved: number;
  clients: number;
}

const serverApi = {
  list: () => call<{ sessions: SessionMeta[]; server: ServerStats }>(""),
  create: (name?: string, vendor?: string) => call<SessionMeta>("", "POST", { name, vendor }),
  get: (id: string) => call<SessionMeta & { mine: boolean }>(`/${id}`),
  update: (id: string, p: SessionPatch) => call<SessionMeta>(`/${id}`, "PATCH", p),
  remove: (id: string) => call<{ ok: true }>(`/${id}`, "DELETE"),
  duplicate: (id: string, name?: string) => call<SessionMeta>(`/${id}/duplicate`, "POST", { name }),
  exportJson: (id: string) => call<unknown>(`/${id}/export`),
  importJson: (data: unknown) => call<SessionMeta>("/import", "POST", data),
  snapshots: (id: string) => call<{ id: string; name: string; createdAt: number }[]>(`/${id}/snapshots`),
  snapshot: (id: string, name: string) => call<{ id: string }>(`/${id}/snapshots`, "POST", { name }),
  restore: (id: string, sid: string) => call<{ ok: true }>(`/${id}/snapshots/${sid}/restore`, "POST"),
  deleteSnapshot: (id: string, sid: string) => call<{ ok: true }>(`/${id}/snapshots/${sid}`, "DELETE"),
};

type Api = typeof serverApi;

/** Session management for whichever backend this site has: the session server, or browser mode. */
export const sessionsApi = new Proxy({} as Api, {
  get:
    (_t, k: keyof Api) =>
    async (...args: unknown[]) =>
      ((await backendMode()) === "server" ? serverApi : localApi)[k](...(args as [never, never])),
});

export function downloadJson(name: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
