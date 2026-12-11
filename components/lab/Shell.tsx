"use client";
/**
 * The one application shell for a session: header · sidebar · workspace
 * (optionally split) · inspector · bottom dock. Every page is a view onto the
 * same server-side switch; the shell owns the WebSocket connection.
 */
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Component, ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { COMPONENTS } from "@/lib/archsim/catalog";
import { NAV, PAGES, PAGE_BY_SLUG, sessionPath } from "@/lib/archsim/nav";
import { useArch } from "@/lib/archsim/store";
import { ComponentInfo } from "@/components/archsim/Inspector";
import { PlayerBar, PlayerClock, StepCard } from "@/components/archsim/Player";
import { CliTerminal } from "@/components/archsim/BottomPanels";
import { EventLog, SysLog } from "./pages/Diagnostics";
import { PAGE_COMPONENTS } from "./pages";

/* ---------------------------------------------------------------- helpers */

function useStored<T>(key: string, init: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(init);
  useEffect(() => {
    try {
      const s = localStorage.getItem(key);
      if (s !== null) setV(JSON.parse(s));
    } catch {}
  }, [key]);
  const set = (x: T) => {
    setV(x);
    try {
      localStorage.setItem(key, JSON.stringify(x));
    } catch {}
  };
  return [v, set];
}

