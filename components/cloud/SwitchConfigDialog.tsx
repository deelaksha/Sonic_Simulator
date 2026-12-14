"use client";
/** Read a saved switch configuration. */
import { useState } from "react";
import { Copy, Download } from "lucide-react";
import { SwitchConfigDetail } from "@/lib/firebase/types";
import { Grid } from "@/components/inspector/fields";
import { downloadFile } from "@/components/shell/lab-files";
import { Dialog, TabBar } from "@/components/ui/kit";

type View = "config" | "ports" | "vlans" | "terminal";

export function SwitchConfigDialog({ name, switches, onClose }: { name: string; switches: Record<string, SwitchConfigDetail>; onClose(): void }) {
  const [id, setId] = useState(Object.keys(switches)[0]);
  const [view, setView] = useState<View>("config");
  const [copied, setCopied] = useState(false);
  const sw = switches[id];
  const copy = () => navigator.clipboard.writeText(sw.runningConfigText).then(() => (setCopied(true), setTimeout(() => setCopied(false), 1500)));
  return (
    <Dialog title={`Switch configurations of ${name}`} onClose={onClose} className="h-[min(680px,92dvh)] max-w-3xl">
      <div className="flex flex-wrap items-center gap-2 border-b border-edge p-3 text-xs">
        <select value={id} onChange={(e) => setId(e.target.value)} aria-label="Switch" className="rounded-md border border-edge bg-panel-2 px-2 py-1.5 text-fg">
          {Object.entries(switches).map(([k, s]) => (
            <option key={k} value={k}>
              {s.name}
            </option>
          ))}
        </select>
        <button className="btn flex items-center gap-1.5 text-xs" onClick={copy}>
          <Copy size={13} /> {copied ? "Copied" : "Copy"}
        </button>
        <button className="btn flex items-center gap-1.5 text-xs" onClick={() => downloadFile(`${sw.hostname || sw.name}_running.cfg`, sw.runningConfigText)}>
          <Download size={13} /> Download
        </button>
      </div>
      <TabBar<View>
        label="Saved configuration"
        value={view}
        onChange={setView}
        tabs={[
          { id: "config", label: "Running configuration" },
          { id: "ports", label: "Interfaces" },
          { id: "vlans", label: "VLANs" },
          ...(sw.terminalLines?.length ? [{ id: "terminal" as const, label: "Terminal" }] : []),
        ]}
      />
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {view === "config" && <pre className="font-mono text-[11.5px] leading-relaxed text-fg2">{sw.runningConfigText || "! No configuration"}</pre>}
        {view === "ports" && <Grid head={["port", "link", "VLAN", "addresses", "MAC"]} empty="No ports." rows={sw.interfaces.map((i) => [i.name, i.operState, i.vlan.mode === "access" ? i.vlan.accessVlan : `trunk, native ${i.vlan.nativeVlan}`, [...i.ipv4, ...(i.ipv6 ?? [])].map((a) => `${a.address}/${a.prefix}`).join(", "), i.mac])} />}
        {view === "vlans" && <Grid head={["VLAN", "name", "ports"]} empty="No VLANs." rows={sw.vlans.map((v) => [v.id, v.name, sw.interfaces.filter((i) => (i.vlan.mode === "access" ? i.vlan.accessVlan === v.id : i.vlan.allowedVlans?.includes(v.id))).map((i) => i.name).join(", ")])} />}
        {view === "terminal" && <pre className="font-mono text-[11.5px] leading-relaxed text-fg2">{sw.terminalLines?.map((l) => (l.kind === "input" ? `$ ${l.text}` : l.text)).join("\n")}</pre>}
      </div>
    </Dialog>
  );
}
