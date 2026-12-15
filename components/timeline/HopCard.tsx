"use client";
/**
 * The hop the packet animation shows, spelled out under the playback controls: the ports it
 * crossed, its addresses, VLAN tag and TTL (the fields changed since its previous hop marked),
 * and what the receiving device decided. Read only from the recorded events, like the trace.
 */
import { useMemo } from "react";
import { ChevronDown, ChevronUp, OctagonX } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { useLabSlowly } from "@/lib/store/use-lab-slowly";
import { PacketPlayer } from "@/components/switch3d/packetPlayer";
import { Frame } from "@/lib/models/packet";
import { buildJourney, packetKey } from "@/lib/trace/journey";
import { pipeline, visitOfHop } from "@/lib/trace/pipeline";
import { useStored } from "@/components/ui/kit";

const TIPS: Record<string, string> = {
  Ports: "The port the packet left from, and the port it arrived on",
  MAC: "Ethernet addresses: who sent this frame on this cable, and who it is for. Routers rewrite them at every hop.",
  IP: "IP addresses: the original sender and the final destination. They stay the same across routers.",
  ARP: "ARP asks which MAC address belongs to an IP address on the local network",
  VLAN: "The 802.1Q tag that tells switches which virtual LAN the frame belongs to. Untagged frames use the VLAN of the port.",
  TTL: "Time to live: every router lowers it by 1, and drops the packet at 0, so a loop cannot keep it alive",
};

function fields(f: Frame): [string, string][] {
  const out: [string, string][] = [["MAC", `${f.ethernet.srcMac} → ${f.ethernet.dstMac}`]];
  if (f.arp) out.push(["ARP", f.arp.op === "request" ? `who has ${f.arp.targetIp}? tell ${f.arp.senderIp}` : `${f.arp.senderIp} is at ${f.arp.senderMac}`]);
  const ip = f.ipv4 ?? f.ipv6;
  if (ip) out.push(["IP", `${ip.srcIp} → ${ip.dstIp}`]);
  out.push(["VLAN", f.vlan ? `tag ${f.vlan.vlanId}` : "untagged"]);
  if (f.ipv4) out.push(["TTL", String(f.ipv4.ttl)]);
  else if (f.ipv6) out.push(["TTL", `${f.ipv6.hopLimit} (hop limit)`]);
  return out;
}

export function HopCard({ p }: { p: PacketPlayer }) {
  const [open, setOpen] = useStored("lab-hop-details", true);
  const events = useLabStore((s) => s.events);
  const devices = useLabSlowly((s) => s.network.devices);
  const done = p.index < 0 || p.index >= p.hops.length;
  const at = done ? p.hops.length - 1 : p.index;
  const hop = p.hops[at];

  const info = useMemo(() => {
    if (!hop?.frame) return undefined;
    const key = packetKey(hop.frame);
    const before = p.hops.slice(0, at).reverse().find((h) => h.frame && packetKey(h.frame) === key)?.frame;
    const was = before ? new Map(fields(before)) : undefined;
    const j = buildJourney(events, key);
    const to = devices[hop.toDeviceId];
    const v = j && to && visitOfHop(j.visits, events, hop.id, hop.toDeviceId);
    const pl = v && to ? pipeline(to, v) : undefined;
    const stage = (id: string) => pl?.stages.find((s) => s.id === id && s.state !== "off" && s.state !== "passed");
    const why = pl?.drop?.text ?? (stage("route") ?? stage("fdb") ?? stage("cpu") ?? stage("egress"))?.text;
    const f = hop.frame;
    const dst = f.arp?.targetIp ?? f.ipv4?.dstIp ?? f.ipv6?.dstIp;
    const mine = !!to && (dst ? to.interfaces.some((i) => i.ipv4.some((a) => a.address === dst) || i.ipv6?.some((a) => a.address === dst)) : to.interfaces.some((i) => i.mac.toLowerCase() === f.ethernet.dstMac.toLowerCase()));
    // "consumed": nothing left the device. For the packet's own destination that is delivery.
    const result = pl?.result === "consumed" ? (mine ? "delivered" : "went no further") : pl?.result;
    return { rows: fields(hop.frame).map(([k, x]) => ({ k, x, was: was && was.get(k) !== x ? (was.get(k) ?? "—") : undefined })), result, why, dropped: pl?.result === "dropped" };
  }, [hop, at, p.hops, events, devices]);

  if (!hop) return null;
  const port = (d: string, i: string) => {
    const dev = devices[d];
    return `${dev?.name ?? "?"} ${dev?.interfaces.find((x) => x.id === i)?.name ?? ""}`.trim();
  };
  const to = devices[hop.toDeviceId]?.name ?? "?";
  return (
    <div className={`w-[360px] max-w-full rounded-md border bg-panel/95 text-[11px] shadow ${info?.dropped ? "border-danger/60" : "border-edge"}`} role="region" aria-label="This hop">
      <button onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-muted hover:text-fg">
        {info?.dropped && <OctagonX size={13} className="shrink-0 text-danger" />}
        <span className="min-w-0 flex-1 truncate">
          <b className="font-semibold text-fg">Hop {at + 1}</b> · {port(hop.fromDeviceId, hop.fromIfaceId)} → {port(hop.toDeviceId, hop.toIfaceId)}
        </span>
        {open ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
      </button>
      {open && info && (
        <div className="border-t border-edge px-2 pb-2 pt-1.5">
          <dl className="grid grid-cols-[3.2rem_1fr] gap-x-2 gap-y-0.5 font-mono text-[10.5px]">
            {info.rows.map((r) => (
              <div key={r.k} className="contents">
                <dt className="cursor-help font-sans text-muted underline decoration-dotted decoration-faint underline-offset-2" title={TIPS[r.k]}>
                  {r.k}
                </dt>
                <dd className={`min-w-0 break-all ${r.was ? "rounded-sm bg-warn/15 px-1 text-amber-300" : "text-fg2"}`} title={r.was && `Changed: was ${r.was}`}>
                  {r.x}
                  {r.was && <span className="ml-1 font-sans text-[10px] text-muted">(was {r.was})</span>}
                </dd>
              </div>
            ))}
          </dl>
          {info.result && (
            <p className={`mt-1.5 rounded-sm px-1.5 py-1 ${info.dropped ? "bg-danger/15 text-red-300" : "bg-panel-2 text-fg2"}`}>
              <b className="font-semibold">{info.dropped ? `Dropped at ${to}` : `${to}: ${info.result}`}</b>
              {info.why && <span className="text-muted"> · {info.why}</span>}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
