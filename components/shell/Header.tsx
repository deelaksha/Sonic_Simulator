"use client";
import { useEffect, useState } from "react";
import { Copy, Moon, Network, PanelRight, Redo2, Save, Square, Stethoscope, Sun, Undo2 } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { IconButton } from "@/components/ui/kit";
import { SaveStatus } from "./SaveStatus";

export function Header({ theme, setTheme, onDiagnose, inspector, toggleInspector, tabs, onTraffic }: { theme: "dark" | "light"; setTheme(t: "dark" | "light"): void; onDiagnose(): void; inspector: boolean; toggleInspector(): void; tabs: number; onTraffic(): void }) {
  const labName = useLabStore((s) => s.labName);
  const id = useLabStore((s) => s.currentSessionId);
  const canUndo = useLabStore((s) => s.past.length > 0);
  const canRedo = useLabStore((s) => s.future.length > 0);
  const saving = useLabStore((s) => s.cloudSyncStatus === "saving");
  const traffic = useLabStore((s) => s.traffic);
  const act = useLabStore.getState;
  const [name, setName] = useState(labName);
  const [copied, setCopied] = useState(false);
  const [mounted, setMounted] = useState(false); // the session ID is made in the browser, not on the server
  useEffect(() => setName(labName), [labName]);
  useEffect(() => setMounted(true), []);

  return (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b border-edge bg-panel px-2 sm:px-3">
      <div className="flex shrink-0 items-center gap-2 pr-1">
        <span className="flex h-7 w-7 items-center justify-center rounded-md bg-accent-2/15 text-accent-2">
          <Network size={17} />
        </span>
        <span className="hidden text-sm font-semibold xl:inline">SONiC Network Lab</span>
      </div>
      <span className="hidden h-5 w-px bg-edge sm:block" />
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={() => useLabStore.setState({ labName: name.trim() || "Untitled Lab" })}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        maxLength={120}
        aria-label="Lab name"
        title="Lab name"
        className="min-w-0 max-w-[16rem] flex-1 truncate rounded-md border border-transparent bg-transparent px-2 py-1 text-sm font-medium text-fg hover:border-edge focus:border-accent-2 focus:bg-panel-2 sm:flex-initial sm:basis-56"
      />
      {mounted && id && (
        <button
          onClick={async () => {
            await navigator.clipboard?.writeText(id);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
          title={`Session ID: ${id}\nClick to copy. Anyone who has it can open the saved lab.`}
          className="hidden shrink-0 items-center gap-1 rounded-md border border-edge px-1.5 py-1 font-mono text-[10.5px] text-muted hover:text-fg md:flex"
          data-testid="session-id"
          data-session={id}
        >
          {copied ? "copied" : `#${id.slice(-6)}`} <Copy size={11} />
        </button>
      )}
      <SaveStatus />
      {tabs > 0 && (
        <span className="hidden shrink-0 rounded-full bg-panel-3 px-2 py-0.5 text-[10.5px] text-fg2 lg:inline" title="This lab is open in more than one tab; they stay in step">
          {tabs + 1} tabs
        </span>
      )}

      <div className="ml-auto flex shrink-0 items-center gap-0.5">
        {traffic?.running && (
          <span className="mr-1 flex items-center gap-1 rounded-md bg-ok/15 pl-2 text-[11px] text-green-300">
            <button onClick={onTraffic} className="tabular-nums" title="Show the traffic generator">
              {traffic.sent} pkts
            </button>
            <IconButton label="Stop traffic" onClick={() => act().stopTraffic()} className="!h-7">
              <Square size={11} className="fill-current" />
            </IconButton>
          </span>
        )}
        <IconButton label="Undo (Ctrl+Z)" onClick={() => act().undo()} disabled={!canUndo}>
          <Undo2 size={16} />
        </IconButton>
        <IconButton label="Redo (Ctrl+Shift+Z)" onClick={() => act().redo()} disabled={!canRedo}>
          <Redo2 size={16} />
        </IconButton>
        <IconButton label="Find out why something fails, and get a report to share" onClick={onDiagnose}>
          <Stethoscope size={16} />
          <span className="hidden lg:inline">Diagnose</span>
        </IconButton>
        <IconButton label={theme === "dark" ? "Use the light theme" : "Use the dark theme"} onClick={() => setTheme(theme === "dark" ? "light" : "dark")} className="hidden sm:flex">
          {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
        </IconButton>
        <IconButton label={inspector ? "Hide the inspector" : "Show the inspector"} active={inspector} onClick={toggleInspector}>
          <PanelRight size={16} />
        </IconButton>
        <button
          onClick={() => act().saveToCloud()}
          disabled={saving}
          title="Save this lab in the cloud, so it can be opened on another computer with its session ID"
          className="ml-1 flex h-8 items-center gap-1.5 rounded-md bg-accent px-2.5 text-xs font-semibold text-white hover:bg-accent/85 disabled:opacity-60"
        >
          <Save size={14} /> <span className="hidden sm:inline">Save</span>
        </button>
      </div>
    </header>
  );
}
