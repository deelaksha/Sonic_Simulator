"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Trash2 } from "lucide-react";
import { ask, IconButton } from "@/components/ui/kit";
import { PORT_NAMES } from "@/lib/archsim/catalog";
import { downloadJson, sessionsApi } from "@/lib/archsim/api";
import { sessionPath } from "@/lib/archsim/nav";
import type { SessionMeta } from "@/lib/archsim/protocol";
import { useArch } from "@/lib/archsim/store";
import { VENDORS } from "@/lib/archsim/vendors";
import { Empty, Page, Section, Stat } from "../ui";

const fmt = (t: number) => new Date(t).toLocaleString();
const left = (t: number) => {
  const min = Math.max(0, Math.round((t - Date.now()) / 60_000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
};
const sure = (title: string, body: string, label: string) => ask({ title, body, actions: [{ id: "yes", label, tone: "danger" }] });
const removeSession = async (m: SessionMeta) => (await sure(`Delete “${m.name}”?`, "Its configuration, tables and snapshots are removed, and every tab using it is disconnected. This cannot be undone.", "Delete")) && (await sessionsApi.remove(m.id));

/** Session list + create / join / import — shared by /lab and the in-session Session Manager. */
export function SessionDirectory({ currentId }: { currentId?: string }) {
  const router = useRouter();
  const [list, setList] = useState<SessionMeta[] | null>(null);
  const [ttl, setTtl] = useState(24);
  const [local, setLocal] = useState(false);
  const [err, setErr] = useState<string>();
  const [listErr, setListErr] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState("");
  const [vendor, setVendor] = useState("broadcom");
  const [join, setJoin] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    setLoading(true);
    sessionsApi
      .list()
      .then((r) => {
        setListErr(undefined);
        setList(r.sessions);
        setTtl(r.server.ttlHours);
        setLocal(r.server.mode === "local");
      })
      .catch((e) => setListErr(String(e.message ?? e)))
      .finally(() => setLoading(false));
  }, []);
  const change = (f: Promise<unknown>) => void f.then(load, (e: Error) => setErr(e.message));
  useEffect(() => {
    load();
    const t = setInterval(() => !document.hidden && load(), 15_000);
    return () => clearInterval(t);
  }, [load]);
  const create = async () => {
    setBusy(true);
    try {
      const m = await sessionsApi.create(name || `Lab ${new Date().toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`, vendor);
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
            <button disabled={busy} onClick={create} className="btn-primary w-full text-xs text-center" data-testid="create-session">
              {busy ? "Creating…" : "Create session"}
            </button>
            <p className="text-[11px] text-muted">A fresh, booted switch. It is temporary: deleted after {ttl} hours unless you press Keep.</p>
          </div>
        </Section>
        <Section title="Join by ID or link">
          <div className="space-y-2 text-xs">
            <input value={join} onChange={(e) => setJoin(e.target.value)} onKeyDown={(e) => e.key === "Enter" && doJoin()} placeholder="e.g. k3m9q2x7ab" className="w-full rounded border border-edge bg-panel-2 px-2 py-1 font-mono text-fg outline-none focus:border-accent-2" aria-label="Session ID" />
            <button onClick={doJoin} className="btn w-full text-xs text-center">
              Join
            </button>
            <p className="text-[11px] text-muted">{local ? "Works for sessions made in this browser." : "Works for your own sessions and for the ones their owner shared."}</p>
          </div>
        </Section>
        <Section title="Import">
          <label className="btn block cursor-pointer text-center text-xs">
            Import session file (.json)
            <input type="file" accept="application/json,.json" className="hidden" onChange={(e) => e.target.files?.[0] && importFile(e.target.files[0])} />
          </label>
          <p className="mt-2 text-[11px] text-muted">Opens an exported session as a new one, with a new ID.</p>
        </Section>
      </div>
      {local && (
        <div className="rounded border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-xs text-sky-600 dark:text-sky-400" data-testid="browser-mode-note">
          <b>Browser mode:</b> this site has no session server (for example it is hosted on Vercel), so each switch runs inside your browser and is saved there. Tabs of this browser share a session; other browsers and devices don&apos;t see it, and traffic streams run only while one of its tabs is open. Deploy with the Dockerfile / render.yaml for shared server-side sessions.
        </div>
      )}
      <Section title={`Your sessions${list ? ` (${list.length})` : ""}`} actions={<button className="text-[11px] text-muted hover:text-accent-2" onClick={load}>{loading && list ? "Refreshing…" : "Refresh"}</button>}>
        {listErr && (
          <div className="mb-2 flex items-center gap-2 text-xs text-red-400" role="alert">
            <span>
              {list ? "The list could not be refreshed, so it may be out of date" : "The sessions could not be loaded"}: {listErr}
            </span>
            <button className="btn ml-auto shrink-0 text-xs" onClick={load} disabled={loading}>
              {loading ? "Trying…" : "Try again"}
            </button>
          </div>
        )}
        {!list ? (
          !listErr && (
            <div className="text-xs text-muted" role="status">
              Loading…
            </div>
          )
        ) : !list.length ? (
          <Empty>No sessions yet — create one above.</Empty>
        ) : (
          <div className="relative overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-edge text-left text-[11px] text-faint">
                  <th className="px-2 py-1 font-medium">Name</th>
                  <th className="px-2 py-1 font-medium">ID</th>
                  <th className="px-2 py-1 font-medium">Silicon</th>
                  <th className="px-2 py-1 font-medium">Last activity</th>
                  <th className="px-2 py-1 font-medium">Deleted in</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {list.map((m) => (
                  <tr key={m.id} className={`border-b border-edge/40 ${m.id === currentId ? "bg-accent-2/10" : ""}`}>
                    <td className="px-2 py-1 text-fg">{m.name}</td>
                    <td className="px-2 py-1 font-mono text-code">{m.id}</td>
                    <td className="px-2 py-1 text-fg2">{VENDORS[m.vendor]?.asicShort}</td>
                    <td className="px-2 py-1 text-muted">{fmt(m.updatedAt)}</td>
                    <td className="whitespace-nowrap px-2 py-1 text-muted" title={m.saved ? "Kept: stays until you delete it" : fmt(m.expiresAt)}>
                      {m.saved ? <span className="text-emerald-500">Never, kept</span> : left(m.expiresAt)}
                    </td>
                    <td className="px-2 py-1">
                      <div className="flex items-center justify-end gap-1">
                        <button className="btn px-2 py-0.5 text-[11px]" onClick={() => change(sessionsApi.update(m.id, { saved: !m.saved }))}>
                          {m.saved ? "Make temporary" : "Keep"}
                        </button>
                        {m.id === currentId ? (
                          <span className="px-2 text-[11px] text-accent-2">open now</span>
                        ) : (
                          <>
                            <Link className="btn inline-block px-2 py-0.5 text-[11px]" href={sessionPath(m.id)}>
                              Open
                            </Link>
                            <IconButton label={`Delete ${m.name}`} onClick={() => change(removeSession(m))} className="!h-7">
                              <Trash2 size={14} />
                            </IconButton>
                          </>
                        )}
                      </div>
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
  const mine = useArch((s) => s.mine);
  const mode = useArch((s) => s.mode);
  const setVendor = useArch((s) => s.setVendor);
  const reset = useArch((s) => s.resetSwitch);
  const router = useRouter();
  const [name, setName] = useState(meta?.name ?? "");
  const [snaps, setSnaps] = useState<{ id: string; name: string; createdAt: number }[]>([]);
  const [snapName, setSnapName] = useState("");
  const [msg, setMsg] = useState<string>();
  const id = meta?.id;
  const loadSnaps = useCallback(() => {
    if (id) sessionsApi.snapshots(id).then(setSnaps, (e: Error) => setMsg(`The snapshots could not be read: ${e.message}`));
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
            {!mine && <p className="text-muted">You are using a shared session. Only its owner can rename, keep, share or delete it.</p>}
            <div className="flex gap-2">
              <input value={name} disabled={!mine} onChange={(e) => setName(e.target.value)} className="min-w-0 flex-1 rounded border border-edge bg-panel-2 px-2 py-1 text-fg outline-none focus:border-accent-2" aria-label="Rename session" />
              <button className="btn text-xs" disabled={!mine || !name.trim() || name === meta.name} onClick={() => act(() => sessionsApi.update(id, { name }), "Renamed.")}>
                Rename
              </button>
            </div>
            <div className="grid grid-cols-2 gap-1 text-[11px] text-muted">
              <span>ID</span>
              <code className="text-code">{id}</code>
              <span>Created</span>
              <span>{fmt(meta.createdAt)}</span>
              <span>Lifetime</span>
              <span>{meta.saved ? "Kept until you delete it" : `Temporary, deleted ${fmt(meta.expiresAt)}`}</span>
              {mode === "server" && (
                <>
                  <label htmlFor="shared">Access</label>
                  <select id="shared" disabled={!mine} value={meta.shared ? "link" : "private"} onChange={(e) => act(() => sessionsApi.update(id, { shared: e.target.value === "link" }), e.target.value === "link" ? "Anybody with the link can now use this switch." : "Only this browser can open the session now. Others were disconnected.")} className="rounded border border-edge bg-panel-2 px-1 py-0.5 text-fg">
                    <option value="private">Private: only this browser</option>
                    <option value="link">Anybody with the link</option>
                  </select>
                </>
              )}
              <label htmlFor="silicon">Silicon profile</label>
              <select id="silicon" value={meta.vendor} onChange={async (e) => {
                const v = e.target.value as "broadcom" | "marvell";
                if (await sure("Change the silicon profile?", "The switch restarts with a factory configuration, for every connected tab.", "Change and restart")) setVendor(v);
              }} className="rounded border border-edge bg-panel-2 px-1 py-0.5 text-fg">
                {Object.values(VENDORS).map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-wrap gap-1.5 pt-1">
              <button className="btn text-xs" onClick={() => act(async () => router.push(sessionPath((await sessionsApi.duplicate(id)).id)), "Duplicated.")}>
                Duplicate
              </button>
              <button className="btn text-xs" onClick={() => act(async () => downloadJson(`sonic-session-${id}.json`, await sessionsApi.exportJson(id)), "Exported.")}>
                Export
              </button>
              <button className="btn text-xs" onClick={async () => (await sure("Reset this switch?", "Configuration, tables and counters go back to factory defaults, for every connected tab.", "Reset")) && reset()}>
                Reset switch
              </button>
              <button disabled={!mine} className="btn text-xs border-red-500/50 text-red-400" onClick={() => removeSession(meta).then((r) => r && router.push("/lab"), (e: Error) => setMsg(`Failed: ${e.message}`))}>
                Delete
              </button>
            </div>
          </div>
        </Section>
        <Section title="Configuration snapshots">
          <div className="space-y-2 text-xs">
            <div className="flex gap-2">
              <input value={snapName} onChange={(e) => setSnapName(e.target.value)} placeholder="Snapshot name" className="flex-1 rounded border border-edge bg-panel-2 px-2 py-1 text-fg outline-none focus:border-accent-2" aria-label="Snapshot name" />
              <button className="btn text-xs" onClick={() => act(() => sessionsApi.snapshot(id, snapName), "Snapshot saved.").then(() => setSnapName(""))}>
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
                  <button className="text-accent-2 hover:underline" onClick={async () => (await sure(`Restore “${s.name}”?`, "The switch as it is now is replaced, for every tab. Save a snapshot first if you want to come back to it.", "Restore")) && act(() => sessionsApi.restore(id, s.id), `Restored "${s.name}".`)}>
                    restore
                  </button>
                  <button className="text-red-400 hover:underline" onClick={async () => (await sure(`Delete the snapshot “${s.name}”?`, "The switch itself is not changed.", "Delete")) && act(() => sessionsApi.deleteSnapshot(id, s.id), "Snapshot deleted.")}>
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
                <button key={p} onClick={() => select(`port:${p}`)} title={`${p}: ${hw?.oper ?? "down"}${busy ? ` · RX ${c.rxPkts} TX ${c.txPkts}` : ""}`} className={`flex flex-col items-center rounded border px-0.5 py-1 text-[10px] ${hw?.oper === "up" ? "border-emerald-500/60 text-emerald-500" : hw?.admin === "down" ? "border-amber-500/60 text-amber-500" : "border-edge text-faint"}`} style={{ order: (i % 2) * 16 + Math.floor(i / 2) }}>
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
