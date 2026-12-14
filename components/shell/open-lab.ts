import { hasUnsavedChanges, useLabStore } from "@/lib/store/lab-store";

/** Keep the lab that is open (in this browser, or the cloud if it lives there), then open another one. */
export async function openLab(open: () => unknown): Promise<void> {
  const s = useLabStore.getState();
  if (Object.keys(s.network.devices).length && hasUnsavedChanges(s)) {
    const r = await s.saveToCloud(undefined, { browserOnly: !s.inCloud });
    if (!r.ok && !confirm(`The current lab could not be saved (${r.error}). Open the other lab anyway?`)) return;
  }
  await open();
}
