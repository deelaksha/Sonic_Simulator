"use client";
import { useState } from "react";
import { COMP, compName, PORT_NAMES, CABLED } from "@/lib/archsim/catalog";
import { useArch, useSnapshot } from "@/lib/archsim/store";
import { AsicView } from "@/components/archsim/AsicView";
import { BoardView } from "@/components/archsim/BoardView";
import { ExplodedView } from "@/components/archsim/ExplodedView";
import { KIND_STYLE } from "@/components/archsim/theme";
import { useRunLines } from "../ui";

const Full = ({ children }: { children: React.ReactNode }) => <div className="h-full min-h-[420px]">{children}</div>;

export function PhysicalPage() {
  return (
    <Full>
      <ExplodedView />
    </Full>
  );
}

export function MotherboardPage() {
  return (
    <Full>
      <BoardView mode="hardware" />
    </Full>
  );
}

export function AsicPage() {
  return (
    <Full>
      <AsicView />
    </Full>
  );
}

const CPU_PARTS = ["cpu", "ram", "bios", "ssd", "grub", "onie", "sonic_os", "bmc", "cpld", "eeprom", "i2c", "pcie", "mgmt", "console", "usb"];

export function CpuPage() {
  const select = useArch((s) => s.select);
  const selected = useArch((s) => s.selected);
  const v = useArch((s) => s.vendor);
  return (
    <div className="flex h-full min-h-[420px] flex-col lg:flex-row">
      <div className="min-h-[320px] flex-1">
        <BoardView mode="hardware" focus={{ x: 30, y: 200, w: 580, h: 420 }} />
      </div>
      <div className="w-full shrink-0 overflow-auto border-t border-edge p-3 text-xs lg:w-80 lg:border-l lg:border-t-0">
        <div className="panel-title mb-1">Control-plane computer</div>
        <p className="mb-2 text-fg2">
          {v.cpu} running Debian + Docker. It programs the ASIC over PCIe and handles only trapped control traffic — it never forwards the data plane.
        </p>
        <ul className="space-y-1">
          {CPU_PARTS.map((id) => {
            const c = COMP[id];
            const ks = KIND_STYLE[c.kind];
            return (
              <li key={id}>
                <button onClick={() => select(id)} className={`w-full rounded border px-2 py-1 text-left ${selected === id ? "border-accent-2 bg-accent-2/10" : "border-edge bg-panel-2 hover:border-accent-2/60"}`}>
                  <span className="mr-1.5 inline-block h-2 w-2 rounded-sm" style={{ background: ks.stroke }} />
                  <span className="font-semibold text-fg">{compName(id, v)}</span>
                  <span className="block text-[11px] text-muted">{c.summary}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}

export function PortsPage() {
  const snap = useSnapshot();
  const select = useArch((s) => s.select);
  const run = useRunLines();
  const [filter, setFilter] = useState<"all" | "up" | "cabled">("all");
  const d = snap.dbs;
  const memberOf = (p: string) =>
    Object.keys(d.CONFIG_DB)
      .filter((k) => k.startsWith("VLAN_MEMBER|") && k.endsWith(`|${p}`))
      .map((k) => `${k.split("|")[1].slice(4)}${d.CONFIG_DB[k].tagging_mode === "tagged" ? "t" : "u"}`)
      .join(",");
  const lag = (p: string) => Object.keys(d.CONFIG_DB).find((k) => k.startsWith("PORTCHANNEL_MEMBER|") && k.endsWith(`|${p}`))?.split("|")[1];
  const ips = (p: string) =>
    Object.keys(d.CONFIG_DB)
      .filter((k) => k.startsWith(`INTERFACE|${p}|`))
      .map((k) => k.split("|")[2])
      .join(" ");
  const rows = PORT_NAMES.filter((p) => filter === "all" || (filter === "up" ? d.HW_PORT[p]?.oper === "up" : CABLED.has(p)));
  return (
    <div className="p-3">
      <div className="mb-2 flex items-center gap-2 text-xs">
        {(["all", "up", "cabled"] as const).map((f) => (
          <button key={f} onClick={() => setFilter(f)} className={`rounded border px-2 py-0.5 ${filter === f ? "border-accent-2 text-accent-2" : "border-edge text-muted"}`}>
            {f === "all" ? "All 32" : f === "up" ? "Link up" : "With transceiver"}
          </button>
        ))}
        <span className="ml-auto text-[11px] text-muted">Shut / no-shut run the real CLI commands on the shared console.</span>
      </div>
      <div className="overflow-x-auto rounded-lg border border-edge bg-panel">
        <table className="w-full text-[11px]">
          <thead>
            <tr className="border-b border-edge text-left text-faint">
              {["Port", "#", "Admin", "Oper", "Speed", "Transceiver", "VLANs", "LAG / IP", "RX", "TX", "Drops", ""].map((h) => (
                <th key={h} className="px-2 py-1.5 font-medium">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((p, i) => {
              const hw = d.HW_PORT[p];
              const x = d.STATE_DB[`TRANSCEIVER_INFO|${p}`];
              const c = snap.counters.ports[p];
              const idx = PORT_NAMES.indexOf(p);
              return (
                <tr key={p} className="cursor-pointer border-b border-edge/40 hover:bg-panel-3" onClick={() => select(`port:${p}`)}>
                  <td className="px-2 py-1 font-semibold text-fg">{p}</td>
                  <td className="px-2 py-1 text-faint">{idx + 1}</td>
                  <td className={`px-2 py-1 ${hw?.admin === "up" ? "text-fg2" : "text-amber-500"}`}>{hw?.admin ?? "-"}</td>
                  <td className={`px-2 py-1 ${hw?.oper === "up" ? "text-emerald-500" : "text-faint"}`}>{hw?.oper ?? "-"}</td>
                  <td className="px-2 py-1 text-fg2">{hw ? `${Number(hw.speed) / 1000}G` : "-"}</td>
                  <td className="px-2 py-1 text-fg2">{x ? `${x.cable_type} (${x.manufacturer})` : <span className="text-faint">empty cage</span>}</td>
                  <td className="px-2 py-1 text-fg2">{memberOf(p) || "-"}</td>
                  <td className="px-2 py-1 text-fg2">{lag(p) ?? (ips(p) || "-")}</td>
                  <td className="px-2 py-1 tabular-nums">{(c?.rxPkts ?? 0).toLocaleString()}</td>
                  <td className="px-2 py-1 tabular-nums">{(c?.txPkts ?? 0).toLocaleString()}</td>
                  <td className={`px-2 py-1 tabular-nums ${(c?.rxDrops ?? 0) + (c?.txDrops ?? 0) ? "text-red-400" : ""}`}>{((c?.rxDrops ?? 0) + (c?.txDrops ?? 0)).toLocaleString()}</td>
                  <td className="px-2 py-1" onClick={(e) => e.stopPropagation()}>
                    <button className="text-muted hover:text-accent-2" title={`${hw?.admin === "up" ? "shutdown" : "no shutdown"} via CLI`} onClick={() => run(["end", "configure terminal", `interface ${p}`, hw?.admin === "up" ? "shutdown" : "no shutdown", "end"])}>
                      {hw?.admin === "up" ? "shut" : "no shut"}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
