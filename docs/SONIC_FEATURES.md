# SONiC Feature Layer

The SONiC layer adds SONiC-style CLI (`config …`, `show …`, `sudo …`) on top of the
existing simulation engine. It is **additive**: the Linux CLI, packet engine,
topology, timeline, and inspector are unchanged. Both CLIs operate on the ONE
network state (task §61), so a `config` command produces a real state transition
and `show` renders live state (task §17).

## Architecture

```
terminal input ("config vlan add 10" / "show vlan brief" / "sudo config ...")
      ↓  (execute → registry; a leading `sudo` is a passthrough handler)
config / show  handlers               lib/commands/sonic/index.ts
      ↓  longest-prefix match on the sub-command path
feature module (SonicCmd.run)         lib/commands/sonic/<feature>.ts
      ↓  mutates ctx.device / ctx.network  (or reads it for `show`)
existing network state + packet engine   →  timeline / animation / inspector
```

- **Contract:** `lib/commands/sonic/types.ts` — `SonicFeatureModule { id, config: SonicCmd[], show: SonicCmd[] }`. Each `SonicCmd` has a `path` (tokens after `config`/`show`) and a `run(argsAfterPath, ctx)`.
- **Dispatcher:** `lib/commands/sonic/index.ts` composes all modules into the `config` and `show` `CommandHandler`s (registered in `lib/commands/registry.ts`, tagged `cli: "sonic"` for the §59 Linux-vs-SONiC distinction).
- **Feature registry (UI/metadata):** `lib/sonic/feature-registry.ts` — grouping, phases, status, `simReady`. Does not embed commands.
- **Command catalog (source of truth):** `data/sonic-command-catalog/` generated from the read-only cheat sheets by `scripts/extract-sonic-catalog.ts` (see `docs/SONIC_ANALYSIS.md`).

## Adding a feature (one file)

1. Create `lib/commands/sonic/<feature>.ts` exporting `export const <feature>Module: SonicFeatureModule = { id, config, show }` (copy `vlan.ts`).
2. Base every command on the real forms in `20Augcheats/<feature>.txt` — do not invent commands or output (task §50). Render `show` from live state.
3. Add the module to `MODULES` in `lib/commands/sonic/index.ts` (one line).
4. Add `tests/sonic-<feature>.test.ts` proving config → state → behavior.

## What is implemented

`lib/sonic/feature-registry.ts` lists every feature with its status. The app shows it under
**Feature labs**. Limits are in [ROADMAP.md](ROADMAP.md).

A command that is stored but changes nothing says so in its output.

## Reference / real-device mode

The unified-device-model + real-SONiC-over-SSH mode (task §42-§47) is future work.
Today everything runs in the safe simulation; only registered SONiC commands can
execute (no host shell), matching the security model in `docs/SECURITY.md`.
