"use client";
/** Right-click menu of a device or a cable, the same in the topology and the realistic view. */
import { useState } from "react";
import { Cable, Cpu, ExternalLink, Power, SlidersHorizontal, TerminalSquare, Trash2 } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { findInterface } from "@/lib/models/device";
import { chassisKind } from "@/lib/switch3d/model";
import { MenuItem, MenuList } from "@/components/ui/kit";
import { openHardwareTab } from "@/components/shell/lab-link";
import { setPort } from "@/components/inspector/PortDetails";

const act = useLabStore.getState;
const icon = { size: 14 };

function deviceItems(id: string, edit: () => void): MenuItem[] {
  const d = act().network.devices[id];
  if (!d) return [];
  const cables = act().network.connections.filter((c) => c.a.deviceId === id || c.b.deviceId === id);
  return [
    { label: "Open the terminal", icon: <TerminalSquare {...icon} />, disabled: d.type === "internet", run: () => (act().selectDevice(id), act().openTerminal()) },
    { label: "Look at the hardware", icon: <Cpu {...icon} />, disabled: !chassisKind(d.type), run: () => act().openDeviceView(id) },
    { label: "Hardware in a new tab", icon: <ExternalLink {...icon} />, disabled: !chassisKind(d.type), run: () => openHardwareTab(act().currentSessionId!, id) },
    { label: "Configure", icon: <SlidersHorizontal {...icon} />, run: () => (act().selectDevice(id), edit()) },
    null,
    { label: `Remove its cables (${cables.length})`, icon: <Cable {...icon} />, disabled: !cables.length, run: () => act().transact(() => cables.forEach((c) => act().disconnect(c.id))) },
    { label: `Delete ${d.name}`, icon: <Trash2 {...icon} />, danger: true, run: () => act().removeDevice(id) },
  ];
}

function cableItems(id: string, edit: () => void): MenuItem[] {
  const net = act().network;
  const c = net.connections.find((x) => x.id === id);
  if (!c) return [];
  const ends = [c.a, c.b].map((e) => ({ d: net.devices[e.deviceId], i: findInterface(net.devices[e.deviceId], e.interfaceId)! }));
  return [
    { label: "Show the cable", icon: <Cable {...icon} />, run: () => (act().selectConnection(id), edit()) },
    null,
    ...ends.map(({ d, i }) => ({ label: `${i.adminState === "down" ? "Bring up" : "Shut down"} ${d.name} ${i.name}`, icon: <Power {...icon} />, run: () => setPort(d, i, i.adminState === "down") })),
    null,
    { label: "Remove the cable", icon: <Trash2 {...icon} />, danger: true, run: () => act().disconnect(id) },
  ];
}

/** `edit`: make the inspector visible. */
export function useItemMenu(edit: () => void) {
  const [at, setAt] = useState<{ kind: "device" | "cable"; id: string; x: number; y: number } | null>(null);
  const open = (kind: "device" | "cable", id: string) => (e: { preventDefault(): void; clientX: number; clientY: number }) => {
    e.preventDefault();
    if (kind === "device") act().selectDevice(id);
    else act().selectConnection(id);
    setAt({ kind, id, x: e.clientX, y: e.clientY });
  };
  const menu = at && <MenuList label={at.kind === "device" ? "Device" : "Cable"} items={(at.kind === "device" ? deviceItems : cableItems)(at.id, edit)} x={at.x} y={at.y} onClose={() => setAt(null)} />;
  return { open, menu };
}
