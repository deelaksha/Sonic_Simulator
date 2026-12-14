"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLabStore } from "@/lib/store/lab-store";
import { SimEventType } from "@/lib/engine";
import { packetHops } from "@/lib/switch3d/model";
import { usePacketPlayer } from "@/components/switch3d/packetPlayer";
import { Empty } from "@/components/ui/kit";

const TYPE_COLOR: Partial<Record<SimEventType, string>> = {
  FRAME_SENT: "#64748b",
  FRAME_RECEIVED: "#94a3b8",
  FRAME_FORWARDED: "#22d3ee",
  FRAME_FLOODED: "#f59e0b",
  FRAME_DROPPED: "#ef4444",
  MAC_LEARNED: "#22d3ee",
  ARP_REQUEST: "#a78bfa",
  ARP_REPLY: "#a78bfa",
  ARP_RESOLVED: "#a78bfa",
  IP_PACKET_CREATED: "#3b82f6",
  ROUTE_LOOKUP: "#3b82f6",
  ROUTE_MATCH: "#3b82f6",
  TTL_DECREMENT: "#f59e0b",
  ICMP_ECHO_REQUEST: "#22c55e",
  ICMP_ECHO_REPLY: "#22c55e",
  ICMP_TIME_EXCEEDED: "#ef4444",
  ICMP_UNREACHABLE: "#ef4444",
  NDP_SOLICITATION: "#a78bfa",
  NDP_ADVERTISEMENT: "#a78bfa",
  NDP_RESOLVED: "#a78bfa",
  ICMP6_ECHO_REQUEST: "#22c55e",
  ICMP6_ECHO_REPLY: "#22c55e",
  OSPF_HELLO: "#e879f9",
  OSPF_NEIGHBOR: "#e879f9",
  OSPF_ROUTE: "#3b82f6",
  BGP_OPEN: "#fb923c",
  BGP_ESTABLISHED: "#fb923c",
  BGP_UPDATE: "#fb923c",
  BGP_ROUTE: "#3b82f6",
  UDP_DATAGRAM: "#38bdf8",
  NTP_REQUEST: "#f59e0b",
  NTP_RESPONSE: "#f59e0b",
  DHCP_DISCOVER: "#a78bfa",
  DHCP_OFFER: "#a78bfa",
  DHCP_REQUEST: "#a78bfa",
  DHCP_ACK: "#22c55e",
  DHCP_RELAY: "#f97316",
  DNS_QUERY: "#14b8a6",
  DNS_RESPONSE: "#14b8a6",
  VRRP_MASTER: "#eab308",
  VRRP_FAILOVER: "#ef4444",
  PING_RESULT: "#64748b",
};

/** Every row is this high, so only the ones in view have to exist: a long run has thousands. */
const ROW_PX = 24;
const ROW = "absolute inset-x-1 flex h-6 items-center gap-2 rounded px-2 text-left text-[11.5px]";

/** What happened, in order. Playback is controlled on the canvas; the row of the hop being shown is marked here. */
export function PacketTimeline() {
  const source = useLabStore((s) => s.timelineSource);
  const setSource = useLabStore((s) => s.setTimelineSource);
  const commands = useLabStore((s) => s.events);
  const protocols = useLabStore((s) => s.controlEvents);
  const selectedEventId = useLabStore((s) => s.selectedEventId);
  const act = useLabStore.getState;
  const { hop } = usePacketPlayer();
  const [filter, setFilter] = useState<"all" | "packets" | "drops">("all");
  const list = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 600 });
  const own = source === "commands";
  const rows = useMemo(() => {
    const list = own ? commands : protocols.slice().reverse();
    return filter === "all" ? list : list.filter((e) => (filter === "packets" ? e.type === "FRAME_SENT" : /DROPPED|UNREACHABLE|EXCEEDED/.test(e.type)));
  }, [own, commands, protocols, filter]);

  useEffect(() => {
    const at = hop ? rows.findIndex((e) => e.id === hop.id) * ROW_PX : -1;
    const box = list.current;
    if (!box || at < 0) return;
    if (at < box.scrollTop) box.scrollTop = at;
    else if (at + ROW_PX > box.scrollTop + box.clientHeight) box.scrollTop = at + ROW_PX - box.clientHeight;
  }, [hop, rows]);
  useEffect(() => {
    const box = list.current;
    if (!box) return;
    const ro = new ResizeObserver(() => setView({ top: box.scrollTop, height: box.clientHeight }));
    ro.observe(box);
    return () => ro.disconnect();
  }, [!rows.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const from = Math.max(0, Math.floor(view.top / ROW_PX) - 10);
  const shown = rows.slice(from, Math.ceil((view.top + view.height) / ROW_PX) + 10);

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1.5 border-b border-edge px-2 py-1.5 text-[11px]">
        <select value={source} onChange={(e) => setSource(e.target.value as "commands" | "protocols")} className="rounded border border-edge bg-panel-2 px-1.5 py-1 text-fg" aria-label="Which packets">
          <option value="commands">Last command</option>
          <option value="protocols">Protocol traffic (newest first)</option>
        </select>
        <select value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)} className="rounded border border-edge bg-panel-2 px-1.5 py-1 text-fg" aria-label="Filter events">
          <option value="all">All events</option>
          <option value="packets">Packets sent</option>
          <option value="drops">Drops only</option>
        </select>
        <span className="ml-auto tabular-nums text-muted">{rows.length}</span>
        {own && commands.length > 0 && (
          <button onClick={() => act().clearTimeline()} className="rounded px-1.5 py-1 text-muted hover:bg-panel-3 hover:text-fg">
            Clear
          </button>
        )}
      </div>
      {!rows.length ? (
        <Empty title={filter !== "all" ? "Nothing matches this filter" : own ? "No packets yet" : "No protocol packets yet"}>
          {own ? (
            <>
              Run a command that sends traffic, such as <code className="text-accent-2">ping</code>.
            </>
          ) : (
            "ARP ageing, LLDP, STP, OSPF, BGP and the others send packets by themselves. Open a lab that uses one and wait a few seconds."
          )}
        </Empty>
      ) : (
        <div ref={list} onScroll={(e) => setView({ top: e.currentTarget.scrollTop, height: e.currentTarget.clientHeight })} className="min-h-0 flex-1 overflow-y-auto" data-testid="timeline">
          <div className="relative" style={{ height: rows.length * ROW_PX }}>
          {shown.map((e, n) => {
            const now = e.id === hop?.id;
            return (
              <button
                key={e.id}
                title={e.message}
                style={{ top: (from + n) * ROW_PX }}
                onClick={() => {
                  act().selectEvent(e.id);
                  const i = own ? packetHops(commands).findIndex((h) => h.id === e.id) : -1;
                  if (i >= 0) act().showPacketHop(i);
                }}
                className={`${ROW} ${now ? "bg-accent-2/15" : e.id === selectedEventId ? "bg-panel-3" : "hover:bg-panel-2"}`}
              >
                {own && <span className="w-12 shrink-0 tabular-nums text-faint">{e.timeMs} ms</span>}
                <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: TYPE_COLOR[e.type] ?? "#64748b" }} />
                <span className="truncate text-fg2">{e.message}</span>
              </button>
            );
          })}
          </div>
        </div>
      )}
    </div>
  );
}
