# Redundancy report

14 December 2026, second round. Compared with commit `a9ff361`.

Before anything was deleted, its references were searched in the whole
repository, and its function was found in, or moved to, another place.

## One place for each job

| Job | Before | Now | Why |
|---|---|---|---|
| New, open, save, import, export, clear | Save button in the header, the rest in “My labs” | **File** menu. “Saved labs” only lists, opens and deletes | Two places for the same actions |
| Undo, redo, traffic, theme, panels | Separate header buttons | **Edit** and **View** menus; undo and redo also on the canvas | Header was crowded |
| Device settings | Inspector form, hardware view panels, address form in the traffic panel | Inspector | Three forms changed the same address |
| Port and cable details | Hardware view, cable colour popover, canvas labels | Inspector: port and cable | The same values were shown three times |
| Traffic and sFlow | Two inspector tabs | One **Traffic** panel: Generator and sFlow monitoring | Both are about the same packets |
| Database | Rail button and tab | Tab in the bottom panel | One button less for the same panel |
| Configuration changes | Tab in the bottom panel | Small button at the top right, also in full screen | Asked for in the specification |
| DHCP, DNS, NTP choices | Variants in the feature panel | Topologies inside their feature in the library | Same list, one search |
| Switch creation | Port count in several places | One dialog | One way to create a switch |
| Confirmations | Browser pop-ups and own dialogs | One dialog | Same look, works with the keyboard |
| Link speed | Label on every cable | Cable inspector. The canvas only marks links that are down | Was the same “1G” on nearly every cable |

## Deleted files

| File | Replaced by |
|---|---|
| `components/inspector/DeviceConfigPanel.tsx` | `DevicePanel.tsx`, `PortDetails.tsx` |
| `components/switch3d/panels.tsx` | The same two files, used in both views |
| `components/switch3d/CableColorPicker.tsx` | `components/inspector/CablePanel.tsx` |
| `components/toolbox/SonicFeaturePanel.tsx` | `components/toolbox/FeatureLibrary.tsx` |
| `components/cloud/SwitchConfigViewerModal.tsx` | `components/cloud/SwitchConfigDialog.tsx` |
| `lib/models/index.ts` | Nothing: no file imported it |

## Removed without a replacement

| What | Why |
|---|---|
| Click sound, silver and dark switch colours, locator LED button | Decoration, no effect on the simulation |
| Raw “CONFIG_DB State” tab of a saved configuration | Same content as the configuration next to it |
| Repeated hints in the inspector | Explained what the panel already shows |
| 16 exported functions and constants that nothing used | Dead code: `memberIsUntagged`, `syslogText`, `quoteIfSpace`, `controlDaemons`, `dataPlaneHooks`, `OSI_BY_TYPE`, `missionsForLab`, `formatCidr`, `formatCidr6`, `MAX_SEQ`, `OSPF_MULTICAST_MAC`, `MIN_RTR_ADV_INTERVAL`, `oidStartsWith`, `defaultEngineId`, `isMasterForVip`, `savedFileNames` |
| `routeSummary` in `lib/switch3d/model.ts`, unused variables and imports | Dead code |
| Styles of the old React Flow zoom buttons | The canvas has its own toolbar |

## Kept on purpose

- **Settings** is in the header and in the left bar: the specification lists it in both.
- `lib/packetgen/scapy.worker.ts` looks unused to a search, but is loaded as a web worker.
- `/lab` (the single-switch hardware lab) has its own panels. It was not part of this round.
- Unused parameters that an interface asks for.
