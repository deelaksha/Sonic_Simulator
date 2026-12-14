"use client";
/** The selected device. The sections depend on what it is: a PC has no VLANs, a switch has no gateway field. */
import { useEffect, useState } from "react";
import { Copy, Cpu, Trash2 } from "lucide-react";
import { deviceVisual } from "../topology/deviceIcons";
import { useLabStore } from "@/lib/store/lab-store";
import { chassisKind, cpuView, hostView, peerOf, routeRows } from "@/lib/switch3d/model";
import { Device, findInterface, isHost, isRouter, isSwitch } from "@/lib/models/device";
import { isValidIpv4 } from "@/lib/models/ip";
import { saveSwitchSnapshot } from "@/lib/firebase/session-service";
import { generateSonicRunningConfig } from "@/lib/sonic/config-export";
import { IconButton, TabBar } from "@/components/ui/kit";
import { EditField, Facts, Grid, Title } from "./fields";
import { AddressFields, PortList, portState } from "./PortDetails";

type Section = "overview" | "ports" | "config" | "tables" | "stats";
const act = useLabStore.getState;

export function DevicePanel({ device }: { device: Device }) {
  const portId = useLabStore((s) => s.selectedInterfaceId);
  const [section, setSection] = useState<Section>("overview");
  const sw = isSwitch(device.type);
  const onePort = device.interfaces.length === 1;
  useEffect(() => {
    if (portId && !onePort) setSection("ports"); // a port picked on the hardware or a cable
  }, [portId, onePort]);
  const tabs = [
    { id: "overview" as const, label: "Overview" },
    ...(onePort ? [] : [{ id: "ports" as const, label: "Interfaces" }]),
    ...(sw ? [{ id: "config" as const, label: "Config" }] : []),
    { id: "tables" as const, label: "Tables" },
    { id: "stats" as const, label: "Counters" },
  ];
  const at = tabs.some((t) => t.id === section) ? section : "overview";
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1 px-3 pt-3">
        <div className="min-w-0 flex-1">
          <NameInput key={device.id} device={device} />
        </div>
        {chassisKind(device.type) && (
          <IconButton label="Open the hardware view" onClick={() => act().openDeviceView(device.id)}>
            <Cpu size={15} />
          </IconButton>
        )}
        <IconButton label={`Delete ${device.name}`} onClick={() => act().removeDevice(device.id)} className="hover:!text-danger">
          <Trash2 size={15} />
        </IconButton>
      </div>
      <TabBar<Section> label="Device sections" value={at} onChange={setSection} tabs={tabs} />
      <div className="min-h-0 flex-1 overflow-y-auto p-3" tabIndex={0} role="region" aria-label="Device details">
        {at === "overview" && <Overview device={device} />}
        {at === "ports" && <PortList device={device} />}
        {at === "config" && <Config device={device} />}
        {at === "tables" && <Tables device={device} />}
        {at === "stats" && <Statistics device={device} />}
      </div>
    </div>
  );
}

/** Renames on Enter or when leaving the field: names must be unique, so a half-typed one may be refused. */
function NameInput({ device }: { device: Device }) {
  const [name, setName] = useState(device.name);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setName(device.name), [device.name]);
  const commit = () => {
    if (name === device.name) return setError(null);
    const r = act().renameDevice(device.id, name);
    setError(r.ok ? null : (r.error ?? "This name cannot be used"));
    if (!r.ok) setName(device.name);
  };
  return (
    <>
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        aria-label="Device name"
        className="-ml-1.5 w-full rounded border border-transparent bg-transparent px-1.5 py-1 text-sm font-semibold text-fg hover:border-edge focus:border-accent-2"
      />
      {error && (
        <p role="alert" className="text-[11px] text-red-300">
          {error}
        </p>
      )}
    </>
  );
}

