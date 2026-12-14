"use client";
/**
 * The one application shell for a session: header · sidebar · workspace
 * (optionally split) · inspector · bottom dock. Every page is a view onto the
 * same server-side switch; the shell owns the WebSocket connection.
 */
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { Copy, ExternalLink, Info, Maximize2, Minimize2, PanelBottomClose, PanelBottomOpen, PanelRightClose, PanelRightOpen, Pin, PinOff, X } from "lucide-react";
import { COMPONENTS } from "@/lib/archsim/catalog";
import { NAV, PAGES, PAGE_BY_SLUG, sessionPath } from "@/lib/archsim/nav";
import { useArch, useInTrace } from "@/lib/archsim/store";
import { sessionsApi } from "@/lib/archsim/api";
import { ComponentInfo } from "@/components/archsim/Inspector";
import { PlayerBar, PlayerClock, StepCard } from "@/components/archsim/Player";
import { CliTerminal } from "@/components/archsim/BottomPanels";
import { ask, AskHost, Boundary, IconButton, Resizer, useEscape, useMinWidth, useStored } from "@/components/ui/kit";
import { EventLog, SysLog } from "./pages/Diagnostics";
import { PAGE_COMPONENTS } from "./pages";

const iconBtn = "flex h-7 min-w-7 items-center justify-center rounded border border-edge bg-panel-2 px-1.5 text-xs text-fg2 hover:border-accent-2 hover:text-accent-2";

/* ----------------------------------------------------------------- header */

/** Temporary or kept, and the button to change that. */
function Lifetime() {
  const meta = useArch((s) => s.meta)!;
  const mine = useArch((s) => s.mine);
  const set = async (saved: boolean) => {
    if (!saved && !(await ask({ title: "Stop keeping this session?", body: "It becomes temporary again and is deleted in 24 hours, with its configuration, tables and snapshots.", actions: [{ id: "yes", label: "Make it temporary", tone: "danger" }] }))) return;
    await sessionsApi.update(meta.id, { saved }).catch((e: Error) => useArch.setState({ error: e.message }));
  };
  return (
    <span className="flex items-center gap-1.5" data-testid="lifetime">
      {meta.saved ? <span title="This session does not expire. It stays until you delete it.">Kept</span> : <Countdown until={meta.expiresAt} />}
      {mine && (
        <button onClick={() => set(!meta.saved)} title={meta.saved ? "Let this session expire again" : "Keep this session: it will not be deleted after 24 hours"} className="rounded border border-edge px-1.5 py-0.5 text-fg2 hover:border-accent-2 hover:text-accent-2">
          {meta.saved ? "Make temporary" : "Keep"}
        </button>
      )}
    </span>
  );
}

