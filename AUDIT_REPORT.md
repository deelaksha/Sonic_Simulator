# Audit report: SONiC topology lab

14 December 2026. Scope: `/topology-lab` and the diagnosis API. The single-switch
Hardware lab (`/lab`) was only covered by its existing tests and lint.

The code described here is commit `a9ff361`.

## Result

| Check | Result |
|---|---|
| Unit and integration tests | 1905 passed, 0 failed, 2 skipped |
| Browser tests (`scripts/e2e-topology.mjs`) | 8 of 8, on the development server and on the production build |
| Type check, lint | 0 errors; 3 lint warnings in older code |
| Production build | Passes |
| Mandatory scenarios 1–20 | All covered: 15, 18 and 19 in the browser, the rest in `tests/regression-scenarios.test.ts` (18 in both) |

**Readiness:** ready for users to learn and experiment with. Before you call it
production, do the two items marked **must** under “Known issues”.

## Bugs found and fixed

P0 = data loss or privacy, P1 = wrong behaviour, P2 = annoying, P3 = minor.
“R13” means scenario 13 in `tests/regression-scenarios.test.ts`, “E2E” the browser tests.

### B01 (P0) Importing a lab could overwrite another saved lab

- Component: Saving
- Reproduce: Open saved lab A, import a file, save
- Expected: The import becomes its own lab
- Actual: Lab A is replaced by the imported one
- Cause: Import kept the open session's ID
- Fix: New, import and load all start from a fresh lab state with a new ID
- Files: `lib/store/lab-store.ts`
- Evidence: R16b

### B02 (P0) Everyone could see everyone's saved switch configurations

- Component: Privacy
- Reproduce: Save a switch configuration, open the list in another browser
- Expected: Only your own
- Actual: The list read the whole shared collection
- Cause: No accounts, and the list queried the collection
- Fix: They stay in this browser, unless you use your own Firebase project
- Files: `lib/firebase/session-service.ts`
- Evidence: e2e-persistence: “stays in this browser”

### B03 (P0) The automated tests wrote to the live database

- Component: Privacy
- Reproduce: Run npm test
- Expected: No network writes
- Actual: 288 test labs in the live sonic_sessions collection
- Cause: Tests used the default project
- Fix: NEXT_PUBLIC_CLOUD=off in tests
- Files: `lib/firebase/config.ts, vitest.config.mts`
- Evidence: Config; 288 records counted, all with names from test files

### B04 (P1) “Synced to database” was shown although the cloud was not reached

- Component: Saving
- Reproduce: Block Firestore, save
- Expected: Says it is only in this browser
- Actual: Said it was synced
- Cause: Errors were swallowed
- Fix: Status: saving, saved, in this browser, not saved (with the reason)
- Files: `lib/store/lab-store.ts, components/shell/SaveStatus.tsx`
- Evidence: Browser check; cloud-session tests

### B05 (P1) Two tabs of the same lab did not stay in step

- Component: Sessions
- Reproduce: Open a lab in two tabs, add a device in one
- Expected: Both show it
- Actual: Each tab had its own copy
- Cause: No link between tabs
- Fix: TabSync: shared changes, one tab runs the timers
- Files: `lib/store/tab-sync.ts, components/shell/useLabSession.ts`
- Evidence: E2E 15, tab-sync tests

### B06 (P1) State leaked from one lab into the next

- Component: Sessions
- Reproduce: Start an exercise, load another lab
- Expected: Clean lab
- Actual: The old exercise and open view stayed
- Cause: Load replaced only part of the state
- Fix: One freshLab() for new, import, load
- Files: `lib/store/lab-store.ts`
- Evidence: R14 and R16

### B07 (P1) ARP request trace showed what only the reply taught

- Component: Packet trace
- Reproduce: Ping, trace the ARP request
- Expected: Only what was known when it left
- Actual: “is at 02:…” listed before “Out”
- Cause: The visit stayed open after the reply
- Fix: An ARP packet's visit ends at the next received frame
- Files: `lib/trace/journey.ts`
- Evidence: packet-journey test, failed before the fix

