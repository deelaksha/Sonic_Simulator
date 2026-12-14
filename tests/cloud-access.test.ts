/** Who may open and change a lab that is kept in the cloud, against a stand-in for Firestore that applies firestore.rules. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const cloud = vi.hoisted(() => ({
  docs: new Map<string, Record<string, any>>(),
  uid: null as string | null,
  signIn: true,
  down: false,
  reads: 0,
}));
const denied = () => Object.assign(new Error("Missing or insufficient permissions."), { code: "permission-denied" });

vi.mock("firebase/app", () => ({ initializeApp: (_c: unknown, name: string) => ({ name }), getApps: () => [] }));
vi.mock("firebase/auth", () => ({
  getAuth: () => ({ authStateReady: async () => {}, get currentUser() { return cloud.uid && { uid: cloud.uid }; } }),
  signInAnonymously: async () => {
    if (!cloud.signIn) throw Object.assign(new Error("off"), { code: "auth/operation-not-allowed" });
    cloud.uid = `user${Math.random()}`;
    return { user: { uid: cloud.uid } };
  },
}));
vi.mock("firebase/firestore", () => {
  const up = () => {
    if (cloud.down) throw Object.assign(new Error("offline"), { code: "unavailable" });
  };
  const mine = (d?: Record<string, any>) => !d || !("owner" in d) || d.owner === cloud.uid;
  return {
    getFirestore: () => ({}),
    serverTimestamp: () => 0,
    doc: (_db: unknown, _c: string, id: string) => id,
    getDoc: async (id: string) => {
      up();
      cloud.reads++;
      const d = cloud.docs.get(id);
      if (!mine(d) && !d!.shared) throw denied();
      return { exists: () => !!d, data: () => structuredClone(d) };
    },
    setDoc: async (id: string, v: Record<string, any>) => {
      up();
      if (!mine(cloud.docs.get(id)) || ("owner" in v && v.owner !== cloud.uid)) throw denied();
      cloud.docs.set(id, structuredClone(v));
    },
    deleteDoc: async (id: string) => {
      up();
      if (!mine(cloud.docs.get(id))) throw denied();
      cloud.docs.delete(id);
    },
  };
});

import { useLabStore } from "../lib/store/lab-store";
import { getAppStorage } from "../lib/firebase/storage-fallback";

const s = useLabStore.getState;
/** Another person: own browser storage, own account. */
const another = () => {
  getAppStorage().removeItem("sonic_simulator_local_sessions");
  cloud.uid = null;
  s().newLab();
};
const lab = () => {
  s().newLab();
  s().addDevice("switch", { x: 0, y: 0 }, 4);
};

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_CLOUD", "on");
  Object.assign(cloud, { uid: null, signIn: true, down: false, reads: 0 });
  cloud.docs.clear();
  another();
});

