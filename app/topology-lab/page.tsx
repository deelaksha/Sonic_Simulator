"use client";
import dynamic from "next/dynamic";
import { useEffect, useRef, useState } from "react";
import { Activity, ChevronDown, ChevronUp, Database, Gauge, History, ListTree, LoaderCircle, Maximize2, Minimize2, PanelRightOpen, Radio, ScrollText, TerminalSquare, X } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { DeviceType } from "@/lib/models/device";
import { Header } from "@/components/shell/Header";
import { Destination, LeftPanel, Rail } from "@/components/shell/Rail";
import { SettingsPanel } from "@/components/shell/SettingsPanel";
import { clearLab, exportLab, importLab } from "@/components/shell/lab-files";
import { openLab } from "@/components/shell/open-lab";
import { useLabSession } from "@/components/shell/useLabSession";
import { DeviceToolbox } from "@/components/toolbox/DeviceToolbox";
import { SwitchDialog } from "@/components/toolbox/SwitchDialog";
import { TopologyCanvas } from "@/components/topology/TopologyCanvas";
import { Inspector, useHasSelection } from "@/components/inspector/Inspector";
import { TerminalTabs } from "@/components/terminal/TerminalTabs";
import { PacketTimeline } from "@/components/timeline/PacketTimeline";
import { HopCard } from "@/components/timeline/HopCard";
import { PacketClock, PacketToolbar, usePacketPlayer } from "@/components/switch3d/packetPlayer";
import { AskHost, Boundary, IconButton, MenuItem, Resizer, TabBar, useEscape, useMinWidth, useStored } from "@/components/ui/kit";

// Opened on demand, so they are not part of the first load.
const loading = () => <div className="flex h-full items-center justify-center text-muted"><LoaderCircle size={18} className="animate-spin" /></div>;
const RealisticScene = dynamic(() => import("@/components/switch3d/RealisticScene").then((m) => m.RealisticScene), { ssr: false, loading });
const DeviceView = dynamic(() => import("@/components/switch3d/DeviceView").then((m) => m.DeviceView), { ssr: false, loading });
const ConfigChangesPanel = dynamic(() => import("@/components/switch3d/ConfigChangesPanel").then((m) => m.ConfigChangesPanel), { ssr: false, loading });
const CapturePanel = dynamic(() => import("@/components/capture/CapturePanel").then((m) => m.CapturePanel), { ssr: false, loading });
const TrafficTab = dynamic(() => import("@/components/capture/TrafficTab").then((m) => m.TrafficTab), { ssr: false, loading });
const CountersPane = dynamic(() => import("@/components/dock/CountersPane").then((m) => m.CountersPane), { ssr: false, loading });
const LogsPane = dynamic(() => import("@/components/dock/LogsPane").then((m) => m.LogsPane), { ssr: false, loading });
const DatabaseExplorer = dynamic(() => import("@/components/database/DatabaseExplorer").then((m) => m.DatabaseExplorer), { ssr: false, loading });
const MissionsPanel = dynamic(() => import("@/components/inspector/MissionsPanel").then((m) => m.MissionsPanel), { ssr: false, loading });
const FeatureLibrary = dynamic(() => import("@/components/toolbox/FeatureLibrary").then((m) => m.FeatureLibrary), { ssr: false });
const LabsDialog = dynamic(() => import("@/components/cloud/LabsDialog").then((m) => m.LabsDialog), { ssr: false });
const ShareDialog = dynamic(() => import("@/components/shell/ShareDialog").then((m) => m.ShareDialog), { ssr: false });
const DiagnoseDialog = dynamic(() => import("@/components/shell/DiagnoseDialog").then((m) => m.DiagnoseDialog), { ssr: false });