function Countdown({ until }: { until: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  const ms = Math.max(0, until - now);
  const h = Math.floor(ms / 3600_000);
  const m = Math.floor((ms % 3600_000) / 60_000);
  return (
    <span title={`Temporary session: deleted with all its state at ${new Date(until).toLocaleString()}`} className={ms < 3600_000 ? "text-amber-400" : ""}>
      Deleted in {h}h {m}m
    </span>
  );
}

function GlobalSearch({ sessionId }: { sessionId: string }) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const router = useRouter();
  const select = useArch((s) => s.select);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        ref.current?.focus();
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, []);
  const results = useMemo(() => {
    const t = q.trim().toLowerCase();
    if (!t) return [];
    const pages = PAGES.filter((p) => `${p.title} ${p.summary} ${p.keywords ?? ""} ${p.section.title}`.toLowerCase().includes(t)).map((p) => ({ kind: "Page", label: p.title, hint: p.section.title, go: () => router.push(sessionPath(sessionId, p.slug)) }));
    const comps = COMPONENTS.filter((c) => !c.id.startsWith("port:") || c.id === `port:Ethernet${t.replace(/\D/g, "")}`)
      .filter((c) => `${c.name} ${c.summary} ${c.group}`.toLowerCase().includes(t))
      .map((c) => ({ kind: "Component", label: c.name, hint: c.group, go: () => (select(c.id), router.push(sessionPath(sessionId, "docs"))) }));
    return [...pages, ...comps].slice(0, 12);
  }, [q, router, sessionId, select]);
  const go = (i: number) => {
    results[i]?.go();
    setQ("");
    setOpen(false);
    ref.current?.blur();
  };
  return (
    <div className="relative">
      <input
        ref={ref}
        value={q}
        onChange={(e) => (setQ(e.target.value), setOpen(true), setHi(0))}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") setHi((h) => Math.min(results.length - 1, h + 1));
          else if (e.key === "ArrowUp") setHi((h) => Math.max(0, h - 1));
          else if (e.key === "Enter") go(hi);
          else if (e.key === "Escape") ref.current?.blur();
        }}
        placeholder="Search…  Ctrl+K" title="Search views, features and hardware (Ctrl+K)"
        aria-label="Search"
        className="w-44 rounded border border-edge bg-panel-2 px-2 py-1 text-[11px] text-fg outline-none placeholder:text-faint focus:border-accent-2 2xl:w-64"
      />
      {open && results.length > 0 && (
        <div className="absolute right-0 top-8 z-50 w-80 overflow-hidden rounded border border-edge bg-panel shadow-xl">
          {results.map((r, i) => (
            <button key={`${r.kind}${r.label}`} onMouseDown={() => go(i)} className={`flex w-full items-center gap-2 px-2 py-1.5 text-left text-xs ${i === hi ? "bg-accent-2/15 text-accent-2" : "text-fg2 hover:bg-panel-3"}`}>
              <span className="w-16 shrink-0 text-[10px] uppercase text-faint">{r.kind}</span>
              <span className="flex-1 truncate">{r.label}</span>
              <span className="text-[10px] text-faint">{r.hint}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Header({ sessionId, theme, setTheme, onMenu }: { sessionId: string; theme: string; setTheme(t: string): void; onMenu(): void }) {
  const meta = useArch((s) => s.meta);
  const conn = useArch((s) => s.conn);
  const mode = useArch((s) => s.mode);
  const vendor = useArch((s) => s.vendor);
  const faults = useArch((s) => s.faults);
  const ready = useArch((s) => s.live.dbs.STATE_DB?.["FEATURE|system"]?.state === "ready");
  const streams = useArch((s) => Object.values(s.streams).filter((x) => x.running).length);
  const mine = useArch((s) => s.mine);
  const [copied, setCopied] = useState(false);
  const copyLink = async () => {
    if (mode === "server" && mine && !meta?.shared) {
      const a = await ask({
        title: "Who may open the link?",
        body: "This session is private: only this browser can open it. If you share it, anybody with the link can use the switch. Only you can rename or delete it.",
        actions: [
          { id: "copy", label: "Copy, keep private" },
          { id: "share", label: "Share and copy", tone: "primary" },
        ],
      });
      if (!a) return;
      if (a === "share") await sessionsApi.update(sessionId, { shared: true });
    }
    await navigator.clipboard?.writeText(`${location.origin}${sessionPath(sessionId)}`);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };
  const connCls = conn === "open" ? "bg-emerald-400" : conn === "gone" ? "bg-red-500" : "animate-pulse bg-amber-400";
  const connTxt = conn === "open" ? "Live" : conn === "gone" ? "Ended" : conn === "reconnecting" ? "Reconnecting" : "Connecting";
  return (
    <header className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-edge bg-panel px-3 py-1.5">
      <button onClick={onMenu} className={`${iconBtn} lg:hidden`} aria-label="Open navigation">
        ☰
      </button>
      <Link href="/lab" className="flex items-center gap-2" title="All sessions">
        <span className="rounded bg-accent-2/20 px-1.5 py-0.5 text-[11px] font-bold text-accent-2">SONiC</span>
        <span className="hidden text-sm font-semibold sm:inline">Virtual Hardware Lab</span>
      </Link>
      <span className="hidden rounded border border-amber-500/50 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-500 md:inline" title="Educational model — not real ASIC silicon and not a real SONiC DUT">
        SIMULATION
      </span>
      <div className="flex min-w-0 items-center gap-1.5 rounded border border-edge bg-panel-2 px-2 py-0.5 text-[11px]">
        <span className="max-w-[140px] truncate text-fg" title={meta?.name}>
          {meta?.name ?? "…"}
        </span>
        <span className="text-faint">·</span>
        <code className="text-code" title={mode === "local" ? "Session ID. It opens the same switch in any tab of this browser." : meta?.shared ? "Session ID. Shared: anybody with the link can use this switch." : "Session ID. Private: only this browser can open it."}>
          {sessionId}
        </code>
        <button className="text-faint hover:text-accent-2" title="Copy session link" aria-label="Copy session link" onClick={() => void copyLink().catch((e: Error) => useArch.setState({ error: e.message }))}>
          {copied ? "✓" : <Copy size={12} />}
        </button>
      </div>
      <div className="hidden items-center gap-3 text-[11px] text-muted md:flex">
        <span title={`${vendor.asic}, 32×100G, ${vendor.cpuShort}`} className="hidden 2xl:inline">
          {vendor.asicShort}
        </span>
        <span className={ready ? "text-emerald-500" : "text-amber-500"}>● {ready ? "System ready" : "Booting"}</span>
        {faults.length > 0 && <span className="text-red-400">⚠ {faults.length} fault(s)</span>}
        {streams > 0 && <span className="text-cyan-500">⇶ {streams} stream(s)</span>}
        {meta && <Lifetime />}
      </div>
      <div className="ml-auto flex items-center gap-2">
        {mode === "local" && (
          <span
            className="rounded border border-sky-500/50 bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-sky-500"
            title="No session server behind this site (e.g. Vercel), so the switch runs in your browser. Tabs of this browser share the session; other browsers/devices do not, and traffic streams run only while a tab of the session is open. Deploy with the Dockerfile / render.yaml for full server-side sessions."
            data-testid="browser-mode"
          >
            BROWSER MODE
          </span>
        )}
        <span className="flex items-center gap-1.5 text-[11px] text-muted" title={mode === "local" ? `browser tabs: ${conn}` : `WebSocket: ${conn}`} data-testid="conn-status">
          <span className={`h-2 w-2 rounded-full ${connCls}`} />
          {connTxt}
        </span>
        <GlobalSearch sessionId={sessionId} />
        <button className={iconBtn} onClick={() => setTheme(theme === "dark" ? "light" : "dark")} title="Toggle light / dark theme" aria-label="Toggle theme">
          {theme === "dark" ? "☀" : "☾"}
        </button>
      </div>
    </header>
  );
}

/* ---------------------------------------------------------------- sidebar */

function Sidebar({ sessionId, slug, collapsed, setCollapsed, onNavigate }: { sessionId: string; slug: string; collapsed: boolean; setCollapsed(b: boolean): void; onNavigate?(): void }) {
  const [closed, setClosed] = useStored<Record<string, boolean>>("lab-nav-closed", {});
  return (
    <nav className={`flex h-full flex-col bg-panel ${collapsed ? "w-12" : "w-60"}`} aria-label="Lab navigation">
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {NAV.map((sec) => (
          <div key={sec.id} className="mb-1">
            {!collapsed && (
              <button onClick={() => setClosed({ ...closed, [sec.id]: !closed[sec.id] })} className="flex w-full items-center justify-between px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-faint hover:text-fg2" aria-expanded={!closed[sec.id]}>
                {sec.title}
                <span>{closed[sec.id] ? "▸" : "▾"}</span>
              </button>
            )}
            {(collapsed || !closed[sec.id]) &&
              sec.pages.map((p) => (
                <Link
                  key={p.slug}
                  prefetch={false}
                  href={sessionPath(sessionId, p.slug)}
                  onClick={onNavigate}
                  title={collapsed ? `${p.title} — ${p.summary}` : p.summary}
                  aria-current={p.slug === slug ? "page" : undefined}
                  className={`mx-1.5 flex items-center gap-2 rounded px-2 py-1 text-[12px] ${p.slug === slug ? "bg-accent-2/15 text-accent-2" : "text-fg2 hover:bg-panel-3 hover:text-fg"}`}
                >
                  <span className="w-4 shrink-0 text-center text-[11px] opacity-80">{p.icon}</span>
                  {!collapsed && <span className="truncate">{p.title}</span>}
                </Link>
              ))}
          </div>
        ))}
      </div>
      <button onClick={() => setCollapsed(!collapsed)} className="hidden border-t border-edge py-1.5 text-[11px] text-faint hover:text-accent-2 lg:block" title={collapsed ? "Expand sidebar" : "Collapse sidebar"}>
        {collapsed ? "»" : "« collapse"}
      </button>
    </nav>
  );
}

/* --------------------------------------------------------------- the shell */

const GONE: Record<string, [string, string]> = {
  expired: ["Session expired", "A temporary session is deleted 24 hours after it is made. To have one for longer, press Keep in its top bar."],
  deleted: ["Session deleted", "This session was deleted from another tab."],
  private: ["This session is private", "It belongs to another browser. Its owner can share it with the copy button next to the session ID."],
  storage: ["This browser cannot store the session", "The switch runs in your browser and needs its storage. Leave the private window, or allow this site to store data, and try again."],
};

type Dock = "terminal" | "logs" | "timeline";

export function LabShell({ sessionId, slug }: { sessionId: string; slug: string }) {
  const connect = useArch((s) => s.connect);
  const conn = useArch((s) => s.conn);
  const connDetail = useArch((s) => s.connDetail);
  const loaded = useArch((s) => s.loaded);
  const error = useArch((s) => s.error);
  const mode = useArch((s) => s.mode);
  const clearError = useArch((s) => s.clearError);
  const disconnect = useArch((s) => s.disconnect);
  const router = useRouter();
  const params = useSearchParams();
  const split = params.get("split");
  const solo = params.get("solo") === "1";
  const desktop = useMinWidth(1024);

  const [theme, setTheme] = useStored("lab-theme", "dark");
  const [sideCollapsed, setSideCollapsed] = useStored("lab-side-collapsed", false);
  // The inspector follows the selection and the step being explained; pinned, it stays.
  const [pinned, setPinned] = useStored("lab-insp-pinned", false);
  const [inspShown, setInspShown] = useState(false);
  const inTrace = useInTrace();
  const selected = useArch((s) => s.selected);
  const tracing = useArch((s) => s.pinned) && inTrace;
  const steps = useArch((s) => s.log.length > 0);
  const select = useArch((s) => s.select);
  useEffect(() => setInspShown(!!selected), [selected]);
  useEffect(() => void (tracing && setInspShown(true)), [tracing]);
  const inspOpen = pinned || inspShown;
  const [inspW, setInspW] = useStored("lab-insp-w", 360);
  const [dockOpenDesk, setDockOpenDesk] = useStored("lab-dock-open", false);
  const [dockOpenMob, setDockOpenMob] = useState(false); // phones: collapsed until asked for
  const dockOpen = desktop ? dockOpenDesk : dockOpenMob;
  const setDockOpen = desktop ? setDockOpenDesk : setDockOpenMob;
  const [dockH, setDockH] = useStored("lab-dock-h", 240);
  const [dock, setDock] = useStored<Dock>("lab-dock-tab", "terminal");
  const [dockMax, setDockMax] = useState(false);
  const [maxed, setMaxed] = useState(false);
  const [splitW, setSplitW] = useStored("lab-split-w", 560);
  const [drawer, setDrawer] = useState(false);
  const [mobInsp, setMobInsp] = useState(false);
  const splitRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    connect(sessionId);
    return disconnect;
  }, [sessionId, connect, disconnect]);
  useEscape(() => setMaxed(false), maxed);
  useEscape(() => setDrawer(false), drawer);
  useEscape(() => setMobInsp(false), mobInsp);

  const page = PAGE_BY_SLUG[slug];
  const Page = PAGE_COMPONENTS[slug];
  const SplitPage = split ? PAGE_COMPONENTS[split] : undefined;
  const setSplit = (s: string | null) => router.replace(`${sessionPath(sessionId, slug)}${s ? `?split=${s}` : ""}`);
  const detach = (s: string) => window.open(`${sessionPath(sessionId, s)}?solo=1`, "_blank", "noopener");

  const body = !Page ? (
    <div className="p-6 text-sm text-muted">
      Unknown page “{slug}”. <Link className="text-accent-2 underline" href={sessionPath(sessionId)}>Go to the overview</Link>.
    </div>
  ) : (
    <Boundary key={slug} name="This view">
      <Page />
    </Boundary>
  );

  if (conn === "gone")
    return (
      <div data-theme={theme} className="flex h-[100dvh] items-center justify-center bg-canvas p-6 text-fg">
        <div className="max-w-md rounded-lg border border-edge bg-panel p-6 text-center">
          <div className="mb-2 text-lg font-semibold">{GONE[connDetail ?? ""]?.[0] ?? "Session not found"}</div>
          <p className="mb-4 text-sm text-muted">{GONE[connDetail ?? ""]?.[1] ?? `There is no session with ID ${sessionId}. It may have been deleted, or made in another browser.`}</p>
          <Link href="/lab" className="btn-primary inline-block px-4">
            Go to the session manager
          </Link>
        </div>
      </div>
    );

  const workspace = (
    <div className="flex min-h-0 flex-1 flex-col">
      {!solo && (
        <div className="flex h-10 shrink-0 items-center gap-2 border-b border-edge bg-panel px-3">
          <h1 className="shrink-0 text-sm font-semibold text-fg">{page?.title ?? slug}</h1>
          <span className="hidden min-w-0 truncate text-[11px] text-muted md:inline">{page?.summary}</span>
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            {desktop && (
              <select value={split ?? ""} onChange={(e) => setSplit(e.target.value || null)} className="w-32 rounded border border-edge bg-panel-2 px-1.5 py-1 text-[11px] text-fg2" title="Split screen: show a second view beside this one" aria-label="Split screen">
                <option value="">{split ? "Close the split" : "Split view…"}</option>
                {PAGES.filter((p) => p.slug !== slug).map((p) => (
                  <option key={p.slug} value={p.slug}>
                    {p.title}
                  </option>
                ))}
              </select>
            )}
            <IconButton label="Open this view in a new tab (same session)" onClick={() => detach(slug)} className="!h-7">
              <ExternalLink size={14} />
            </IconButton>
            {desktop && (
              <IconButton label={maxed ? "Restore the panels (Esc)" : "Maximise this view"} active={maxed} onClick={() => setMaxed(!maxed)} className="!h-7">
                {maxed ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              </IconButton>
            )}
            {desktop && !maxed && !inspOpen && (
              <IconButton label="Show the inspector" onClick={() => setInspShown(true)} className="!h-7">
                <PanelRightOpen size={14} />
              </IconButton>
            )}
            {!desktop && (
              <IconButton label="Step and component details" onClick={() => setMobInsp(true)} className="!h-7">
                <Info size={14} />
              </IconButton>
            )}
          </div>
        </div>
      )}
      <div ref={splitRef} className="flex min-h-0 flex-1">
        <div className="min-w-0 overflow-auto" style={SplitPage ? { flex: `0 1 ${splitW}px`, minWidth: 200 } : { flex: 1 }}>
          {loaded ? body : <Loading />}
        </div>
        {SplitPage && (
          <>
            <Resizer axis="x" sign={1} label="Width of the first view" size={splitW} min={280} max={() => (splitRef.current?.clientWidth ?? 1000) - 280} onChange={setSplitW} className="w-1 bg-edge" />
            <div className="flex min-w-0 flex-1 flex-col">
              <div className="flex items-center gap-2 border-b border-edge bg-panel-2 px-2 py-1 text-[11px] text-muted">
                <Link href={sessionPath(sessionId, split!)} className="font-semibold text-fg hover:text-accent-2">
                  {PAGE_BY_SLUG[split!]?.title}
                </Link>
                <IconButton label="Open the second view in a new tab" onClick={() => detach(split!)} className="ml-auto !h-6">
                  <ExternalLink size={13} />
                </IconButton>
                <IconButton label="Close the second view" onClick={() => setSplit(null)} className="!h-6">
                  <X size={13} />
                </IconButton>
              </div>
              <div className="min-h-0 flex-1 overflow-auto">
                {loaded ? (
                  <Boundary key={split} name="This view">
                    <SplitPage />
                  </Boundary>
                ) : (
                  <Loading />
                )}
              </div>
            </div>
          </>
        )}
      </div>
      <PlayerBar onExplain={() => (desktop ? setInspShown(true) : setMobInsp(true))} />
    </div>
  );

  // A view that is open as the page does not need a second copy below it.
  const tabs = (["terminal", "logs", "timeline"] as Dock[]).filter((t) => t !== slug && t !== split);
  const tab = tabs.find((t) => t === dock);
  const open = dockOpen && !!tab;
  const dockPanel = !solo && !maxed && (
    <div className={`relative flex shrink-0 flex-col border-t border-edge bg-panel ${open && dockMax ? "h-[70%]" : ""}`} style={open && !dockMax ? { height: dockH, maxHeight: "70%" } : undefined}>
      {open && !dockMax && <Resizer axis="y" sign={-1} label="Height of the bottom panel" size={dockH} min={120} max={() => window.innerHeight - 260} onChange={setDockH} className="absolute inset-x-0 -top-1 h-2" />}
      <div className="flex h-8 shrink-0 items-center border-b border-edge">
        {tabs.map((t) => (
          <button key={t} aria-expanded={open && tab === t} onClick={() => (setDock(t), setDockOpen(!(open && tab === t)))} className={`h-full px-3 text-[11px] font-medium ${tab === t && open ? "border-b-2 border-accent-2 text-accent-2" : "text-muted hover:text-fg"}`}>
            {t === "terminal" ? "Terminal" : t === "logs" ? "System logs" : "Event timeline"}
          </button>
        ))}
        <div className="ml-auto flex items-center gap-0.5 pr-1.5">
          {open && (
            <>
              <IconButton label="Open this panel in a new tab" onClick={() => detach(tab!)} className="!h-7">
                <ExternalLink size={13} />
              </IconButton>
              <IconButton label={dockMax ? "Restore the panel" : "Maximise the panel"} onClick={() => setDockMax(!dockMax)} className="!h-7">
                {dockMax ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              </IconButton>
            </>
          )}
          <IconButton label={open ? "Minimise the panel" : "Show the panel"} onClick={() => (setDock(tab ?? tabs[0]), setDockOpen(!open), setDockMax(false))} className="!h-7">
            {open ? <PanelBottomClose size={14} /> : <PanelBottomOpen size={14} />}
          </IconButton>
        </div>
      </div>
      {open && <div className="min-h-0 flex-1">{!loaded ? <Loading /> : tab === "terminal" ? <CliTerminal /> : tab === "logs" ? <SysLog compact /> : <EventLog compact />}</div>}
    </div>
  );

  const inspector = (
    <div className="flex h-full flex-col">
      {steps && (
        <div className="max-h-[50%] shrink-0 overflow-auto border-b border-edge">
          <StepCard />
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        <ComponentInfo openDb={() => router.push(sessionPath(sessionId, "databases"))} />
      </div>
    </div>
  );

  return (
    <div data-theme={theme} className="flex h-[100dvh] flex-col bg-canvas text-fg">
      <AskHost />
      <PlayerClock />
      {!solo && <Header sessionId={sessionId} theme={theme} setTheme={setTheme} onMenu={() => setDrawer(true)} />}
      {loaded && conn !== "open" && conn !== "idle" && (
        <div className="border-b border-amber-500/40 bg-amber-500/10 px-3 py-1 text-[11px] text-amber-500" role="status">
          {`Connection lost, reconnecting${connDetail ? ` (${connDetail})` : ""}.${mode === "local" ? "" : " The session keeps running on the server; nothing is lost."}`}
        </div>
      )}
      {error && (
        <div className="flex items-center gap-2 border-b border-red-500/40 bg-red-500/10 px-3 py-1 text-[11px] text-red-400" role="alert">
          {error}
          <button className="ml-auto underline" onClick={clearError}>
            dismiss
          </button>
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        {!solo && !maxed && desktop && (
          <aside className="shrink-0 border-r border-edge">
            <Sidebar sessionId={sessionId} slug={slug} collapsed={sideCollapsed} setCollapsed={setSideCollapsed} />
          </aside>
        )}
        {drawer && !desktop && (
          <div className="fixed inset-0 z-50 flex" onClick={() => setDrawer(false)}>
            <div className="h-full border-r border-edge shadow-2xl" onClick={(e) => e.stopPropagation()}>
              <Sidebar sessionId={sessionId} slug={slug} collapsed={false} setCollapsed={() => {}} onNavigate={() => setDrawer(false)} />
            </div>
            <div className="flex-1 bg-black/50" />
          </div>
        )}
        <main className="flex min-w-0 flex-1 flex-col">
          {workspace}
          {dockPanel}
        </main>
        {!solo && !maxed && desktop && inspOpen && (
          <aside aria-label="Inspector" className="relative flex shrink-0 flex-col border-l border-edge bg-panel" style={{ width: inspW }}>
            <Resizer axis="x" sign={-1} label="Width of the inspector" size={inspW} min={260} max={() => Math.min(640, window.innerWidth - 560)} onChange={setInspW} className="absolute inset-y-0 -left-1 w-2" />
            <div className="flex h-8 shrink-0 items-center border-b border-edge pl-3 pr-1.5">
              <span className="panel-title mr-auto">Inspector</span>
              <IconButton label={pinned ? "Unpin: hide it when nothing is selected" : "Keep the inspector open"} active={pinned} onClick={() => setPinned(!pinned)} className="!h-7">
                {pinned ? <PinOff size={13} /> : <Pin size={13} />}
              </IconButton>
              <IconButton label="Hide the inspector" onClick={() => (setPinned(false), setInspShown(false), select(null))} className="!h-7">
                <PanelRightClose size={14} />
              </IconButton>
            </div>
            <div className="min-h-0 flex-1">{inspector}</div>
          </aside>
        )}
        {mobInsp && !desktop && (
          <div className="fixed inset-0 z-50 flex justify-end bg-black/50" onClick={() => setMobInsp(false)}>
            <div className="h-full w-[88%] max-w-sm border-l border-edge bg-panel" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between border-b border-edge px-2 py-1.5">
                <span className="panel-title">Inspector</span>
                <button className={iconBtn} onClick={() => setMobInsp(false)} aria-label="Close inspector">
                  ✕
                </button>
              </div>
              <div className="h-[calc(100%-2.25rem)]">{inspector}</div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function Loading() {
  return (
    <div className="flex h-full min-h-[200px] items-center justify-center text-sm text-muted" role="status">
      <span className="mr-2 inline-block h-3 w-3 animate-spin rounded-full border-2 border-accent-2 border-t-transparent" />
      Loading the session&apos;s switch state…
    </div>
  );
}