function useIsDesktop() {
  const [d, setD] = useState(true);
  useEffect(() => {
    const m = window.matchMedia("(min-width: 1024px)");
    const on = () => setD(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return d;
}

/** Drag handle: reports pixel deltas along one axis. */
function DragHandle({ axis, onDrag, className, title }: { axis: "x" | "y"; onDrag(delta: number): void; className: string; title: string }) {
  const start = (e: React.PointerEvent) => {
    e.preventDefault();
    let last = axis === "x" ? e.clientX : e.clientY;
    const move = (ev: PointerEvent) => {
      const cur = axis === "x" ? ev.clientX : ev.clientY;
      onDrag(cur - last);
      last = cur;
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.style.userSelect = "";
    };
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  return <div onPointerDown={start} title={title} role="separator" aria-orientation={axis === "x" ? "vertical" : "horizontal"} className={className} />;
}

class PageBoundary extends Component<{ children: ReactNode; slug: string }, { err?: string }> {
  state: { err?: string } = {};
  static getDerivedStateFromError(e: Error) {
    return { err: e.message };
  }
  componentDidUpdate(p: { slug: string }) {
    if (p.slug !== this.props.slug && this.state.err) this.setState({ err: undefined });
  }
  render() {
    if (this.state.err)
      return (
        <div className="m-4 rounded border border-red-500/50 bg-red-500/10 p-3 text-sm text-red-300">
          This view failed to render: {this.state.err}
          <button className="btn ml-3 text-xs" onClick={() => this.setState({ err: undefined })}>
            Retry
          </button>
        </div>
      );
    return this.props.children;
  }
}

const iconBtn = "flex h-7 min-w-7 items-center justify-center rounded border border-edge bg-panel-2 px-1.5 text-xs text-fg2 hover:border-accent-2 hover:text-accent-2";

/* ----------------------------------------------------------------- header */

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
    <span title={`This session and all its state are deleted automatically at ${new Date(until).toLocaleString()}`} className={ms < 3600_000 ? "text-amber-400" : ""}>
      expires in {h}h {m}m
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
        placeholder="Search tools, features, hardware…  Ctrl+K"
        aria-label="Search"
        className="w-44 rounded border border-edge bg-panel-2 px-2 py-1 text-[11px] text-fg outline-none placeholder:text-faint focus:w-64 focus:border-accent-2 sm:w-56"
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
  const [copied, setCopied] = useState(false);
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
        <code className="text-code" title="Session ID — share it to open the same switch in another tab or browser">
          {sessionId}
        </code>
        <button
          className="text-faint hover:text-accent-2"
          title="Copy session link"
          aria-label="Copy session link"
          onClick={() => {
            navigator.clipboard?.writeText(`${location.origin}${sessionPath(sessionId)}`);
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          }}
        >
          {copied ? "✓" : "⧉"}
        </button>
      </div>
      <div className="hidden items-center gap-3 text-[11px] text-muted md:flex">
        <span title={vendor.asic}>
          {vendor.asicShort} · 32×100G · {vendor.cpuShort}
        </span>
        <span className={ready ? "text-emerald-500" : "text-amber-500"}>● {ready ? "System ready" : "Booting"}</span>
        {faults.length > 0 && <span className="text-red-400">⚠ {faults.length} fault(s)</span>}
        {streams > 0 && <span className="text-cyan-500">⇶ {streams} stream(s)</span>}
        {meta && <Countdown until={meta.expiresAt} />}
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

type Dock = "terminal" | "logs" | "timeline";

export function LabShell({ sessionId, slug }: { sessionId: string; slug: string }) {
  const connect = useArch((s) => s.connect);
  const conn = useArch((s) => s.conn);
  const connDetail = useArch((s) => s.connDetail);
  const loaded = useArch((s) => s.loaded);
  const error = useArch((s) => s.error);
  const clearError = useArch((s) => s.clearError);
  const router = useRouter();
  const params = useSearchParams();
  const split = params.get("split");
  const solo = params.get("solo") === "1";
  const desktop = useIsDesktop();

  const [theme, setTheme] = useStored("lab-theme", "dark");
  const [sideCollapsed, setSideCollapsed] = useStored("lab-side-collapsed", false);
  const [inspOpen, setInspOpen] = useStored("lab-insp-open", true);
  const [inspW, setInspW] = useStored("lab-insp-w", 360);
  const [dockOpenDesk, setDockOpenDesk] = useStored("lab-dock-open", true);
  const [dockOpenMob, setDockOpenMob] = useState(false); // phones: collapsed until asked for
  const dockOpen = desktop ? dockOpenDesk : dockOpenMob;
  const setDockOpen = desktop ? setDockOpenDesk : setDockOpenMob;
  const [dockH, setDockH] = useStored("lab-dock-h", 240);
  const [dock, setDock] = useStored<Dock>("lab-dock-tab", "terminal");
  const [dockMax, setDockMax] = useState(false);
  const [maxed, setMaxed] = useState(false);
  const [splitPct, setSplitPct] = useStored("lab-split", 50);
  const [drawer, setDrawer] = useState(false);
  const [mobInsp, setMobInsp] = useState(false);
  const splitRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    connect(sessionId);
  }, [sessionId, connect]);
  useEffect(() => {
    if (!maxed) return;
    const k = (e: KeyboardEvent) => e.key === "Escape" && setMaxed(false);
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [maxed]);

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
    <PageBoundary slug={slug}>
      <Page />
    </PageBoundary>
  );

  if (conn === "gone")
    return (
      <div data-theme={theme} className="flex h-[100dvh] items-center justify-center bg-canvas p-6 text-fg">
        <div className="max-w-md rounded-lg border border-edge bg-panel p-6 text-center">
          <div className="mb-2 text-lg font-semibold">Session {connDetail === "expired" ? "expired" : connDetail === "deleted" ? "deleted" : "not found"}</div>
          <p className="mb-4 text-sm text-muted">
            {connDetail === "expired" ? "Sessions are removed automatically 24 hours after they are created." : connDetail === "deleted" ? "This session was deleted from another tab." : `There is no session with ID ${sessionId} on this server.`}
          </p>
          <Link href="/lab" className="btn-primary inline-block px-4">
            Go to the session manager
          </Link>
        </div>
      </div>
    );

  const workspace = (
    <div className="flex min-h-0 flex-1 flex-col">
      {!solo && (
        <div className="flex flex-wrap items-center gap-2 border-b border-edge bg-panel px-3 py-1.5">
          <nav className="flex min-w-0 items-center gap-1 text-[11px] text-faint" aria-label="Breadcrumb">
            <Link href="/lab" className="hover:text-accent-2">
              Lab
            </Link>
            <span>/</span>
            <span>{page?.section.title}</span>
            <span>/</span>
          </nav>
          <h1 className="text-sm font-semibold text-fg">{page?.title ?? slug}</h1>
          <span className="hidden truncate text-[11px] text-muted xl:inline">{page?.summary}</span>
          <div className="ml-auto flex items-center gap-1.5">
            {desktop && (
              <select value={split ?? ""} onChange={(e) => setSplit(e.target.value || null)} className="rounded border border-edge bg-panel-2 px-1.5 py-1 text-[11px] text-fg2" title="Split screen: show a second view beside this one" aria-label="Split screen">
                <option value="">Split view…</option>
                {PAGES.filter((p) => p.slug !== slug).map((p) => (
                  <option key={p.slug} value={p.slug}>
                    ◫ {p.title}
                  </option>
                ))}
              </select>
            )}
            {split && (
              <button className={iconBtn} onClick={() => setSplit(null)} title="Close split view">
                ✕ split
              </button>
            )}
            <button className={iconBtn} onClick={() => detach(slug)} title="Open this view in a separate browser tab (same session)" aria-label="Open in new tab">
              ↗
            </button>
            {desktop && (
              <button className={iconBtn} onClick={() => setMaxed(!maxed)} title={maxed ? "Restore (Esc)" : "Maximize workspace"} aria-label="Maximize workspace">
                {maxed ? "⤡" : "⤢"}
              </button>
            )}
            {!desktop && (
              <button className={iconBtn} onClick={() => setMobInsp(true)} title="Step and component details">
                ⓘ
              </button>
            )}
          </div>
        </div>
      )}
      <div ref={splitRef} className="flex min-h-0 flex-1">
        <div className="min-w-0 overflow-auto" style={{ flexBasis: SplitPage ? `${splitPct}%` : "100%", flexGrow: SplitPage ? 0 : 1, flexShrink: 0 }}>
          {loaded ? body : <Loading />}
        </div>
        {SplitPage && (
          <>
            <DragHandle axis="x" title="Drag to resize the split" className="w-1 shrink-0 cursor-col-resize bg-edge hover:bg-accent-2" onDrag={(d) => setSplitPct(Math.min(80, Math.max(20, splitPct + (d / (splitRef.current?.clientWidth ?? 1000)) * 100)))} />
            <div className="flex min-w-0 flex-1 flex-col">
              <div className="flex items-center gap-2 border-b border-edge bg-panel-2 px-2 py-1 text-[11px] text-muted">
                <Link href={sessionPath(sessionId, split!)} className="font-semibold text-fg hover:text-accent-2">
                  {PAGE_BY_SLUG[split!]?.title}
                </Link>
                <button className="ml-auto hover:text-accent-2" onClick={() => detach(split!)} title="Open in a new tab">
                  ↗
                </button>
                <button className="hover:text-accent-2" onClick={() => setSplit(null)} title="Close">
                  ✕
                </button>
              </div>
              <div className="min-h-0 flex-1 overflow-auto">
                {loaded ? (
                  <PageBoundary slug={split!}>
                    <SplitPage />
                  </PageBoundary>
                ) : (
                  <Loading />
                )}
              </div>
            </div>
          </>
        )}
      </div>
      <PlayerBar />
    </div>
  );

  const dockPanel = !solo && !maxed && (
    <div className={`relative flex shrink-0 flex-col border-t border-edge bg-panel ${dockMax ? "h-[70%]" : ""}`} style={dockOpen && !dockMax ? { height: dockH } : undefined}>
      {dockOpen && !dockMax && <DragHandle axis="y" title="Drag to resize" className="absolute inset-x-0 -top-1 z-20 h-2 cursor-row-resize hover:bg-accent-2/40" onDrag={(d) => setDockH(Math.min(window.innerHeight - 200, Math.max(120, dockH - d)))} />}
      <div className="flex items-center border-b border-edge">
        {(["terminal", "logs", "timeline"] as Dock[]).map((t) => (
          <button key={t} onClick={() => (setDock(t), setDockOpen(true))} className={`px-3 py-1.5 text-[11px] font-medium ${dock === t && dockOpen ? "border-b-2 border-accent-2 text-accent-2" : "text-muted hover:text-fg"}`}>
            {t === "terminal" ? "Terminal" : t === "logs" ? "System logs" : "Event timeline"}
          </button>
        ))}
        <div className="ml-auto flex items-center gap-1 pr-2">
          <button className={iconBtn} onClick={() => detach(dock === "logs" ? "logs" : dock === "timeline" ? "timeline" : "terminal")} title="Detach into a separate browser tab">
            ↗
          </button>
          {dockOpen && (
            <button className={iconBtn} onClick={() => setDockMax(!dockMax)} title={dockMax ? "Restore" : "Maximize panel"}>
              {dockMax ? "⤡" : "⤢"}
            </button>
          )}
          <button className={iconBtn} onClick={() => (setDockOpen(!dockOpen), setDockMax(false))} title={dockOpen ? "Minimize panel" : "Show panel"} aria-label="Toggle bottom panel">
            {dockOpen ? "▾" : "▴"}
          </button>
        </div>
      </div>
      {dockOpen && <div className="min-h-0 flex-1">{!loaded ? <Loading /> : dock === "terminal" ? <CliTerminal /> : dock === "logs" ? <SysLog compact /> : <EventLog compact />}</div>}
    </div>
  );

  const inspector = (
    <div className="flex h-full flex-col">
      <div className="max-h-[50%] shrink-0 overflow-auto border-b border-edge">
        <StepCard />
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <ComponentInfo openDb={() => router.push(sessionPath(sessionId, "databases"))} />
      </div>
    </div>
  );

  return (
    <div data-theme={theme} className="flex h-[100dvh] flex-col bg-canvas text-fg">
      <PlayerClock />
      {!solo && <Header sessionId={sessionId} theme={theme} setTheme={setTheme} onMenu={() => setDrawer(true)} />}
      {conn !== "open" && conn !== "idle" && (
        <div className="border-b border-amber-500/40 bg-amber-500/10 px-3 py-1 text-[11px] text-amber-500" role="status">
          {conn === "connecting" ? "Connecting to the session…" : `Connection lost — reconnecting${connDetail ? ` (${connDetail})` : ""}. The session keeps running on the server; nothing is lost.`}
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
        {!solo && !maxed && desktop && (
          <aside className="relative flex shrink-0 border-l border-edge bg-panel" style={{ width: inspOpen ? inspW : 28 }}>
            {inspOpen && <DragHandle axis="x" title="Drag to resize" className="absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize hover:bg-accent-2/40" onDrag={(d) => setInspW(Math.min(640, Math.max(260, inspW - d)))} />}
            {inspOpen ? (
              <div className="flex min-w-0 flex-1 flex-col">
                <div className="flex items-center justify-between border-b border-edge px-2 py-1">
                  <span className="panel-title">Inspector</span>
                  <button className="text-faint hover:text-accent-2" onClick={() => setInspOpen(false)} title="Hide inspector" aria-label="Hide inspector">
                    »
                  </button>
                </div>
                <div className="min-h-0 flex-1">{inspector}</div>
              </div>
            ) : (
              <button className="w-full text-[11px] text-faint hover:text-accent-2" onClick={() => setInspOpen(true)} title="Show inspector" aria-label="Show inspector">
                «
              </button>
            )}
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
