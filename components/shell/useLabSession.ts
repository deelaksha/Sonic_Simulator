"use client";
/**
 * Which lab this tab shows: the one in the URL (#session_…), else the one open last time,
 * else the sample. Keeps the URL, the other tabs (tab-sync) and autosave in step with it.
 */
import { useEffect, useRef, useState } from "react";
import { getAppStorage } from "@/lib/firebase/storage-fallback";
import { hasUnsavedChanges, useLabStore } from "@/lib/store/lab-store";
import { labHash, parseLabHash } from "./lab-link";
import { openLab } from "./open-lab";
import { TabSync } from "@/lib/store/tab-sync";

const AUTOSAVE_MS = 25_000;
/** Something the user should know about the lab that was asked for. `retry`: the ID to try again. */
export interface Problem {
  text: string;
  retry?: string;
}
const about = (id: string, r: Awaited<ReturnType<ReturnType<typeof useLabStore.getState>["loadFromCloud"]>>): Problem | null =>
  r.copied ? { text: "Somebody shared this lab with you. This is your own copy: what you change stays here." } : r.ok ? null : { text: `The lab could not be opened. ${r.error}.`, retry: r.reason === "failed" ? id : undefined };
/** The lab a page closed with when nothing in it was worth saving: that it cannot be found again is no problem. */
const UNTOUCHED = "sonic_simulator_untouched_session_id";
/** How long another tab with the same lab gets to answer before the saved copy is loaded. */
const PEER_WAIT_MS = 350;

export function useLabSession() {
  const id = useLabStore((s) => s.currentSessionId);
  const sync = useRef<TabSync | null>(null);
  const [peers, setPeers] = useState(0);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<Problem | null>(null);
  const deviceId = useLabStore((s) => s.deviceViewId);
  const open = (asked: string) =>
    openLab(async () => {
      const r = await useLabStore.getState().loadFromCloud(asked);
      setProblem(about(asked, r));
    });

  // Runs before the effect below writes this tab's own ID into the URL.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      const store = useLabStore.getState;
      const hasLab = () => Object.keys(store().network.devices).length > 0;
      if (hasLab()) return setLoading(false); // back from another page of the app
      const { id: asked, deviceId: view, bad } = parseLabHash(location.hash);
      if (bad) setProblem({ text: "This link does not name a lab. Perhaps a part of it is missing. You see the lab you had open last, or the sample." });
      const wanted = asked ?? getAppStorage().getItem("sonic_simulator_active_session_id");
      if (wanted) {
        useLabStore.setState({ currentSessionId: wanted }); // joins the other tabs of this lab
        await new Promise((r) => setTimeout(r, PEER_WAIT_MS));
        if (!hasLab()) {
          const r = await store().loadFromCloud(wanted);
          const silent = r.reason === "missing" && (!asked || asked === getAppStorage().getItem(UNTOUCHED));
          if (!silent) setProblem(about(wanted, r));
        }
      }
      if (!hasLab() && !sync.current?.peers.size) store().loadSample();
      if (view && store().network.devices[view]) store().openDeviceView(view);
      setLoading(false);
    })();
  }, []);

  useEffect(() => {
    if (!id) return;
    const s: TabSync = new TabSync(id, useLabStore, () => setPeers(s.peers.size));
    sync.current = s;
    setPeers(0);
    return () => s.close();
  }, [id]);
  useEffect(() => {
    // After the "#": browsers do not send that part to servers, other sites or analytics.
    if (id && !loading) history.replaceState(history.state, "", `${location.pathname}${labHash(id, deviceId)}`);
  }, [id, deviceId, loading]);

  // A link to another lab pasted into this tab changes only the part after "#": the page does not reload.
  useEffect(() => {
    const follow = () => {
      const { id: asked, deviceId: view } = parseLabHash(location.hash);
      const s = useLabStore.getState();
      if (!asked) return;
      if (asked !== s.currentSessionId) void open(asked);
      else if (view && s.network.devices[view]) s.openDeviceView(view);
    };
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, []);

  useEffect(() => {
    const save = () => {
      const s = useLabStore.getState();
      if (s.autoSave && sync.current?.leader && s.cloudSyncStatus !== "saving" && Object.keys(s.network.devices).length && hasUnsavedChanges(s)) void s.saveToCloud(undefined, { browserOnly: !s.inCloud });
    };
    const close = () => {
      const s = useLabStore.getState();
      if (s.currentSessionId && !hasUnsavedChanges(s)) getAppStorage().setItem(UNTOUCHED, s.currentSessionId);
      save();
    };
    const t = setInterval(save, AUTOSAVE_MS);
    window.addEventListener("pagehide", close);
    return () => {
      clearInterval(t);
      window.removeEventListener("pagehide", close);
    };
  }, []);

  // Wall-clock work of the simulation: protocol daemons, sFlow agent, exercise checks. One tab does it for all.
  useEffect(() => {
    const run = (f: () => void) => () => sync.current?.leader && f();
    // In a very large lab a tick takes long: then they come less often, so that the page stays usable.
    let next = 0;
    const tick = run(() => useLabStore.getState().controlTick());
    const control = setInterval(() => {
      const began = performance.now();
      if (began < next) return;
      tick();
      next = performance.now() + 2 * (performance.now() - began);
    }, 100);
    const second = setInterval(
      run(() => {
        useLabStore.getState().sflowTick();
        useLabStore.getState().missionTick();
      }),
      1000,
    );
    return () => {
      clearInterval(control);
      clearInterval(second);
    };
  }, []);

  return { peers, loading, problem, setProblem, open };
}
