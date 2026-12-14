"use client";
/**
 * Browser mode — used when the site is served without the session server
 * (e.g. on Vercel, which cannot run server.ts).
 *
 * The very same Session class the server uses runs inside the browser:
 *  - exactly one open tab per session is the "host" (Web Locks), holding the
 *    Session in memory; when it closes, another open tab takes over;
 *  - every tab (host included) is a client talking to the host over a
 *    BroadcastChannel with the normal ServerMsg / ClientMsg protocol;
 *  - sessions are stored in IndexedDB and expire 24 h after creation, unless kept.
 * Limits compared to server mode: tabs of ONE browser share a session (no
 * cross-browser / cross-device sharing), and traffic streams only run while at
 * least one tab of the session is open.
 */
import { DEFAULT_LIMITS, SavedSession, Session } from "../server/session";
import type { ClientMsg, ServerMsg, SessionEvent, SessionMeta, SessionPatch, FullState } from "./protocol";
import { expired, SESSION_ID_RE } from "./protocol";
import type { ConnHandlers, ConnStatus } from "./client";

export const LOCAL_TTL_MS = 24 * 3600_000;
const MAX_LOCAL_SESSIONS = 50;
const MAX_LOCAL_SAVED = 20;

/* ---------------------------------------------------------- backend mode */

let modeP: Promise<"server" | "local"> | null = null;

/** "server" if this site has the session backend (/api/sessions answers JSON), else "local". */
export function backendMode(): Promise<"server" | "local"> {
  if (process.env.NEXT_PUBLIC_BROWSER_MODE) return Promise.resolve("local"); // built for a host that has no session server
  modeP ??= fetch("/api/sessions", { cache: "no-store" })
    .then((r) => (r.headers.get("content-type")?.includes("application/json") ? "server" : "local"))
    // a network error means a server that is restarting, not a static host
    .catch(() => ((modeP = null), "server" as const));
  return modeP;
}

/* -------------------------------------------------------------- IndexedDB */

const DB_NAME = "sonic-sim";
const STORE = "sessions";
let dbP: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  dbP ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "meta.id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbP;
}

function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return db().then(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const req = fn(d.transaction(STORE, mode).objectStore(STORE));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }),
  );
}

const idb = {
  get: (id: string) => run<SavedSession | undefined>("readonly", (s) => s.get(id)),
  put: (v: SavedSession) => run("readwrite", (s) => s.put(v)),
  del: (id: string) => run("readwrite", (s) => s.delete(id)),
  all: () => run<SavedSession[]>("readonly", (s) => s.getAll()),
};

/* ------------------------------------------------------------- the host */

function applyPatch(m: SessionMeta, p: SessionPatch) {
  if (p.name !== undefined) m.name = p.name.trim().slice(0, 80) || m.name;
  if (p.saved !== undefined && p.saved !== !!m.saved) {
    m.saved = p.saved;
    if (!p.saved) m.expiresAt = Date.now() + LOCAL_TTL_MS;
  }
}

type RpcArgs = { name?: string; sid?: string; patch?: SessionPatch };
type Wire =
  | { kind: "hello"; from: string; lastSeq: number }
  | { kind: "msg"; from: string; msg: ClientMsg }
  | { kind: "bye"; from: string }
  | { kind: "srv"; to: string; data: string }
  | { kind: "host-up" }
  | { kind: "rpc"; reqId: string; op: string; args: RpcArgs }
  | { kind: "rpc-res"; reqId: string; ok: boolean; result?: unknown; error?: string };

const channelName = (id: string) => `sonic-sim:${id}`;
const lockName = (id: string) => `sonic-sim-host:${id}`;
const rid = (n = 10) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");

/** Holds one Session in this tab and serves every tab of the browser over a BroadcastChannel. */
class LocalHost {
  private ch: BroadcastChannel;
  private clients = new Map<string, { readyState: number; send(d: string): void; close(): void }>();
  private saveTimer?: ReturnType<typeof setTimeout>;
  private expiryTimer: ReturnType<typeof setInterval>;
  private done!: () => void;
  readonly closed = new Promise<void>((r) => (this.done = r));

