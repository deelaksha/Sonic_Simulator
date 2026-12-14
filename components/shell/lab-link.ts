import { SESSION_ID } from "@/lib/diagnose/session-id";

/** The part of the URL after "#": the lab, and the device whose hardware is shown. */
export const labHash = (id: string, deviceId?: string | null) => `#${id}${deviceId ? `/${deviceId}` : ""}`;

/** `bad`: it was meant to be a link to a lab, but it is cut off or misspelled. */
export function parseLabHash(hash: string): { id?: string; deviceId?: string; bad?: boolean } {
  const [id, deviceId] = hash.replace(/^#/, "").split("/");
  return SESSION_ID.test(id) ? { id, deviceId: deviceId || undefined } : id ? { bad: true } : {};
}

/** The hardware of a device in a browser tab of its own: the same lab, kept in step with this one. */
export const openHardwareTab = (id: string, deviceId: string) => void window.open(`${location.pathname}${labHash(id, deviceId)}`, "_blank", "noopener");
