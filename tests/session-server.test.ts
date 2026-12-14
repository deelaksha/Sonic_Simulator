import { afterEach, describe, expect, it } from "vitest";
import { createServer, Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { SessionManager, ManagerOptions } from "../lib/server/manager";
import { handleApi } from "../lib/server/api";
import type { ClientMsg, ServerMsg, SessionEvent } from "../lib/archsim/protocol";

const ROUTER_MAC = "0c:42:a1:5e:00:01";
let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

/** The cookie of the first visitor of each server; a Tab without another one uses it. */
const cookies = new Map<number, { cookie: string }>();

async function boot(opts: Partial<ManagerOptions> = {}, dir = mkdtempSync(join(tmpdir(), "archsess-"))) {
  const mgr = new SessionManager({ dir, saveDelayMs: 5, ...opts });
  const wss = new WebSocketServer({ noServer: true });
  const server: Server = createServer((req, res) => void handleApi(mgr, req, res));
  server.on("upgrade", (req, sock, head) => wss.handleUpgrade(req, sock, head, (ws) => mgr.connect(ws, req)));
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as { port: number }).port;
  const stop = async () => {
    mgr.close();
    wss.clients.forEach((c) => c.terminate());
    await new Promise((r) => server.close(r));
  };
  cleanup.push(stop);
  const visitor = () => {
    const jar = { cookie: "" };
    const api = async (path: string, method = "GET", body?: unknown) => {
      const r = await fetch(`http://localhost:${port}/api/sessions${path}`, { method, headers: jar.cookie ? { cookie: jar.cookie } : {}, body: body ? JSON.stringify(body) : undefined });
      const set = r.headers.get("set-cookie");
      if (set) jar.cookie = set.split(";")[0];
      return { status: r.status, data: await r.json(), set };
    };
    return { api, jar };
  };
  const me = visitor();
  cookies.set(port, me.jar);
  return { mgr, port, api: me.api, visitor, dir, stop };
}

class Tab {
  msgs: ServerMsg[] = [];
  ws: WebSocket;
  ready: Promise<void>;
  constructor(port: number, session: string, lastSeq?: number, jar = cookies.get(port)!) {
    this.ws = new WebSocket(`ws://localhost:${port}/ws?session=${session}${lastSeq !== undefined ? `&lastSeq=${lastSeq}` : ""}`, { headers: jar.cookie ? { cookie: jar.cookie } : {} });
    this.ws.on("message", (d) => this.msgs.push(JSON.parse(String(d))));
    this.ready = new Promise((r) => this.ws.on("open", () => r()));
    cleanup.push(async () => this.ws.close());
  }
  send(m: ClientMsg) {
    this.ws.send(JSON.stringify(m));
  }
  get events(): SessionEvent[] {
    return this.msgs.flatMap((m) => (m.type === "event" ? [m.event] : m.type === "replay" ? m.events : []));
  }
  async until(pred: () => boolean, ms = 3000) {
    const t0 = Date.now();
    while (!pred()) {
      if (Date.now() - t0 > ms) throw new Error("timeout");
      await new Promise((r) => setTimeout(r, 10));
    }
  }
}

const cfgL2 = ["configure terminal", "vlan 100", "exit", "interface Ethernet4", "switchport access Vlan 100", "exit", "interface Ethernet8", "switchport access Vlan 100", "end"];

