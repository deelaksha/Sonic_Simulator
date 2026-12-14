"use client";
/**
 * One packet, followed through the lab. Trace = what every device did with it; Headers =
 * the fields at the chosen point, with what the previous device changed; Bytes = the wire
 * format. Everything is read from the recorded simulation events (lib/trace/journey.ts).
 */
import { useMemo, useState } from "react";
import { ArrowRight, Ban, ChevronDown, CircleCheck, CornerDownRight, Cpu, LogIn, LogOut, ScanSearch, Tag, TableProperties } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import type { CaptureRecord, SimEvent } from "@/lib/engine";
import { cpuSees } from "@/lib/commands/tcpdump";
import { Frame } from "@/lib/models/packet";
import { isSwitch } from "@/lib/models/device";
import { frameToBytes } from "@/lib/sflow/wire";
import { buildJourney, classifiedVlan, hasWireBytes, HeaderChange, headerChanges, headerFields, Journey, journeySummary, layerRanges, packetKey, packetsOf, traceOf, Visit } from "@/lib/trace/journey";
import { Empty, TabBar } from "@/components/ui/kit";
import { OsiPanel } from "./OsiPanel";
import { MacLookupView, RouteLookupView, ArpLookupView, EncapsulationView } from "./LookupViews";
import { EngineDecode } from "./EngineDecode";

type View = "trace" | "headers" | "bytes" | "explain";

