"use client";
/** Shows what is selected: a device, a cable or a packet. With two of them, the one picked last, and tabs to switch. */
import { useEffect, useState } from "react";
import { Cable, Package, PanelRightClose, Pin, PinOff, SlidersHorizontal } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { Boundary, Empty, IconButton, TabBar } from "@/components/ui/kit";
import { CablePanel } from "./CablePanel";
import { DevicePanel } from "./DevicePanel";
import { PacketInspector } from "./PacketInspector";

type Kind = "device" | "cable" | "packet";

/** Is anything selected that the inspector can show? */
export const useHasSelection = () => useLabStore((s) => !!(s.selectedEventId || (s.selectedDeviceId && s.network.devices[s.selectedDeviceId]) || (s.selectedConnectionId && s.network.connections.some((c) => c.id === s.selectedConnectionId))));

/** `onPin` is missing on small screens, where the inspector lies over the canvas. */
export function Inspector({ onClose, pinned, onPin }: { onClose(): void; pinned: boolean; onPin?(): void }) {
  const device = useLabStore((s) => (s.selectedDeviceId ? s.network.devices[s.selectedDeviceId] : undefined));
  const cable = useLabStore((s) => (s.network.connections.some((c) => c.id === s.selectedConnectionId) ? s.selectedConnectionId : undefined));
  const event = useLabStore((s) => s.selectedEventId);
  const portId = useLabStore((s) => s.selectedInterfaceId);
  const [kind, setKind] = useState<Kind>(event ? "packet" : "device");
  useEffect(() => void (device && setKind("device")), [device?.id, portId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => void (cable && setKind("cable")), [cable]);
  useEffect(() => void (event && setKind("packet")), [event]);

  const tabs = [
    ...(device ? [{ id: "device" as const, label: "Device", icon: <SlidersHorizontal size={13} /> }] : []),
    ...(cable ? [{ id: "cable" as const, label: "Cable", icon: <Cable size={13} /> }] : []),
    ...(event ? [{ id: "packet" as const, label: "Packet", icon: <Package size={13} /> }] : []),
  ];
  const at = tabs.some((t) => t.id === kind) ? kind : tabs[0]?.id;
  return (
    <div className="flex h-full min-w-0 flex-col">
      <TabBar<Kind>
        label="Inspector"
        value={at ?? "device"}
        onChange={setKind}
        tabs={tabs}
        right={
          <>
            {onPin && (
              <IconButton label={pinned ? "Unpin: hide the inspector when nothing is selected" : "Keep the inspector open"} active={pinned} onClick={onPin} className="!h-7">
                {pinned ? <PinOff size={14} /> : <Pin size={14} />}
              </IconButton>
            )}
            <IconButton label="Hide the inspector" onClick={onClose} className="!h-7">
              <PanelRightClose size={15} />
            </IconButton>
          </>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <Boundary key={at} name="This panel">
          {!at && <Empty title="Nothing selected">Click a device, a cable or a packet.</Empty>}
          {at === "device" && device && <DevicePanel key={device.id} device={device} />}
          {at === "cable" && cable && <CablePanel id={cable} />}
          {at === "packet" && <PacketInspector />}
        </Boundary>
      </div>
    </div>
  );
}