### B08 (P1) ICMP checksum was 0000 on the wire

- Component: Packets
- Reproduce: Ping, look at the bytes
- Expected: A correct checksum
- Actual: 0000
- Cause: Never computed
- Fix: ICMP, UDP and TCP checksums are computed
- Files: `lib/sflow/wire.ts`
- Evidence: packet-journey: checksums

### B09 (P1) Routes through a deleted device stayed

- Component: Canvas
- Reproduce: Delete a connected router
- Expected: Routes and neighbours go
- Actual: Dead routes kept
- Cause: Only the cable was removed
- Fix: Full clean-up at the far end
- Files: `lib/store/lab-store.ts`
- Evidence: R13

### B10 (P1) Invalid VLAN IDs were accepted silently

- Component: CLI
- Reproduce: interface Vlan 9999
- Expected: An error
- Actual: No message
- Cause: No range check
- Fix: 1–4094 is checked
- Files: `lib/commands/sonic-cli.ts`
- Evidence: R20

### B11 (P1) no interface Vlan N left the VLAN behind

- Component: CLI
- Reproduce: Create and remove a VLAN interface
- Expected: VLAN is gone
- Actual: VLAN stayed
- Cause: Only the interface was removed
- Fix: The VLAN is removed too
- Files: `lib/commands/sonic-cli.ts`
- Evidence: R20

### B12 (P1) The packet list crashed in current Chrome (introduced and fixed during this work)

- Component: UI
- Reproduce: Ping
- Expected: List follows the packet
- Actual: React error, panel replaced by an error box
- Cause: scrollIntoView now returns a promise, used as a clean-up function
- Fix: Effect returns nothing
- Files: `components/timeline/PacketTimeline.tsx`
- Evidence: E2E fails on any console error

### B13 (P1) The session ID would reach Google Analytics (introduced and fixed during this work)

- Component: Privacy
- Reproduce: Open a lab by link, watch the network
- Expected: No ID sent
- Actual: ID in the page address sent to Analytics
- Cause: ID was in the query part of the URL
- Fix: ID moved behind “#”
- Files: `components/shell/useLabSession.ts`
- Evidence: Network log: 1 of 1 requests before, 0 of 1 after

### B14 (P2) Duplicate device names

- Component: Canvas
- Reproduce: Add PC1 and PC2, delete PC1, add a PC
- Expected: A unique name
- Actual: Two devices named PC2
- Cause: Name came from the count
- Fix: Next free name; duplicate renames are refused with a message
- Files: `lib/store/lab-store.ts`
- Evidence: “names stay unique”

### B15 (P2) Output grew without limit

- Component: Terminal
- Reproduce: Long ping or capture
- Expected: Bounded memory
- Actual: Unlimited
- Cause: No limit
- Fix: 5000 lines, 1000 commands
- Files: `lib/store/lab-store.ts`
- Evidence: “scrollback is bounded”

### B16 (P2) Pasting several lines joined them into one command

- Component: Terminal
- Reproduce: Paste a configuration
- Expected: Each line runs
- Actual: One broken line
- Cause: Line breaks became spaces
- Fix: Every complete line runs
- Files: `components/terminal/Terminal.tsx`
- Evidence: E2E paste

### B17 (P2) Capture and traffic of a deleted device kept running

- Component: Traffic
- Reproduce: Delete a device that sends
- Expected: Both stop
- Actual: Both continued
- Cause: Not cleaned up
- Fix: Stopped with the device
- Files: `lib/store/lab-store.ts`
- Evidence: “ends its capture and its traffic”

### B18 (P2) Spanning tree was recalculated for every port check

- Component: Speed
- Reproduce: 50 devices
- Expected: Fast
- Actual: 75 ms per ping
- Cause: Election ran even without loops
- Fix: Skipped when the switches form no loop
- Files: `lib/protocols/stp-daemon.ts`
- Evidence: stp-fast-path: same result on random networks

### B19 (P2) Page was 900 px wide at least; phones had to scroll sideways

