/**
 * Session & Switch Configuration Service
 * Provides Firestore persistence for complete network sessions,
 * switch configurations, and standalone switch configuration snapshots.
 *
 * Includes an automatic local storage fallback so sessions are never lost
 * even before Firebase credentials are configured.
 */
import { cloudUser, usesOwnProject, getFirestoreDb, isFirebaseConfigured } from "./config";
import { getAppStorage } from "./storage-fallback";
import type { ConfigChange } from "../store/config-changes";
import {
  Access,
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

/** For a shared lab the ID is the key, so it must not be guessable. */
export function newSessionId(): string {
  // randomUUID needs HTTPS and Node 18 has no global crypto; getRandomValues works on plain http too.
  const bytes = globalThis.crypto?.getRandomValues(new Uint8Array(10)) ?? Uint8Array.from({ length: 10 }, () => Math.random() * 256);
  return `session_${Date.now()}_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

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

const SESSION_JSON_KEYS = ["network", "configChanges"] as const;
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

/** False when the browser refused it (storage full or blocked). */
function saveLocalSession(session: CloudSessionData): boolean {
  const storage = getAppStorage();
  try {
    const all = getLocalSessions();
    all[session.id] = session;
    storage.setItem(LOCAL_SESSIONS_KEY, JSON.stringify(all));
    return true;
  } catch (e) {
    console.warn("This browser could not store the session", e);
    return false;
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
  configChanges?: ConfigChange[];
  access?: Access;
  /** Keep it in this browser, do not upload. */
  browserOnly?: boolean;
}): Promise<CloudSessionData> {
  const sessionId = params.id || newSessionId();
  const now = Date.now();

  const { summaries } = extractSwitchesData(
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
    configChanges: params.configChanges,
  };

  // Always mirror to local storage. A lab that is in the cloud stays marked as such, whatever happens to this save.
  const before = getLocalSessions()[sessionId];
  const was = before?.storage === "cloud" ? before : undefined;
  sessionData.storage = was ? "cloud" : "browser";
  sessionData.access = was?.access ?? "private";
  let local = saveLocalSession(sessionData);
  sessionData.storage = "browser";

  if (!params.browserOnly && isFirebaseConfigured()) {
    let owner: string | null = null;
    try {
      let access = params.access ?? "private";
      owner = access === "open" ? null : await withTimeout(cloudUser(true), CLOUD_TIMEOUT_MS);
      if (!owner && access === "private") throw new Error("this site cannot keep private labs in the cloud (Anonymous sign-in is off in its Firebase project). Use Share to put it there for anybody who has the link");
      if (!owner) access = "open";
      const { doc, setDoc, serverTimestamp } = await import("firebase/firestore");
      const db = await getFirestoreDb();
      const docRef = doc(db, SESSIONS_COLLECTION, sessionId);
      const { storage: _local, access: _access, ...doc1 } = sessionData;
      const packed: Record<string, unknown> = cleanForFirestore({ ...packForFirestore({ ...doc1, configChanges: doc1.configChanges?.map(({ effects: _local, ...c }) => c) }, [...SESSION_JSON_KEYS]), shared: access !== "private", ...(owner ? { owner } : {}) });
      if (JSON.stringify(packed).length > MAX_DOC_BYTES) delete packed.configChangesJson; // rather lose the list of changes than the lab
      if (JSON.stringify(packed).length > MAX_DOC_BYTES) throw new Error("the lab is larger than the cloud's 1 MB limit (clear long terminal output and save again)");
      await withTimeout(setDoc(docRef, { ...packed, firebaseUpdatedAt: serverTimestamp() }), CLOUD_TIMEOUT_MS);
      sessionData.storage = "cloud";
      sessionData.access = access;
      local = saveLocalSession(sessionData);
    } catch (err) {
      sessionData.storageNote = `Saved in this browser only: ${denied(err) ? (owner ? "the copy in the cloud belongs to somebody else" : "the cloud accepts labs only with Anonymous sign-in, which is off in the Firebase project of this site") : (err as Error).message}`;
    }
  }
  if (!local && sessionData.storage !== "cloud") throw new Error(`The lab was NOT saved: the browser storage is full${sessionData.storageNote ? " and the cloud refused it" : ""}. Export it to a file.`);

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
  for (const data of Object.values(local)) {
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

  // Sort descending by updatedAt
  return list.sort((a, b) => b.updatedAt - a.updatedAt);
}

const denied = (e: unknown) => (e as { code?: string }).code === "permission-denied";

/** Why a lab could not be opened: it is not there, it belongs to somebody else, or the cloud did not answer. */
export class LoadError extends Error {
  constructor(
    readonly reason: "missing" | "private" | "failed",
    message: string,
  ) {
    super(message);
  }
}

/** A saved lab. Throws a LoadError when there is none to give. */
export async function loadSession(sessionId: string): Promise<CloudSessionData> {
  const local = getLocalSessions()[sessionId];
  const missing = () => new LoadError("missing", "There is no saved lab with this ID. If it was never put in the cloud, it exists only in the browser that made it");
  if (!isFirebaseConfigured() || (local?.storage === "browser" && local.access)) {
    if (!local) throw missing();
    return local;
  }
  let data: CloudSessionData | undefined;
  let owner: string | undefined;
  let me: string | null;
  try {
    const { doc, getDoc } = await import("firebase/firestore");
    const limit = local ? 2500 : CLOUD_TIMEOUT_MS;
    me = await withTimeout(cloudUser(), limit);
    const snapshot = await withTimeout(getDoc(doc(await getFirestoreDb(), SESSIONS_COLLECTION, sessionId)), limit);
    if (snapshot.exists()) {
      const { owner: o, shared, ...rest } = unpackFromFirestore<CloudSessionData & { owner?: string; shared?: boolean }>(snapshot.data(), [...SESSION_JSON_KEYS]);
      owner = o;
      data = { ...rest, access: !o ? "open" : shared ? "shared" : "private", storage: "cloud" };
    }
  } catch (err) {
    if (denied(err)) throw new LoadError("private", "This lab is private. Its owner can share it with the Share button in the top bar");
    if (local) return { ...local, storage: "cloud", storageNote: "The cloud did not answer, so this is the copy kept in this browser" };
    throw new LoadError("failed", `The cloud did not answer (${(err as Error).message})`);
  }
  if (!data) {
    if (!local) throw missing();
    return { ...local, storage: "browser", access: "private" };
  }
  if (owner && owner !== me) {
    if (data.access === "private") throw new LoadError("private", "This lab is private. Its owner can share it with the Share button in the top bar");
    return { ...data, id: newSessionId(), access: "private", storage: "browser", copied: true };
  }
  if (local && local.updatedAt > data.updatedAt) return { ...local, access: data.access, storage: "cloud", storageNote: "The last changes are in this browser only. Press Save to put them in the cloud" };
  saveLocalSession(data);
  return data;
}

/** The configuration of every switch in a saved lab. */
export async function loadSwitchConfigs(sessionId: string): Promise<Record<string, SwitchConfigDetail>> {
  const s = await loadSession(sessionId);
  return extractSwitchesData(s.network, s.terminals ?? {}, s.terminalHistory ?? {}, s.cliMode ?? {}).details;
}

export async function deleteSession(sessionId: string): Promise<boolean> {
  const local = getLocalSessions()[sessionId];
  if (isFirebaseConfigured() && !(local?.storage === "browser" && local.access)) {
    try {
      const { doc, deleteDoc } = await import("firebase/firestore");
      await withTimeout(cloudUser(), CLOUD_TIMEOUT_MS);
      await withTimeout(deleteDoc(doc(await getFirestoreDb(), SESSIONS_COLLECTION, sessionId)), CLOUD_TIMEOUT_MS);
    } catch (err) {
      throw new Error(`Nothing was deleted, because the cloud copy could not be deleted: ${denied(err) ? "it belongs to somebody else" : (err as Error).message}`);
    }
  }
  deleteLocalSession(sessionId);
  return true;
}

// ---------------------------------------------------------------------------
// Standalone Switch Snapshots / Templates
// ---------------------------------------------------------------------------

/**
 * Saved switch configurations have no ID to share, so they are found by listing the collection. In the
 * project every visitor shares that shows everybody's configurations, so there they stay in this browser.
 */
const snapshotsInCloud = () => usesOwnProject() && isFirebaseConfigured();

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

  if (snapshotsInCloud()) {
    try {
      const { doc, setDoc } = await import("firebase/firestore");
      const db = await getFirestoreDb();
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

  if (snapshotsInCloud()) {
    try {
      const { collection, getDocs } = await import("firebase/firestore");
      const db = await getFirestoreDb();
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

  if (snapshotsInCloud()) {
    try {
      const { doc, deleteDoc } = await import("firebase/firestore");
      const db = await getFirestoreDb();
      const docRef = doc(db, SWITCH_SNAPSHOTS_COLLECTION, id);
      await withTimeout(deleteDoc(docRef), 1200);
    } catch (err) {
      console.warn("Failed to delete switch snapshot from Firestore", err);
      return false;
    }
  }

  return true;
}
