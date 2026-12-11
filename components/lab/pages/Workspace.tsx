"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { PORT_NAMES } from "@/lib/archsim/catalog";
import { downloadJson, sessionsApi } from "@/lib/archsim/api";
import { sessionPath } from "@/lib/archsim/nav";
import type { SessionMeta } from "@/lib/archsim/protocol";
import { useArch } from "@/lib/archsim/store";
import { VENDORS } from "@/lib/archsim/vendors";
import { Empty, Page, Section, Stat } from "../ui";

const fmt = (t: number) => new Date(t).toLocaleString();

/** Session list + create / join / import — shared by /lab and the in-session Session Manager. */
export function SessionDirectory({ currentId }: { currentId?: string }) {
  const router = useRouter();
  const [list, setList] = useState<SessionMeta[] | null>(null);
  const [ttl, setTtl] = useState(24);
  const [local, setLocal] = useState(false);
  const [err, setErr] = useState<string>();
  const [name, setName] = useState("");
  const [vendor, setVendor] = useState("broadcom");
  const [join, setJoin] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    sessionsApi
      .list()
      .then((r) => {
        setList(r.sessions);
        setTtl(r.server.ttlHours);
        setLocal(r.server.mode === "local");
      })
      .catch((e) => setErr(String(e.message ?? e)));
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [load]);
  const create = async () => {
    setBusy(true);
    try {
      const m = await sessionsApi.create(name || undefined, vendor);
      router.push(sessionPath(m.id));
    } catch (e) {
      setErr(String((e as Error).message));
      setBusy(false);
    }
  };
  const doJoin = () => {
    const id = join.trim().split("/").filter(Boolean).find((p) => /^[a-z0-9]{10}$/.test(p)) ?? join.trim();
    if (!/^[a-z0-9]{10}$/.test(id)) return setErr("A session ID is 10 lowercase letters/digits (or paste a session link).");
    router.push(sessionPath(id));
  };
  const importFile = async (f: File) => {
    try {
      const m = await sessionsApi.importJson(JSON.parse(await f.text()));
      router.push(sessionPath(m.id));
    } catch (e) {
      setErr(`Import failed: ${(e as Error).message}`);
    }
  };
  return (
    <div className="space-y-3">
      {err && (
        <div className="rounded border border-red-500/50 bg-red-500/10 px-3 py-2 text-xs text-red-400" role="alert">
          {err}{" "}
          <button className="underline" onClick={() => setErr(undefined)}>
            dismiss
          </button>
        </div>
      )}
      <div className="grid gap-3 md:grid-cols-3">
        <Section title="New session">
          <div className="space-y-2 text-xs">
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name (optional)" className="w-full rounded border border-edge bg-panel-2 px-2 py-1 text-fg outline-none focus:border-accent-2" aria-label="Session name" />
            <select value={vendor} onChange={(e) => setVendor(e.target.value)} className="w-full rounded border border-edge bg-panel-2 px-2 py-1 text-fg" aria-label="Silicon profile">
              {Object.values(VENDORS).map((v) => (
                <option key={v.id} value={v.id}>
                  {v.label} — {v.asicShort}
                </option>
              ))}
            </select>
            <button disabled={busy} onClick={create} className="btn-primary w-full text-center" data-testid="create-session">
              {busy ? "Creating…" : "＋ Create session"}
            </button>
            <p className="text-[11px] text-muted">A fresh, booted switch with its own ID. It is deleted automatically {ttl} hours after creation.</p>
          </div>
        </Section>
        <Section title="Join by ID or link">
          <div className="space-y-2 text-xs">
            <input value={join} onChange={(e) => setJoin(e.target.value)} onKeyDown={(e) => e.key === "Enter" && doJoin()} placeholder="e.g. k3m9q2x7ab" className="w-full rounded border border-edge bg-panel-2 px-2 py-1 font-mono text-fg outline-none focus:border-accent-2" aria-label="Session ID" />
            <button onClick={doJoin} className="btn w-full text-center">
              Join
            </button>
            <p className="text-[11px] text-muted">{local ? "Any tab of this browser that opens the same ID connects to the same virtual switch." : "Any tab or browser that opens the same ID connects to the same virtual switch."}</p>
          </div>
        </Section>
        <Section title="Import">
          <label className="btn block cursor-pointer text-center text-xs">
            ⇪ Import session file (.json)
            <input type="file" accept="application/json,.json" className="hidden" onChange={(e) => e.target.files?.[0] && importFile(e.target.files[0])} />
          </label>
          <p className="mt-2 text-[11px] text-muted">Restores a previously exported session as a new session with a new ID and a fresh {ttl}-hour lifetime.</p>
        </Section>
      </div>
      {local && (
        <div className="rounded border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-xs text-sky-600 dark:text-sky-400" data-testid="browser-mode-note">
          <b>Browser mode:</b> this site has no session server (for example it is hosted on Vercel), so each switch runs inside your browser and is saved there. Tabs of this browser share a session; other browsers and devices don&apos;t see it, and traffic streams run only while one of its tabs is open. Deploy with the Dockerfile / render.yaml for shared server-side sessions.
        </div>
      )}
      <Section title={`Sessions ${local ? "in this browser" : "on this server"} (${list?.length ?? "…"})`} actions={<button className="text-[11px] text-muted hover:text-accent-2" onClick={load}>refresh</button>}>
        {!list ? (
          <div className="text-xs text-muted">Loading…</div>
        ) : !list.length ? (
          <Empty>No sessions yet — create one above.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-edge text-left text-[11px] text-faint">
                  <th className="px-2 py-1 font-medium">Name</th>
                  <th className="px-2 py-1 font-medium">ID</th>
                  <th className="px-2 py-1 font-medium">Silicon</th>
                  <th className="px-2 py-1 font-medium">Last activity</th>
                  <th className="px-2 py-1 font-medium">Expires</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {list.map((m) => (
                  <tr key={m.id} className={`border-b border-edge/40 ${m.id === currentId ? "bg-accent-2/10" : ""}`}>
                    <td className="px-2 py-1 text-fg">{m.name}</td>
                    <td className="px-2 py-1 font-mono text-code">{m.id}</td>
                    <td className="px-2 py-1 text-fg2">{VENDORS[m.vendor]?.asicShort}</td>
                    <td className="px-2 py-1 text-muted">{fmt(m.updatedAt)}</td>
                    <td className="px-2 py-1 text-muted">{fmt(m.expiresAt)}</td>
                    <td className="px-2 py-1 text-right">
                      {m.id === currentId ? (
                        <span className="text-[11px] text-accent-2">current</span>
                      ) : (
                        <Link className="btn inline-block px-2 py-0.5 text-[11px]" href={sessionPath(m.id)}>
                          Resume
                        </Link>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </div>
  );
}

export function SessionsPage() {
  const meta = useArch((s) => s.meta);
  const setVendor = useArch((s) => s.setVendor);
  const reset = useArch((s) => s.resetSwitch);
  const router = useRouter();
  const [name, setName] = useState(meta?.name ?? "");
  const [snaps, setSnaps] = useState<{ id: string; name: string; createdAt: number }[]>([]);
  const [snapName, setSnapName] = useState("");
  const [msg, setMsg] = useState<string>();
  const id = meta?.id;
  const loadSnaps = useCallback(() => {
    if (id) sessionsApi.snapshots(id).then(setSnaps).catch(() => {});
  }, [id]);
  useEffect(() => setName(meta?.name ?? ""), [meta?.name]);
  useEffect(loadSnaps, [loadSnaps]);
  if (!meta || !id) return null;
  const act = async (f: () => Promise<unknown>, ok: string) => {
    try {
      await f();
      setMsg(ok);
      loadSnaps();
    } catch (e) {
      setMsg(`Failed: ${(e as Error).message}`);
    }
  };
  return (
    <Page>
      {msg && (
        <div className="rounded border border-edge bg-panel-2 px-3 py-1.5 text-xs text-fg2" role="status">
          {msg}
        </div>
      )}
      <div className="grid gap-3 lg:grid-cols-2">
        <Section title="This session">
          <div className="space-y-2 text-xs">
            <div className="flex gap-2">
              <input value={name} onChange={(e) => setName(e.target.value)} className="flex-1 rounded border border-edge bg-panel-2 px-2 py-1 text-fg outline-none focus:border-accent-2" aria-label="Rename session" />
              <button className="btn" onClick={() => act(() => sessionsApi.rename(id, name), "Renamed.")}>
                Rename
              </button>
            </div>
            <div className="grid grid-cols-2 gap-1 text-[11px] text-muted">
              <span>ID</span>
              <code className="text-code">{id}</code>
              <span>Created</span>
              <span>{fmt(meta.createdAt)}</span>
              <span>Auto-expires</span>
              <span>{fmt(meta.expiresAt)} (24 h after creation)</span>
              <span>Silicon profile</span>
              <select value={meta.vendor} onChange={(e) => confirm("Changing the silicon profile reboots the switch with a factory config (all tabs). Continue?") && setVendor(e.target.value as "broadcom" | "marvell")} className="rounded border border-edge bg-panel-2 px-1 py-0.5 text-fg">
                {Object.values(VENDORS).map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-wrap gap-1.5 pt-1">
              <button className="btn" onClick={() => act(async () => router.push(sessionPath((await sessionsApi.duplicate(id)).id)), "Duplicated.")}>
                ⧉ Duplicate
              </button>
              <button className="btn" onClick={() => act(async () => downloadJson(`sonic-session-${id}.json`, await sessionsApi.exportJson(id)), "Exported.")}>
                ⇩ Export
              </button>
              <button className="btn" onClick={() => confirm("Reset this switch to factory defaults? Configuration, tables and counters are cleared for every connected tab.") && reset()}>
                ↺ Reset switch
              </button>
              <button className="btn border-red-500/50 text-red-400" onClick={() => confirm(`Delete session ${id} permanently? Every tab using it will be disconnected.`) && act(async () => (await sessionsApi.remove(id), router.push("/lab")), "Deleted.")}>
                🗑 Delete
              </button>
            </div>
          </div>
        </Section>
        <Section title="Configuration snapshots">
          <div className="space-y-2 text-xs">
            <div className="flex gap-2">
              <input value={snapName} onChange={(e) => setSnapName(e.target.value)} placeholder="Snapshot name" className="flex-1 rounded border border-edge bg-panel-2 px-2 py-1 text-fg outline-none focus:border-accent-2" aria-label="Snapshot name" />
              <button className="btn" onClick={() => act(() => sessionsApi.snapshot(id, snapName), "Snapshot saved.").then(() => setSnapName(""))}>
                Save snapshot
              </button>
            </div>
            {!snaps.length ? (
              <Empty>No snapshots. A snapshot stores the complete switch state (config, tables, counters) so you can return to it later.</Empty>
            ) : (
              snaps.map((s) => (
                <div key={s.id} className="flex items-center gap-2 rounded border border-edge bg-panel-2 px-2 py-1">
                  <span className="flex-1 text-fg">{s.name}</span>
                  <span className="text-[10px] text-faint">{fmt(s.createdAt)}</span>
                  <button className="text-accent-2 hover:underline" onClick={() => confirm(`Restore "${s.name}"? The current switch state is replaced for every tab.`) && act(() => sessionsApi.restore(id, s.id), `Restored "${s.name}".`)}>
                    restore
                  </button>
                  <button className="text-red-400 hover:underline" onClick={() => act(() => sessionsApi.deleteSnapshot(id, s.id), "Snapshot deleted.")}>
                    delete
                  </button>
                </div>
              ))
            )}
          </div>
        </Section>
      </div>
      <SessionDirectory currentId={id} />
    </Page>
  );
}

export function OverviewPage() {
  const meta = useArch((s) => s.meta);
  const v = useArch((s) => s.vendor);
  const live = useArch((s) => s.live);
  const faults = useArch((s) => s.faults);
  const streams = useArch((s) => Object.values(s.streams));
  const captures = useArch((s) => Object.values(s.captures).filter((c) => c.running));
  const events = useArch((s) => s.events);
  const select = useArch((s) => s.select);
  const d = live.dbs;
  const n = (db: keyof typeof d, pre = "") => Object.keys(d[db] ?? {}).filter((k) => k.startsWith(pre)).length;
  const up = PORT_NAMES.filter((p) => d.HW_PORT?.[p]?.oper === "up").length;
  const totals = Object.values(live.counters.ports).reduce((a, c) => ({ rx: a.rx + c.rxPkts, tx: a.tx + c.txPkts, dr: a.dr + c.rxDrops + c.txDrops }), { rx: 0, tx: 0, dr: 0 });
  const ready = d.STATE_DB?.["FEATURE|system"]?.state === "ready";
  const sid = meta?.id ?? "";
  return (
    <Page>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
        <Stat label="System" value={ready ? "Ready" : "Booting"} tone={ready ? "ok" : "warn"} hint={`${v.asicShort} · ${v.cpuShort}`} />
        <Stat label="Ports up" value={`${up} / ${PORT_NAMES.length}`} hint="oper up (transceiver + admin up)" />
        <Stat label="VLANs" value={n("CONFIG_DB", "VLAN|")} hint={`${Object.keys(d.HW_FDB ?? {}).length} MACs in the FDB`} />
        <Stat label="Routes (HW)" value={n("HW_ROUTE")} hint={`${Object.keys(d.HW_NEIGH ?? {}).filter((k) => !k.startsWith("nh|")).length} neighbours`} />
        <Stat label="Traffic" value={`${streams.filter((s) => s.running).length} running`} hint={`${totals.rx.toLocaleString()} RX · ${totals.tx.toLocaleString()} TX pkts`} tone={streams.some((s) => s.running) ? "ok" : "fg"} />
        <Stat label="Faults / drops" value={`${faults.length} / ${totals.dr.toLocaleString()}`} tone={faults.length ? "bad" : totals.dr ? "warn" : "fg"} hint={`${captures.length} capture(s) running`} />
      </div>
      <div className="grid gap-3 xl:grid-cols-3">
        <Section title="Front panel" className="xl:col-span-2" actions={<Link href={sessionPath(sid, "ports")} className="text-[11px] text-accent-2 hover:underline">ports →</Link>}>
          <div className="grid grid-cols-8 gap-1.5 sm:grid-cols-16" style={{ gridTemplateColumns: "repeat(16, minmax(0, 1fr))" }}>
            {PORT_NAMES.map((p, i) => {
              const hw = d.HW_PORT?.[p];
              const c = live.counters.ports[p];
              const busy = (c?.rxPkts ?? 0) + (c?.txPkts ?? 0) > 0;
              return (
                <button key={p} onClick={() => select(`port:${p}`)} title={`${p}: ${hw?.oper ?? "down"}${busy ? ` · RX ${c.rxPkts} TX ${c.txPkts}` : ""}`} className={`flex flex-col items-center rounded border px-0.5 py-1 text-[9px] ${hw?.oper === "up" ? "border-emerald-500/60 text-emerald-500" : hw?.admin === "down" ? "border-amber-500/60 text-amber-500" : "border-edge text-faint"}`} style={{ order: (i % 2) * 16 + Math.floor(i / 2) }}>
                  <span className={`mb-0.5 h-1.5 w-3 rounded-sm ${hw?.oper === "up" ? (busy ? "animate-pulse bg-emerald-400" : "bg-emerald-500") : "bg-edge"}`} />
                  {i + 1}
                </button>
              );
            })}
          </div>
          <p className="mt-2 text-[11px] text-muted">Port 1 = Ethernet0. Green = link up, amber = admin down, grey = empty cage. Click a port for details in the inspector.</p>
        </Section>
        <Section title="Quick actions">
          <div className="grid grid-cols-2 gap-1.5 text-xs">
            {[
              ["terminal", "❯ Open CLI"],
              ["traffic", "⇶ Generate traffic"],
              ["capture", "◎ Capture packets"],
              ["motherboard", "▩ Watch the board"],
              ["demos", "▶ Guided demos"],
              ["rca", "⚑ Root cause check"],
            ].map(([s, l]) => (
              <Link key={s} href={sessionPath(sid, s)} className="btn text-center">
                {l}
              </Link>
            ))}
          </div>
        </Section>
      </div>
      <Section title="Recent events" actions={<Link href={sessionPath(sid, "timeline")} className="text-[11px] text-accent-2 hover:underline">timeline →</Link>}>
        {!events.length ? (
          <Empty>Nothing has happened in this session yet. Run a command, send a packet or start a demo.</Empty>
        ) : (
          <ul className="space-y-0.5 text-[11px]">
            {events
              .slice(-12)
              .reverse()
              .map((e) => (
                <li key={e.seq} className="flex gap-2 text-fg2">
                  <span className="w-20 shrink-0 tabular-nums text-faint">{new Date(e.ts).toLocaleTimeString()}</span>
                  <span className="w-24 shrink-0 text-muted">{e.type}</span>
                  <span className="truncate">{e.type === "step" ? e.step.title : e.type === "terminal" ? e.lines[0]?.text : e.type === "traffic" ? `${e.batch.streamId}: ${e.batch.count.toLocaleString()} pkts ${e.batch.decision}` : e.type === "packet.result" ? `${e.result.summary} → ${e.result.decision}` : `${e.source} → ${e.destination}`}</span>
                </li>
              ))}
          </ul>
        )}
      </Section>
    </Page>
  );
}
