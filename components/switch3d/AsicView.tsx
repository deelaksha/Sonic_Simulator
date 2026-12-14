"use client";
/**
 * The inside of the switching chip as a pipeline. Every box is drawn from what the engine recorded
 * for one packet (lib/trace/pipeline.ts) and from the chip's tables (lib/sonicdb/tables.ts).
 */
import { useMemo, useState } from "react";
import { ArrowRight, Ban, Cpu } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { Device } from "@/lib/models/device";
import { cpuView } from "@/lib/switch3d/model";
import { chipTables } from "@/lib/sonicdb/tables";
import { buildJourney, packetKey } from "@/lib/trace/journey";
import { pipeline, PipelineStage, StageId, STAGES, visitOfHop } from "@/lib/trace/pipeline";
import { PacketPlayer } from "./packetPlayer";

const TABLE: Partial<Record<StageId, string>> = { vlan: "VLAN", aclIn: "ACL", fdb: "L2 MAC", route: "L3 ROUTE", neighbour: "L3 HOST", aclOut: "ACL" };
const ABOUT: Record<StageId, string> = {
  port: "The PHY and MAC of the port turn the signal into a frame, check it and count it.",
  vlan: "Puts the frame in a VLAN (its tag, or the VLAN of the port) and checks that the port may forward.",
  aclIn: "Compares the packet with the access lists bound to this port, VLAN or switch.",
  fdb: "Learns the source MAC and looks up the destination MAC in the VLAN. Unknown: a copy goes to every port of the VLAN.",
  route: "Only for frames sent to the router MAC: the longest matching prefix wins.",
  neighbour: "The MAC address of the next hop.",
  rewrite: "Routed packets get new MAC addresses and a smaller TTL. VLAN tags are added or removed.",
  aclOut: "Access lists bound to the outgoing side of a port.",
  queue: "The packet waits in one of the queues of the outgoing port, chosen by its priority.",
  egress: "The frame is sent and counted.",
  cpu: "Only packets for the switch itself, protocol packets and exceptions come here, through a trap and its rate limit (CoPP).",
};
const ids = Object.keys(STAGES).filter((s) => s !== "cpu") as StageId[];
const LOOK = {
  used: "border-accent-2/70 bg-accent-2/10 text-fg",
  passed: "border-edge bg-panel-2 text-muted",
  stopped: "border-danger bg-danger/15 text-fg",
  off: "border-dashed border-edge bg-transparent text-faint",
  idle: "border-edge bg-panel-2 text-fg2",
} as const;

