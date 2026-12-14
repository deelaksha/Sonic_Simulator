"use client";
import { useEffect, useState } from "react";
import { Activity, Package, Radar, SlidersHorizontal } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { Boundary, Empty, TabBar } from "@/components/ui/kit";
import { DeviceConfigPanel } from "./DeviceConfigPanel";
import { PacketInspector } from "./PacketInspector";
import { TrafficPanel } from "./TrafficPanel";
import { SflowPanel } from "./SflowPanel";

export type InspectorTab = "device" | "packet" | "traffic" | "sflow";

export function Inspector({ tab, setTab }: { tab: InspectorTab; setTab(t: InspectorTab): void }) {
  const selectedDeviceId = useLabStore((s) => s.selectedDeviceId);
  const selectedEventId = useLabStore((s) => s.selectedEventId);
  const [seen] = useState({ event: selectedEventId, device: selectedDeviceId });

  // Follow the user's focus: picking a packet shows it, picking a device shows that.
  useEffect(() => {
    if (selectedEventId && selectedEventId !== seen.event) setTab("packet");
    seen.event = selectedEventId;
  }, [selectedEventId, setTab, seen]);
  useEffect(() => {
    if (selectedDeviceId && selectedDeviceId !== seen.device && tab === "packet") setTab("device");
    seen.device = selectedDeviceId;
  }, [selectedDeviceId, setTab, tab, seen]);

  return (
    <div className="flex h-full min-w-0 flex-col">
      <TabBar<InspectorTab>
        label="Inspector"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "device", label: "Device", icon: <SlidersHorizontal size={13} /> },
          { id: "packet", label: "Packet", icon: <Package size={13} /> },
          { id: "traffic", label: "Traffic", icon: <Activity size={13} /> },
          { id: "sflow", label: "sFlow", icon: <Radar size={13} /> },
        ]}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <Boundary key={tab} name="This panel">
          {tab === "device" ? selectedDeviceId ? <DeviceConfigPanel /> : <Empty title="Nothing selected">Click a device to see and change its ports and addresses.</Empty> : tab === "packet" ? <PacketInspector /> : tab === "traffic" ? <TrafficPanel /> : <SflowPanel />}
        </Boundary>
      </div>
    </div>
  );
}
