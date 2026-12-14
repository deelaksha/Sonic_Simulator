"use client";
/** Left navigation: one place for every destination. */
import Link from "next/link";
import { Boxes, Cpu, Database, FlaskConical, FolderOpen, GraduationCap, Settings, type LucideIcon } from "lucide-react";

export type LeftPanel = "devices" | "features" | "learning" | "settings";

function Item({ Icon, label, on, onClick }: { Icon: LucideIcon; label: string; on?: boolean; onClick(): void }) {
  return (
    <button
      onClick={onClick}
      title={label}
      aria-label={label}
      aria-pressed={on}
      className={`relative flex w-full flex-col items-center gap-0.5 rounded-md py-1.5 text-[9.5px] leading-tight transition-colors ${on ? "bg-accent-2/15 text-accent-2" : "text-muted hover:bg-panel-3 hover:text-fg"}`}
    >
      <Icon size={18} />
      <span>{label}</span>
    </button>
  );
}

export function Rail({ panel, setPanel, onLabs, onDatabase, databaseOpen }: { panel: LeftPanel | null; setPanel(p: LeftPanel | null): void; onLabs(): void; onDatabase(): void; databaseOpen: boolean }) {
  const toggle = (p: LeftPanel) => () => setPanel(panel === p ? null : p);
  return (
    <nav aria-label="Main" className="z-20 flex w-[60px] shrink-0 flex-col gap-1 overflow-y-auto border-r border-edge bg-panel p-1 [scrollbar-width:none]">
      <Item Icon={FolderOpen} label="My labs" onClick={onLabs} />
      <Item Icon={Boxes} label="Devices" on={panel === "devices"} onClick={toggle("devices")} />
      <Item Icon={FlaskConical} label="Features" on={panel === "features"} onClick={toggle("features")} />
      <Item Icon={GraduationCap} label="Learning" on={panel === "learning"} onClick={toggle("learning")} />
      <Item Icon={Database} label="Database" on={databaseOpen} onClick={onDatabase} />
      <Item Icon={Settings} label="Settings" on={panel === "settings"} onClick={toggle("settings")} />
      <Link href="/lab" title="SONiC Virtual Hardware Lab: one switch, from the CLI down to the chip" className="mt-auto flex flex-col items-center gap-0.5 rounded-md py-1.5 text-center text-[9.5px] leading-tight text-muted hover:bg-panel-3 hover:text-fg">
        <Cpu size={18} />
        Hardware lab
      </Link>
    </nav>
  );
}
