# Security

This platform is intended for public users, so it never executes anything on the
host. The networking behavior is a pure in-memory simulation.

## No arbitrary execution (spec §44)

Terminal input flows through a strict pipeline:

```
User command
   → parser (tokenize)                lib/commands/parser.ts
   → allowed-command registry         lib/commands/registry.ts
   → command handler (pure)           lib/commands/*.ts
   → simulation engine                lib/engine
   → formatted result
```

There is **no** `exec`, `child_process`, `eval`, or shell anywhere in the command
path. `execute()` (`lib/commands/index.ts`) resolves the first token against a
fixed `Map` of registered handlers; an unknown command returns
`command not found`. A handler can only:

- read/mutate the in-memory `NetworkState`, and
- run the simulation engine over it.

Handlers run inside a `try/catch`, so a buggy handler surfaces an error line
instead of crashing the app.

## No real network / filesystem access

- The engine models packets as plain objects; it does not open sockets, touch OS
  routing tables, or read/write files.
- Topology labs are saved in the visitor's browser. Pressing **Save** (or making
  a diagnosis link) also stores the lab in Firestore, under a random 80-bit
  session ID. Whoever has the ID can read and change that copy, so treat it like
  a password. Do not type real passwords into a lab.
- `firestore.rules` allows reading a lab only by its ID and forbids listing all
  labs. The rules take effect only after they are deployed
  (`firebase deploy --only firestore:rules`).
- Imported files are checked (size, number of devices, structure) before use.
- The Virtual Hardware Lab (`server.ts`) writes its sessions to `SESSION_DIR`
  and nowhere else.
- The host's real interfaces, namespaces, and system config are never touched.

## Packet engine (Scapy in the browser)

The multi-protocol packet engine is CPython + Scapy compiled to WebAssembly
(Pyodide) and runs in a **Web Worker in the visitor's browser** — nothing runs
on the server. Its runtime is self-hosted from `/packet-engine/` (no CDN or PyPI
fetch at runtime). User input never reaches Python as code: the UI sends JSON
layer stacks, unknown protocols/fields are rejected, and address fields must be
literals (Scapy would otherwise try hostname resolution or expand ranges into
many packets). Built packets are capped at 9216 bytes.

## Future "Real Linux Lab Mode" (spec §43)

The architecture leaves room for a future advanced mode backed by real Linux
network namespaces + veth pairs. That mode is **not** implemented here and must
only ever run inside an isolated container/VM with strict resource and network
limits — never as arbitrary host commands from public users. The default and only
mode today is the safe simulation engine.
