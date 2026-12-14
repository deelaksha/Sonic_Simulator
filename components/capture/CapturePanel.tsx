"use client";
/** Every frame that crossed an interface in this lab, newest first. Picking one opens it in the inspector. */
import { useMemo, useState } from "react";
import { Download, Radio } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { useLabSlowly } from "@/lib/store/use-lab-slowly";
import { findInterface, isSwitch } from "@/lib/models/device";
import { compileFilter, FramePredicate } from "@/lib/commands/bpf";
import { cpuSees, tcpdumpTime } from "@/lib/commands/tcpdump";
import type { CaptureRecord } from "@/lib/engine/simulation";
import { packetKey } from "@/lib/trace/journey";
import { toPcap } from "@/lib/trace/pcap";
import { Empty } from "@/components/ui/kit";
import { downloadFile } from "@/components/shell/lab-files";

const MAX_ROWS = 300;
const field = "rounded border border-edge bg-panel-2 px-1.5 py-1 text-fg";

/** A frame keeps its row when older ones leave the list. */
const keys = new WeakMap<CaptureRecord, number>();
let lastKey = 0;
const rowKey = (c: CaptureRecord) => keys.get(c) ?? (keys.set(c, ++lastKey), lastKey);

export function CapturePanel() {
  const captures = useLabSlowly((s) => s.captures);
  const devices = useLabSlowly((s) => s.network.devices);
  const [deviceId, setDeviceId] = useState("");
  const [ifaceId, setIfaceId] = useState("");
  const [seen, setSeen] = useState<"all" | "cpu" | "chip">("all");
  const [filter, setFilter] = useState("");
  const device = devices[deviceId];
  const compiled = useMemo((): { match: FramePredicate; error?: boolean } => {
    try {
      return { match: compileFilter(filter) };
    } catch {
      return { match: () => true, error: true };
    }
  }, [filter]);
  const [note, setNote] = useState("");
  const { rows, matching } = useMemo(() => {
    const rows = [];
    const matching = []; // newest first
    for (let n = captures.length - 1; n >= 0; n--) {
      const c = captures[n];
      const d = devices[c.deviceId];
      if (!d || (device && d !== device) || (device && ifaceId && c.interfaceId !== ifaceId) || !compiled.match(c.frame)) continue;
      const cpu = cpuSees(c, d);
      if (seen !== "all" && (!isSwitch(d.type) || cpu !== (seen === "cpu"))) continue;
      matching.push(c);
      if (rows.length < MAX_ROWS) rows.push({ c, d, cpu, port: findInterface(d, c.interfaceId)?.name ?? "?" });
    }
    return { rows, matching };
  }, [captures, devices, device, ifaceId, compiled, seen]);
  const total = matching.length;

  const savePcap = () => {
    const { bytes, skipped } = toPcap([...matching].reverse());
    downloadFile("capture.pcap", bytes, "application/vnd.tcpdump.pcap");
    setNote(skipped ? `${skipped} of ${total} frames have no bytes in the simulator and were left out of the file.` : "");
  };

  /** The moment in the recorded events that this captured frame belongs to. */
  const open = ({ c, port }: (typeof rows)[number]) => {
    const { events, controlEvents, selectEvent } = useLabStore.getState();
    const key = packetKey(c.frame);
    const all = [...events, ...controlEvents].filter((e) => e.frame && packetKey(e.frame) === key);
    const here = all.filter((e) => e.deviceId === c.deviceId && e.type === (c.dir === "rx" ? "FRAME_RECEIVED" : "FRAME_SENT"));
    const e = here.find((x) => x.interfaceName === port) ?? here[0] ?? all[0];
    if (e) selectEvent(e.id);
  };

  return (
    <div className="flex h-full flex-col" data-testid="capture-panel">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-edge px-2 py-1.5 text-[11px]">
        <select value={deviceId} onChange={(e) => (setDeviceId(e.target.value), setIfaceId(""))} className={field} aria-label="Device">
          <option value="">All devices</option>
          {Object.values(devices).map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>
        {device && (
          <select value={ifaceId} onChange={(e) => setIfaceId(e.target.value)} className={field} aria-label="Interface">
            <option value="">All ports</option>
            {device.interfaces
              .filter((i) => !i.logical)
              .map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name}
                </option>
              ))}
          </select>
        )}
        <select value={seen} onChange={(e) => setSeen(e.target.value as typeof seen)} className={field} aria-label="Where the frame was seen">
          <option value="all">Every frame</option>
          <option value="cpu">Seen by a switch CPU</option>
          <option value="chip">Forwarded in the chip only</option>
        </select>
        <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter, as in tcpdump: icmp or arp" aria-label="Capture filter" aria-invalid={compiled.error} className={`min-w-[9rem] flex-1 font-mono ${field} ${compiled.error ? "!border-danger" : ""}`} />
        <span className="tabular-nums text-muted">{total}</span>
        <button type="button" onClick={savePcap} disabled={!total} title="Save the frames listed here as a PCAP file, for Wireshark" className={`flex items-center gap-1 ${field} hover:bg-panel disabled:opacity-40`}>
          <Download size={12} /> Save PCAP
        </button>
        {note && (
          <p role="status" className="w-full text-muted">
            {note}
          </p>
        )}
      </div>
      {!rows.length ? (
        <Empty icon={<Radio size={24} />} title={captures.length ? "No frame matches" : "No frames yet"}>
          {captures.length ? undefined : "Send something, for example with ping. Every frame on every port is recorded here."}
        </Empty>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto" tabIndex={0} role="region" aria-label="Captured frames">
          <table className="w-full whitespace-nowrap text-left font-mono text-[11px] text-fg2">
            <thead className="sticky top-0 bg-panel font-sans text-muted">
              <tr>
                {["Time", "Device", "Port", "Way", "Size", "Frame", "Seen by"].map((h, i) => (
                  <th key={i} className="px-2 py-1 font-normal">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={rowKey(r.c)} tabIndex={0} onClick={() => open(r)} onKeyDown={(e) => e.key === "Enter" && open(r)} className="cursor-pointer border-t border-edge/50 hover:bg-panel-2">
                  <td className="px-2 py-0.5 text-muted">{tcpdumpTime(r.c.timeMs).slice(0, 12)}</td>
                  <td className="px-2">{r.d.name}</td>
                  <td className="px-2">{r.port}</td>
                  <td className="px-2 text-muted">{r.c.dir === "rx" ? "in" : "out"}</td>
                  <td className="px-2 text-right">{r.c.frame.meta.sizeBytes}</td>
                  <td className="px-2 text-fg">{r.c.frame.meta.summary}</td>
                  <td className="px-2 text-muted">{!isSwitch(r.d.type) ? "host" : r.cpu ? "CPU" : "chip only"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {total > rows.length && <p className="p-2 text-[11px] text-muted">The newest {rows.length} are shown. Filter to find older ones.</p>}
        </div>
      )}
    </div>
  );
}
