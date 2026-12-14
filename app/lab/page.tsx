"use client";
import Link from "next/link";
import { AskHost } from "@/components/ui/kit";
import { SessionDirectory } from "@/components/lab/pages/Workspace";

export default function LabHome() {
  return (
    <div className="min-h-[100dvh] bg-canvas text-fg">
      <header className="flex items-center gap-2 border-b border-edge bg-panel px-4 py-2">
        <span className="rounded bg-accent-2/20 px-1.5 py-0.5 text-[11px] font-bold text-accent-2">SONiC</span>
        <h1 className="text-sm font-semibold">Virtual Hardware Lab — Session Manager</h1>
        <span className="rounded border border-amber-500/50 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-500">SIMULATION</span>
        <Link href="/topology-lab" className="ml-auto text-[11px] text-muted hover:text-accent-2">
          Multi-device topology lab →
        </Link>
      </header>
      <main className="mx-auto max-w-6xl p-4">
        <p className="mb-3 text-xs text-muted">
          Each session is one simulated SONiC switch. Open the same session in as many tabs as you like — CLI, hardware views, captures and tables all stay in sync.
        </p>
        <SessionDirectory />
      </main>
      <AskHost />
    </div>
  );
}
