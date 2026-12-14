# Fix tracker

Details are in [AUDIT_REPORT.md](AUDIT_REPORT.md). Last full run: 14 December 2026,
1905 unit tests and 8 browser tests passed.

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
