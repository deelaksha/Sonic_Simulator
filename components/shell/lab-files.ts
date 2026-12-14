import { useLabStore } from "@/lib/store/lab-store";
import { ask } from "@/components/ui/kit";
import { openLab } from "./open-lab";

const act = useLabStore.getState;

export function downloadFile(name: string, content: string | Uint8Array, type = "text/plain") {
  const url = URL.createObjectURL(new Blob([content as BlobPart], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

export const exportLab = () => downloadFile(`${act().labName.replace(/[^\w.-]+/g, "_") || "lab"}.json`, act().exportLab(), "application/json");

/** Choose a lab file and open it. `fail` gets a message when the file is not a lab. */
export function importLab(fail: (message: string) => void) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "application/json,.json";
  input.onchange = async () => {
    const f = input.files?.[0];
    if (!f) return;
    const text = await f.text();
    let ok = true;
    await openLab(() => (ok = act().importLab(text)));
    if (!ok) fail(`${f.name} is not a lab file exported from this simulator. The current lab was not changed.`);
  };
  input.click();
}

/** Remove every device. The session, its name and its undo history stay. */
export async function clearLab() {
  const ids = Object.keys(act().network.devices);
  if (!ids.length) return;
  const yes = await ask({ title: "Clear the canvas?", body: `This removes ${ids.length === 1 ? "the device" : `all ${ids.length} devices`} and every cable from “${act().labName}”. You can undo it with Ctrl+Z.`, actions: [{ id: "clear", label: "Clear", tone: "danger" }] });
  if (yes) act().transact(() => ids.forEach((id) => act().removeDevice(id)));
}