/** What stands next to the terminal in the bottom panel. */
type Pane = "capture" | "traffic" | "events" | "counters" | "logs" | "database";
interface Layout {
  left: number;
  right: number;
  bottom: number;
  split: number;
  /** Show the inspector when something is selected. */
  inspector: boolean;
  /** Keep the inspector open with nothing selected too. */
  pinned?: boolean;
  /** undefined: opens by itself with the first device that is selected. */
  dock?: boolean;
}
const LAYOUT: Layout = { left: 260, right: 350, bottom: 270, split: 480, inspector: true };
const LEFT_TITLE: Record<LeftPanel, string> = { devices: "Devices", learning: "Learning", settings: "Settings" };
const PANES: { id: Pane; label: string; icon: React.ReactNode }[] = [
  { id: "capture", label: "Packet capture", icon: <Radio size={13} /> },
  { id: "traffic", label: "Traffic", icon: <Activity size={13} /> },
  { id: "events", label: "Events", icon: <ListTree size={13} /> },
  { id: "counters", label: "Counters", icon: <Gauge size={13} /> },
  { id: "logs", label: "Logs", icon: <ScrollText size={13} /> },
  { id: "database", label: "Database", icon: <Database size={13} /> },
];

const act = useLabStore.getState;

export default function LabPage() {
  const canvasMode = useLabStore((s) => s.canvasMode);
  const maximized = useLabStore((s) => s.mainMaximized);
  const deviceViewOpen = useLabStore((s) => !!s.deviceViewId);
  const hardware = useLabStore((s) => (s.deviceViewId ? s.network.devices[s.deviceViewId]?.name : undefined));
  const labName = useLabStore((s) => s.labName);
  const missionId = useLabStore((s) => s.mission?.id);
  const selectedDeviceId = useLabStore((s) => s.selectedDeviceId);
  const selectedCable = useLabStore((s) => s.selectedConnectionId);
  const selectedEventId = useLabStore((s) => s.selectedEventId);
  const terminalAsked = useLabStore((s) => s.terminalFocusNonce);
  const hasEvents = useLabStore((s) => s.events.length > 0);
  const changes = useLabStore((s) => s.configChanges.length);
  const canUndo = useLabStore((s) => s.past.length > 0);
  const canRedo = useLabStore((s) => s.future.length > 0);
  const empty = useLabStore((s) => !Object.keys(s.network.devices).length);
  const hasSelection = useHasSelection();

  const session = useLabSession();
  const [stored, setLayout] = useStored<Partial<Layout>>("lab-layout", {});
  const layout = { ...LAYOUT, ...stored };
  const size = (patch: Partial<Layout>) => setLayout({ ...stored, ...patch });
  const [theme, setTheme] = useStored<"dark" | "light">("lab-theme", "dark");
  const [labels, setLabels] = useStored<boolean | null>("lab-cable-labels", null);
  const [left, setLeft] = useState<LeftPanel | null>(null);
  const [pane, setPane] = useState<Pane | null>(null);
  const paneTouched = useRef(false);
  const [dialog, setDialog] = useState<"features" | "labs" | "share" | "diagnose" | null>(null);
  const [newSwitch, setNewSwitch] = useState<{ position?: { x: number; y: number } } | null>(null);
  const [showChanges, setShowChanges] = useState(false);
  const [followed, setFollowed] = useState<{ id: number }>(); // a change to show in the database panel
  const wide = useMinWidth(1024); // side panels next to the canvas; below, they open over it
  const [drawer, setDrawer] = useState(false); // the inspector on a small screen
  const inspector = wide ? (hasSelection && layout.inspector) || !!layout.pinned : hasSelection && drawer;
  const showInspector = (on: boolean) => (wide ? size(on ? { inspector: true } : { inspector: false, pinned: false }) : setDrawer(on));
  const dock = !!layout.dock;
  const player = usePacketPlayer();

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    return () => void delete document.documentElement.dataset.theme;
  }, [theme]);
  useEffect(() => {
    document.title = `${hardware ? `${hardware} hardware, ` : ""}${labName} - SONiC Network Lab`; // several tabs of one lab must be told apart
  }, [hardware, labName]);
  useEffect(() => {
    if (missionId) setLeft("learning");
  }, [missionId]);
  useEffect(() => {
    if (selectedDeviceId && wide && layout.dock === undefined) size({ dock: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDeviceId]);
  const askedBefore = useRef(terminalAsked);
  useEffect(() => {
    if (terminalAsked === askedBefore.current) return;
    askedBefore.current = terminalAsked;
    if (!wide) setPane(null);
    size({ dock: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminalAsked]);
  // "Trace this packet" must show the result, whatever was open.
  useEffect(() => {
    if (selectedEventId && !(wide ? layout.inspector : drawer)) showInspector(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedEventId]);
  // The first packets: show what happened, unless the user already chose what to see there.
  useEffect(() => {
    if (hasEvents && wide && !paneTouched.current) setPane("events");
  }, [hasEvents, wide]);

  const showPane = (p: Pane | null) => {
    paneTouched.current = true;
    setPane(p);
    if (!dock) size({ dock: true });
  };
  const go = (d: Destination) => (d === "features" || d === "labs" ? setDialog(d) : setLeft(left === d ? null : d));
  const save = () => void act().saveToCloud();
  const removeSelected = () => {
    if (selectedDeviceId) act().removeDevice(selectedDeviceId);
    else if (selectedCable) act().disconnect(selectedCable);
  };

  useEscape(() => setLeft(null), !wide && !!left && !dialog);
  useEscape(() => setShowChanges(false), showChanges);
  useEscape(() => act().setMainMaximized(false), maximized && !dialog && !deviceViewOpen);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "s") return e.preventDefault(), void act().saveToCloud();
      const t = e.target as HTMLElement;
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) && !t.getAttribute("aria-label")?.startsWith("Terminal of")) return;
      if (k === "z") (e.preventDefault(), e.shiftKey ? act().redo() : act().undo());
      else if (k === "y") (e.preventDefault(), act().redo());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const menus: { label: string; items: MenuItem[] }[] = [
    {
      label: "File",
      items: [
        { label: "New lab", run: () => void openLab(() => act().newLab()) },
        { label: "Open the sample lab", run: () => void openLab(() => act().loadSample()) },
        { label: "Open…", run: () => setDialog("labs") },
        null,
        { label: "Save", keys: "Ctrl+S", run: save },
        { label: "Import a file…", run: () => importLab((text) => session.setProblem({ text })) },
        { label: "Export to a file", disabled: empty, run: exportLab },
        null,
        { label: "Clear the canvas…", disabled: empty, danger: true, run: () => void clearLab() },
      ],
    },
    {
      label: "Edit",
      items: [
        { label: "Undo", keys: "Ctrl+Z", disabled: !canUndo, run: () => act().undo() },
        { label: "Redo", keys: "Ctrl+Shift+Z", disabled: !canRedo, run: () => act().redo() },
        null,
        { label: "Delete the selection", keys: "Del", disabled: !selectedDeviceId && !selectedCable, run: removeSelected },
      ],
    },
    {
      label: "View",
      items: [
        { label: "Topology", checked: canvasMode === "topology", run: () => (act().closeDeviceView(), act().setCanvasMode("topology")) },
        { label: "Realistic", checked: canvasMode === "realistic", run: () => (act().closeDeviceView(), act().setCanvasMode("realistic")) },
        { label: "Full screen", checked: maximized, run: () => act().setMainMaximized(!maximized) },
        null,
        { label: "Inspector", checked: inspector, run: () => (inspector ? showInspector(false) : wide && !hasSelection ? size({ pinned: true }) : showInspector(true)) },
        { label: "Bottom panel", checked: dock, run: () => size({ dock: !dock }) },
        { label: "Light theme", checked: theme === "light", run: () => setTheme(theme === "light" ? "dark" : "light") },
        { label: "Reset the layout", run: () => setLayout({}) },
      ],
    },
  ];

  const addDevice = (type: DeviceType, position?: { x: number; y: number }) => (type === "switch" ? setNewSwitch({ position }) : void act().addDevice(type, position));
  const paneBody = pane && (
    <Boundary key={pane} name="This panel">
      {pane === "capture" ? <CapturePanel /> : pane === "traffic" ? <TrafficTab /> : pane === "events" ? <PacketTimeline /> : pane === "counters" ? <CountersPane /> : pane === "logs" ? <LogsPane /> : <DatabaseExplorer change={followed} />}
    </Boundary>
  );
  const collapse = (
    <IconButton label="Hide the bottom panel" onClick={() => size({ dock: false })} className="!h-7">
      <ChevronDown size={15} />
    </IconButton>
  );
  const bar = "flex items-center gap-1.5 rounded px-2 py-1 text-xs font-medium text-muted hover:bg-panel-3 hover:text-fg";

  return (
    <div className="flex h-[100dvh] flex-col overflow-hidden bg-canvas font-sans text-fg">
      {/* For readers that do not run JavaScript, such as an AI's browser tool: where a lab can be read as text. */}
      <noscript>
        <p className="p-3 text-sm">
          This lab runs in the browser and needs JavaScript. To read a lab without it, its owner presses Diagnose, then &quot;Share and make a link&quot;: the link is /report/&lt;session id&gt;, a plain page with the topology, the configuration and the state of every device. The same as JSON: /api/diagnose/&lt;session id&gt;?format=json.
        </p>
      </noscript>
      {!maximized && <Header menus={menus} tabs={session.peers} onShare={() => setDialog("share")} onDiagnose={() => setDialog("diagnose")} onTraffic={() => showPane("traffic")} />}
      {session.problem && (
        <div role="alert" className="flex items-center gap-2 border-b border-warn/40 bg-warn/10 px-3 py-1.5 text-xs text-amber-300">
          <span className="flex-1">{session.problem.text}</span>
          {session.problem.retry && (
            <button className="btn text-xs" onClick={() => void session.open(session.problem!.retry!)}>
              Try again
            </button>
          )}
          <IconButton label="Dismiss" onClick={() => session.setProblem(null)} className="!h-6">
            <X size={13} />
          </IconButton>
        </div>
      )}

      <div className="relative flex min-h-0 flex-1">
        {!maximized && <Rail open={dialog === "features" || dialog === "labs" ? dialog : left} onGo={go} />}
        {!maximized && left && (
          <>
            <aside aria-label={LEFT_TITLE[left]} style={{ width: wide ? layout.left : undefined }} className={`flex shrink-0 flex-col border-r border-edge bg-panel ${wide ? "" : "absolute inset-y-0 left-[60px] z-50 w-[min(320px,calc(100vw-60px))] shadow-2xl"}`}>
              <div className="flex h-9 shrink-0 items-center border-b border-edge pl-3 pr-1">
                <h2 className="text-xs font-semibold">{LEFT_TITLE[left]}</h2>
                <IconButton label={`Close ${LEFT_TITLE[left]}`} onClick={() => setLeft(null)} className="ml-auto !h-7">
                  <X size={14} />
                </IconButton>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto">
                <Boundary key={left} name={LEFT_TITLE[left]}>
                  {left === "devices" ? <DeviceToolbox onAdd={(t) => addDevice(t)} /> : left === "learning" ? <MissionsPanel /> : <SettingsPanel theme={theme} setTheme={setTheme} onReset={() => setLayout({})} />}
                </Boundary>
              </div>
            </aside>
            {wide && <Resizer axis="x" sign={1} size={layout.left} min={220} max={() => 520} onChange={(v) => size({ left: v })} label="Resize the left panel" className="-ml-1 w-1" />}
          </>
        )}

        <main className="flex min-w-0 flex-1 flex-col">
          <div className="relative flex min-h-0 flex-1">
            <section className="relative min-w-0 flex-1 overflow-hidden" aria-label="Workspace">
              <Boundary name="The canvas">
                {canvasMode === "realistic" ? (
                  <RealisticScene onEdit={() => showInspector(true)} />
                ) : (
                  <TopologyCanvas onFeatures={() => setDialog("features")} onDevices={() => setLeft("devices")} onDropDevice={addDevice} onEdit={() => showInspector(true)} labels={labels} setLabels={setLabels} loading={session.loading} />
                )}
              </Boundary>
              {deviceViewOpen && <DeviceView />}
              {session.loading && (
                <div role="status" className="absolute inset-0 z-20 flex items-center justify-center gap-2 bg-canvas text-xs text-muted">
                  <LoaderCircle size={16} className="animate-spin" /> Opening the lab…
                </div>
              )}
              <div className="pointer-events-none absolute inset-x-2 top-2 z-40 flex flex-wrap items-start justify-between gap-2 lg:flex-nowrap [&>*]:pointer-events-auto">
                {!deviceViewOpen && (
                  <div className="flex h-8 shrink-0 items-center rounded-md border border-edge bg-panel/95 p-0.5 text-[11px] shadow" role="group" aria-label="View">
                    {(["topology", "realistic"] as const).map((m) => (
                      <button key={m} onClick={() => act().setCanvasMode(m)} aria-pressed={canvasMode === m} className={`h-full rounded px-2.5 font-medium ${canvasMode === m ? "bg-accent-2/15 text-accent-2" : "text-muted hover:text-fg"}`}>
                        {m === "topology" ? "Topology" : "Realistic"}
                      </button>
                    ))}
                  </div>
                )}
                {!deviceViewOpen && <PacketToolbar p={player} />}
                <div className="ml-auto flex h-8 shrink-0 items-center rounded-md border border-edge bg-panel/95 p-0.5 shadow">
                  <IconButton label={`Configuration changes (${changes})`} active={showChanges} onClick={() => setShowChanges(!showChanges)} className="!h-7">
                    <History size={14} />
                    {changes > 0 && <span className="text-[10.5px] tabular-nums">{changes}</span>}
                  </IconButton>
                  <IconButton label={maximized ? "Leave full screen (Esc)" : "Full screen"} onClick={() => act().setMainMaximized(!maximized)} className="!h-7">
                    {maximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                  </IconButton>
                </div>
              </div>
              {showChanges && (
                <div role="region" aria-label="Configuration changes" className="absolute right-2 top-12 z-40 flex h-[min(420px,calc(100%-56px))] w-[min(400px,calc(100%-16px))] flex-col overflow-hidden rounded-md border border-edge bg-panel shadow-xl">
                  <div className="flex h-9 shrink-0 items-center border-b border-edge pl-3 pr-1">
                    <h2 className="text-xs font-semibold">Configuration changes</h2>
                    <IconButton label="Close the configuration changes" onClick={() => setShowChanges(false)} className="ml-auto !h-7">
                      <X size={14} />
                    </IconButton>
                  </div>
                  <div className="min-h-0 flex-1">
                    <ConfigChangesPanel
                      onFollow={(c) => {
                        act().selectDevice(c.deviceId);
                        setFollowed({ id: c.id });
                        setShowChanges(false);
                        showPane("database");
                      }}
                    />
                  </div>
                </div>
              )}
              {hasSelection && !inspector && (
                <button onClick={() => showInspector(true)} title="Show the inspector" aria-label="Show the inspector" className="absolute right-0 top-1/2 z-40 -translate-y-1/2 rounded-l-md border border-r-0 border-edge bg-panel px-1 py-3 text-muted shadow hover:text-fg">
                  <PanelRightOpen size={15} />
                </button>
              )}
              {/* bottom right: the corner the devices use least, and the canvas fits them away from it */}
              {!deviceViewOpen && player.hops.length > 0 && (
                <div className="absolute bottom-14 left-3 right-3 z-30 flex justify-end sm:bottom-3 sm:left-auto">
                  <HopCard p={player} />
                </div>
              )}
              <PacketClock />
            </section>
            {inspector && (
              <>
                {wide && <Resizer axis="x" sign={-1} size={layout.right} min={300} max={() => Math.min(680, window.innerWidth - 560)} onChange={(v) => size({ right: v })} label="Resize the inspector" className="-mr-1 w-1" />}
                <aside aria-label="Inspector" style={{ width: wide ? layout.right : undefined }} className={`shrink-0 border-l border-edge bg-panel ${wide ? "" : "absolute inset-y-0 right-0 z-40 w-[min(380px,100%)] shadow-2xl"}`}>
                  <Inspector onClose={() => showInspector(false)} pinned={!!layout.pinned} onPin={wide ? () => size({ pinned: !layout.pinned, inspector: true }) : undefined} />
                </aside>
              </>
            )}
          </div>

          {/* The terminals stay mounted while the panel is closed, so their tabs and input are kept. */}
          {dock && <Resizer axis="y" sign={-1} size={layout.bottom} min={130} max={() => window.innerHeight - 220} onChange={(v) => size({ bottom: v })} label="Resize the bottom panel" className="-mb-1 h-1" />}
          {!dock && (
            <div className="flex h-9 shrink-0 items-center gap-0.5 overflow-x-auto border-t border-edge bg-panel px-1.5 [scrollbar-width:none]" aria-label="Bottom panel" role="group">
              <button className={bar} onClick={() => (wide ? size({ dock: true }) : showPane(null))}>
                <TerminalSquare size={13} /> Terminal
              </button>
              {PANES.map((p) => (
                <button key={p.id} className={bar} onClick={() => showPane(p.id)}>
                  {p.icon} <span className="whitespace-nowrap">{p.label}</span>
                </button>
              ))}
              <IconButton label="Show the bottom panel" onClick={() => size({ dock: true })} className="ml-auto !h-7 shrink-0">
                <ChevronUp size={15} />
              </IconButton>
            </div>
          )}
          <div style={{ height: layout.bottom }} className={`${dock ? "flex" : "hidden"} max-h-[60%] shrink-0 flex-col border-t border-edge bg-panel [@media(max-height:480px)]:max-h-[52%]`} data-testid="dock">
            {!wide && dock && <TabBar<Pane | "terminal"> label="Bottom panel" value={pane ?? "terminal"} onChange={(t) => showPane(t === "terminal" ? null : t)} tabs={[{ id: "terminal", label: "Terminal", icon: <TerminalSquare size={13} /> }, ...PANES]} right={collapse} />}
            <div className="flex min-h-0 flex-1">
              <section aria-label="Terminals" className={`min-w-0 flex-1 ${!wide && pane ? "hidden" : ""}`}>
                <TerminalTabs
                  right={
                    wide &&
                    !pane && (
                      <>
                        {PANES.map((p) => (
                          <button key={p.id} className={bar} title={p.label} onClick={() => showPane(p.id)}>
                            {p.icon} <span className="sr-only xl:not-sr-only">{p.label}</span>
                          </button>
                        ))}
                        {collapse}
                      </>
                    )
                  }
                />
              </section>
              {pane && wide && <Resizer axis="x" sign={-1} size={layout.split} min={320} max={() => window.innerWidth - 480} onChange={(v) => size({ split: v })} label="Resize the panel next to the terminal" className="-mr-1 w-1" />}
              {pane && (
                <section aria-label="Packets, traffic and databases" style={{ width: wide ? layout.split : "100%" }} className="flex shrink-0 flex-col border-l border-edge">
                  {wide && (
                    <TabBar<Pane>
                      label="Packets, traffic and databases"
                      value={pane}
                      onChange={showPane}
                      tabs={PANES.map(({ id, label }) => ({ id, label }))}
                      right={
                        <>
                          <IconButton label="Close this side" onClick={() => showPane(null)} className="!h-7">
                            <X size={14} />
                          </IconButton>
                          {collapse}
                        </>
                      }
                    />
                  )}
                  <div className="min-h-0 flex-1">{paneBody}</div>
                </section>
              )}
            </div>
          </div>
        </main>
      </div>

      {dialog === "features" && <FeatureLibrary onClose={() => setDialog(null)} />}
      {dialog === "labs" && <LabsDialog onClose={() => setDialog(null)} />}
      {dialog === "share" && <ShareDialog onClose={() => setDialog(null)} />}
      {dialog === "diagnose" && <DiagnoseDialog onClose={() => setDialog(null)} />}
      {newSwitch && <SwitchDialog {...newSwitch} onClose={() => setNewSwitch(null)} />}
      <AskHost />
    </div>
  );
}
