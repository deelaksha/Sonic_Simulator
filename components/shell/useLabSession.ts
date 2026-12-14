"use client";
/**
 * Which lab this tab shows: the one in the URL (#session_…), else the one open last time,
 * else the sample. Keeps the URL, the other tabs (tab-sync) and autosave in step with it.
 */
import { useEffect, useRef, useState } from "react";
import { getAppStorage } from "@/lib/firebase/storage-fallback";
import { SESSION_ID } from "@/lib/diagnose/session-id";
import { hasUnsavedChanges, useLabStore } from "@/lib/store/lab-store";
import { openLab } from "./open-lab";
import { TabSync } from "@/lib/store/tab-sync";

const AUTOSAVE_MS = 25_000;
const NOT_OPENED = (error?: string) => `The lab in this link could not be opened: ${error}. If it was never saved to the cloud, it exists only in the browser that made it.`;
/** The lab a page closed with when nothing in it was worth saving: that it cannot be found again is no problem. */
const UNTOUCHED = "sonic_simulator_untouched_session_id";
/** How long another tab with the same lab gets to answer before the saved copy is loaded. */
const PEER_WAIT_MS = 350;

export function useLabSession() {
  const id = useLabStore((s) => s.currentSessionId);
  const sync = useRef<TabSync | null>(null);
  const [peers, setPeers] = useState(0);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);

  // Runs before the effect below writes this tab's own ID into the URL.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      const store = useLabStore.getState;
      const hasLab = () => Object.keys(store().network.devices).length > 0;
      if (hasLab()) return setLoading(false); // back from another page of the app
      const asked = location.hash.slice(1);
      const wanted = asked && SESSION_ID.test(asked) ? asked : getAppStorage().getItem("sonic_simulator_active_session_id");
      if (wanted) {
        useLabStore.setState({ currentSessionId: wanted }); // joins the other tabs of this lab
        await new Promise((r) => setTimeout(r, PEER_WAIT_MS));
        if (!hasLab()) {
          const r = await store().loadFromCloud(wanted);
          if (!r.ok && asked && asked !== getAppStorage().getItem(UNTOUCHED)) setProblem(NOT_OPENED(r.error));
        }
      }
      if (!hasLab() && !sync.current?.peers.size) store().loadSample();
      setLoading(false);
    })();
  }, []);

  useEffect(() => {
    if (!id) return;
    const s: TabSync = new TabSync(id, useLabStore, () => setPeers(s.peers.size));
    sync.current = s;
    setPeers(0);
    // After the "#": browsers do not send that part to servers, other sites or analytics.
    history.replaceState(history.state, "", `${location.pathname}#${id}`);
    return () => s.close();
  }, [id]);

  // A link to another lab pasted into this tab changes only the part after "#": the page does not reload.
  useEffect(() => {
    const follow = () => {
      const asked = location.hash.slice(1);
      if (!SESSION_ID.test(asked) || asked === useLabStore.getState().currentSessionId) return;
      void openLab(async () => {
        const r = await useLabStore.getState().loadFromCloud(asked);
        setProblem(r.ok ? null : NOT_OPENED(r.error));
      });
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
    const control = setInterval(run(() => useLabStore.getState().controlTick()), 100);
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

  return { peers, loading, problem, setProblem };
}
