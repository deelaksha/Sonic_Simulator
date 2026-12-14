/** Layered placement: routers and the best connected switches on top, hosts under the device they plug into. */
import { isHost } from "../models/device";
import { NetworkState } from "../models/topology";
import { nodeWidth } from "./node-size";

const ROW = 190;
const GAP = 48;

export function autoLayout(net: NetworkState): Record<string, { x: number; y: number }> {
  const ids = Object.keys(net.devices);
  const peers = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const { a, b } of net.connections) {
    peers.get(a.deviceId)?.push(b.deviceId);
    peers.get(b.deviceId)?.push(a.deviceId);
  }
  const host = (id: string) => isHost(net.devices[id].type);
  const infraDegree = (id: string) => (host(id) ? -1 : peers.get(id)!.filter((p) => !host(p)).length);
  const top = (id: string) => (net.devices[id].type === "internet" ? 1000 : infraDegree(id));

  // Breadth-first from the most central device of every connected part.
  const level = new Map<string, number>();
  const rows: string[][] = [];
  for (const root of [...ids].sort((a, b) => top(b) - top(a))) {
    if (level.has(root)) continue;
    const queue = [root];
    level.set(root, 0);
    while (queue.length) {
      const id = queue.shift()!;
      (rows[level.get(id)!] ??= []).push(id);
      for (const p of peers.get(id)!) {
        if (level.has(p)) continue;
        level.set(p, level.get(id)! + 1);
        queue.push(p);
      }
    }
  }

  const pos: Record<string, { x: number; y: number }> = {};
  rows.forEach((row, r) => {
    const widths = row.map((id) => nodeWidth(net.devices[id]));
    let x = -(widths.reduce((s, w) => s + w, 0) + GAP * (row.length - 1)) / 2; // every row centred on 0
    row.forEach((id, i) => {
      pos[id] = { x: Math.round(x), y: r * ROW };
      x += widths[i] + GAP;
    });
  });
  return pos;
}