- Component: Layout
- Reproduce: Open at 390 px
- Expected: Fits
- Actual: Cut off
- Cause: Fixed minimum width
- Fix: Responsive layout
- Files: `app/topology-lab/page.tsx`
- Evidence: E2E 19 at six sizes

### B20 (P2) Duplicate controls: two packet players, two cloud dialogs, doubled terminal, feature and config buttons

- Component: UI
- Reproduce: Look at the old page
- Expected: One place for each
- Actual: Two or three
- Cause: Grew over time
- Fix: Removed; see “UI” below
- Files: `components/*`
- Evidence: Screenshots

### B21 (P2) Changing the Firebase project needed a reload

- Component: Cloud
- Reproduce: Enter another project
- Expected: Works at once
- Actual: Failed to start
- Cause: Two apps with one name
- Fix: One app per project
- Files: `lib/firebase/config.ts`
- Evidence: By reading the code; not tested with a second project

### B22 (P3) Deleting a lab said “deleted” when the cloud copy remained

- Component: Cloud
- Reproduce: Delete while offline
- Expected: Says so
- Actual: Success
- Cause: Error was swallowed
- Fix: Shows the error
- Files: `lib/firebase/session-service.ts`
- Evidence: By reading the code

## Checked and not a bug

- “Packets do not move”: they do (28–39 positions per hop were measured). The
  motion was linear and looked abrupt; it is eased now.

## UI

| Before | After |
|---|---|
| ![](docs/audit/before-topology.png) | ![](docs/audit/after-topology.png) |
| ![](docs/audit/before-realistic.png) | ![](docs/audit/after-realistic-fullscreen.png) |
| ![](docs/audit/before-mobile.png) | ![](docs/audit/after-mobile.png) |

Also: [databases](docs/audit/after-databases.png), [light theme](docs/audit/after-light.png).

New: navigation rail, resizable and remembered panels, terminal tabs, undo and
redo, automatic layout, packet trace with before and after headers, byte view,
database explorer, searchable feature labs, traffic presets with measured rate,
Diagnose dialog, light theme, links to a lab.

Removed as duplicates: the second packet player, the second cloud dialog, the
DHCP, NTP and DNS dropdowns (now variants of the feature), “Open terminal”, and
the floating “Config changes” button (now a tab that full screen keeps).

## Speed

Simulation, measured with `tsx` on the same computer. “Before” is the code before this work.

| Devices | One ping | Protocol tick | Continuous traffic |
|---|---|---|---|
| 10 | 21.9 → 13.2 ms | 6.6 → 7.5 ms | 700 → 1027 packets/s |
| 25 | 28.6 → 7.8 ms | 13.8 → 9.1 ms | 257 → 815 packets/s |
| 50 | 75.2 → 12.9 ms | 63.0 → 21.1 ms | 107 → 500 packets/s |

Browser, production builds. “Before” is commit `ece23b7`, which has the old UI.

| | Before | After |
|---|---|---|
| JavaScript for the first load | 893 kB | 761 kB |
| Frames over 40 ms in 7 s around a ping (two runs) | 1 and 2 | 1 and 1 |

The frame rate was already good and did not change. The computer was busy with
other work, so treat differences of a few milliseconds as noise.

## Known issues

1. **Must: deploy `firestore.rules`.** Today anyone can list all labs in the
   live database without logging in. The rules file is written but not deployed,
   and has not been tested against Firebase.
2. **Must: upgrade Next.js 14 to 16.** `npm audit` reports 1 critical and 1 high
   problem in `next` and `postcss`, fixed only in the new major version.
3. 288 labs in the live database were made by the test suite. They were not deleted.
4. There are no accounts: whoever has a session ID can read and change the lab.
5. Vercel cannot run the shared sessions of `/lab`; they need the Docker host.
6. A new cloud save from a browser was not tried against the live database, to
   keep test data out of it. It is tested with a stand-in for Firestore; opening
   a cloud lab was tested for real.
7. The development tools (vitest, eslint) have open `npm audit` reports. They are
   not part of the website.

## Files

`git diff --stat cc38626 a9ff361` lists them. New folders: `components/shell`, `components/database`,
`components/ui`, `lib/trace`, `lib/topology`.
