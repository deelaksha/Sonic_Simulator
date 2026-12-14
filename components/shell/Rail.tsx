"use client";
/** Left navigation: one place for every destination. */
import { Boxes, FlaskConical, FolderOpen, GraduationCap, Settings, type LucideIcon } from "lucide-react";

export type LeftPanel = "devices" | "learning" | "settings";
export type Destination = LeftPanel | "features" | "labs";

const ITEMS: { id: Destination; label: string; Icon: LucideIcon }[] = [
  { id: "devices", label: "Devices", Icon: Boxes },
  { id: "features", label: "Feature labs", Icon: FlaskConical },
  { id: "labs", label: "Saved labs", Icon: FolderOpen },
  { id: "learning", label: "Learning", Icon: GraduationCap },
  { id: "settings", label: "Settings", Icon: Settings },
];

export function Rail({ open, onGo }: { open: Destination | null; onGo(d: Destination): void }) {
  return (
    <nav aria-label="Main" className="z-20 flex w-[60px] shrink-0 flex-col gap-1 overflow-y-auto border-r border-edge bg-panel p-1 [scrollbar-width:none]">
      {ITEMS.map(({ id, label, Icon }) => (
        <button
          key={id}
          onClick={() => onGo(id)}
          title={label}
          aria-label={label}
          aria-pressed={open === id}
          className={`flex w-full shrink-0 flex-col items-center gap-0.5 rounded-md py-1.5 text-center text-[9.5px] leading-tight ${open === id ? "bg-accent-2/15 text-accent-2" : "text-muted hover:bg-panel-3 hover:text-fg"}`}
        >
          <Icon size={18} />
          {label}
        </button>
      ))}
    </nav>
  );
}
