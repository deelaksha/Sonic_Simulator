/** Labs saved by older versions: bring what is stored in another form now into the new form. */
import type { Device } from "../models/device";
import type { PfcState, WatchdogAction } from "../commands/sonic/qospfc";
import { FILES_KEY } from "../sonicdb/persist";
import { frontPorts } from "../switch3d/model";

/** Until December 2026 the PFC watchdog had one setting for a list of ports. */
interface OldPfcwd {
  started?: boolean;
  action?: WatchdogAction;
  detectionTime?: number;
  restorationTime?: number;
  pollInterval?: number;
  ports?: string[];
}

function pfcwd(features: Record<string, unknown> | undefined, all: string[]): void {
  const pfc = features?.pfc as PfcState | undefined;
  const old = pfc?.pfcwd as OldPfcwd | undefined;
  if (!pfc || !old || typeof old.started !== "boolean") return;
  const ports = !old.started ? [] : !old.ports?.length || old.ports.includes("all") ? all : old.ports;
  const { detectionTime, restorationTime, action } = old;
  pfc.pfcwd = {
    ...(old.pollInterval !== undefined && { pollInterval: old.pollInterval }),
    ...(ports.length && { ports: Object.fromEntries(ports.map((p) => [p, { detectionTime, restorationTime, action }])) }),
  };
}

export function upgradeDevices(devices: Record<string, Device>): void {
  for (const d of Object.values(devices)) {
    const all = frontPorts(d).map((i) => i.name);
    pfcwd(d.config?.features, all);
    const files = d.config?.features?.[FILES_KEY] as Record<string, { features?: Record<string, unknown> }> | undefined;
    for (const f of Object.values(files ?? {})) pfcwd(f.features, all);
  }
}
