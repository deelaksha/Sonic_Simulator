/**
 * Session & Switch Configuration Service
 * Provides Firestore persistence for complete network sessions,
 * switch configurations, and standalone switch configuration snapshots.
 *
 * Includes an automatic local storage fallback so sessions are never lost
 * even before Firebase credentials are configured.
 */
import {
  collection,
  doc,
  getDocs,
  getDoc,
  setDoc,
  deleteDoc,
  query,
  orderBy,
  serverTimestamp,
} from "firebase/firestore";
import { getFirestoreDb, isFirebaseConfigured } from "./config";
import { getAppStorage } from "./storage-fallback";
import {
  CloudSessionData,
  CloudSessionListItem,
  SwitchConfigDetail,
  SwitchSummary,
  SwitchSnapshot,
} from "./types";
import { NetworkState } from "../models/topology";
import { TerminalLine } from "../store/lab-store";
import { CliStack } from "../commands/sonic-cli";
import { isSwitch, Device } from "../models/device";
import { generateSonicRunningConfig } from "../sonic/config-export";

const SESSIONS_COLLECTION = "sonic_sessions";
const SWITCH_SNAPSHOTS_COLLECTION = "sonic_switch_configs";
/** Firestore refuses documents over 1 MiB; leave room for its own overhead. */
const MAX_DOC_BYTES = 950_000;
const CLOUD_TIMEOUT_MS = 8000;

