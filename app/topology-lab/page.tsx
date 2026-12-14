"use client";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useState } from "react";
import { Database, History, ListTree, LoaderCircle, Maximize2, Minimize2, TerminalSquare, X } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { Header } from "@/components/shell/Header";
import { LeftPanel, Rail } from "@/components/shell/Rail";
import { SettingsPanel } from "@/components/shell/SettingsPanel";
import { useLabSession } from "@/components/shell/useLabSession";
import { DeviceToolbox } from "@/components/toolbox/DeviceToolbox";
import { SonicFeaturePanel } from "@/components/toolbox/SonicFeaturePanel";
import { TopologyCanvas } from "@/components/topology/TopologyCanvas";
import { Inspector, InspectorTab } from "@/components/inspector/Inspector";
import { TerminalTabs } from "@/components/terminal/TerminalTabs";
import { PacketTimeline } from "@/components/timeline/PacketTimeline";
import { PacketClock, PacketToolbar, usePacketPlayer } from "@/components/switch3d/packetPlayer";
import { Boundary, IconButton, Resizer, TabBar, useEscape, useMinWidth, useStored } from "@/components/ui/kit";

// Opened on demand, so they are not part of the first load.
const loading = () => <div className="flex h-full items-center justify-center text-muted"><LoaderCircle size={18} className="animate-spin" /></div>;
const RealisticScene = dynamic(() => import("@/components/switch3d/RealisticScene").then((m) => m.RealisticScene), { ssr: false, loading });
const DeviceView = dynamic(() => import("@/components/switch3d/DeviceView").then((m) => m.DeviceView), { ssr: false, loading });
const ConfigChangesPanel = dynamic(() => import("@/components/switch3d/ConfigChangesPanel").then((m) => m.ConfigChangesPanel), { ssr: false, loading });
const DatabaseExplorer = dynamic(() => import("@/components/database/DatabaseExplorer").then((m) => m.DatabaseExplorer), { ssr: false, loading });
const MissionsPanel = dynamic(() => import("@/components/inspector/MissionsPanel").then((m) => m.MissionsPanel), { ssr: false, loading });
const LabsDialog = dynamic(() => import("@/components/cloud/LabsDialog").then((m) => m.LabsDialog), { ssr: false });
const DiagnoseDialog = dynamic(() => import("@/components/shell/DiagnoseDialog").then((m) => m.DiagnoseDialog), { ssr: false });

type Dock = "terminal" | "packets" | "database" | "changes";
interface Layout {
  left: number;
  right: number;
  bottom: number;
  split: number;
  inspector: boolean;
}
const LAYOUT: Layout = { left: 280, right: 360, bottom: 290, split: 460, inspector: true };
const LEFT_TITLE: Record<LeftPanel, string> = { devices: "Device library", features: "Feature labs", learning: "Learning", settings: "Settings" };

