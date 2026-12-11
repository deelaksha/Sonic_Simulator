import type { Config } from "tailwindcss";

const config: Config = {
  content: [
    "./app/**/*.{ts,tsx}",
    "./components/**/*.{ts,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        // Design tokens are CSS variables (app/globals.css) so the lab supports dark + light themes.
        // Defaults equal the original dark network-tool palette (spec §51).
        panel: "rgb(var(--panel) / <alpha-value>)",
        "panel-2": "rgb(var(--panel-2) / <alpha-value>)",
        "panel-3": "rgb(var(--panel-3) / <alpha-value>)",
        edge: "rgb(var(--edge) / <alpha-value>)",
        canvas: "rgb(var(--canvas) / <alpha-value>)",
        sunken: "rgb(var(--sunken) / <alpha-value>)",
        fg: "rgb(var(--fg) / <alpha-value>)",
        fg2: "rgb(var(--fg2) / <alpha-value>)",
        muted: "rgb(var(--muted) / <alpha-value>)",
        faint: "rgb(var(--faint) / <alpha-value>)",
        code: "rgb(var(--code) / <alpha-value>)",
        accent: "#3b82f6",
        "accent-2": "rgb(var(--accent-2) / <alpha-value>)",
        ok: "#22c55e",
        warn: "#f59e0b",
        danger: "#ef4444",
        wireL1: "#94a3b8",
        wireL2: "#22d3ee",
        wireL3: "#a78bfa",
      },
      fontFamily: {
        mono: ["ui-monospace", "SFMono-Regular", "Menlo", "Monaco", "Consolas", "monospace"],
      },
    },
  },
  plugins: [],
};

export default config;