/** The ID is the only key to a lab, so it must not be guessable. */
export const newSessionId = () => `session_${Date.now()}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

const LOCAL_SESSIONS_KEY = "sonic_simulator_local_sessions";
const LOCAL_SWITCHES_KEY = "sonic_simulator_local_switch_snapshots";

function cleanForFirestore<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj));
}

/**
 * Firestore rejects nested arrays ("Nested arrays are not supported"), and daemon state
 * holds them (e.g. bgpd EVPN extended communities, number[][]). The device model fields
 * travel as JSON strings ("<key>Json") in the Firestore document and are parsed back on read.
 */
function packForFirestore<T extends object>(obj: T, keys: (keyof T & string)[]): Record<string, unknown> {
  const out = { ...obj } as Record<string, unknown>;
  for (const k of keys) {
    if (out[k] === undefined) continue;
    out[`${k}Json`] = JSON.stringify(out[k]);
    delete out[k];
  }
  return out;
}

function unpackFromFirestore<T>(data: Record<string, unknown>, keys: string[]): T {
  const out: Record<string, unknown> = { ...data };
  for (const k of keys) {
    if (typeof out[`${k}Json`] !== "string") continue;
    out[k] = JSON.parse(out[`${k}Json`] as string);
    delete out[`${k}Json`];
  }
  return out as T;
}

const SESSION_JSON_KEYS = ["network", "switches"] as const;
const SNAPSHOT_JSON_KEYS = ["config", "interfaces", "features"] as const;

function withTimeout<T>(promise: Promise<T>, ms = 1200): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeoutPromise = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Firestore operation timed out")), ms);
  });
  return Promise.race([
    promise.then((res) => {
      clearTimeout(timer);
      return res;
    }),
    timeoutPromise,
  ]);
}

// ---------------------------------------------------------------------------
// Helpers to build summaries and details for switches
// ---------------------------------------------------------------------------

export function extractSwitchesData(
  network: NetworkState,
  terminals: Record<string, TerminalLine[]>,
  terminalHistory: Record<string, string[]>,
  cliMode: Record<string, CliStack>,
): {
  summaries: SwitchSummary[];
  details: Record<string, SwitchConfigDetail>;
} {
  const summaries: SwitchSummary[] = [];
  const details: Record<string, SwitchConfigDetail> = {};

  const devices = Object.values(network.devices);
  for (const dev of devices) {
    if (!isSwitch(dev.type)) continue;

    const vlans = (dev.config.vlans || []).map((v) => v.id);
    const features = Object.keys(dev.config.features || {});
    const ipAddresses: string[] = [];
    for (const iface of dev.interfaces) {
      for (const ip of iface.ipv4) ipAddresses.push(`${ip.address}/${ip.prefix}`);
      for (const ip6 of iface.ipv6) ipAddresses.push(`${ip6.address}/${ip6.prefix}`);
    }

    const firstIfaceMac = dev.interfaces[0]?.mac || "00:00:00:00:00:00";
    const runningConfigText = generateSonicRunningConfig(dev);

    summaries.push({
      id: dev.id,
      name: dev.name,
      hostname: dev.config.hostname || dev.name,
      portCount: dev.interfaces.length,
      vlans,
      features,
      ipAddresses,
      macAddress: firstIfaceMac,
    });

    details[dev.id] = {
      deviceId: dev.id,
      name: dev.name,
      hostname: dev.config.hostname || dev.name,
      ports: dev.interfaces.length,
      interfaces: dev.interfaces,
      vlans: dev.config.vlans || [],
      features: dev.config.features || {},
      routingTable: dev.routingTable,
      routingTable6: dev.routingTable6,
      runningConfigText,
      terminalHistory: terminalHistory[dev.id] || [],
      terminalLines: terminals[dev.id] || [],
      cliMode: cliMode[dev.id] || [],
    };
  }

  return { summaries, details };
}

// ---------------------------------------------------------------------------
// LocalStorage Fallback Layer (used when Firebase is offline / unconfigured)
// ---------------------------------------------------------------------------

function getLocalSessions(): Record<string, CloudSessionData> {
  const storage = getAppStorage();
  try {
    const raw = storage.getItem(LOCAL_SESSIONS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveLocalSession(session: CloudSessionData): void {
  const storage = getAppStorage();
  try {
    const all = getLocalSessions();
    all[session.id] = session;
    storage.setItem(LOCAL_SESSIONS_KEY, JSON.stringify(all));
  } catch (e) {
    console.error("Failed to save local session", e);
  }
}

function deleteLocalSession(id: string): void {
  const storage = getAppStorage();
  try {
    const all = getLocalSessions();
    delete all[id];
    storage.setItem(LOCAL_SESSIONS_KEY, JSON.stringify(all));
  } catch (e) {
    console.error("Failed to delete local session", e);
  }
}

// ---------------------------------------------------------------------------
// Session CRUD Operations
// ---------------------------------------------------------------------------

export async function saveSession(params: {
  id?: string;
  name: string;
  description?: string;
  network: NetworkState;
  terminals: Record<string, TerminalLine[]>;
  terminalHistory: Record<string, string[]>;
  cliMode: Record<string, CliStack>;
  selectedDeviceId?: string;
}): Promise<CloudSessionData> {
  const sessionId = params.id || newSessionId();
  const now = Date.now();

  const { summaries, details } = extractSwitchesData(
    params.network,
    params.terminals,
    params.terminalHistory,
    params.cliMode,
  );

  const deviceCount = Object.keys(params.network.devices).length;
  const switchCount = summaries.length;

  const sessionData: CloudSessionData = {
    id: sessionId,
    name: params.name || "Untitled Lab Session",
    description: params.description || `Session with ${switchCount} switch(es)`,
    createdAt: getLocalSessions()[sessionId]?.createdAt ?? now,
    updatedAt: now,
    deviceCount,
    switchCount,
    switchesSummary: summaries,
    network: params.network,
    terminals: params.terminals,
    terminalHistory: params.terminalHistory,
    cliMode: params.cliMode,
    selectedDeviceId: params.selectedDeviceId,
    switches: details,
  };

  // Always mirror to local storage
  sessionData.storage = "browser";
  saveLocalSession(sessionData);

  const db = getFirestoreDb();
  if (db && isFirebaseConfigured()) {
    try {
      const docRef = doc(db, SESSIONS_COLLECTION, sessionId);
      const { storage: _local, ...doc1 } = sessionData;
      const packed = cleanForFirestore(packForFirestore(doc1, [...SESSION_JSON_KEYS]));
      // `switches` only repeats what `network` and `terminals` hold (it is rebuilt on load): drop it before the 1 MiB limit bites.
      if (JSON.stringify(packed).length > MAX_DOC_BYTES) delete packed.switchesJson;
      if (JSON.stringify(packed).length > MAX_DOC_BYTES) throw new Error("the lab is larger than the cloud's 1 MB limit (clear long terminal output and save again)");
      await withTimeout(setDoc(docRef, { ...packed, firebaseUpdatedAt: serverTimestamp() }), CLOUD_TIMEOUT_MS);
      sessionData.storage = "cloud";
    } catch (err) {
      sessionData.storageNote = `Saved in this browser only: ${(err as Error).message}`;
    }
  }

  return sessionData;
}

/**
 * The labs this browser has saved or opened. It does not query the whole cloud
 * collection: without accounts that would list (and require read access to)
 * everybody's labs. Other labs are opened by their session ID.
 */
export async function listSessions(): Promise<CloudSessionListItem[]> {
  const list: CloudSessionListItem[] = [];
  const local = getLocalSessions();
  for (const id of Object.keys(local)) {
    {
      const data = local[id];
      list.push({
        id: data.id,
        name: data.name,
        description: data.description,
        createdAt: data.createdAt,
        updatedAt: data.updatedAt,
        deviceCount: data.deviceCount || Object.keys(data.network?.devices || {}).length,
        switchCount: data.switchCount || data.switchesSummary?.length || 0,
        switchesSummary: data.switchesSummary || [],
      });
    }
  }

  // Sort descending by updatedAt
  return list.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function loadSession(sessionId: string): Promise<CloudSessionData | null> {
  const db = getFirestoreDb();
  const local = getLocalSessions()[sessionId];

  if (db && isFirebaseConfigured()) {
    try {
      const docRef = doc(db, SESSIONS_COLLECTION, sessionId);
      const snapshot = await withTimeout(getDoc(docRef), local ? 1200 : CLOUD_TIMEOUT_MS);
      if (snapshot.exists()) {
        const data = unpackFromFirestore<CloudSessionData>(snapshot.data(), [...SESSION_JSON_KEYS]);
        if (local && local.updatedAt > data.updatedAt) return local; // saved here while the cloud was unreachable
        data.switches ??= extractSwitchesData(data.network, data.terminals ?? {}, data.terminalHistory ?? {}, data.cliMode ?? {}).details;
        saveLocalSession(data); // update local cache
        return data;
      }
    } catch (err) {
      console.warn("Failed to load from Firestore, checking local storage", err);
    }
  }

  return local ?? null;
}

export async function deleteSession(sessionId: string): Promise<boolean> {
  deleteLocalSession(sessionId);

  const db = getFirestoreDb();
  if (db && isFirebaseConfigured()) {
    try {
      const docRef = doc(db, SESSIONS_COLLECTION, sessionId);
      await withTimeout(deleteDoc(docRef), 1200);
    } catch (err) {
      console.warn("Failed to delete session from Firestore, deleted from local cache", err);
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Standalone Switch Snapshots / Templates
// ---------------------------------------------------------------------------

export async function saveSwitchSnapshot(
  device: Device,
  name?: string,
): Promise<SwitchSnapshot> {
  const id = `switch_snapshot_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
  const now = Date.now();
  const runningConfigText = generateSonicRunningConfig(device);

  const snapshot: SwitchSnapshot = {
    id,
    switchId: device.id,
    name: name || `${device.name} Configuration`,
    hostname: device.config.hostname || device.name,
    createdAt: now,
    updatedAt: now,
    config: device.config,
    interfaces: device.interfaces,
    vlans: device.config.vlans || [],
    runningConfigText,
    features: device.config.features || {},
  };

  // Local storage
  const storage = getAppStorage();
  try {
    const raw = storage.getItem(LOCAL_SWITCHES_KEY);
    const all: Record<string, SwitchSnapshot> = raw ? JSON.parse(raw) : {};
    all[id] = snapshot;
    storage.setItem(LOCAL_SWITCHES_KEY, JSON.stringify(all));
  } catch (e) {
    console.error(e);
  }

  const db = getFirestoreDb();
  if (db && isFirebaseConfigured()) {
    try {
      const docRef = doc(db, SWITCH_SNAPSHOTS_COLLECTION, id);
      await withTimeout(setDoc(docRef, cleanForFirestore(packForFirestore(snapshot, [...SNAPSHOT_JSON_KEYS]))), 1200);
    } catch (err) {
      console.warn("Failed to save switch snapshot to Firestore", err);
    }
  }

  return snapshot;
}

