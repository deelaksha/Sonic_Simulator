"use client";
/** Ports of a device: one line each, and everything about the one that is open. */
import { ChevronRight } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { Device, findInterface, isHost, isRouter, isSwitch } from "@/lib/models/device";
import { NetInterface } from "@/lib/models/interface";
import { isValidIpv4, isValidPrefix, unusableHostAddress } from "@/lib/models/ip";
import { fmtBps, portViews, recentFrames, speedLabel } from "@/lib/switch3d/model";
import { EditField, Facts, Grid, Title } from "./fields";

const act = useLabStore.getState;

export function portState(i: NetInterface): { text: string; cls: string; dot: string } {
  if (i.adminState === "down") return { text: "shut down", cls: "text-red-300", dot: "bg-danger" };
  if (i.operState === "up") return { text: "up", cls: "text-green-400", dot: "bg-ok" };
  if (!i.connectedTo && !i.logical) return { text: "free", cls: "text-muted", dot: "bg-slate-500" };
  return { text: "down", cls: "text-amber-400", dot: "bg-warn" };
}

/** Switch ports and Linux ports are changed with the device's own command, which then shows in its terminal. */
export function setPort(device: Device, i: NetInterface, up: boolean) {
  if (!isSwitch(device.type)) {
    const cmd = `ip link set ${i.name} ${up ? "up" : "down"}`;
    const r = act().execCommand(device.id, cmd);
    act().appendTerminal(device.id, [{ text: `# ${cmd}  (applied from the inspector)`, kind: "output", lineKind: "muted" }, ...r.output.map((o) => ({ text: o.text, kind: "output" as const, lineKind: o.kind }))]);
  } else if (/^Ethernet\d+$/.test(i.name)) act().runCliScript(device.id, ["configure terminal", `interface Ethernet ${i.name.slice(8)}`, up ? "no shutdown" : "shutdown", "end"]);
  else act().setAdminState(device.id, i.id, up);
}

export function AddressFields({ device, i }: { device: Device; i: NetInterface }) {
  const ip = i.ipv4[0];
  return (
    <>
      <EditField
        label="IP and mask"
        value={ip ? `${ip.address}/${ip.prefix}` : ""}
        placeholder="192.168.1.10/24"
        apply={(v) => {
          if (!v) return ip && act().clearInterfaceIp(device.id, i.id, ip.address), null;
          const [a, p] = v.split("/");
          if (!isValidIpv4(a)) return "That is not an IPv4 address.";
          if (!p || !isValidPrefix(Number(p))) return "Add the mask length, for example /24.";
          const odd = unusableHostAddress(a, Number(p));
          if (odd) return odd;
          act().setInterfaceIp(device.id, i.id, a, Number(p));
        }}
      />
      <EditField label="MAC" value={i.mac} apply={(v) => act().setInterfaceMac(device.id, i.id, v).error} />
    </>
  );
}

export function PortList({ device }: { device: Device }) {
  const open = useLabStore((s) => s.selectedInterfaceId);
  return (
    <ul className="divide-y divide-edge/60">
      {device.interfaces.map((i) => {
        const st = portState(i);
        const on = open === i.id;
        const peer = i.connectedTo && act().network.devices[i.connectedTo.deviceId];
        const about = i.ipv4[0] ? `${i.ipv4[0].address}/${i.ipv4[0].prefix}` : isSwitch(device.type) && !i.logical && !i.management ? (i.vlan.mode === "trunk" ? "trunk" : i.vlan.accessVlan > 1 ? `VLAN ${i.vlan.accessVlan}` : "") : "";
        return (
          <li key={i.id}>
            <button onClick={() => useLabStore.setState({ selectedInterfaceId: on ? undefined : i.id })} aria-expanded={on} className="flex w-full items-center gap-2 rounded px-1 py-1.5 text-left text-[11.5px] hover:bg-panel-3">
              <ChevronRight size={12} className={`shrink-0 text-faint ${on ? "rotate-90" : ""}`} />
              <span className={`h-2 w-2 shrink-0 rounded-full ${st.dot}`} />
              <span className="w-[5.5rem] shrink-0 font-medium text-fg">{i.name}</span>
              <span className="min-w-0 flex-1 truncate text-muted">
                {about}
                {peer && `${about ? " · " : ""}to ${peer.name}`}
              </span>
              <span className={st.cls}>{st.text}</span>
            </button>
            {on && <PortDetails device={device} i={i} />}
          </li>
        );
      })}
    </ul>
  );
}

