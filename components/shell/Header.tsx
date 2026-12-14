"use client";
import { useEffect, useState } from "react";
import { Network, Settings, Share2, Square, Stethoscope } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { IconButton, MenuBar, MenuItem } from "@/components/ui/kit";
import { SaveStatus } from "./SaveStatus";

interface Props {
  menus: { label: string; items: MenuItem[] }[];
  tabs: number;
  onShare(): void;
  onDiagnose(): void;
  onTraffic(): void;
  settings: boolean;
  onSettings(): void;
}

export function Header({ menus, tabs, onShare, onDiagnose, onTraffic, settings, onSettings }: Props) {
  const labName = useLabStore((s) => s.labName);
  const id = useLabStore((s) => s.currentSessionId);
  const traffic = useLabStore((s) => s.traffic);
  const [name, setName] = useState(labName);
  const shared = useLabStore((s) => s.inCloud && s.access !== "private");
  const [mounted, setMounted] = useState(false); // the session ID is made in the browser, not on the server
  useEffect(() => setName(labName), [labName]);
  useEffect(() => setMounted(true), []);

  return (
    <header className="flex h-11 shrink-0 items-center gap-1 border-b border-edge bg-panel px-2 sm:gap-2 sm:px-3">
      <Network size={18} className="hidden shrink-0 text-accent-2 sm:block" aria-hidden />
      <span className="hidden shrink-0 text-sm font-semibold lg:inline">SONiC Network Lab</span>
      <MenuBar menus={menus} />
      <span className="hidden h-5 w-px bg-edge sm:block" />
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={() => useLabStore.setState({ labName: name.trim() || "Untitled Lab" })}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        maxLength={120}
        aria-label="Lab name"
        title="Lab name"
        className="min-w-0 max-w-[18rem] flex-1 truncate rounded-md border border-transparent bg-transparent px-2 py-1 text-sm font-medium text-fg hover:border-edge focus:border-accent-2 focus:bg-panel-2"
      />
      {mounted && id && (
        <button
          onClick={onShare}
          title={`${shared ? "Shared: anybody with the link can open this lab" : "Private: only this browser can open this lab"}\nSession ID: ${id}`}
          aria-label="Share"
          className={`flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11px] hover:bg-panel-3 hover:text-fg ${shared ? "text-accent-2" : "text-muted"}`}
          data-testid="session-id"
          data-session={id}
        >
          <Share2 size={13} /> <span className="hidden md:inline">{shared ? "Shared" : "Share"}</span>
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
          <span className="mr-1 flex items-center rounded-md bg-ok/15 pl-2 text-[11px] text-green-300">
            <button onClick={onTraffic} className="tabular-nums" title="Show the traffic generator">
              {traffic.sent} <span className="hidden sm:inline">packets sent</span>
            </button>
            <IconButton label="Stop traffic" onClick={() => useLabStore.getState().stopTraffic()} className="!h-7">
              <Square size={11} className="fill-current" />
            </IconButton>
          </span>
        )}
        <IconButton label="Diagnose: find out why something fails, and get a report to share" onClick={onDiagnose}>
          <Stethoscope size={16} />
          <span className="hidden xl:inline">Diagnose</span>
        </IconButton>
        <IconButton label="Settings" active={settings} onClick={onSettings}>
          <Settings size={16} />
        </IconButton>
      </div>
    </header>
  );
}
