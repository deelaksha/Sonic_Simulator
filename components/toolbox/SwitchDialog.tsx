"use client";
/** Create a switch: pick a model, change what you need. Everything else is configured on the switch itself. */
import { useState } from "react";
import { nextName, useLabStore } from "@/lib/store/lab-store";
import { speedLabel } from "@/lib/switch3d/model";
import { Dialog } from "@/components/ui/kit";

/** Port layouts of common switch classes. They are not models of a particular vendor. */
const MODELS = [
  { hwsku: "NetworkLab-Sim", label: "Lab switch", ports: 4, speed: 1000, step: 1 },
  { hwsku: "NetworkLab-Access-1G", label: "Access switch, 24 × 1G", ports: 24, speed: 1000, step: 1 },
  { hwsku: "NetworkLab-Leaf-25G", label: "Leaf switch, 48 × 25G", ports: 48, speed: 25_000, step: 1 },
  { hwsku: "NetworkLab-Spine-100G", label: "Spine switch, 32 × 100G", ports: 32, speed: 100_000, step: 4 },
  { hwsku: "NetworkLab-Spine-400G", label: "Spine switch, 32 × 400G", ports: 32, speed: 400_000, step: 8 },
];
const SPEEDS = [1000, 10_000, 25_000, 40_000, 100_000, 400_000];
const STEPS = [1, 4, 8];
const MAX_PORTS = 64;
const names = (step: number, ports: number) => {
  const n = (i: number) => `Ethernet${i * step}`;
  return ports <= 4 ? Array.from({ length: ports }, (_, i) => n(i)).join(", ") : `${n(0)}, ${n(1)}, ${n(2)} … ${n(ports - 1)}`;
};
const input = "w-full rounded-md border border-edge bg-panel-2 px-2.5 py-1.5 text-xs text-fg";

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block text-xs">
      <span className="mb-1 block text-muted">{label}</span>
      {children}
    </label>
  );
}

export function SwitchDialog({ position, onClose }: { position?: { x: number; y: number }; onClose(): void }) {
  const network = useLabStore((s) => s.network);
  const [name, setName] = useState(() => nextName(network, "switch"));
  const [model, setModel] = useState(0);
  const [ports, setPorts] = useState(String(MODELS[0].ports));
  const [speed, setSpeed] = useState(MODELS[0].speed);
  const [step, setStep] = useState(MODELS[0].step);
  const n = Number(ports);
  const taken = Object.values(network.devices).some((d) => d.name === name.trim());
  const error = !name.trim() ? "Give the switch a name." : taken ? `There already is a device called ${name.trim()}.` : !Number.isInteger(n) || n < 1 || n > MAX_PORTS ? `A switch has 1 to ${MAX_PORTS} ports.` : null;
  return (
    <Dialog title="Add a switch" onClose={onClose} className="max-w-md">
      <form
        className="space-y-3 p-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (error) return;
          useLabStore.getState().addDevice("switch", position, n, { name: name.trim(), hwsku: MODELS[model].hwsku, portStep: step, speedMbps: speed });
          onClose();
        }}
      >
        <Field label="Name">
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} onFocus={(e) => e.target.select()} maxLength={40} className={input} />
        </Field>
        <Field label="Model">
          <select
            value={model}
            onChange={(e) => {
              const m = MODELS[Number(e.target.value)];
              setModel(Number(e.target.value));
              setPorts(String(m.ports));
              setSpeed(m.speed);
              setStep(m.step);
            }}
            className={input}
          >
            {MODELS.map((m, i) => (
              <option key={m.hwsku} value={i}>
                {m.label}
              </option>
            ))}
          </select>
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Number of ports">
            <input type="number" min={1} max={MAX_PORTS} value={ports} onChange={(e) => setPorts(e.target.value)} className={input} />
          </Field>
          <Field label="Port speed">
            <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))} className={input}>
              {SPEEDS.map((s) => (
                <option key={s} value={s}>
                  {speedLabel(s)}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <Field label="Port names">
          <select value={step} onChange={(e) => setStep(Number(e.target.value))} className={input}>
            {STEPS.map((s) => (
              <option key={s} value={s}>
                {names(s, Number.isInteger(n) && n > 0 ? Math.min(n, MAX_PORTS) : 4)}
              </option>
            ))}
          </select>
        </Field>
        <div className="flex items-center justify-end gap-2 pt-1">
          {error && (
            <p role="alert" className="mr-auto text-xs text-red-300">
              {error}
            </p>
          )}
          <button type="button" className="btn text-xs" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-primary text-xs disabled:opacity-50" disabled={!!error}>
            Add switch
          </button>
        </div>
      </form>
    </Dialog>
  );
}