export function PacketInspector() {
  const events = useLabStore((s) => s.events);
  const controlEvents = useLabStore((s) => s.controlEvents);
  const selectedEventId = useLabStore((s) => s.selectedEventId);
  const selectEvent = useLabStore((s) => s.selectEvent);
  const [view, setView] = useState<View>("trace");

  const event = useMemo(() => events.find((e) => e.id === selectedEventId) ?? controlEvents.find((e) => e.id === selectedEventId), [events, controlEvents, selectedEventId]);
  const source = useMemo(() => (event && !events.includes(event) ? controlEvents : events), [event, events, controlEvents]);
  const packets = useMemo(() => packetsOf(source), [source]);
  const key = event?.frame ? packetKey(event.frame) : undefined;
  const journey = useMemo(() => (key ? buildJourney(source, key) : undefined), [source, key]);

  if (!event && !packets.length) {
    return (
      <Empty icon={<ScanSearch size={28} />} title="No packet to inspect yet">
        Run a command that sends traffic, such as <code className="text-accent-2">ping</code>. Then follow any packet through every device.
      </Empty>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-edge p-2.5">
        <div className="relative">
          <select aria-label="Packet" value={key ?? ""} onChange={(e) => selectEvent(packets.find((p) => p.key === e.target.value)?.eventId)} className="w-full appearance-none truncate rounded-md border border-edge bg-panel-2 py-1.5 pl-2 pr-7 text-xs text-fg">
            {!packets.some((p) => p.key === key) && <option value={key ?? ""}>{event ? "(the event below has no packet)" : "Choose a packet…"}</option>}
            {packets.map((p, i) => (
              <option key={p.key} value={p.key}>
                #{i + 1} {p.summary}
                {p.dropped ? " — dropped" : ""}
              </option>
            ))}
          </select>
          <ChevronDown size={14} className="pointer-events-none absolute right-2 top-2 text-muted" />
        </div>
        {journey && <Summary journey={journey} source={source} />}
        {event && (
          <p className="mt-2 text-[11px] leading-snug text-fg2">
            <span className="text-muted">
              {event.timeMs} ms · {event.deviceName}
              {event.interfaceName ? ` ${event.interfaceName}` : ""}:
            </span>{" "}
            {event.message}
          </p>
        )}
      </div>
      {event && (
        <>
          <TabBar<View>
            label="Packet views"
            value={view}
            onChange={setView}
            tabs={[
              { id: "trace", label: "Trace" },
              { id: "headers", label: "Headers" },
              { id: "bytes", label: "Bytes" },
              { id: "explain", label: "Lookup" },
            ]}
          />
          <div className="min-h-0 flex-1 overflow-y-auto p-2.5">
            {view === "trace" && (journey ? <Trace journey={journey} selected={event} onPick={(e) => selectEvent(e.id)} /> : <NoPacket />)}
            {view === "headers" && (event.frame ? <Headers frame={event.frame} previous={previousFrame(source, event)} /> : <NoPacket />)}
            {view === "bytes" && (event.frame ? <Bytes frame={event.frame} previous={previousFrame(source, event)} /> : <NoPacket />)}
            {view === "explain" && <Explain event={event} />}
          </div>
        </>
      )}
    </div>
  );
}

function Summary({ journey, source }: { journey: Journey; source: readonly SimEvent[] }) {
  const trace = useMemo(() => traceOf(source, journey.key), [source, journey.key]);
  const s = useMemo(() => journeySummary(journey), [journey]);
  return (
    <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[11px]" data-testid="packet-summary">
      <dt className="text-muted">Protocol</dt>
      <dd className="text-fg">
        {s.protocol}
        {s.id && <span className="text-muted"> · IPv4 ID {s.id}</span>}
      </dd>
      <dt className="text-muted">Packet</dt>
      <dd className="font-mono text-[10.5px] text-fg">
        {journey.key}
        <span className="text-muted">
          {" "}
          · trace {trace.id}
          {trace.packets.length > 1 && `, packet ${trace.packets.indexOf(journey.key) + 1} of ${trace.packets.length}`}
        </span>
      </dd>
      <dt className="text-muted">Devices</dt>
      <dd className="text-fg">{journey.visits.map((v) => v.deviceName).join(" → ")}</dd>
      <dt className="text-muted">From, to</dt>
      <dd className="break-all font-mono text-[10.5px] text-fg">
        {s.source} → {s.destination}
      </dd>
      <dt className="text-muted">Result</dt>
      <dd className="text-fg2">
        {s.reached.length > 0 && <span className="text-ok">reached {s.reached.join(", ")}</span>}
        {s.dropped.map((d, i) => (
          <span key={i} className="block text-danger">
            dropped by {d.device}: {d.reason}
          </span>
        ))}
        {!s.reached.length && !s.dropped.length && "still on the way when the recording ended"}
      </dd>
    </dl>
  );
}

const NoPacket = () => <p className="rounded-md border border-dashed border-edge p-3 text-xs text-muted">This event is a decision of the device, not a packet on the wire. Choose a packet above to see its path.</p>;

/** The same packet as it arrived at the device that sent `event`. */
function previousFrame(events: readonly SimEvent[], event: SimEvent): Frame | undefined {
  if (!event.frame || event.type === "FRAME_RECEIVED") return undefined;
  const key = packetKey(event.frame);
  const i = events.indexOf(event);
  for (let k = i - 1; k >= 0; k--) {
    const e = events[k];
    if (e.type === "FRAME_RECEIVED" && e.deviceId === event.deviceId && e.frame && packetKey(e.frame) === key) return e.frame;
  }
  return undefined;
}

// ------------------------------------------------------------------ trace

function Trace({ journey, selected, onPick }: { journey: Journey; selected: SimEvent; onPick(e: SimEvent): void }) {
  const last = journey.visits[journey.visits.length - 1];
  const original = journey.visits[0].egress[0]?.event.frame;
  const final = journey.visits.length > 1 ? last.ingress?.frame : undefined;
  const changes = original && final ? headerChanges(original, final) : [];
  const captures = useLabStore((s) => s.captures);
  const seen = useMemo(() => {
    const mine = new Map<string, CaptureRecord>();
    for (const c of captures) if (packetKey(c.frame) === journey.key) mine.set(`${c.deviceId}|${c.interfaceId}|${c.dir}`, c);
    return mine;
  }, [captures, journey.key]);
  return (
    <ol className="space-y-2" data-testid="packet-trace">
      {final && (
        <details className="rounded-lg border border-edge px-2.5 py-1.5 text-[11px]">
          <summary className="cursor-pointer text-fg2">
            From {journey.visits[0].deviceName} to {last.deviceName}: {changes.length ? `${changes.length} header field${changes.length === 1 ? "" : "s"} changed on the way` : "it arrived as it was sent"}
          </summary>
          {changes.length > 0 && (
            <div className="pt-2">
              <Changes changes={changes} />
            </div>
          )}
        </details>
      )}
      {journey.visits.map((v, i) => (
        <VisitCard key={`${v.deviceId}-${i}`} seen={seen} v={v} n={i + 1} selected={selected} onPick={onPick} last={i === journey.visits.length - 1} />
      ))}
    </ol>
  );
}

function VisitCard({ v, n, selected, onPick, last, seen }: { seen: Map<string, CaptureRecord>; v: Visit; n: number; selected: SimEvent; onPick(e: SimEvent): void; last: boolean }) {
  const device = useLabStore((s) => s.network.devices[v.deviceId]);
  const sw = device && isSwitch(device.type);
  const vlan = sw ? classifiedVlan(v) : undefined;
  const lookups = v.steps.filter((e) => e.detail && e !== v.end);
  const failed = v.end && /DROPPED|UNREACHABLE|EXCEEDED/.test(v.end.type);
  const others = v.steps.filter((e) => !e.detail && e !== v.end && !/^(ROUTE_MATCH|IP_PACKET_CREATED|FRAME_FORWARDED|FRAME_FLOODED|TTL_DECREMENT)$/.test(e.type));
  const changes = dedupe(v.egress.flatMap((e) => e.changes));
  /** What the port counted until now, and who could capture this packet there. */
  const port = (id: string | undefined, dir: "rx" | "tx") => {
    const i = device?.interfaces.find((x) => x.id === id);
    const c = seen.get(`${v.deviceId}|${id}|${dir}`);
    return (
      i && (
        <span className="block text-[10.5px] text-muted">
          {dir === "rx" ? i.statistics.rxFrames : i.statistics.txFrames} frames {dir === "rx" ? "in" : "out"} until now; {!c ? "not in the capture" : !sw || cpuSees(c, device) ? "in the capture, visible to tcpdump" : "in the capture, but not visible to tcpdump: the chip forwards it"}
        </span>
      )
    );
  };
  return (
    <li className="rounded-lg border border-edge bg-panel-2">
      <div className="flex items-center gap-2 border-b border-edge px-2.5 py-1.5">
        <span className="flex h-5 w-5 items-center justify-center rounded-full bg-panel-3 text-[10px] font-semibold text-fg2">{n}</span>
        <span className="text-xs font-semibold text-fg">{v.deviceName}</span>
        <span className="ml-auto text-[10.5px] text-muted">{v.egress.length ? "" : failed ? "stops here" : last ? "delivered" : ""}</span>
        {!v.egress.length && (failed ? <Ban size={13} className="text-danger" /> : <CircleCheck size={13} className="text-ok" />)}
      </div>
      <div className="space-y-1 p-2 text-[11px]">
        {v.ingress ? (
          <Step icon={<LogIn size={12} />} label="In" on={selected === v.ingress} onClick={() => onPick(v.ingress!)}>
            port <b className="font-semibold text-fg">{v.ingress.interfaceName}</b>
            {v.ingress.frame?.vlan ? `, tagged VLAN ${v.ingress.frame.vlan.vlanId}` : ", untagged"}
            {port(v.ingress.interfaceId, "rx")}
          </Step>
        ) : (
          <Step icon={<Cpu size={12} />} label="Start">created by this device</Step>
        )}
        {vlan !== undefined && v.ingress && (
          <Step icon={<Tag size={12} />} label="VLAN">
            classified into <b className="font-semibold text-fg">VLAN {vlan}</b> {v.ingress.frame?.vlan ? "(from the tag)" : "(access or native VLAN of the port)"}
          </Step>
        )}
        {others.map((e) => (
          <Step key={e.id} icon={<CornerDownRight size={12} />} label="Event" on={selected === e} onClick={() => onPick(e)}>
            {strip(e)}
          </Step>
        ))}
        {lookups.map((e) => (
          <Step key={e.id} icon={<TableProperties size={12} />} label={LOOKUP[e.detail!.kind]} on={selected === e} onClick={() => onPick(e)}>
            {lookupText(e)}
          </Step>
        ))}
        {changes.length > 0 && (
          <div className="rounded-md border border-edge bg-panel px-2 py-1.5">
            <div className="mb-1 text-[10.5px] text-muted">Headers rewritten</div>
            <Changes changes={changes} />
          </div>
        )}
        {v.ingress && v.egress.length > 0 && !changes.length && <div className="pl-[4.6rem] text-muted">Headers unchanged: this device only switched the frame.</div>}
        {v.egress.map((e) => (
          <Step key={e.event.id} icon={<LogOut size={12} />} label="Out" on={selected === e.event} onClick={() => onPick(e.event)}>
            port <b className="font-semibold text-fg">{e.port}</b>
            {e.event.frame?.vlan ? `, tagged VLAN ${e.event.frame.vlan.vlanId}` : ", untagged"}
            {port(e.event.interfaceId, "tx")}
          </Step>
        ))}
        {v.egress.length > 1 && <div className="pl-[4.6rem] text-muted">Flooded: a copy went out of every port in the VLAN.</div>}
        {v.end && (
          <Step icon={failed ? <Ban size={12} /> : <CircleCheck size={12} />} label={failed ? "Dropped" : "End"} on={selected === v.end} onClick={() => onPick(v.end!)} tone={failed ? "text-danger" : "text-ok"}>
            {strip(v.end)}
          </Step>
        )}
      </div>
    </li>
  );
}

const LOOKUP = { "mac-learn": "Learn", "mac-lookup": "MAC table", "route-lookup": "Route", "arp-lookup": "Neighbour", "acl-lookup": "ACL", "cpu-trap": "To CPU" } as const;
const strip = (e: SimEvent) => (e.message.startsWith(`${e.deviceName}: `) ? e.message.slice(e.deviceName.length + 2) : e.message);

function lookupText(e: SimEvent): string {
  const d = e.detail!;
  if (d.kind === "mac-learn") return `${d.sourceMac} is behind ${d.ingressInterface}${d.moved ? " (moved)" : ""}`;
  if (d.kind === "mac-lookup") return d.action === "forward" ? `${d.destinationMac} → ${d.outputInterfaces.join(", ")}` : `${d.result.replace("-", " ")}: flood to ${d.outputInterfaces.join(", ") || "no other port"}`;
  if (d.kind === "arp-lookup") return d.result === "resolved" ? `${d.targetIp} is at ${d.resolvedMac}` : `${d.targetIp} unknown, ask with ARP`;
  if (d.kind === "acl-lookup") return `${d.stage} ACL ${d.table}, ${d.rule}: ${d.action}`;
  if (d.kind === "cpu-trap") return `trap ${d.trapId}, group ${d.group}, CPU queue ${d.queue}`;
  const m = d.routingTable.find((r) => r.matched);
  return m ? `${d.destinationIp} matches ${m.destination}/${m.prefix} ${m.nextHop ? `via ${m.nextHop}` : "(connected)"} on ${m.iface}` : `no route to ${d.destinationIp}`;
}

function Step({ icon, label, on, onClick, tone = "text-muted", children }: { icon: React.ReactNode; label: string; on?: boolean; onClick?(): void; tone?: string; children: React.ReactNode }) {
  const cls = `flex w-full items-start gap-1.5 rounded px-1 py-0.5 text-left leading-snug ${on ? "bg-accent-2/15" : onClick ? "hover:bg-panel-3" : ""}`;
  const body = (
    <>
      <span className={`mt-0.5 shrink-0 ${tone}`}>{icon}</span>
      <span className={`w-14 shrink-0 ${tone}`}>{label}</span>
      <span className="min-w-0 break-words text-fg2">{children}</span>
    </>
  );
  return onClick ? (
    <button className={cls} onClick={onClick}>
      {body}
    </button>
  ) : (
    <div className={cls}>{body}</div>
  );
}

const dedupe = (c: HeaderChange[]) => [...new Map(c.map((x) => [`${x.layer}${x.field}${x.after}`, x])).values()];

function Changes({ changes }: { changes: HeaderChange[] }) {
  return (
    <dl className="space-y-1">
      {changes.map((c) => (
        <div key={`${c.layer}${c.field}${c.after}`}>
          <dt className="text-[10.5px] text-muted">
            {SHORT[c.layer] ?? c.layer} {c.field.toLowerCase()}
          </dt>
          <dd className="flex flex-wrap items-center gap-1 font-mono text-[10.5px]">
            <span className="rounded bg-danger/15 px-1 text-red-300">{c.before}</span>
            <ArrowRight size={10} className="text-faint" />
            <span className="rounded bg-ok/15 px-1 text-green-300">{c.after}</span>
          </dd>
        </div>
      ))}
    </dl>
  );
}

const SHORT: Record<string, string> = {
  "Ethernet II": "Ethernet",
  "802.1Q Virtual LAN": "802.1Q",
  "Internet Protocol Version 4": "IPv4",
  "Internet Protocol Version 6": "IPv6",
  "Internet Control Message Protocol": "ICMP",
  "User Datagram Protocol": "UDP",
  "Transmission Control Protocol": "TCP",
};

// ---------------------------------------------------------------- headers

function Headers({ frame, previous }: { frame: Frame; previous?: Frame }) {
  const fields = useMemo(() => headerFields(frame), [frame]);
  const changed = useMemo(() => new Map((previous ? headerChanges(previous, frame) : []).map((c) => [`${c.layer}|${c.field}`, c])), [frame, previous]);
  const layers = [...new Set(fields.map((f) => f.layer))];
  return (
    <div className="space-y-2">
      <p className="text-[11px] text-muted">
        {frame.meta.sizeBytes} bytes on the wire with the 4-byte frame check.{" "}
        {previous ? (changed.size ? "Highlighted: changed by this device, with the value it arrived with." : "This device changed nothing in it.") : ""}
      </p>
      {layers.map((l) => (
        <details key={l} open className="rounded-md border border-edge bg-panel-2">
          <summary className="cursor-pointer px-2.5 py-1.5 text-xs font-semibold text-fg">{l}</summary>
          <dl className="border-t border-edge px-2.5 py-1">
            {fields
              .filter((f) => f.layer === l)
              .map((f) => {
                const c = changed.get(`${l}|${f.field}`);
                return (
                  <div key={f.field} className={`flex justify-between gap-3 rounded px-1 py-0.5 text-[11px] ${c ? "bg-warn/15" : ""}`}>
                    <dt className="shrink-0 text-muted">{f.field}</dt>
                    <dd className="break-all text-right font-mono text-fg">
                      {f.value}
                      {c && <span className="ml-1.5 text-faint line-through">{c.before}</span>}
                    </dd>
                  </div>
                );
              })}
          </dl>
        </details>
      ))}
      {frame.rawL3 && <EngineDecode frame={frame} />}
    </div>
  );
}

// ------------------------------------------------------------------ bytes

const LAYER_TINT = ["bg-sky-500/20", "bg-violet-500/20", "bg-emerald-500/20", "bg-amber-500/20", "bg-transparent"];

function Bytes({ frame, previous }: { frame: Frame; previous?: Frame }) {
  const [hover, setHover] = useState<string | null>(null);
  const bytes = useMemo(() => frameToBytes(frame), [frame]);
  const before = useMemo(() => (previous && !!previous.vlan === !!frame.vlan ? frameToBytes(previous) : undefined), [previous, frame]);
  const ranges = useMemo(() => layerRanges(frame), [frame]);
  if (!hasWireBytes(frame)) return <p className="rounded-md border border-dashed border-edge p-3 text-xs text-muted">The simulator keeps this packet as fields, not as bytes, so there is no real hex dump to show. See the Headers view.</p>;
  const at = (i: number) => ranges.findIndex((r) => i >= r.start && i < r.end);
  const shown = Math.min(bytes.length, 512);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-1">
        {ranges.map((r, i) => (
          <button key={r.layer} onMouseEnter={() => setHover(r.layer)} onMouseLeave={() => setHover(null)} onFocus={() => setHover(r.layer)} onBlur={() => setHover(null)} className={`rounded border border-edge px-1.5 py-0.5 text-[10.5px] text-fg2 ${LAYER_TINT[r.layer === "Payload" ? 4 : i % 4]}`}>
            {SHORT[r.layer] ?? r.layer} <span className="text-muted">{r.end - r.start} B</span>
          </button>
        ))}
      </div>
      <div className="overflow-x-auto rounded-md border border-edge bg-panel-2 p-2 font-mono text-[11px] leading-[1.55]" data-testid="hex">
        {Array.from({ length: Math.ceil(shown / 16) }, (_, row) => (
          <div key={row} className="flex gap-2 whitespace-nowrap">
            <span className="text-faint">{(row * 16).toString(16).padStart(4, "0")}</span>
            <span className="flex">
              {Array.from(bytes.slice(row * 16, Math.min(shown, row * 16 + 16)), (b, c) => {
                const i = row * 16 + c;
                const r = at(i);
                const layer = ranges[r]?.layer;
                return (
                  <span key={i} title={layer} className={`px-[2px] ${layer === "Payload" ? "text-faint" : "text-fg"} ${LAYER_TINT[layer === "Payload" ? 4 : r % 4]} ${hover === layer ? "outline outline-1 outline-accent-2" : ""} ${before && before[i] !== b ? "!bg-warn/50 font-bold" : ""}`}>
                    {b.toString(16).padStart(2, "0")}
                  </span>
                );
              })}
            </span>
          </div>
        ))}
        {bytes.length > shown && <div className="text-faint">… {bytes.length - shown} more bytes</div>}
      </div>
      <p className="text-[11px] leading-relaxed text-muted">
        {before && "Orange bytes were changed by this device. "}
        {!frame.rawL3 && "Payload the simulator does not fill in is shown as zeros. "}The 4-byte frame check sequence is not included, as in a normal capture.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------- explain

function Explain({ event }: { event: SimEvent }) {
  const d = event.detail;
  return (
    <div className="space-y-3">
      {d?.kind === "mac-learn" && <MacLookupView detail={d} deviceName={event.deviceName} />}
      {d?.kind === "mac-lookup" && <MacLookupView detail={d} deviceName={event.deviceName} />}
      {d?.kind === "route-lookup" && <RouteLookupView detail={d} deviceName={event.deviceName} />}
      {d?.kind === "arp-lookup" && <ArpLookupView detail={d} deviceName={event.deviceName} />}
      {!d && <p className="text-xs text-muted">This event has no table lookup. Pick a “MAC table”, “Route” or “Neighbour” line in the Trace view to see the table and the entry that matched.</p>}
      {event.frame && <EncapsulationView frame={event.frame} />}
      <OsiPanel active={event.osiLayers} />
    </div>
  );
}
