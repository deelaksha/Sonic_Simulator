# Networking Lab

An interactive, hands-on networking learning platform. Instead of reading theory,
you **build a network, configure devices, generate traffic, watch real simulated
packets move layer by layer, inspect every header, run Linux commands, break
things, and figure out why they failed.**

Built with Next.js (App Router) + TypeScript + React + Tailwind + React Flow +
Zustand. The networking behavior is a real, decoupled simulation engine — **nothing
is hardcoded** (`ping` output, `tcpdump`, `ip route`, `ip neigh`, the MAC table,
ARP cache — all derived from the same simulated packet journey and state).

## What works today (MVP-1, spec §55 + router/traceroute)

The core learning loop is complete end-to-end:

```
BUILD → CONFIGURE → GENERATE TRAFFIC → WATCH PACKETS → INSPECT → RUN COMMANDS →
UNDERSTAND WHY → MODIFY → EXPERIMENT AGAIN
```

- **Topology builder** — drag PC / Switch / Router / Server / Internet onto the
  canvas, connect ports by dragging between the colored dots, move/rename/delete.
- **Real L2 switch** — source MAC learning per VLAN, known-unicast forwarding,
  unknown-unicast/broadcast flooding, 802.1Q classify/tag/untag on the wire.
- **Real ARP** — request/reply/cache, INCOMPLETE on failure.
- **Real IPv4 + ICMP** — routing with longest-prefix match, ping with timing
  derived from the journey, and a router that discards the old frame, decrements
  TTL, and builds a **new** Ethernet frame for the next hop (spec §10).
- **Router + traceroute** — TTL expiry produces ICMP Time Exceeded; traceroute
  discovers each hop.
- **Linux terminal** — `ping`, `traceroute`, `ip addr|link|route|neigh` (show +
  `add`/`del`/`set`), `arp`, `tcpdump` (with filters), `ifconfig`, `route`,
  `hostname`, `help`, `clear`. Parsed, not string-matched. Only registered
  commands can run (spec §44).
- **Packet timeline + player** — ▶ / ⏸ / ⏭ / ⏮, click any event to inspect it.
- **Wireshark-style inspector** — expandable Ethernet / 802.1Q / ARP / IPv4 /
  ICMP layers with an OSI highlight panel.
- **Single source of truth** — the canvas, terminal, inspector, and tables all
  read/write ONE network state. Change an IP in the GUI and `ip addr` reflects it.
- **Save / load** — export and import a lab as JSON.

## SONiC Virtual Hardware Lab (shared server-side sessions)

`npm run dev` / `npm start` run `server.ts`: Next.js **plus** the simulation
backend on the same port. Open `/lab`, create a session, and share its URL
(`/lab/session/{id}/{page}`) — every tab or browser on that ID drives the same
simulated switch over a WebSocket; different IDs are fully isolated. A session is
private to the browser that made it until its owner shares it. It is temporary (24
hours) until its owner presses **Keep**.

| Env var | Default | Meaning |
|---------|---------|---------|
| `PORT` | 3000 | HTTP + WebSocket port |
| `SESSION_DIR` | `.data/sessions` | where sessions are persisted (JSON, atomic writes) |
| `SESSION_TTL_HOURS` | 24 | a session that its owner did not **keep** is deleted this long after creation |
| `SESSION_IDLE_MINUTES` | 15 | idle sessions (no tabs, no running traffic) are unloaded from memory |
| `MAX_SESSIONS` / `MAX_LOADED_SESSIONS` | 200 / 30 | resource limits |

### Deploying

The session backend is a long-running Node process holding WebSockets and
writing sessions to disk, so it needs a host that runs `npm start` (or the
`Dockerfile`) as an always-on server. **Vercel / Netlify / other serverless
hosts cannot run it** — they only build the Next.js pages, so `/api/sessions`
returns 404 and the lab shows "No session server behind this site".

- **Render** — Dashboard → New → *Blueprint* → this repo (uses `render.yaml`:
  Docker, health check, 1 GB disk at `/data`). The disk needs a paid instance;
  on the free plan delete the `disk:` block (sessions are then lost on restart).
- **Railway** — New project → *Deploy from GitHub repo* (detects the
  `Dockerfile`); add a volume mounted at `/data`.
- **Fly.io** — `fly launch` (detects the `Dockerfile`), then
  `fly volumes create data --size 1` and mount it at `/data`.
- **Any Docker host** — `docker build -t sonic-lab . && docker run -p 3000:3000 -v sonic-data:/data sonic-lab`.

Code: `lib/archsim/` (engine, protocol, client store), `lib/server/` (session
manager, REST API), `components/lab/` (application shell and pages). This lab shows
the inside of one SONiC switch. Networks of several devices, each with its own
hardware view, are in the topology lab at `/topology-lab`.

## Quick start

```bash
npm install
npm run dev          # http://localhost:3000
```

Then in the app:

1. Open `/topology-lab`. The sample lab (PC1 — SW1 — PC2) is loaded.
2. Click **PC1**, then type `ping 192.168.100.101` in its terminal.
3. Watch ARP, the switch learning MAC addresses, and the echo request and reply.
   Pause, step and replay with the buttons above the canvas.
4. Click any line in **Events** to follow that packet device by device.
5. Try `ip neigh`, `ip route`, `tcpdump -i eth0 icmp`, then break something
   (wrong IP, `ip link set eth0 down`) and diagnose it.

## Scripts

```bash
npm run dev         # dev server
npm run build       # production build
npm run typecheck   # tsc --noEmit
npm run lint        # eslint
npm test            # vitest engine tests (MAC learning, ARP, routing, ICMP, VLAN)
npm run sim         # headless PC1—SW1—PC2 ping driver (see the full event stream)
npx tsx scripts/e2e-commands.ts   # headless terminal-command driver
node scripts/e2e-topology.mjs     # browser tests of /topology-lab (needs Chrome, starts its own server)
npm run build && node scripts/e2e-lab.mjs   # browser tests of /lab, with and without the session server
```

## Documentation

| File | What |
|------|------|
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | Layers, data flow, folder map |
| [SIMULATION_ENGINE.md](docs/SIMULATION_ENGINE.md) | How frames actually move |
| [PACKET_MODEL.md](docs/PACKET_MODEL.md) | The layered `Frame` + inspector |
| [PROTOCOLS.md](docs/PROTOCOLS.md) | Ethernet / ARP / IPv4 / ICMP + plugin API |
| [COMMANDS.md](docs/COMMANDS.md) | Terminal command reference |
| [DIAGNOSE_API.md](docs/DIAGNOSE_API.md) | Ask an API why a lab fails, and get a prompt to fix it |
| [SECURITY.md](docs/SECURITY.md) | Why this is safe for public users |
| [DEVELOPMENT.md](docs/DEVELOPMENT.md) | Working on the code |
| [ROADMAP.md](docs/ROADMAP.md) | What is simulated and what is not yet |
