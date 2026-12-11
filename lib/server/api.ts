/**
 * REST API for session management (the live simulation itself goes over the
 * WebSocket at /ws):
 *
 *   GET    /api/sessions                         list (+ server limits)
 *   POST   /api/sessions            {name,vendor} create
 *   POST   /api/sessions/import     <export>     import as a new session
 *   GET    /api/sessions/:id                     metadata
 *   PATCH  /api/sessions/:id        {name}       rename
 *   DELETE /api/sessions/:id                     delete
 *   POST   /api/sessions/:id/duplicate {name}
 *   GET    /api/sessions/:id/export              download JSON
 *   GET    /api/sessions/:id/snapshots
 *   POST   /api/sessions/:id/snapshots {name}
 *   POST   /api/sessions/:id/snapshots/:sid/restore
 *   DELETE /api/sessions/:id/snapshots/:sid
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, SessionManager } from "./manager";

const MAX_BODY = 20 * 1024 * 1024;

function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, "request body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new HttpError(400, "invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function json(res: ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(data));
}

export async function handleApi(mgr: SessionManager, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://x");
  const parts = url.pathname.replace(/\/+$/, "").split("/").slice(3); // after /api/sessions
  const m = req.method ?? "GET";
  try {
    if (parts.length === 0) {
      if (m === "GET") return json(res, 200, { sessions: mgr.list(), server: mgr.stats() });
      if (m === "POST") {
        const b = await body(req);
        const s = mgr.create(typeof b.name === "string" ? b.name : undefined, b.vendor === "marvell" ? "marvell" : "broadcom");
        return json(res, 201, s.meta);
      }
    }
    if (parts[0] === "import" && parts.length === 1 && m === "POST") {
      const b = await body(req);
      const s = mgr.import(b.session ?? b, typeof b.name === "string" ? b.name : undefined);
      return json(res, 201, s.meta);
    }
    const [id, sub, sid, act] = parts;
    if (parts.length === 1) {
      if (m === "GET") return json(res, 200, mgr.get(id).meta);
      if (m === "PATCH") {
        const b = await body(req);
        return json(res, 200, mgr.rename(id, String(b.name ?? "")));
      }
      if (m === "DELETE") {
        mgr.get(id);
        mgr.remove(id);
        return json(res, 200, { ok: true });
      }
    }
    if (sub === "duplicate" && m === "POST") {
      const b = await body(req);
      return json(res, 201, mgr.duplicate(id, typeof b.name === "string" ? b.name : undefined).meta);
    }
    if (sub === "export" && m === "GET") {
      const s = mgr.get(id);
      return json(res, 200, s.save(), { "content-disposition": `attachment; filename="sonic-session-${id}.json"` });
    }
    if (sub === "snapshots") {
      if (!sid && m === "GET") return json(res, 200, mgr.get(id).snapshots.map(({ id: i, name, createdAt }) => ({ id: i, name, createdAt })));
      if (!sid && m === "POST") {
        const b = await body(req);
        return json(res, 201, mgr.addSnapshot(id, String(b.name ?? "")));
      }
      if (sid && act === "restore" && m === "POST") {
        mgr.restoreSnapshot(id, sid);
        return json(res, 200, { ok: true });
      }
      if (sid && !act && m === "DELETE") {
        mgr.deleteSnapshot(id, sid);
        return json(res, 200, { ok: true });
      }
    }
    return json(res, 404, { error: "no such endpoint" });
  } catch (e) {
    if (e instanceof HttpError) return json(res, e.status, { error: e.message });
    return json(res, 500, { error: e instanceof Error ? e.message : String(e) });
  }
}
