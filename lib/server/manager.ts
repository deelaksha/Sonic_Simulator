/**
 * Owns every simulation session: creation, lookup, persistence to disk,
 * WebSocket fan-out, expiry (default 24 h after creation, unless the owner keeps
 * the session), idle unloading and resource limits.
 *
 * Access: every browser has a random cookie; a session belongs to the one that made
 * it. Its ID alone opens nothing unless the owner shares it. Sessions from before
 * this rule have no owner and stay open to whoever has the ID, until they expire.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebSocket } from "ws";
import type { ClientMsg, ServerMsg, SessionMeta } from "../archsim/protocol";
import { expired, SESSION_ID_RE } from "../archsim/protocol";
import type { VendorProfile } from "../archsim/vendors";
import { DEFAULT_LIMITS, SavedSession, Session, SessionLimits } from "./session";

export interface ManagerOptions {
  dir: string;
  /** lifetime of a session that is not kept (ms); default 24 h */
  ttlMs: number;
  /** sessions one visitor can keep */
  maxSaved: number;
  /** unload an idle session (no tabs, no running traffic) from memory after this long */
  idleMs: number;
  maxSessions: number;
  maxLoaded: number;
  sweepMs: number;
  saveDelayMs: number;
  limits: SessionLimits;
}

export const DEFAULT_OPTIONS: ManagerOptions = {
  dir: join(process.cwd(), ".data", "sessions"),
  ttlMs: 24 * 3600_000,
  maxSaved: 20,
  idleMs: 15 * 60_000,
  maxSessions: 200,
  maxLoaded: 30,
  sweepMs: 60_000,
  saveDelayMs: 800,
  limits: DEFAULT_LIMITS,
};

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const COOKIE = "sonic_owner";
const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");

