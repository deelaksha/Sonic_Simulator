# Test report

14 December 2026, second round.

## Result

| Check | Result |
|---|---|
| Unit and integration tests (`npm test`) | 1913 passed, 0 failed, 2 skipped |
| Browser tests (`node scripts/e2e-topology.mjs`) | 18 passed, 0 failed, in one run on the production build |
| Type check | 0 errors |
| Lint | 0 errors, 2 warnings (`SflowPanel.tsx`, older code) |
| Production build | Passes |
| `npm audit`, packages of the website | 1 critical, 1 high: `next` and `postcss` |

The two skipped tests were skipped before this work. All tests ran with the cloud
switched off (`NEXT_PUBLIC_CLOUD=off`), so nothing was written to the live database.

## Browser workflows

Every workflow also fails if the browser reports an error.

| Workflow | Checks |
|---|---|
| A | Build a lab by hand: two PCs, a switch, cables, addresses, VLAN, ping, trace |
| B | Two subnets behind one switch: ARP, routing, which headers change |
| C | Realistic view: full screen, terminal, hardware, packet, back |
| D | Two tabs: tcpdump in one sees traffic of the other; another visitor sees nothing |
| E | Save and reload brings back the lab and the terminal |
| F | Deleting cables and devices leaves nothing behind |
| G | Every feature lab opens, with nothing on top of each other |
| H | Nine screen sizes; panels resize, hide, come back, also after a reload |
| First visit | Sample lab, ping, packet playback |
| Views | Zoom is kept between the views |
| One state | A terminal command reaches canvas, databases and configuration changes |
| Phone | Select, inspector, on-screen keyboard, device buttons not cut off |
| Canvas | Drop when zoomed, connect, occupied port, undo, redo, menus, delete |
| Dialogs | Every panel and dialog opens; light theme is remembered |
| Exercises | Starting one does not silently replace an unsaved lab |
| Reload | No false warning; an unknown link does warn |
| Paste | Several lines run one by one |

## Speed

Browser, production builds on the same computer. “Before” is commit `a9ff361`.
One run each; the computer was busy with other work, so small differences are noise.

| | Before | After |
|---|---|---|
| Main thread busy, idle before any traffic | 3.3 % | 3.6 % |
| Main thread busy, ping at 50 packets/s for 30 s | 27.4 % | 11.0 % |
| Main thread busy, idle after that | 22.9 % | 9.1 % |
| Main thread busy, after 15 view switches | 29.1 % | 10.5 % |
| Page elements after the traffic | 18,267 | 907 |
| Event listeners after the traffic | 3,136 | 666 |
| Memory after the traffic | 19.8 MB | 12.8 MB |
| JavaScript for the first load | 761 kB | 748 kB |

Switching between the views 15 times added no listeners and no page elements.

The simulation itself was not made faster in this round. Three alternating runs
of old and new code gave the same speed within the noise (50 devices: one ping
13–17 ms, about 390–500 packets/s).

## Not tested

- Saving to and opening from the live cloud database in a browser.
- `firestore.rules` against Firebase.
- Firefox, Safari and real phones. Phones were emulated in Chrome.
- Screen readers.
- `/lab` in a browser. Only its unit tests ran.
- Labs with more than 50 devices.
- The deployed website. Everything ran on a local production build.

## Remaining issues

1. `firestore.rules` is not deployed: anyone can list the labs in the live database.
2. Next.js 14 has known security problems that are fixed only in version 16.
3. 288 labs made by older test runs are in the live database.
4. `/lab` shared sessions need a Node host; Vercel cannot run them.
5. During playback the packet label is partly covered by the port when it arrives at a device.

## Screenshots

| Before | After |
|---|---|
| ![](docs/audit/round2/before-start.png) | ![](docs/audit/round2/after-trace.png) |
| ![](docs/audit/round2/before-844x390.png) | ![](docs/audit/round2/after-844x390.png) |
| ![](docs/audit/round2/before-390x844.png) | ![](docs/audit/round2/after-390x844.png) |

All of them, including the nine sizes, are in [docs/audit/round2](docs/audit/round2).
