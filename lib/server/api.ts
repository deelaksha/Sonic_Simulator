/**
 * REST API for session management (the live simulation itself goes over the
 * WebSocket at /ws):
 *
 * The caller is known by a cookie. 403 = somebody else's session: not shared, or only
 * its owner may do this.
 *
 *   GET    /api/sessions                         the caller's sessions (+ server limits)
 *   POST   /api/sessions            {name,vendor} create
 *   POST   /api/sessions/import     <export>     import as a new session
 *   GET    /api/sessions/:id                     metadata
 *   PATCH  /api/sessions/:id        {name,saved,shared}  rename, keep, share (owner)
 *   DELETE /api/sessions/:id                     delete (owner)
 *   POST   /api/sessions/:id/duplicate {name}
 *   GET    /api/sessions/:id/export              download JSON
 *   GET    /api/sessions/:id/snapshots
 *   POST   /api/sessions/:id/snapshots {name}
 *   POST   /api/sessions/:id/snapshots/:sid/restore
 *   DELETE /api/sessions/:id/snapshots/:sid
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, SessionManager, visitor } from "./manager";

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
  const who = visitor(req, res);
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  try {
    if (parts.length === 0) {
      if (m === "GET") return json(res, 200, { sessions: mgr.list(who), server: mgr.stats() });
      if (m === "POST") {
        const b = await body(req);
        return json(res, 201, mgr.describe(mgr.create(str(b.name), b.vendor === "marvell" ? "marvell" : "broadcom", undefined, who), who));
      }
    }
    if (parts[0] === "import" && parts.length === 1 && m === "POST") {
      const b = await body(req);
      return json(res, 201, mgr.describe(mgr.import(b.session ?? b, str(b.name), who), who));
    }
    const [id, sub, sid, act] = parts;
    if (parts.length === 1) {
      if (m === "GET") return json(res, 200, mgr.describe(mgr.open(id, who), who));
      if (m === "PATCH") return json(res, 200, mgr.describe(mgr.update(id, await body(req), who), who));
      if (m === "DELETE") {
        mgr.own(id, who);
        mgr.remove(id);
        return json(res, 200, { ok: true });
      }
    }
    const s = mgr.open(id, who); // everything below needs the right to use the session
    if (sub === "duplicate" && m === "POST") {
      const b = await body(req);
      return json(res, 201, mgr.describe(mgr.duplicate(s, str(b.name), who), who));
    }
    if (sub === "export" && m === "GET") return json(res, 200, { ...s.save(), owner: undefined }, { "content-disposition": `attachment; filename="sonic-session-${id}.json"` });
    if (sub === "snapshots") {
      if (!sid && m === "GET") return json(res, 200, s.snapshots.map(({ id: i, name, createdAt }) => ({ id: i, name, createdAt })));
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
