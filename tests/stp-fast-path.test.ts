/** getStpPortState skips the election in loop-free networks: it must always agree with computeStp. */
import { expect, it } from "vitest";
import { useLabStore } from "../lib/store/lab-store";
import { computeStp, getStpPortState } from "../lib/protocols/stp-daemon";

const S = () => useLabStore.getState();

it("agrees with the full election on random networks", () => {
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
  let blocked = 0;
  for (let round = 0; round < 60; round++) {
    S().newLab();
    const sws = Array.from({ length: 2 + rnd(5) }, () => S().addDevice("switch", undefined, 8));
    const pc = S().addDevice("pc");
    S().connect(pc, `${pc}-if0`, sws[0], `${sws[0]}-if7`);
    for (let k = 0; k < rnd(9); k++) {
      const [a, b] = [sws[rnd(sws.length)], sws[rnd(sws.length)]];
      if (a !== b) S().connect(a, `${a}-if${rnd(7)}`, b, `${b}-if${rnd(7)}`);
    }
    const net = S().network;
    net.devices[sws[0]].interfaces[rnd(7)].adminState = "down";
    const all = computeStp(net);
    for (const id of sws)
      for (const i of net.devices[id].interfaces) {
        const full = all[id].ports[i.id]?.state ?? "FORWARDING";
        if (full === "BLOCKING") blocked++;
        expect(getStpPortState(net.devices[id], i.id, net), `round ${round} ${id} ${i.name}`).toBe(full);
      }
  }
  expect(blocked).toBeGreaterThan(60); // the networks did contain loops
});