  private constructor(private s: Session) {
    this.ch = new BroadcastChannel(channelName(s.meta.id));
    this.ch.onmessage = (e) => this.onWire(e.data as Wire);
    s.onDirty = () => this.scheduleSave();
    s.ensureTimer();
    this.expiryTimer = setInterval(() => {
      if (expired(this.s.meta)) void this.remove("expired");
    }, 30_000);
    addEventListener("pagehide", () => void this.saveNow());
    this.ch.postMessage({ kind: "host-up" } satisfies Wire);
  }

  static async start(id: string): Promise<LocalHost | null> {
    const saved = await idb.get(id);
    if (!saved || expired(saved.meta)) {
      if (saved) await idb.del(id);
      const ch = new BroadcastChannel(channelName(id));
      // tell every waiting tab (including ours) that there is nothing to connect to
      const gone = JSON.stringify({ type: "gone", reason: saved ? "expired" : "not-found" } satisfies ServerMsg);
      ch.postMessage({ kind: "srv", to: "*", data: gone } satisfies Wire);
      setTimeout(() => ch.close(), 500);
      return null;
    }
    return new LocalHost(new Session(saved.meta, DEFAULT_LIMITS, saved));
  }

  private client(id: string) {
    let c = this.clients.get(id);
    if (!c) {
      c = { readyState: 1, send: (data: string) => this.ch.postMessage({ kind: "srv", to: id, data } satisfies Wire), close: () => {} };
      this.clients.set(id, c);
      this.s.clients.add(c as never);
    }
    return c;
  }

  private onWire(w: Wire) {
    if (w.kind === "hello") {
      const c = this.client(w.from);
      const missed = w.lastSeq >= 0 ? this.s.since(w.lastSeq) : undefined;
      c.send(JSON.stringify((missed ? { type: "replay", events: missed } : { type: "welcome", state: { ...this.s.fullState(), mine: true } }) satisfies ServerMsg));
    } else if (w.kind === "msg") {
      try {
        this.s.handle(w.msg, this.client(w.from) as never);
      } catch (e) {
        this.client(w.from).send(JSON.stringify({ type: "error", message: e instanceof Error ? e.message : String(e) } satisfies ServerMsg));
      }
    } else if (w.kind === "bye") {
      const c = this.clients.get(w.from);
      if (c) this.s.clients.delete(c as never);
      this.clients.delete(w.from);
    } else if (w.kind === "rpc") void this.rpc(w.reqId, w.op, w.args);
  }

  private async rpc(reqId: string, op: string, args: RpcArgs) {
    const reply = (ok: boolean, result?: unknown, error?: string) => this.ch.postMessage({ kind: "rpc-res", reqId, ok, result, error } satisfies Wire);
    try {
      switch (op) {
        case "flush":
          await this.saveNow();
          return reply(true);
        case "update":
          applyPatch(this.s.meta, args.patch!);
          this.s.emit({ type: "meta", meta: this.s.meta, source: "session", destination: "all", status: "info" });
          await this.saveNow();
          return reply(true, this.s.meta);
        case "snapshot": {
          if (this.s.snapshots.length >= 20) throw new Error("at most 20 snapshots per session");
          const rec = { id: `snap${Date.now().toString(36)}`, name: args.name!.trim().slice(0, 80) || `Snapshot ${this.s.snapshots.length + 1}`, createdAt: Date.now(), sim: this.s.sim.toJSON() };
          this.s.snapshots.push(rec);
          await this.saveNow();
          return reply(true, { id: rec.id, name: rec.name, createdAt: rec.createdAt });
        }
        case "restore": {
          const rec = this.s.snapshots.find((x) => x.id === args.sid);
          if (!rec) throw new Error("snapshot not found");
          this.s.restore(rec.sim, `restored snapshot "${rec.name}"`);
          await this.saveNow();
          return reply(true);
        }
        case "snapdel":
          this.s.snapshots = this.s.snapshots.filter((x) => x.id !== args.sid);
          await this.saveNow();
          return reply(true);
        case "remove":
          return await this.remove("deleted", () => reply(true));
      }
      reply(false, undefined, `unknown operation ${op}`);
    } catch (e) {
      reply(false, undefined, e instanceof Error ? e.message : String(e));
    }
  }

  private scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => void this.saveNow(), 600);
  }

  private async saveNow() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    await idb.put(this.s.save());
  }

  private async remove(reason: "expired" | "deleted", removed?: () => void) {
    this.s.send({ type: "gone", reason });
    this.s.dispose();
    clearInterval(this.expiryTimer);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    await idb.del(this.s.meta.id);
    removed?.(); // the answer needs the channel
    this.ch.close();
    this.done();
  }
}