export default function LabPage() {
  const canvasMode = useLabStore((s) => s.canvasMode);
  const maximized = useLabStore((s) => s.mainMaximized);
  const deviceViewOpen = useLabStore((s) => !!s.deviceViewId);
  const missionId = useLabStore((s) => s.mission?.id);
  const selectedEventId = useLabStore((s) => s.selectedEventId);
  const changes = useLabStore((s) => s.configChanges.length);
  const act = useLabStore.getState;

  const session = useLabSession();
  const [stored, setLayout] = useStored<Partial<Layout>>("lab-layout", {});
  const layout = { ...LAYOUT, ...stored };
  const size = (patch: Partial<Layout>) => setLayout({ ...stored, ...patch });
  const [theme, setTheme] = useStored<"dark" | "light">("lab-theme", "dark");
  const [left, setLeft] = useState<LeftPanel | null>(null);
  const [tab, setTab] = useState<InspectorTab>("device");
  const [dock, setDock] = useState<Dock>("packets");
  const [dialog, setDialog] = useState<"labs" | "diagnose" | null>(null);
  const wide = useMinWidth(1024); // side panels next to the canvas; below, they open over it
  const [drawer, setDrawer] = useState(false); // the inspector on a small screen
  const inspector = wide ? layout.inspector : drawer;
  const showInspector = useCallback((on: boolean) => (wide ? setLayout({ ...stored, inspector: on }) : setDrawer(on)), [wide, stored, setLayout]);
  const player = usePacketPlayer();

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    return () => void delete document.documentElement.dataset.theme;
  }, [theme]);
  useEffect(() => {
    if (missionId) setLeft("learning");
  }, [missionId]);
  // "Trace this packet" must show the result, whatever was open.
  useEffect(() => {
    if (selectedEventId && wide && !layout.inspector) showInspector(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedEventId]);

  useEscape(() => act().setMainMaximized(false), maximized && !dialog && !deviceViewOpen);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) && !t.getAttribute("aria-label")?.startsWith("Terminal of");
      if (typing || !(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "z") (e.preventDefault(), e.shiftKey ? act().redo() : act().undo());
      else if (k === "y") (e.preventDefault(), act().redo());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [act]);

  const dockTabs = [
    { id: "packets" as const, label: "Packets", icon: <ListTree size={13} /> },
    { id: "database" as const, label: "Database", icon: <Database size={13} /> },
    { id: "changes" as const, label: "Config changes", icon: <History size={13} />, badge: changes },
  ];
  const dockBody = (d: Dock) => (
    <Boundary key={d} name="This panel">
      {d === "packets" ? <PacketTimeline /> : d === "database" ? <DatabaseExplorer /> : d === "changes" ? <ConfigChangesPanel /> : <TerminalTabs />}
    </Boundary>
  );
  const maxButton = (
    <IconButton label={maximized ? "Leave full screen (Esc)" : "Full screen"} onClick={() => act().setMainMaximized(!maximized)} className="!h-7">
      {maximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
    </IconButton>
  );

  return (
    <div className="flex h-[100dvh] flex-col overflow-hidden bg-canvas font-sans text-fg">
      {!maximized && (
        <Header
          theme={theme}
          setTheme={setTheme}
          onDiagnose={() => setDialog("diagnose")}
          inspector={inspector}
          toggleInspector={() => showInspector(!inspector)}
          tabs={session.peers}
          onTraffic={() => {
            setTab("traffic");
            showInspector(true);
          }}
        />
      )}
      {session.problem && (
        <div role="alert" className="flex items-center gap-2 border-b border-warn/40 bg-warn/10 px-3 py-1.5 text-xs text-amber-300">
          <span className="flex-1">{session.problem}</span>
          <IconButton label="Dismiss" onClick={session.dismiss} className="!h-6">
            <X size={13} />
          </IconButton>
        </div>
      )}

      <div className="relative flex min-h-0 flex-1">
        {!maximized && (
          <Rail
            panel={left}
            setPanel={setLeft}
            onLabs={() => setDialog("labs")}
            databaseOpen={dock === "database"}
            onDatabase={() => setDock(dock === "database" ? "packets" : "database")}
          />
        )}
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
                  {left === "devices" ? <DeviceToolbox /> : left === "features" ? <SonicFeaturePanel /> : left === "learning" ? <MissionsPanel /> : <SettingsPanel theme={theme} setTheme={setTheme} onReset={() => setLayout({})} />}
                </Boundary>
              </div>
            </aside>
            {wide && <Resizer axis="x" sign={1} size={layout.left} min={220} max={() => 520} onChange={(v) => size({ left: v })} label="Resize the left panel" className="-ml-1 w-1" />}
          </>
        )}

        <main className="flex min-w-0 flex-1 flex-col">
          <div className="relative flex min-h-0 flex-1">
            <section className="relative min-w-0 flex-1 overflow-hidden" aria-label="Workspace">
              <Boundary name="The canvas">{canvasMode === "realistic" ? <RealisticScene /> : <TopologyCanvas onOpenLabs={() => setDialog("labs")} onOpenDevices={() => setLeft("devices")} />}</Boundary>
              {session.loading && (
                <div className="absolute inset-0 z-20 flex items-center justify-center gap-2 bg-canvas text-xs text-muted">
                  <LoaderCircle size={16} className="animate-spin" /> Opening the lab…
                </div>
              )}
              <div className="pointer-events-none absolute inset-x-2 top-2 z-30 flex flex-wrap items-start justify-between gap-2 [&>*]:pointer-events-auto">
                <div className="flex h-8 items-center rounded-md border border-edge bg-panel/95 p-0.5 text-[11px] shadow" role="group" aria-label="View">
                  {(["topology", "realistic"] as const).map((m) => (
                    <button key={m} onClick={() => act().setCanvasMode(m)} aria-pressed={canvasMode === m} className={`h-full rounded px-2.5 font-medium ${canvasMode === m ? "bg-accent-2/15 text-accent-2" : "text-muted hover:text-fg"}`}>
                      {m === "topology" ? "Topology" : "Realistic"}
                    </button>
                  ))}
                </div>
                {canvasMode === "topology" && <PacketToolbar p={player} />}
                <div className="flex h-8 items-center rounded-md border border-edge bg-panel/95 p-0.5 shadow">{maxButton}</div>
              </div>
              {deviceViewOpen && <DeviceView />}
              <PacketClock />
            </section>
            {inspector && (
              <>
                {wide && <Resizer axis="x" sign={-1} size={layout.right} min={300} max={() => Math.min(680, window.innerWidth - 560)} onChange={(v) => size({ right: v })} label="Resize the inspector" className="-mr-1 w-1" />}
                <aside aria-label="Inspector" style={{ width: wide ? layout.right : undefined }} className={`shrink-0 border-l border-edge bg-panel ${wide ? "" : "absolute inset-y-0 right-0 z-40 w-[min(380px,100%)] shadow-2xl"}`}>
                  <Inspector tab={tab} setTab={setTab} />
                </aside>
              </>
            )}
          </div>

          <Resizer axis="y" sign={-1} size={layout.bottom} min={130} max={() => window.innerHeight - 220} onChange={(v) => size({ bottom: v })} label="Resize the bottom panel" className="-mb-1 h-1" />
          <div style={{ height: layout.bottom, maxHeight: "60%" }} className="flex shrink-0 border-t border-edge bg-panel" data-testid="dock">
            {wide ? (
              <>
                <section aria-label="Terminals" className="min-w-0 flex-1">
                  <TerminalTabs />
                </section>
                <Resizer axis="x" sign={-1} size={layout.split} min={320} max={() => window.innerWidth - 480} onChange={(v) => size({ split: v })} label="Resize the packet panel" className="-mr-1 w-1" />
                <section aria-label="Packets and databases" style={{ width: layout.split }} className="flex shrink-0 flex-col border-l border-edge">
                  <TabBar<Dock> label="Packets and databases" value={dock === "terminal" ? "packets" : dock} onChange={setDock} tabs={dockTabs} />
                  <div className="min-h-0 flex-1">{dockBody(dock === "terminal" ? "packets" : dock)}</div>
                </section>
              </>
            ) : (
              <section className="flex min-w-0 flex-1 flex-col">
                <TabBar<Dock> label="Bottom panel" value={dock} onChange={setDock} tabs={[{ id: "terminal", label: "Terminal", icon: <TerminalSquare size={13} /> }, ...dockTabs]} />
                <div className="min-h-0 flex-1">{dockBody(dock)}</div>
              </section>
            )}
          </div>
        </main>
      </div>

      {dialog === "labs" && <LabsDialog onClose={() => setDialog(null)} />}
      {dialog === "diagnose" && <DiagnoseDialog onClose={() => setDialog(null)} />}
    </div>
  );
}