function Overview({ device }: { device: Device }) {
  const network = useLabStore((s) => s.network);
  const sw = isSwitch(device.type);
  const front = device.interfaces.filter((i) => !i.management && !i.logical);
  const nic = device.interfaces[0];
  const mgmt = device.interfaces.find((i) => i.management);
  const vlans = device.config.vlans?.filter((v) => v.id !== 1) ?? [];
  const svis = device.interfaces.filter((i) => i.logical && i.ipv4.length);
  const peer = nic && peerOf(network, device, nic);
  if (device.type === "internet")
    return <p className="text-[11.5px] leading-relaxed text-muted">Stands for the public internet. It answers pings to any address routed to it, and serves DNS, NTP and HTTP.</p>;
  if (device.interfaces.length === 1)
    return (
      <>
        <AddressFields device={device} i={nic} />
        <Gateway device={device} />
        <Facts
          rows={[
            ["IPv6", nic.ipv6.map((a) => `${a.address}/${a.prefix}`).join(", ")],
            ["Interface", `${nic.name}, ${portState(nic).text}`],
            ["Connected to", peer ? `${peer.deviceName} ${peer.ifName}` : "nothing"],
            ["Type", deviceVisual(device.type).label],
          ]}
        />
      </>
    );
  return (
    <>
      <Facts
        rows={[
          ["Type", deviceVisual(device.type).label],
          ["Model", sw ? (device.config.hwsku ?? "NetworkLab-Sim") : ""],
          ["Ports", `${front.filter((i) => i.operState === "up").length} of ${front.length} up`],
          ["Management", mgmt?.ipv4[0] && `${mgmt.ipv4[0].address}/${mgmt.ipv4[0].prefix}`],
          ["VLANs", vlans.map((v) => v.id).join(", ")],
          ["Addresses", svis.map((i) => `${i.name} ${i.ipv4[0].address}/${i.ipv4[0].prefix}`).join(", ")],
          ["Routes", device.routingTable.length],
        ]}
      />
      {isRouter(device.type) && <Gateway device={device} />}
      <div className="mt-2 flex flex-wrap gap-1" aria-label="Ports">
        {front.map((i) => (
          <button key={i.id} onClick={() => act().selectInterface(device.id, i.id)} title={`${i.name}: ${portState(i).text}`} aria-label={`${i.name}, ${portState(i).text}`} className="flex h-6 min-w-6 items-center justify-center gap-1 rounded border border-edge px-1 text-[10.5px] text-fg2 hover:border-accent-2">
            <span className={`h-1.5 w-1.5 rounded-full ${portState(i).dot}`} />
            {i.name.replace(/^\D+/, "")}
          </button>
        ))}
      </div>
      {sw && <DataplaneMode device={device} />}
    </>
  );
}

function Gateway({ device }: { device: Device }) {
  return (
    <EditField
      label="Gateway"
      value={device.config.defaultGateway ?? ""}
      placeholder="none"
      apply={(v) => {
        if (v && !isValidIpv4(v)) return "That is not an IPv4 address.";
        act().setDefaultGateway(device.id, v || undefined);
      }}
    />
  );
}

/** SONiC-VS (kernel forwards) or hardware ASIC (only CPU traffic is visible to tcpdump). */
function DataplaneMode({ device }: { device: Device }) {
  const mode = (device.config.features?.["dataplane-mode"] as { mode?: string } | undefined)?.mode === "hardware" ? "hardware" : "vs";
  return (
    <>
      <Title>Packets are forwarded by</Title>
      <div className="flex rounded-md border border-edge p-0.5 text-[11.5px]" role="group" aria-label="Forwarding">
        {(["vs", "hardware"] as const).map((m) => (
          <button key={m} onClick={() => act().setDataplaneMode(device.id, m)} aria-pressed={mode === m} className={`flex-1 rounded px-2 py-1 ${mode === m ? "bg-accent-2/15 text-accent-2" : "text-muted hover:text-fg"}`}>
            {m === "vs" ? "Linux kernel (VS)" : "Switching chip"}
          </button>
        ))}
      </div>
      <p className="mt-1 text-[11px] leading-relaxed text-muted">{mode === "vs" ? "tcpdump on a port sees every frame." : "tcpdump on a port sees only frames to and from the CPU, as on a real switch."}</p>
    </>
  );
}

