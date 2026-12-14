/** Read a lab file (Export / Import) defensively: it may come from anywhere. */
import type { Device } from "../models/device";
import type { Connection } from "../models/topology";

const MAX_BYTES = 5_000_000;
const MAX_DEVICES = 200;
const TYPES = new Set(["pc", "server", "switch", "router", "firewall", "internet", "dns-server", "dhcp-server", "ntp-server"]);

export interface LabFile {
  name: string;
  devices: Device[];
  connections: Connection[];
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const isId = (x: unknown) => typeof x === "string" && x.length > 0 && x.length <= 100 && !["__proto__", "constructor", "prototype"].includes(x);

function validDevice(d: unknown): d is Device {
  if (!isObj(d) || !isId(d.id) || typeof d.name !== "string" || !TYPES.has(d.type as string)) return false;
  if (!isObj(d.config) || !isObj(d.ui) || !Number.isFinite(d.ui.x) || !Number.isFinite(d.ui.y)) return false;
  if (![d.routingTable, d.arpTable, d.macTable].every(Array.isArray) || !Array.isArray(d.interfaces)) return false;
  return d.interfaces.every((i) => isObj(i) && isId(i.id) && typeof i.name === "string" && typeof i.mac === "string" && Array.isArray(i.ipv4) && isObj(i.vlan) && isObj(i.statistics));
}

/** The lab in the file, or null if the file is not a usable lab. Cables to missing or already used ports are dropped. */
export function parseLabFile(json: string): LabFile | null {
  if (json.length > MAX_BYTES) return null;
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isObj(data) || !Array.isArray(data.devices) || !data.devices.length || data.devices.length > MAX_DEVICES || !data.devices.every(validDevice)) return null;
  const devices = data.devices as Device[];
  if (new Set(devices.map((d) => d.id)).size !== devices.length) return null;

  const ports = new Set(devices.flatMap((d) => d.interfaces.map((i) => `${d.id}|${i.id}`)));
  const used = new Set<string>();
  const connections = (Array.isArray(data.connections) ? data.connections : []).filter((c): c is Connection => {
    if (!isObj(c) || !isId(c.id) || !isObj(c.a) || !isObj(c.b)) return false;
    const ends = [c.a, c.b].map((e) => `${e.deviceId}|${e.interfaceId}`);
    if (ends[0] === ends[1] || ends.some((e) => !ports.has(e) || used.has(e))) return false;
    ends.forEach((e) => used.add(e));
    return true;
  });
  // The cable list is the truth; a port must not claim a peer that is not in it.
  const portOf = new Map(devices.flatMap((d) => d.interfaces.map((i) => [`${d.id}|${i.id}`, i] as const)));
  portOf.forEach((i) => (i.connectedTo = undefined));
  for (const { a, b } of connections) {
    portOf.get(`${a.deviceId}|${a.interfaceId}`)!.connectedTo = { deviceId: b.deviceId, interfaceId: b.interfaceId };
    portOf.get(`${b.deviceId}|${b.interfaceId}`)!.connectedTo = { deviceId: a.deviceId, interfaceId: a.interfaceId };
  }
  return { name: typeof data.name === "string" && data.name.trim() ? data.name.slice(0, 120) : "Imported Lab", devices, connections };
}