describe("access to a lab in the cloud", () => {
  it("is private by default: its ID opens nothing for somebody else", async () => {
    lab();
    const { id } = await s().saveToCloud();
    expect(s()).toMatchObject({ cloudSyncStatus: "synced", access: "private" });
    expect(cloud.docs.get(id!)).toMatchObject({ owner: cloud.uid, shared: false });
    another();
    expect(await s().loadFromCloud(id!)).toMatchObject({ ok: false, reason: "private" });
  });

  it("opens again for its owner, with the same device IDs and the list of changes", async () => {
    lab();
    const dev = Object.keys(s().network.devices)[0];
    s().execCommand(dev, "exit"); // from sonic-cli to the Linux shell
    s().execCommand(dev, "sudo config vlan add 10");
    const changes = s().configChanges;
    expect(changes).toMatchObject([{ kind: "add", db: "CONFIG_DB", key: "VLAN|Vlan10" }]);
    const { id } = await s().saveToCloud();
    s().newLab();
    expect(s().configChanges).toEqual([]);
    expect(await s().loadFromCloud(id!)).toMatchObject({ ok: true });
    expect(Object.keys(s().network.devices)).toEqual([dev]);
    // what each change did inside the switch (`effects`) is large and stays in the browser
    expect(s().configChanges).toEqual(changes.map(({ effects: _effects, ...c }) => c));
    s().execCommand(dev, "sudo config vlan add 11");
    const ids = s().configChanges.map((c) => c.id);
    expect(ids.length).toBe(changes.length + 1);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("shared: another person gets an own copy, and cannot overwrite or delete the original", async () => {
    lab();
    const { id } = await s().saveToCloud(undefined, { access: "shared" });
    const before = structuredClone(cloud.docs.get(id!));
    another();
    expect(await s().loadFromCloud(id!)).toMatchObject({ ok: true, copied: true });
    expect(s().currentSessionId).not.toBe(id);
    expect(s()).toMatchObject({ inCloud: false, access: "private" });
    s().addDevice("pc", { x: 0, y: 0 });
    await s().saveToCloud();
    expect(cloud.docs.get(id!)).toEqual(before);
    expect((await s().deleteFromCloud(id!)).ok).toBe(false);
    expect(cloud.docs.has(id!)).toBe(true);
  });

  it("stops being shared when the owner says so", async () => {
    lab();
    const { id } = await s().saveToCloud(undefined, { access: "shared" });
    await s().saveToCloud(undefined, { access: "private" });
    another();
    expect(await s().loadFromCloud(id!)).toMatchObject({ ok: false, reason: "private" });
  });

  it("a lab from before accounts stays open to its ID, and is not taken over by whoever saves it", async () => {
    lab();
    const { id } = await s().saveToCloud(undefined, { access: "shared" });
    const old = cloud.docs.get(id!)!;
    delete old.owner;
    delete old.shared;
    another();
    expect(await s().loadFromCloud(id!)).toMatchObject({ ok: true });
    expect(s()).toMatchObject({ currentSessionId: id, access: "open" });
    s().addDevice("pc", { x: 0, y: 0 });
    await s().saveToCloud();
    expect("owner" in cloud.docs.get(id!)!).toBe(false);
    another();
    expect(await s().loadFromCloud(id!)).toMatchObject({ ok: true });
  });

  it("without accounts in the Firebase project nothing is uploaded unless the user shares it", async () => {
    cloud.signIn = false;
    lab();
    const r = await s().saveToCloud();
    expect(r.ok).toBe(true);
    expect(cloud.docs.size).toBe(0);
    expect(s()).toMatchObject({ cloudSyncStatus: "offline", access: "private" });
    expect(s().cloudError).toMatch(/Share/);
    await s().saveToCloud(undefined, { access: "shared" });
    expect(cloud.docs.size).toBe(1);
    expect(s().access).toBe("open"); // nobody owns it: whoever has the link can change it too
  });
});

it("never connects while the cloud is switched off, as in every other test", async () => {
  vi.stubEnv("NEXT_PUBLIC_CLOUD", "off");
  const { cloudUser, getFirestoreDb } = await import("../lib/firebase/config");
  await expect(cloudUser(true)).rejects.toThrow("switched off");
  await expect(getFirestoreDb()).rejects.toThrow("switched off");
  expect(cloud.uid).toBeNull();
});

describe("a failed request is not a missing lab", () => {
  it("says which of the two it is", async () => {
    expect(await s().loadFromCloud("session_nothing")).toMatchObject({ ok: false, reason: "missing" });
    cloud.down = true;
    expect(await s().loadFromCloud("session_nothing")).toMatchObject({ ok: false, reason: "failed" });
  });

  it("opens this browser's copy when the cloud does not answer, and says so", async () => {
    lab();
    const { id } = await s().saveToCloud();
    s().newLab();
    cloud.down = true;
    expect(await s().loadFromCloud(id!)).toMatchObject({ ok: true });
    expect(s()).toMatchObject({ inCloud: true, cloudSyncStatus: "offline" });
    expect(s().cloudError).toMatch(/cloud/i);
  });

  it("does not ask the cloud for a lab that was never there", async () => {
    lab();
    const { id } = await s().saveToCloud(undefined, { browserOnly: true });
    s().newLab();
    expect(await s().loadFromCloud(id!)).toMatchObject({ ok: true });
    expect(cloud.reads).toBe(0);
    cloud.down = true;
    expect(await s().deleteFromCloud(id!)).toMatchObject({ ok: true });
  });
});
