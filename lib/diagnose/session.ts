/**
 * Read one saved lab by session ID from Firestore over REST. The browser SDK
 * (lib/firebase/session-service.ts) keeps a connection open and gives up after
 * 1.2 s, which is wrong for a short-lived API call on a cold server.
 */
import { getEnvFirebaseConfig } from "../firebase/config";
import type { LabInput } from "./index";

export { SESSION_ID } from "./session-id";

type Value = {
  stringValue?: string;
  integerValue?: string;
  doubleValue?: number;
  booleanValue?: boolean;
  nullValue?: null;
  mapValue?: { fields?: Record<string, Value> };
  arrayValue?: { values?: Value[] };
};

function decode(v: Value): unknown {
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.integerValue !== undefined) return Number(v.integerValue);
  if (v.doubleValue !== undefined) return v.doubleValue;
  if (v.booleanValue !== undefined) return v.booleanValue;
  if (v.mapValue) return Object.fromEntries(Object.entries(v.mapValue.fields ?? {}).map(([k, x]) => [k, decode(x)]));
  if (v.arrayValue) return (v.arrayValue.values ?? []).map(decode);
  return null;
}

export class PrivateLab extends Error {}

/** The saved lab, or null when there is no such session. Throws when the database cannot be reached. */
export async function loadLabSession(id: string): Promise<LabInput | null> {
  const cfg = getEnvFirebaseConfig()!;
  const fields = ["id", "name", "updatedAt", "networkJson", "network", "terminals", "owner", "shared"].map((f) => `mask.fieldPaths=${f}`).join("&");
  const url = `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/(default)/documents/sonic_sessions/${encodeURIComponent(id)}?${fields}&key=${cfg.apiKey}`;
  const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(8000) });
  if (res.status === 404) return null;
  if (res.status === 403) throw new PrivateLab();
  if (!res.ok) throw new Error(`the session database answered HTTP ${res.status}`);
  const doc = (await res.json()) as { fields?: Record<string, Value> };
  const data = decode({ mapValue: { fields: doc.fields } }) as Record<string, unknown>;
  if (data.owner && data.shared !== true) throw new PrivateLab();
  // Sessions saved before the network was packed as JSON hold it as a plain map.
  const network = typeof data.networkJson === "string" ? JSON.parse(data.networkJson) : data.network;
  return { id, name: data.name, updatedAt: data.updatedAt, terminals: data.terminals, network } as LabInput;
}