/** Who is asking, from the cookie. With `res`, a visitor without one gets it. */
export function visitor(req: IncomingMessage, res?: ServerResponse): string | undefined {
  const has = new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{32})(?:;|$)`).exec(req.headers.cookie ?? "")?.[1];
  if (has || !res) return has && hash(has);
  const secret = randomBytes(16).toString("hex");
  const https = req.headers["x-forwarded-proto"] === "https";
  res.setHeader("set-cookie", `${COOKIE}=${secret}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${400 * 24 * 3600}${https ? "; Secure" : ""}`);
  return hash(secret);
}

const newId = () => {
  let s = "";
  while (s.length < 10) s += randomBytes(8).toString("base64").replace(/[^a-z0-9]/g, "");
  return s.slice(0, 10);
};

export class SessionManager {
  readonly opts: ManagerOptions;
  private loaded = new Map<string, Session>();
  private index = new Map<string, SessionMeta>();
  private owners = new Map<string, string | undefined>();
  private saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private sweeper?: ReturnType<typeof setInterval>;

  constructor(opts: Partial<ManagerOptions> = {}) {
    this.opts = { ...DEFAULT_OPTIONS, ...opts, limits: { ...DEFAULT_LIMITS, ...opts.limits } };
    mkdirSync(this.opts.dir, { recursive: true });
    for (const f of readdirSync(this.opts.dir)) {
      if (!f.endsWith(".json")) continue;
      try {
        const saved = JSON.parse(readFileSync(join(this.opts.dir, f), "utf8")) as SavedSession;
        this.index.set(saved.meta.id, saved.meta);
        this.owners.set(saved.meta.id, saved.owner);
        // traffic that was running when the server stopped resumes on startup
        if (saved.streams?.some((s) => s.running) && !expired(saved.meta)) this.load(saved.meta.id, saved);
      } catch {
        /* ignore unreadable files */
      }
    }
    this.sweep();
    this.sweeper = setInterval(() => this.sweep(), this.opts.sweepMs);
    this.sweeper.unref?.();
  }

  private file(id: string) {
    return join(this.opts.dir, `${id}.json`);
  }

  /** The sessions of one visitor, or all of them. */
  list(owner?: string): SessionMeta[] {
    return [...this.index.values()].filter((m) => !expired(m) && (!owner || this.owners.get(m.id) === owner)).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  isOwner = (id: string, who?: string) => !this.owners.get(id) || this.owners.get(id) === who;

  /** What the API answers about a session. */
  describe = (s: Session, who?: string) => ({ ...s.meta, mine: this.isOwner(s.meta.id, who) });

  /** A session this visitor may use. Throws 403 when it is somebody else's and not shared. */
  open(id: string, who?: string): Session {
    const s = this.get(id);
    if (!s.meta.shared && !this.isOwner(id, who)) throw new HttpError(403, "this session is private; ask its owner to share it");
    return s;
  }

  /** A session this visitor may rename, keep, share and delete. */
  own(id: string, who?: string): Session {
    const s = this.open(id, who);
    if (!this.isOwner(id, who)) throw new HttpError(403, "only the owner of this session can do that");
    return s;
  }

  create(name?: string, vendor: VendorProfile["id"] = "broadcom", from?: SavedSession, owner?: string): Session {
    if (this.list().length >= this.opts.maxSessions) throw new HttpError(429, `session limit reached (${this.opts.maxSessions}); delete old sessions or wait for them to expire`);
    this.makeRoom();
    let id = newId();
    while (this.index.has(id)) id = newId();
    const now = Date.now();
    const meta: SessionMeta = { id, name: (name ?? "").trim().slice(0, 80) || `Lab ${new Date(now).toISOString().slice(0, 16).replace("T", " ")}`, createdAt: now, updatedAt: now, expiresAt: now + this.opts.ttlMs, vendor: from?.sim.vendor ?? vendor };
    const saved = from ? { ...from, meta, owner, seq: 0, recent: [], streams: from.streams.map((s) => ({ ...s, running: false })), captures: [] } : undefined;
    const s = new Session(meta, this.opts.limits, saved);
    s.owner = owner;
    this.attach(s);
    this.index.set(id, meta);
    this.owners.set(id, owner);
    this.saveNow(s);
    return s;
  }

  private attach(s: Session) {
    s.onDirty = () => this.scheduleSave(s);
    this.loaded.set(s.meta.id, s);
  }

  private load(id: string, saved?: SavedSession): Session {
    const data = saved ?? (JSON.parse(readFileSync(this.file(id), "utf8")) as SavedSession);
    this.makeRoom();
    const s = new Session(data.meta, this.opts.limits, data);
    this.attach(s);
    return s;
  }

  /** Session by ID (loaded on demand). Throws 400 / 404 / 410. */
  get(id: string): Session {
    if (!SESSION_ID_RE.test(id)) throw new HttpError(400, "malformed session id");
    const meta = this.index.get(id);
    if (!meta) throw new HttpError(404, "session not found");
    if (expired(meta)) {
      this.remove(id, "expired");
      throw new HttpError(410, "session expired");
    }
    return this.loaded.get(id) ?? this.load(id);
  }

  /** Rename, keep (no expiry) or share. Letting go of a kept session starts a new lifetime. */
  update(id: string, p: { name?: unknown; saved?: unknown; shared?: unknown }, who?: string): Session {
    const s = this.own(id, who);
    if (!s.owner && who) {
      // made before sessions had owners: it becomes the visitor's, and stays open to whoever else has the link
      s.owner = who;
      this.owners.set(id, who);
      s.meta.shared = true;
    }
    if (typeof p.name === "string") s.meta.name = p.name.trim().slice(0, 80) || s.meta.name;
    if (typeof p.saved === "boolean" && p.saved !== !!s.meta.saved) {
      if (p.saved && this.list(who).filter((m) => m.saved).length >= this.opts.maxSaved) throw new HttpError(429, `you can keep ${this.opts.maxSaved} sessions; let go of one first`);
      s.meta.saved = p.saved;
      if (!p.saved) s.meta.expiresAt = Date.now() + this.opts.ttlMs;
    }
    if (typeof p.shared === "boolean") s.meta.shared = p.shared;
    s.emit({ type: "meta", meta: s.meta, source: "session", destination: "all", status: "info" });
    if (!s.meta.shared)
      for (const c of [...s.clients].filter((c) => !this.isOwner(id, this.who.get(c)))) {
        s.send({ type: "gone", reason: "private" }, c);
        c.close(4403, "private");
      }
    return s;
  }

  duplicate(src: Session, name?: string, owner?: string): Session {
    return this.create(name ?? `Copy of ${src.meta.name}`, src.meta.vendor, src.save(), owner);
  }

  import(data: unknown, name?: string, owner?: string): Session {
    const d = data as SavedSession;
    if (!d || d.format !== "sonic-sim-session" || d.version !== 1 || !d.sim?.st?.dbs) throw new HttpError(400, "not a sonic-sim-session export (format/version mismatch)");
    return this.create(name ?? `${d.meta?.name ?? "Imported"} (imported)`, d.sim.vendor, d, owner);
  }

  remove(id: string, reason: "expired" | "deleted" = "deleted"): void {
    const s = this.loaded.get(id);
    if (s) {
      s.send({ type: "gone", reason });
      s.dispose();
      this.loaded.delete(id);
    }
    const t = this.saveTimers.get(id);
    if (t) clearTimeout(t);
    this.saveTimers.delete(id);
    this.index.delete(id);
    this.owners.delete(id);
    rmSync(this.file(id), { force: true });
  }

  /* ----------------------------------------------------------- snapshots */

  addSnapshot(id: string, name: string) {
    const s = this.get(id);
    if (s.snapshots.length >= 20) throw new HttpError(429, "at most 20 snapshots per session");
    const rec = { id: `snap${Date.now().toString(36)}`, name: name.trim().slice(0, 80) || `Snapshot ${s.snapshots.length + 1}`, createdAt: Date.now(), sim: s.sim.toJSON() };
    s.snapshots.push(rec);
    this.scheduleSave(s);
    return { id: rec.id, name: rec.name, createdAt: rec.createdAt };
  }

  restoreSnapshot(id: string, snapId: string) {
    const s = this.get(id);
    const rec = s.snapshots.find((x) => x.id === snapId);
    if (!rec) throw new HttpError(404, "snapshot not found");
    s.restore(rec.sim, `restored snapshot "${rec.name}"`);
  }

  deleteSnapshot(id: string, snapId: string) {
    const s = this.get(id);
    s.snapshots = s.snapshots.filter((x) => x.id !== snapId);
    this.scheduleSave(s);
  }

  /* --------------------------------------------------------- persistence */

  private scheduleSave(s: Session) {
    this.index.set(s.meta.id, s.meta);
    if (this.saveTimers.has(s.meta.id)) return;
    this.saveTimers.set(
      s.meta.id,
      setTimeout(() => {
        this.saveTimers.delete(s.meta.id);
        this.saveNow(s);
      }, this.opts.saveDelayMs),
    );
  }

  saveNow(s: Session) {
    if (!this.index.has(s.meta.id)) return;
    const tmp = `${this.file(s.meta.id)}.tmp`;
    try {
      mkdirSync(this.opts.dir, { recursive: true });
      writeFileSync(tmp, JSON.stringify(s.save()));
      renameSync(tmp, this.file(s.meta.id)); // atomic replace
      s.dirty = false;
    } catch (e) {
      console.error(`[sessions] failed to save ${s.meta.id}:`, e instanceof Error ? e.message : e);
    }
  }

  flush() {
    for (const [id, t] of this.saveTimers) {
      clearTimeout(t);
      const s = this.loaded.get(id);
      if (s) this.saveNow(s);
    }
    this.saveTimers.clear();
  }

  /* ------------------------------------------------- expiry and limits */

  sweep() {
    const now = Date.now();
    for (const m of [...this.index.values()]) if (expired(m, now)) this.remove(m.id, "expired");
    for (const s of this.loaded.values()) {
      if (s.clients.size) s.lastSeen = now;
      else if (s.busy && now - s.lastSeen > this.opts.ttlMs) s.stopAllStreams(); // a kept session nobody looks at must not send for ever
    }
    for (const s of [...this.loaded.values()])
      if (!s.clients.size && !s.busy && now - s.lastActive > this.opts.idleMs) this.unload(s);
    for (const f of existsSync(this.opts.dir) ? readdirSync(this.opts.dir) : [])
      if (f.endsWith(".json") && !this.index.has(f.slice(0, -5))) rmSync(join(this.opts.dir, f), { force: true });
  }

  private unload(s: Session) {
    this.saveNow(s);
    s.dispose();
    this.loaded.delete(s.meta.id);
  }

  /** Keep at most maxLoaded sessions in memory: evict the least recently used idle one. */
  private makeRoom() {
    if (this.loaded.size < this.opts.maxLoaded) return;
    const idle = [...this.loaded.values()].filter((s) => !s.clients.size && !s.busy).sort((a, b) => a.lastActive - b.lastActive);
    if (!idle.length) throw new HttpError(503, "server busy: too many active sessions");
    this.unload(idle[0]);
  }

  stats() {
    return { onDisk: this.index.size, loaded: this.loaded.size, maxSaved: this.opts.maxSaved, ttlHours: this.opts.ttlMs / 3600_000, clients: [...this.loaded.values()].reduce((a, s) => a + s.clients.size, 0) };
  }

  /* ------------------------------------------------------------ websocket */

  private who = new WeakMap<WebSocket, string | undefined>();

  connect(ws: WebSocket, req: IncomingMessage) {
    const url = new URL(req.url ?? "/", "http://x");
    const id = url.searchParams.get("session") ?? "";
    const lastSeq = Number(url.searchParams.get("lastSeq") ?? "-1");
    const send = (m: ServerMsg) => ws.send(JSON.stringify(m));
    let s: Session;
    try {
      s = this.open(id, visitor(req));
    } catch (e) {
      const st = e instanceof HttpError ? e.status : 500;
      send({ type: "gone", reason: st === 410 ? "expired" : st === 403 ? "private" : "not-found" });
      ws.close(4404, "no session");
      return;
    }
    s.clients.add(ws);
    this.who.set(ws, visitor(req));
    s.lastActive = Date.now();
    const missed = lastSeq >= 0 ? s.since(lastSeq) : undefined;
    if (missed) send({ type: "replay", events: missed });
    else send({ type: "welcome", state: { ...s.fullState(), mine: this.isOwner(id, visitor(req)) } });
    let alive = true;
    ws.on("pong", () => (alive = true));
    const hb = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, 20_000);
    ws.on("message", (raw) => {
      let msg: ClientMsg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return send({ type: "error", message: "malformed message" });
      }
      const live = this.loaded.get(id);
      if (live && !live.clients.has(ws)) return; // put out when the owner stopped sharing
      if (!live) return send({ type: "gone", reason: "expired" });
      try {
        live.handle(msg, ws);
      } catch (e) {
        send({ type: "error", message: e instanceof Error ? e.message : String(e) });
      }
    });
    ws.on("close", () => {
      clearInterval(hb);
      this.loaded.get(id)?.clients.delete(ws);
    });
  }

  close() {
    if (this.sweeper) clearInterval(this.sweeper);
    this.flush();
    for (const s of this.loaded.values()) s.dispose();
    this.loaded.clear();
  }
}