/* ------------------------------------------------------- the connection */

/** Same contract as the WebSocket SessionConnection, but backed by a host tab of this browser. */
export class LocalConnection {
  private ch: BroadcastChannel;
  private clientId = rid(12);
  private lastSeq = -1;
  private closed = false;
  private helloTimer?: ReturnType<typeof setInterval>;
  private gotState = false;

  constructor(
    sessionId: string,
    private h: ConnHandlers,
  ) {
    this.ch = new BroadcastChannel(channelName(sessionId));
    this.ch.onmessage = (e) => this.onWire(e.data as Wire);
    h.status("connecting");
    // every tab queues for the host lock; whoever holds it hosts the session
    if (navigator.locks)
      void navigator.locks.request(lockName(sessionId), async () => {
        if (this.closed) return;
        const host = await LocalHost.start(sessionId).catch((e) => void this.fail(e));
        if (host) await host.closed;
      });
    else void LocalHost.start(sessionId).catch((e) => this.fail(e)); // very old browsers: this tab hosts
    this.hello();
    // until a host answers (it may still be loading), keep saying hello
    this.helloTimer = setInterval(() => !this.gotState && this.hello(), 700);
  }

  /** The browser refuses to store anything (private window, full disk): say so instead of waiting for ever. */
  private fail(e: unknown) {
    this.close();
    this.h.status("gone", "storage");
    this.h.error(e instanceof Error ? e.message : String(e));
  }

  private hello() {
    this.ch.postMessage({ kind: "hello", from: this.clientId, lastSeq: this.lastSeq } satisfies Wire);
  }

  private onWire(w: Wire) {
    if (this.closed) return;
    if (w.kind === "host-up") {
      // a new host (the previous host tab closed): resync from where we are
      this.gotState = false;
      this.h.status("reconnecting", "another tab took over hosting");
      return this.hello();
    }
    if (w.kind !== "srv" || (w.to !== this.clientId && w.to !== "*")) return;
    const m = JSON.parse(w.data) as ServerMsg;
    switch (m.type) {
      case "welcome":
        this.gotState = true;
        this.lastSeq = m.state.seq;
        this.h.status("open");
        return this.h.welcome(m.state as FullState);
      case "replay":
        this.gotState = true;
        this.h.status("open");
        for (const ev of m.events) this.accept(ev);
        return;
      case "event":
        return this.accept(m.event);
      case "error":
        return this.h.error(m.message);
      case "gone":
        this.close();
        return this.h.status("gone", m.reason);
    }
  }

  private accept(ev: SessionEvent) {
    if (ev.seq <= this.lastSeq) return;
    if (this.lastSeq >= 0 && ev.seq !== this.lastSeq + 1) {
      this.gotState = false;
      return this.hello(); // gap → ask the host to replay from lastSeq
    }
    this.lastSeq = ev.seq;
    this.h.event(ev);
  }

  send(m: ClientMsg) {
    if (!this.closed) this.ch.postMessage({ kind: "msg", from: this.clientId, msg: m } satisfies Wire);
  }

  dropConnection() {
    this.gotState = false;
    this.h.status("reconnecting");
    this.hello();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.helloTimer) clearInterval(this.helloTimer);
    this.ch.postMessage({ kind: "bye", from: this.clientId } satisfies Wire);
    this.ch.close();
  }
}

/* ------------------------------------------------- session management */

async function rpc<T>(id: string, op: string, args: RpcArgs = {}, timeout = 4000): Promise<T> {
  // no tab holds the session: nobody would answer
  if (navigator.locks && !(await navigator.locks.query()).held?.some((l) => l.name === lockName(id))) throw new Error("this session is not open in any tab of this browser");
  return new Promise((resolve, reject) => {
    const ch = new BroadcastChannel(channelName(id));
    const reqId = rid(8);
    const t = setTimeout(() => (ch.close(), reject(new Error("this session is not open in any tab of this browser"))), timeout);
    ch.onmessage = (e) => {
      const w = e.data as Wire;
      if (w.kind !== "rpc-res" || w.reqId !== reqId) return;
      clearTimeout(t);
      ch.close();
      w.ok ? resolve(w.result as T) : reject(new Error(w.error));
    };
    ch.postMessage({ kind: "rpc", reqId, op, args } satisfies Wire);
  });
}