describe("session server", () => {
  it("creates sessions with unique ids and a 24 h expiry", async () => {
    const { api } = await boot();
    const a = await api("", "POST", { name: "one" });
    const b = await api("", "POST", {});
    expect(a.status).toBe(201);
    expect(a.data.id).toMatch(/^[a-z0-9]{10}$/);
    expect(a.data.id).not.toBe(b.data.id);
    expect(a.data.expiresAt - a.data.createdAt).toBe(24 * 3600_000);
    expect((await api("")).data.sessions).toHaveLength(2);
    expect((await api("/zzzzzzzzzz")).status).toBe(404);
  });

  it("keeps two tabs on one session in sync and isolates other sessions", async () => {
    const { api, port, mgr } = await boot();
    const id = (await api("", "POST", {})).data.id;
    const other = (await api("", "POST", {})).data.id;
    const t1 = new Tab(port, id);
    const t2 = new Tab(port, id);
    await Promise.all([t1.ready, t2.ready]);
    await t1.until(() => t1.msgs.some((m) => m.type === "welcome"));
    for (const line of cfgL2) t1.send({ type: "cli", line });
    await t2.until(() => t2.events.some((e) => e.type === "step" && e.step.diffs.some((d) => d.db === "HW_VLAN" && d.key === "100|Ethernet8")));
    // tab 2 saw the terminal output of tab 1 and the hardware-table change, with ordered seqs
    expect(t2.events.some((e) => e.type === "terminal" && e.lines.some((l) => l.text.includes("vlan 100")))).toBe(true);
    const seqs = t2.events.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(mgr.get(id).sim.st.dbs.HW_VLAN["100|Ethernet4"].mode).toBe("untagged");
    expect(mgr.get(other).sim.st.dbs.CONFIG_DB["VLAN|Vlan100"]).toBeUndefined();
  });

  it("hardware-forwarded traffic is invisible to CPU tcpdump; LLDP is captured; ASIC egress observation and SPAN see it", async () => {
    const { api, port } = await boot();
    const id = (await api("", "POST", {})).data.id;
    const t = new Tab(port, id);
    await t.ready;
    for (const line of [...cfgL2, "configure terminal", "mirror-session S1 destination Ethernet60 source Ethernet8 direction tx", "end"]) t.send({ type: "cli", line });
    t.send({ type: "capture.start", mode: "cpu", cmd: "tcpdump -i Ethernet8 -nn" });
    t.send({ type: "capture.start", mode: "egress", cmd: "tcpdump -i Ethernet8 -e" });
    t.send({ type: "capture.start", mode: "span", cmd: "tcpdump -i Ethernet60" });
    await t.until(() => t.events.filter((e) => e.type === "capture.state").length === 3);
    const caps = t.events.flatMap((e) => (e.type === "capture.state" ? [e.capture] : []));
    const [cpu, eg, span] = caps.map((c) => c.id);
    // learn both hosts, then known unicast to Ethernet8
    t.send({ type: "packet", spec: { inPort: "Ethernet8", srcMac: "00:00:00:00:00:08", dstMac: "ff:ff:ff:ff:ff:ff", protocol: "l2" } as never });
    t.send({ type: "packet", spec: { inPort: "Ethernet4", srcMac: "00:00:00:00:00:04", dstMac: "00:00:00:00:00:08", protocol: "icmp" } as never });
    await t.until(() => t.events.filter((e) => e.type === "packet.result").length === 2);
    const lines = (c: string) => t.events.flatMap((e) => (e.type === "capture" && e.captureId === c ? e.lines : []));
    expect(lines(cpu).filter((l) => l.includes("ICMP"))).toHaveLength(0);
    expect(lines(eg).some((l) => l.includes("ICMP echo request") && l.includes("00:00:00:00:00:04 > 00:00:00:00:00:08"))).toBe(true);
    expect(lines(span).some((l) => l.includes("ICMP echo request"))).toBe(true);
    t.send({ type: "packet", spec: { inPort: "Ethernet8", srcMac: "00:1c:73:aa:bb:01", protocol: "lldp" } as never });
    await t.until(() => lines(cpu).some((l) => l.includes("LLDP")));
    // packet IDs correlate the step trace and the result
    const res = t.events.filter((e) => e.type === "packet.result").pop()!;
    expect(t.events.some((e) => e.type === "step" && e.packetId === res.packetId)).toBe(true);
  });

  it("runs traffic streams on the server with exact counters", async () => {
    const { api, port, mgr } = await boot({ limits: { tickMs: 40 } as never });
    const id = (await api("", "POST", {})).data.id;
    const t = new Tab(port, id);
    await t.ready;
    for (const line of cfgL2) t.send({ type: "cli", line });
    t.send({ type: "stream.start", name: "flood", limit: 5000, spec: { inPort: "Ethernet4", srcMac: "00:00:00:00:00:04", dstMac: "00:00:00:00:00:99", protocol: "udp", rateGbps: 1, size: 1500 } as never });
    await t.until(() => t.events.some((e) => e.type === "stream.state" && !e.stream.running && e.stream.sent === 5000));
    expect(t.events.some((e) => e.type === "traffic" && e.batch.decision === "flooded")).toBe(true);
    expect(mgr.get(id).sim.st.counters.ports.Ethernet4.rxPkts).toBe(5000);
    expect(mgr.get(id).sim.st.counters.ports.Ethernet8.txPkts).toBe(5000);
  });

  it("persists sessions to disk, replays missed events on reconnect, and expires them", async () => {
    const a = await boot();
    const id = (await a.api("", "POST", { name: "keep" })).data.id;
    const t = new Tab(a.port, id);
    await t.ready;
    for (const line of cfgL2) t.send({ type: "cli", line });
    await t.until(() => t.events.some((e) => e.type === "terminal" && e.prompt === "sonic#" && e.lines.some((l) => l.text.endsWith(" end"))));
    const seq = t.events[t.events.length - 1].seq;
    t.send({ type: "cli", line: "show vlan brief" });
    await t.until(() => t.events.some((e) => e.seq > seq));
    // reconnect with lastSeq → replay only what was missed
    const r = new Tab(a.port, id, seq);
    await r.until(() => r.msgs.length > 0);
    expect(r.msgs[0].type).toBe("replay");
    a.mgr.flush();
    await a.stop();
    cleanup = cleanup.filter((c) => c !== a.stop);
    // new server process on the same directory, same visitor
    const b = await boot({}, a.dir);
    cookies.get(b.port)!.cookie = cookies.get(a.port)!.cookie;
    const s = b.mgr.get(id);
    expect(s.sim.st.dbs.HW_VLAN["100|Ethernet8"]).toBeDefined();
    expect(s.term.some((l) => l.text.includes("switchport access Vlan 100"))).toBe(true);
    expect(s.history).toContain("vlan 100");
    // snapshots, duplicate, export/import
    const snap = (await b.api(`/${id}/snapshots`, "POST", { name: "with vlan" })).data;
    const dup = (await b.api(`/${id}/duplicate`, "POST", {})).data;
    expect(b.mgr.get(dup.id).sim.st.dbs.HW_VLAN["100"]).toBeDefined();
    const exp = (await b.api(`/${id}/export`)).data;
    const imp = (await b.api(`/import`, "POST", exp)).data;
    expect(imp.id).not.toBe(id);
    expect(b.mgr.get(imp.id).sim.st.dbs.CONFIG_DB["VLAN|Vlan100"]).toBeDefined();
    const tb = new Tab(b.port, id);
    await tb.ready;
    tb.send({ type: "reset" });
    await tb.until(() => tb.events.some((e) => e.type === "reset"));
    expect(b.mgr.get(id).sim.st.dbs.HW_VLAN["100"]).toBeUndefined();
    expect((await b.api(`/${id}/snapshots/${snap.id}/restore`, "POST")).status).toBe(200);
    expect(b.mgr.get(id).sim.st.dbs.HW_VLAN["100"]).toBeDefined();
    cleanup.unshift(async () => rmSync(a.dir, { recursive: true, force: true }));
  });

  it("deletes sessions after their TTL and tells connected tabs", async () => {
    const { api, port, mgr } = await boot({ ttlMs: 300 });
    const id = (await api("", "POST", {})).data.id;
    const t = new Tab(port, id);
    await t.ready;
    await new Promise((r) => setTimeout(r, 350));
    mgr.sweep();
    await t.until(() => t.msgs.some((m) => m.type === "gone" && m.reason === "expired"));
    expect((await api(`/${id}`)).status).toBe(404);
    expect(mgr.list()).toHaveLength(0);
  });

  it("routes CPU-bound packets: ARP request is copied and flooded, the reply comes from the CPU", async () => {
    const { api, port } = await boot();
    const id = (await api("", "POST", {})).data.id;
    const t = new Tab(port, id);
    await t.ready;
    for (const line of [...cfgL2.slice(0, -1), "interface Vlan 100", "ip address 10.1.0.1/24", "end"]) t.send({ type: "cli", line });
    t.send({ type: "capture.start", mode: "cpu", cmd: "tcpdump -i any arp" });
    await t.until(() => t.events.some((e) => e.type === "capture.state"));
    t.send({ type: "packet", spec: { inPort: "Ethernet4", srcMac: "00:00:00:00:00:04", dstMac: "ff:ff:ff:ff:ff:ff", srcIp: "10.1.0.4", dstIp: "10.1.0.1", protocol: "arp-request" } as never });
    await t.until(() => t.events.some((e) => e.type === "capture" && e.lines.some((l) => l.includes("Reply 10.1.0.1 is-at " + ROUTER_MAC))));
    const res = t.events.find((e) => e.type === "packet.result");
    expect(res && res.type === "packet.result" && res.result.decision).toBe("flooded+copied");
  });

  it("keeps a session private: another browser sees no list entry and cannot open, read, change or delete it", async () => {
    const { api, port, visitor } = await boot();
    const id = (await api("", "POST", { name: "mine" })).data.id;
    const other = visitor();
    expect((await other.api("")).data.sessions).toHaveLength(0);
    for (const [path, method] of [["", "GET"], ["", "PATCH"], ["", "DELETE"], ["/export", "GET"], ["/duplicate", "POST"], ["/snapshots", "GET"], ["/snapshots", "POST"]] as const)
      expect((await other.api(`/${id}${path}`, method, method === "GET" ? undefined : { name: "x", shared: true })).status, `${method} ${path}`).toBe(403);
    const t = new Tab(port, id, undefined, other.jar);
    await t.until(() => t.msgs.length > 0);
    expect(t.msgs).toEqual([{ type: "gone", reason: "private" }]);
    expect((await api(`/${id}`)).data.name).toBe("mine");
  });

  it("a shared session can be used by link, but only its owner manages it", async () => {
    const { api, port, visitor } = await boot();
    const id = (await api("", "POST", {})).data.id;
    expect((await api(`/${id}`, "PATCH", { shared: true })).data).toMatchObject({ shared: true, mine: true });
    const other = visitor();
    const t = new Tab(port, id, undefined, other.jar);
    await t.until(() => t.msgs.some((m) => m.type === "welcome"));
    expect((await other.api(`/${id}`)).data.mine).toBe(false);
    expect((await other.api("")).data.sessions).toHaveLength(0);
    expect((await other.api(`/${id}`, "DELETE")).status).toBe(403);
    expect((await other.api(`/${id}`, "PATCH", { name: "stolen" })).status).toBe(403);
    expect((await other.api(`/${id}/duplicate`, "POST", {})).data).toMatchObject({ mine: true });
    // no longer shared: the visitor is disconnected, the owner is not
    const mine = new Tab(port, id);
    await mine.until(() => mine.msgs.some((m) => m.type === "welcome"));
    expect([mine, t].map((x) => x.msgs.flatMap((m) => (m.type === "welcome" ? [m.state.mine] : [])))).toEqual([[true], [false]]);
    await api(`/${id}`, "PATCH", { shared: false });
    await t.until(() => t.msgs.some((m) => m.type === "gone" && m.reason === "private"));
    expect(mine.msgs.some((m) => m.type === "gone")).toBe(false);
  });

  it("never tells anybody who the owner is", async () => {
    const { api, mgr, jar } = await boot().then((b) => ({ ...b, jar: cookies.get(b.port)! }));
    const a = await api("", "POST", {});
    expect(a.set).toMatch(/HttpOnly/);
    expect(a.set).toMatch(/SameSite=Lax/);
    const secret = jar.cookie.split("=")[1];
    const seen = JSON.stringify([(await api("")).data, (await api(`/${a.data.id}`)).data, (await api(`/${a.data.id}/export`)).data, mgr.get(a.data.id).fullState()]);
    expect(seen).not.toContain(secret);
    expect(seen).not.toContain('"owner"');
    expect(JSON.stringify(mgr.get(a.data.id).save())).not.toContain(secret); // only a hash on disk
  });

  it("a kept session outlives 24 hours, also over a restart; letting go starts a new 24 hours", async () => {
    const a = await boot({ ttlMs: 300 });
    const keep = (await a.api("", "POST", {})).data.id;
    const temp = (await a.api("", "POST", {})).data.id;
    expect((await a.api(`/${keep}`, "PATCH", { saved: true })).data.saved).toBe(true);
    await new Promise((r) => setTimeout(r, 350));
    a.mgr.sweep();
    expect((await a.api(`/${keep}`)).status).toBe(200);
    expect((await a.api(`/${temp}`)).status).toBe(404);
    a.mgr.flush();
    const b = await boot({ ttlMs: 300 }, a.dir);
    cookies.get(b.port)!.cookie = cookies.get(a.port)!.cookie;
    expect((await b.api("")).data.sessions.map((s: { id: string }) => s.id)).toEqual([keep]);
    const m = (await b.api(`/${keep}`, "PATCH", { saved: false })).data;
    expect(m.saved).toBe(false);
    expect(m.expiresAt).toBeGreaterThan(Date.now());
    await new Promise((r) => setTimeout(r, 350));
    expect((await b.api(`/${keep}`)).status).toBe(410);
  });

  it("limits how many sessions one visitor can keep", async () => {
    const { api } = await boot({ maxSaved: 1 });
    const [a, b] = [(await api("", "POST", {})).data.id, (await api("", "POST", {})).data.id];
    expect((await api(`/${a}`, "PATCH", { saved: true })).status).toBe(200);
    expect((await api(`/${b}`, "PATCH", { saved: true })).status).toBe(429);
  });
});
