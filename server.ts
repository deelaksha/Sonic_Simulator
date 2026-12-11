/**
 * Custom server: Next.js pages + the simulation session backend on one port.
 *   /api/sessions/*  REST session management   (lib/server/api.ts)
 *   /ws?session=ID   WebSocket event stream     (lib/server/manager.ts)
 *
 * Env: PORT (3000), SESSION_DIR (.data/sessions), SESSION_TTL_HOURS (24),
 *      SESSION_IDLE_MINUTES (15), MAX_SESSIONS (200), MAX_LOADED_SESSIONS (30)
 */
import { createServer } from "node:http";
import { join } from "node:path";
import next from "next";
import { WebSocketServer } from "ws";
import { handleApi } from "./lib/server/api";
import { SessionManager } from "./lib/server/manager";

const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);

async function main() {
  const dev = process.env.NODE_ENV !== "production";
  const port = num(process.env.PORT, 3000);
  const app = next({ dev, port });
  const handle = app.getRequestHandler();
  await app.prepare();
  const upgradeNext = app.getUpgradeHandler();

  const mgr = new SessionManager({
    dir: process.env.SESSION_DIR ?? join(process.cwd(), ".data", "sessions"),
    ttlMs: num(process.env.SESSION_TTL_HOURS, 24) * 3600_000,
    idleMs: num(process.env.SESSION_IDLE_MINUTES, 15) * 60_000,
    maxSessions: num(process.env.MAX_SESSIONS, 200),
    maxLoaded: num(process.env.MAX_LOADED_SESSIONS, 30),
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

  const server = createServer((req, res) => {
    if (req.url?.startsWith("/api/sessions")) return void handleApi(mgr, req, res);
    handle(req, res);
  });
  server.on("upgrade", (req, socket, head) => {
    if (req.url?.startsWith("/ws?") || req.url === "/ws") wss.handleUpgrade(req, socket, head, (ws) => mgr.connect(ws, req));
    else upgradeNext(req, socket, head); // Next.js HMR in dev
  });

  const stop = () => {
    mgr.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  server.listen(port, () => console.log(`> SONiC lab ready on http://localhost:${port}  (sessions: ${mgr.opts.dir}, TTL ${mgr.opts.ttlMs / 3600_000} h)`));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