async function liveMetas(): Promise<SessionMeta[]> {
  const all = await idb.all();
  for (const s of all) if (expired(s.meta)) await idb.del(s.meta.id);
  return all.filter((s) => !expired(s.meta)).map((s) => s.meta).sort((a, b) => b.updatedAt - a.updatedAt);
}

async function createLocal(name?: string, vendor: "broadcom" | "marvell" = "broadcom", from?: SavedSession): Promise<SessionMeta> {
  if ((await liveMetas()).length >= MAX_LOCAL_SESSIONS) throw new Error(`at most ${MAX_LOCAL_SESSIONS} sessions are kept in this browser`);
  const now = Date.now();
  const meta: SessionMeta = { id: rid(10), name: (name ?? "").trim().slice(0, 80) || `Lab ${new Date(now).toISOString().slice(0, 16).replace("T", " ")}`, createdAt: now, updatedAt: now, expiresAt: now + LOCAL_TTL_MS, vendor: from?.sim.vendor ?? vendor };
  const saved = from ? { ...from, meta, seq: 0, recent: [], streams: from.streams.map((s) => ({ ...s, running: false })), captures: [] } : undefined;
  const s = new Session(meta, DEFAULT_LIMITS, saved);
  await idb.put(s.save());
  s.dispose();
  return meta;
}

/** Same surface as the REST client, implemented on IndexedDB + the host tab. */
export const localApi = {
  async list() {
    const sessions = await liveMetas();
    return { sessions, server: { onDisk: sessions.length, loaded: 0, ttlHours: LOCAL_TTL_MS / 3600_000, maxSaved: MAX_LOCAL_SAVED, clients: 0, mode: "local" as const } };
  },
  create: (name?: string, vendor?: string) => createLocal(name, vendor === "marvell" ? "marvell" : "broadcom"),
  async get(id: string) {
    if (!SESSION_ID_RE.test(id)) throw new Error("malformed session id");
    const s = await idb.get(id);
    if (!s) throw new Error("session not found");
    return { ...s.meta, mine: true };
  },
  async update(id: string, patch: SessionPatch) {
    if (patch.saved && (await liveMetas()).filter((m) => m.saved && m.id !== id).length >= MAX_LOCAL_SAVED) throw new Error(`you can keep ${MAX_LOCAL_SAVED} sessions; let go of one first`);
    return rpc<SessionMeta>(id, "update", { patch }).catch(async () => {
      const s = await idb.get(id);
      if (!s) throw new Error("session not found");
      applyPatch(s.meta, patch);
      await idb.put(s);
      return s.meta;
    });
  },
  async remove(id: string) {
    await rpc(id, "remove").catch(() => idb.del(id));
    return { ok: true as const };
  },
  async duplicate(id: string, name?: string) {
    await rpc(id, "flush").catch(() => {});
    const src = await idb.get(id);
    if (!src) throw new Error("session not found");
    return createLocal(name ?? `Copy of ${src.meta.name}`, src.meta.vendor, src);
  },
  async exportJson(id: string) {
    await rpc(id, "flush").catch(() => {});
    const s = await idb.get(id);
    if (!s) throw new Error("session not found");
    return s as unknown;
  },
  async importJson(data: unknown) {
    const d = ((data as { session?: unknown })?.session ?? data) as SavedSession;
    if (!d || d.format !== "sonic-sim-session" || d.version !== 1 || !d.sim?.st?.dbs) throw new Error("not a sonic-sim-session export (format/version mismatch)");
    return createLocal(`${d.meta?.name ?? "Imported"} (imported)`, d.sim.vendor, d);
  },
  async snapshots(id: string) {
    await rpc(id, "flush").catch(() => {});
    return ((await idb.get(id))?.snapshots ?? []).map(({ id: i, name, createdAt }) => ({ id: i, name, createdAt }));
  },
  snapshot: (id: string, name: string) => rpc<{ id: string }>(id, "snapshot", { name }),
  restore: (id: string, sid: string) => rpc<{ ok: true }>(id, "restore", { sid }).then(() => ({ ok: true as const })),
  deleteSnapshot: (id: string, sid: string) => rpc(id, "snapdel", { sid }).then(() => ({ ok: true as const })),
};

export type { ConnStatus };