export async function listSwitchSnapshots(): Promise<SwitchSnapshot[]> {
  const list: SwitchSnapshot[] = [];
  const seenIds = new Set<string>();

  const db = getFirestoreDb();
  if (db && isFirebaseConfigured()) {
    try {
      const colRef = collection(db, SWITCH_SNAPSHOTS_COLLECTION);
      const snapshot = await withTimeout(getDocs(colRef), 1200);
      snapshot.forEach((d) => {
        const item = unpackFromFirestore<SwitchSnapshot>(d.data(), [...SNAPSHOT_JSON_KEYS]);
        seenIds.add(item.id);
        list.push(item);
      });
    } catch (err) {
      console.warn("Failed to list switch snapshots from Firestore", err);
    }
  }

  const storage = getAppStorage();
  try {
    const raw = storage.getItem(LOCAL_SWITCHES_KEY);
    const all: Record<string, SwitchSnapshot> = raw ? JSON.parse(raw) : {};
    for (const id of Object.keys(all)) {
      if (!seenIds.has(id)) list.push(all[id]);
    }
  } catch {}

  return list.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function deleteSwitchSnapshot(id: string): Promise<boolean> {
  const storage = getAppStorage();
  try {
    const raw = storage.getItem(LOCAL_SWITCHES_KEY);
    const all: Record<string, SwitchSnapshot> = raw ? JSON.parse(raw) : {};
    delete all[id];
    storage.setItem(LOCAL_SWITCHES_KEY, JSON.stringify(all));
  } catch (e) {
    console.error(e);
  }

  const db = getFirestoreDb();
  if (db && isFirebaseConfigured()) {
    try {
      const docRef = doc(db, SWITCH_SNAPSHOTS_COLLECTION, id);
      await withTimeout(deleteDoc(docRef), 1200);
    } catch (err) {
      console.warn("Failed to delete switch snapshot from Firestore", err);
      return false;
    }
  }

  return true;
}
