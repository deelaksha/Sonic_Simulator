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
- Topology labs are saved in the visitor's browser. Pressing **Save** also stores
  the lab in Firestore. It belongs to the anonymous account of that browser and is
  **private**: the session ID alone does not open it.
- **Share** (or making a diagnosis link) lets whoever has the link open the lab as
  an own copy. They cannot change or delete the original. Do not type real
  passwords into a lab you share.
- Labs saved before there were accounts have no owner. They stay open to whoever
  has their ID, for reading and writing.
- Clearing the browser's site data also removes the anonymous account. A private
  lab in the cloud can then no longer be opened; export labs you want to keep.
- `firestore.rules` enforces this and forbids listing labs. To put it into force:
  first enable *Authentication, Sign-in method, Anonymous* in the Firebase console,
  then run `firebase deploy --only firestore:rules`. Until Anonymous sign-in is on,
  private labs are kept only in the browser and the app says so.
  `scripts/test-firestore-rules.mjs` checks the rules in the Firestore emulator.
- A Virtual Hardware Lab session (`/lab`) belongs to the browser that made it, by
  an HttpOnly cookie of which the server stores only the hash. Others get in only
  after the owner allows it, and only the owner can rename, keep, share or delete it.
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