function PortDetails({ device, i }: { device: Device; i: NetInterface }) {
  const net = useLabStore((s) => s.network);
  const captures = useLabStore((s) => s.captures);
  const p = portViews(device, net).find((x) => x.id === i.id); // front ports only
  const frames = recentFrames(captures, device.id, i.id, 8);
  const peer = i.connectedTo && net.devices[i.connectedTo.deviceId];
  const cable = net.connections.find((c) => c.a.interfaceId === i.id || c.b.interfaceId === i.id);
  const drops = Object.entries(p?.drops ?? {});
  const s = i.statistics;
  return (
    <div className="space-y-2 pb-3 pl-6 pr-1" data-testid="port-details">
      <div className="flex flex-wrap gap-1.5">
        <button className="btn !px-2 !py-1 text-[11px]" onClick={() => setPort(device, i, i.adminState === "down")}>
          {i.adminState === "down" ? "Bring up" : "Shut down"}
        </button>
        {cable && (
          <button className="btn !px-2 !py-1 text-[11px]" onClick={() => act().selectConnection(cable.id)}>
            Show the cable
          </button>
        )}
      </div>
      {(isHost(device.type) || isRouter(device.type)) && <AddressFields device={device} i={i} />}
      {isSwitch(device.type) && p && i.vlan.mode === "access" && (
        <EditField
          label="Access VLAN"
          value={String(i.vlan.accessVlan)}
          apply={(v) => {
            const n = Number(v);
            if (!Number.isInteger(n) || n < 2 || n > 4094) return "A VLAN number from 2 to 4094.";
            act().setAccessVlan(device.id, i.id, n);
          }}
        />
      )}
      <Facts
        rows={[
          ["Connected to", peer ? `${peer.name} ${findInterface(peer, i.connectedTo!.interfaceId)?.name ?? ""}` : i.logical ? "" : "nothing"],
          ["Speed", i.logical ? "" : speedLabel(i.speed)],
          ["VLAN", isSwitch(device.type) && p && i.vlan.mode === "trunk" ? p.vlan : ""],
          ["IP", isSwitch(device.type) ? i.ipv4.map((a) => `${a.address}/${a.prefix}`).join(", ") : ""],
          ["IPv6", i.ipv6.map((a) => `${a.address}/${a.prefix}`).join(", ")],
          ["MAC", isSwitch(device.type) ? <span className="font-mono">{i.mac}</span> : ""],
          ["PortChannel", p?.lag ? `${p.lag.name} (${p.lag.static ? "static" : p.lag.selected ? "selected" : "not selected"})` : ""],
          ["LLDP neighbour", p?.lldp ? `${p.lldp.sysName ?? p.lldp.chassisId} ${p.lldp.portId}` : ""],
          ["Rate now", p?.rate ? `in ${fmtBps(p.rate.rxBps)}, out ${fmtBps(p.rate.txBps)}` : ""],
        ]}
      />
      <Grid
        head={["", "in", "out"]}
        empty=""
        rows={[
          ["frames", s.rxFrames, s.txFrames],
          ["bytes", s.rxBytes, s.txBytes],
          ["broadcast", s.rxBroadcast ?? 0, s.txBroadcast ?? 0],
          ["multicast", s.rxMulticast ?? 0, s.txMulticast ?? 0],
          ["dropped", s.rxDropped, s.txDropped],
        ]}
      />
      {drops.length > 0 && <Facts rows={drops.map(([k, n]) => [k, <span key={k} className="text-red-300">{n} dropped</span>])} />}
      {frames.length > 0 && (
        <div>
          <Title>Last frames on this port</Title>
          {frames.map((f, n) => (
            <div key={n} className="truncate font-mono text-[10.5px] text-fg2" title={f.frame.meta.summary}>
              <span className="text-muted">{f.dir === "rx" ? "in " : "out"}</span> {f.trapped && <span className="text-violet-300">to CPU </span>}
              {f.frame.meta.summary}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