export function AsicView({ device, player }: { device: Device; player: PacketPlayer }) {
  const events = useLabStore((s) => s.events);
  const controlEvents = useLabStore((s) => s.controlEvents);
  const picked = useLabStore((s) => s.selectedEventId);
  const selectEvent = useLabStore((s) => s.selectEvent);
  const paused = useLabStore((s) => !!s.packetAnim.paused);
  const [stage, setStage] = useState<StageId>("fdb");

  const here = (h?: { fromDeviceId: string; toDeviceId: string }) => !!h && (h.fromDeviceId === device.id || h.toDeviceId === device.id);
  // The packet being played, else the one chosen in the inspector, else the last that came through.
  const shown = useMemo(() => {
    const at = (source: typeof events, id: string) => {
      const e = source.find((x) => x.id === id);
      const j = e?.frame && buildJourney(source, packetKey(e.frame));
      const v = j && (visitOfHop(j.visits, source, id, device.id) ?? j.visits.find((x) => x.deviceId === device.id));
      return v ? { visit: v, summary: j.summary } : undefined;
    };
    if (here(player.hop)) return at(events, player.hop!.id);
    const chosen = picked ? (at(events, picked) ?? at(controlEvents, picked)) : undefined;
    if (chosen) return chosen;
    const last = player.hops.filter(here).at(-1);
    return last && at(events, last.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [events, controlEvents, picked, player.hop?.id, player.hops, device.id]);
  const p = useMemo(() => shown && pipeline(device, shown.visit), [shown, device]);
  const byId = new Map(p?.stages.map((s) => [s.id, s]));
  const playing = here(player.hop);
  const entering = playing && player.hop!.toDeviceId === device.id;
  // A frame coming in is followed up to the lookups; when it goes out, through the rest.
  const run = playing ? [...ids, "cpu" as const].filter((id) => ["used", "passed", "stopped"].includes(byId.get(id)?.state ?? "off") && (entering ? !["rewrite", "aclOut", "queue", "egress"].includes(id) : ["rewrite", "aclOut", "queue", "egress"].includes(id) || !shown?.visit.ingress)) : [];
  const box = (id: StageId) => {
    const s = byId.get(id);
    const at = run.indexOf(id);
    return (
      <button
        key={`${id}-${at >= 0 ? `${player.hop!.id}-${player.run}` : ""}`}
        onClick={() => setStage(id)}
        aria-pressed={stage === id}
        data-stage={id}
        data-state={s?.state ?? "idle"}
        style={at >= 0 && !paused ? { animation: `asicHit ${player.hopMs / run.length}ms ${(at * player.hopMs) / run.length}ms both` } : undefined}
        className={`flex min-h-[76px] w-full flex-col rounded-md border px-2 py-1.5 text-left text-[11px] leading-snug hover:border-accent-2 ${LOOK[s?.state ?? "idle"]} ${stage === id ? "ring-1 ring-accent-2" : ""}`}
      >
        <span className="flex items-center gap-1 font-semibold">
          {id === "cpu" && <Cpu size={12} />}
          {STAGES[id]}
          {s?.state === "stopped" && <Ban size={12} className="ml-auto text-danger" />}
        </span>
        <span className="mt-0.5 line-clamp-3 break-words text-[10.5px]" title={s?.text}>
          {s?.text ?? tableSize(device, id)}
        </span>
      </button>
    );
  };
  const vs = (device.config.features?.["dataplane-mode"] as { mode?: string } | undefined)?.mode !== "hardware";
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-3" data-testid="asic-view">
      <style>{"@keyframes asicHit { 0% { filter: brightness(1); transform: none } 40% { filter: brightness(1.9); transform: scale(1.04) } 100% { filter: brightness(1); transform: none } }"}</style>
      <p className="mb-2 flex flex-wrap items-center gap-x-2 text-xs text-fg2" aria-live="polite">
        {shown && p ? (
          <>
            <b className="font-semibold text-fg">{shown.summary}</b>
            <span className={p.result === "dropped" ? "text-danger" : "text-ok"}>{p.result}</span>
            {p.drop && <span className="text-muted">{p.drop.reason}</span>}
            <button className="text-accent-2 hover:underline" onClick={() => selectEvent((shown.visit.ingress ?? shown.visit.egress[0]?.event)?.id)}>
              Trace this packet
            </button>
          </>
        ) : (
          "No packet has crossed this switch yet. Run a ping through it, and click a block to see its table."
        )}
      </p>
      <section aria-label="Switching chip" className="rounded-lg border border-sky-500/40 bg-sky-500/5 p-2.5">
        <h3 className="mb-2 text-[11px] text-sky-300">{vs ? "Forwarding path. This switch runs SONiC-VS, so its Linux kernel does this work; the steps are those of a chip" : "Switching chip"}</h3>
        <ol className="grid gap-2 [grid-template-columns:repeat(auto-fill,minmax(132px,1fr))]">
          {ids.map((id, i) => (
            <li key={id} className="relative">
              {box(id)}
              {i < ids.length - 1 && <ArrowRight size={11} className="absolute -right-[11px] top-8 z-10 text-faint" aria-hidden />}
            </li>
          ))}
        </ol>
      </section>
      <div className="mx-auto h-3 w-px bg-violet-400/60" aria-hidden />
      <section aria-label="CPU" className="mx-auto max-w-md rounded-lg border border-violet-400/40 bg-violet-400/5 p-2.5">
        {box("cpu")}
      </section>
      <Details device={device} id={stage} s={byId.get(stage)} />
      <p className="mt-3 text-[11px] text-muted">These are the usual steps of a switching chip, in their usual order. A real chip has more, and each vendor names and orders them in its own way.</p>
    </div>
  );
}

function rowsFor(device: Device, id: StageId): [string, Record<string, string>][] {
  const t = TABLE[id];
  const stage = id === "aclIn" ? "ingress" : "egress";
  return t ? [...chipTables(device)].filter(([k, v]) => k.startsWith(`${t}|`) && (t !== "ACL" || v.stage === stage)) : [];
}
function tableSize(device: Device, id: StageId): string {
  if (TABLE[id]) {
    const n = rowsFor(device, id).length;
    return n === 1 ? "1 entry" : `${n} entries`;
  }
  if (id === "cpu") return `${cpuView(device).totalTrapped} packets so far`;
  return "";
}

const MAX = 100;
function Details({ device, id, s }: { device: Device; id: StageId; s?: PipelineStage }) {
  const selectInterface = useLabStore((st) => st.selectInterface);
  const used = new Set(s?.used);
  const rows = rowsFor(device, id).sort(([a], [b]) => Number(used.has(b)) - Number(used.has(a)));
  const cpu = id === "cpu" ? cpuView(device) : undefined;
  const ports = id === "port" || id === "egress" ? device.interfaces.filter((i) => !i.management && !i.logical) : [];
  return (
    <section aria-label={`${STAGES[id]} details`} className="mt-3 rounded-lg border border-edge bg-panel p-3 text-[11.5px]" data-testid="stage-details">
      <h3 className="text-xs font-semibold text-fg">{STAGES[id]}</h3>
      <p className="mt-0.5 text-muted">{ABOUT[id]}</p>
      {s && <p className="mt-1.5 text-fg2">This packet: {s.text}</p>}
      {TABLE[id] && (
        <div className="mt-2 max-h-56 overflow-auto rounded border border-edge" tabIndex={0} role="region" aria-label={`${TABLE[id]} table`}>
          {!rows.length && <p className="p-2 text-muted">The table is empty.</p>}
          <table className="w-full text-left font-mono text-[11px]">
            <tbody>
              {rows.slice(0, MAX).map(([k, v]) => (
                <tr key={k} className={`border-b border-edge/50 ${used.has(k) ? "bg-accent-2/15" : ""}`} data-matched={used.has(k) || undefined}>
                  <td className="whitespace-nowrap px-2 py-1 text-accent-2">{k.slice(TABLE[id]!.length + 1)}</td>
                  <td className="px-2 py-1 text-fg2">
                    {Object.entries(v)
                      .map(([f, x]) => `${f}: ${x}`)
                      .join(", ")}
                  </td>
                  <td className="px-2 py-1 text-right font-sans text-[10.5px] text-ok">{used.has(k) && "matched"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length > MAX && <p className="p-2 text-muted">{rows.length - MAX} more. The Database panel lists them all.</p>}
        </div>
      )}
      {ports.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {ports.map((i) => (
            <button key={i.id} onClick={() => selectInterface(device.id, i.id)} className="rounded border border-edge px-1.5 py-0.5 font-mono text-[10.5px] text-fg2 hover:border-accent-2">
              {i.name} <span className={i.operState === "up" ? "text-ok" : "text-faint"}>{i.operState}</span> in {i.statistics.rxFrames} out {i.statistics.txFrames}
              {i.statistics.rxDropped + i.statistics.txDropped > 0 && <span className="text-danger"> dropped {i.statistics.rxDropped + i.statistics.txDropped}</span>}
            </button>
          ))}
        </div>
      )}
      {cpu && (
        <p className="mt-2 text-fg2">
          {cpu.totalTrapped} packets reached the CPU, {cpu.totalPoliced} were dropped by the rate limit.{" "}
          {cpu.groups.map((g) => `${g.group}: ${g.pkts} in queue ${g.queue}${g.dropPkts ? `, ${g.dropPkts} dropped` : ""}`).join("; ")}
        </p>
      )}
    </section>
  );
}
