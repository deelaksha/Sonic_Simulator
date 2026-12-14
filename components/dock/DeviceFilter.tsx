"use client";
import { useEffect, useState } from "react";
import { useLabStore } from "@/lib/store/lab-store";
import { useDeviceNames } from "@/lib/store/use-device-names";

/** The device a panel shows. It follows the selection until another one is chosen here. */
export function useDeviceFilter() {
  const selected = useLabStore((s) => s.selectedDeviceId);
  const [device, setDevice] = useState(selected ?? "");
  useEffect(() => void (selected && setDevice(selected)), [selected]);
  const exists = useLabStore((s) => !!s.network.devices[device]);
  return { device: exists ? device : "", setDevice };
}

export function DeviceSelect({ value, onChange, all, switches }: { value: string; onChange(id: string): void; all?: boolean; switches?: boolean }) {
  const list = Object.values(useDeviceNames())
    .filter((d) => !switches || d.type === "switch")
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} aria-label="Device" className="max-w-[12rem] rounded border border-edge bg-panel-2 px-1.5 py-1 text-fg">
      {all && <option value="">All devices</option>}
      {list.map((d) => (
        <option key={d.id} value={d.id}>
          {d.name}
        </option>
      ))}
    </select>
  );
}
