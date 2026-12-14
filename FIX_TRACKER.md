# Fix tracker

Details are in [AUDIT_REPORT.md](AUDIT_REPORT.md). Last full run: 14 December 2026,
1913 unit tests and 18 browser tests passed.

## Second round

| ID | Priority | Problem | Status | Regression test |
|---|---|---|---|---|
| C01 | P0 | Starting an exercise replaced an unsaved lab without asking | Fixed | E2E “starting an exercise…” |
| C02 | P1 | The terminal did not take text from on-screen keyboards | Fixed | E2E “phone” |
| C03 | P1 | tcpdump in one tab did not see traffic made in another tab | Fixed | E2E D |
| C04 | P1 | With a forwarding chip, tcpdump on the switch missed requests sent to the switch itself | Fixed | forwarding-tables.test.ts |
| C05 | P1 | ICMP echo replies were 4 bytes too long | Fixed | regression-scenarios.test.ts |
| C06 | P1 | A PC kept its old gateway after moving to another subnet | Fixed | config-changes.test.ts |
| C07 | P1 | A troubleshooting exercise showed its own answer | Fixed | config-changes.test.ts |
| C08 | P1 | Changes made in the inspector were missing from configuration changes | Fixed | config-changes.test.ts |
| C09 | P2 | The event list made the browser slow on long runs | Fixed | Measured, see TEST_REPORT.md |
| C10 | P2 | Reloading an untouched lab said it could not be opened | Fixed | E2E “reloading…” |
| C11 | P2 | ip link did not say that a cable is missing | Fixed | regression-scenarios.test.ts |
| C12 | P2 | Features with configuration only were marked “Implemented” | Fixed, checked by hand | By hand |
| C13 | P2 | New devices were placed on top of others | Fixed | E2E A |
| C14 | P2 | Cables disappeared behind devices standing in a row | Fixed | E2E A, screenshot |
| C15 | P2 | Port labels covered each other in 13 feature labs | Fixed | E2E G |
| C16 | P2 | Zoom and position were lost when changing the view | Fixed | E2E “views” |
| C17 | P2 | The hardware view was wider than its area | Fixed | E2E C, screenshot |
| C18 | P2 | Escape closed several dialogs at once | Fixed, checked by hand | By hand |
| C19 | P2 | Phone in landscape left 137 px for the topology; device buttons were cut off in portrait | Fixed | E2E H, E2E “phone” |
| C20 | P3 | A saved switch configuration claimed to be in Firestore | Fixed, checked by hand | By hand |

## First round

| ID | Priority | Problem | Status | Regression test |
|---|---|---|---|---|
| B01 | P0 | Importing a lab could overwrite another saved lab | Fixed | R16b |
| B02 | P0 | Everyone could see everyone's saved switch configurations | Fixed | e2e-persistence: “stays in this browser” |
| B03 | P0 | The automated tests wrote to the live database | Fixed, checked by hand | Config; 288 records counted, all with names from test files |
| B04 | P1 | “Synced to database” was shown although the cloud was not reached | Fixed | Browser check; cloud-session tests |
| B05 | P1 | Two tabs of the same lab did not stay in step | Fixed | E2E 15, tab-sync tests |
| B06 | P1 | State leaked from one lab into the next | Fixed | R14 and R16 |
| B07 | P1 | ARP request trace showed what only the reply taught | Fixed | packet-journey test, failed before the fix |
| B08 | P1 | ICMP checksum was 0000 on the wire | Fixed | packet-journey: checksums |
| B09 | P1 | Routes through a deleted device stayed | Fixed | R13 |
| B10 | P1 | Invalid VLAN IDs were accepted silently | Fixed | R20 |
| B11 | P1 | no interface Vlan N left the VLAN behind | Fixed | R20 |
| B12 | P1 | The packet list crashed in current Chrome (introduced and fixed during this work) | Fixed | E2E fails on any console error |
| B13 | P1 | The session ID would reach Google Analytics (introduced and fixed during this work) | Fixed, checked by hand | Network log: 1 of 1 requests before, 0 of 1 after |
| B14 | P2 | Duplicate device names | Fixed | “names stay unique” |
| B15 | P2 | Output grew without limit | Fixed | “scrollback is bounded” |
| B16 | P2 | Pasting several lines joined them into one command | Fixed | E2E paste |
| B17 | P2 | Capture and traffic of a deleted device kept running | Fixed | “ends its capture and its traffic” |
| B18 | P2 | Spanning tree was recalculated for every port check | Fixed | stp-fast-path: same result on random networks |
| B19 | P2 | Page was 900 px wide at least; phones had to scroll sideways | Fixed | E2E 19 at six sizes |
| B20 | P2 | Duplicate controls: two packet players, two cloud dialogs, doubled terminal, feature and config buttons | Fixed, checked by hand | Screenshots |
| B21 | P2 | Changing the Firebase project needed a reload | Fixed, no test | By reading the code; not tested with a second project |
| B22 | P3 | Deleting a lab said “deleted” when the cloud copy remained | Fixed, no test | By reading the code |

## Open

| Item | Who |
|---|---|
| Deploy `firestore.rules` | You |
| Decide about the 288 test labs in the live database | You |
| Next.js 16 upgrade | Needs your decision |
| Host for `/lab` shared sessions (Render) | You |

## Run the checks

```bash
npm run typecheck && npm run lint && npm test
node scripts/e2e-topology.mjs
npm run build
```
