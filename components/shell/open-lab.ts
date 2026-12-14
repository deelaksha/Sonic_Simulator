import { hasUnsavedChanges, useLabStore } from "@/lib/store/lab-store";
import { ask } from "@/components/ui/kit";

/** Open another lab. When the current one has changes that are not saved, ask what to do with them first. */
export async function openLab(open: () => unknown): Promise<boolean> {
  const s = useLabStore.getState();
  if (Object.keys(s.network.devices).length && hasUnsavedChanges(s)) {
    const answer = await ask({
      title: "Save the current lab first?",
      body: `“${s.labName}” has changes that are not saved. The lab you open replaces it.`,
      actions: [
        { id: "discard", label: "Don't save" },
        { id: "save", label: "Save and open", tone: "primary" },
      ],
    });
    if (!answer) return false;
    if (answer === "save") {
      const r = await s.saveToCloud(undefined, { browserOnly: !s.inCloud });
      if (!r.ok && !(await ask({ title: "The lab could not be saved", body: `${r.error}. Open the other lab anyway and lose the changes?`, actions: [{ id: "go", label: "Open anyway", tone: "danger" }] }))) return false;
    }
  }
  await open();
  return true;
}