function Config({ device }: { device: Device }) {
  const text = generateSonicRunningConfig(device);
  const [note, setNote] = useState<string | null>(null);
  const say = (m: string) => (setNote(m), setTimeout(() => setNote(null), 4000));
  return (
    <div className="flex h-full flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <button className="btn flex items-center gap-1 !px-2 !py-1 text-[11px]" onClick={() => navigator.clipboard.writeText(text).then(() => say("Copied."))}>
          <Copy size={12} /> Copy
        </button>
        <button
          className="btn !px-2 !py-1 text-[11px]"
          onClick={() =>
            saveSwitchSnapshot(device, `${device.name}, ${new Date().toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`).then(
              () => say("Saved. You find it under Saved labs, Switch configurations."),
              () => say("It could not be saved."),
            )
          }
        >
          Save a copy
        </button>
        {note && (
          <span role="status" className="text-[11px] text-muted">
            {note}
          </span>
        )}
      </div>
      <pre tabIndex={0} aria-label="Running configuration" className="min-h-0 flex-1 overflow-auto rounded border border-edge bg-sunken p-2 font-mono text-[11px] leading-relaxed text-fg2">{text}</pre>
    </div>
  );
}

function Tables({ device }: { device: Device }) {
  const view = hostView(device);
  const sw = isSwitch(device.type);
  return (
    <>
      {sw && (
        <>
          <Title>MAC addresses (FDB)</Title>
          <Grid head={["MAC", "VLAN", "port", "type"]} empty="Nothing learned yet." rows={device.macTable.map((m) => [m.mac, m.vlan, findInterface(device, m.interfaceId)?.name ?? m.interfaceId, m.static ? "static" : "learned"])} />
        </>
      )}
      <Title>{sw || isRouter(device.type) ? "ARP" : "ARP cache"}</Title>
      <Grid head={["IP", "MAC", "port", "state"]} empty="Empty. It fills when the device talks to a neighbour." rows={view.arp.map((a) => [a.ip, a.state === "incomplete" ? "—" : a.mac, a.dev, a.state])} />
      <Title>Routes</Title>
      <Grid head={["destination", "next hop", "port", "source"]} empty="No routes." rows={routeRows(device).map((r) => [r.dest, r.via, r.dev, r.type])} />
      {isHost(device.type) && view.sockets.length > 0 && (
        <>
          <Title>Sockets</Title>
          <Grid head={["", "state", "local", "peer", "process"]} empty="" rows={view.sockets.map((s) => [s.netid, s.state, s.local, s.peer, s.process])} />
        </>
      )}
    </>
  );
}

function Statistics({ device }: { device: Device }) {
  const cpu = isSwitch(device.type) ? cpuView(device) : undefined;
  return (
    <>
      <Title>Ports</Title>
      <Grid head={["port", "in", "out", "dropped"]} empty="No ports." rows={device.interfaces.map((i) => [i.name, i.statistics.rxFrames, i.statistics.txFrames, i.statistics.rxDropped + i.statistics.txDropped])} />
      <p className="mt-1 text-[11px] text-muted">Frames since the lab started. Open a port under Interfaces for bytes and rates.</p>
      {cpu && (
        <>
          <Title>Packets to the CPU</Title>
          <Facts
            rows={[
              ["Received", cpu.totalTrapped],
              ["Policed", `${cpu.totalPoliced} dropped by CoPP`],
            ]}
          />
          <Grid head={["trap group", "queue", "packets", "dropped"]} empty="None yet. Only packets for the switch itself and protocol packets go to the CPU." rows={cpu.groups.map((g) => [g.group, g.queue, g.pkts, g.dropPkts])} />
          <Title>Containers</Title>
          <Grid head={["name", "state", "processes"]} empty="" rows={cpu.containers.map((c) => [c.name, c.state, c.processes.filter((p) => p !== "supervisord").slice(0, 2).join(", ")])} />
        </>
      )}
    </>
  );
}
