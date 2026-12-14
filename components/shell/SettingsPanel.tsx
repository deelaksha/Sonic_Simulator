"use client";
import { useState } from "react";
import { useLabStore } from "@/lib/store/lab-store";
import { FirebaseConfigModal } from "@/components/cloud/FirebaseConfigModal";

const KEYS: [string, string][] = [
  ["Ctrl+S", "Save"],
  ["Ctrl+Z / Ctrl+Shift+Z", "Undo / redo"],
  ["Delete", "Delete what is selected"],
  ["Shift+drag", "Select several devices"],
  ["Right-click", "Menu of a device or cable"],
  ["Double-click a device", "Open its hardware"],
  ["Tab, ?", "Complete / help in a terminal"],
  ["Ctrl+C", "Stop the running command"],
  ["Esc", "Leave full screen, close a dialog"],
];

export function SettingsPanel({ theme, setTheme, onReset }: { theme: "dark" | "light"; setTheme(t: "dark" | "light"): void; onReset(): void }) {
  const autoSave = useLabStore((s) => s.autoSave);
  const [cloud, setCloud] = useState(false);
  return (
    <div className="space-y-5 p-3 text-xs">
      <fieldset>
        <legend className="mb-1.5 font-medium text-fg">Theme</legend>
        <div className="flex gap-1.5">
          {(["dark", "light"] as const).map((t) => (
            <button key={t} onClick={() => setTheme(t)} aria-pressed={theme === t} className={`btn flex-1 text-center text-xs ${theme === t ? "!border-accent-2 text-accent-2" : ""}`}>
              {t === "dark" ? "Dark" : "Light"}
            </button>
          ))}
        </div>
      </fieldset>
      <label className="flex items-start gap-2">
        <input type="checkbox" checked={autoSave} onChange={(e) => useLabStore.getState().setAutoSave(e.target.checked)} className="mt-0.5" />
        <span>
          <span className="font-medium text-fg">Save by itself</span>
          <span className="mt-0.5 block leading-relaxed text-muted">Every 25 seconds when something changed. A lab goes to the cloud only after you saved it once yourself.</span>
        </span>
      </label>
      <div>
        <div className="font-medium text-fg">Layout</div>
        <button className="btn mt-1.5 text-xs" onClick={onReset}>
          Reset panel sizes
        </button>
      </div>
      <div>
        <div className="font-medium text-fg">Cloud project</div>
        <p className="mt-0.5 leading-relaxed text-muted">Use your own Firebase project to store labs.</p>
        <button className="btn mt-1.5 text-xs" onClick={() => setCloud(true)}>
          Firebase settings
        </button>
      </div>
      <div>
        <div className="mb-1 font-medium text-fg">Keyboard</div>
        <dl className="space-y-1">
          {KEYS.map(([k, v]) => (
            <div key={k} className="flex justify-between gap-3">
              <dt className="text-fg2">{k}</dt>
              <dd className="text-right text-muted">{v}</dd>
            </div>
          ))}
        </dl>
      </div>
      <FirebaseConfigModal open={cloud} onClose={() => setCloud(false)} />
    </div>
  );
}
