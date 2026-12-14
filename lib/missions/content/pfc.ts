/** PFC storm on the QoS lab (lib/labs/qos-lab.ts): H3's network card keeps sending pause frames for priority 3. */
import { registerMission } from "../registry";
import { CheckCtx } from "../check";
import { pausedFraction } from "../../protocols/pfc";
import { pfcwdQueues } from "../../protocols/pfcwd";

const watched = (c: CheckCtx) => pfcwdQueues(c.dev("S1")).find((e) => e.port === "Ethernet2" && e.q === 3 && e.armed);

registerMission({
  id: "qos-trouble-pfc-storm",
  labId: "qos",
  kind: "troubleshoot",
  level: "advanced",
  title: "Storage traffic to H3 stands still",
  summary:
    "H1 writes to the storage server H3 (DSCP 26). The transfer does not lose packets, it just stands still. Other traffic from H1 to H3 is fine, and all links are up. The storage team says that they replaced the network card of H3 last night. An iperf3 server is running on H3 for testing. A broken card must not be able to stop a queue of S1 again.",
  inject(api) {
    const s1 = api.deviceId("S1");
    api.exec(s1, "config pfc priority Ethernet2 3 on");
    api.exec(api.deviceId("H3"), "iperf3 -s");
    api.exec(api.deviceId("H3"), "pfc_gen.py -i eth0 -p 8 -t 65535 -n 36000000");
  },
  objectives: [
    {
      id: "watchdog",
      title: "The PFC watchdog of S1 runs on the port to H3",
      hints: [
        "Run `show pfc counters` on S1 twice. Which port receives pause frames, and for which priority? Then run `show queue counters Ethernet2`: does UC3 still count packets?",
        "A pause frame stops the queue of its priority for a short time. A card that never ends sending them stops the queue for ever. The PFC watchdog (`pfcwd`) finds such a queue.",
        "Run pfcwd start --action drop Ethernet2 200 --restoration-time 400 and, some seconds later, pfcwd show stats and show logging.",
      ],
      check: (c) => !!watched(c),
    },
    {
      id: "flows",
      title: "Storage traffic from H1 to H3 runs again, and Ethernet2 gets no more pause frames for priority 3",
      hints: [
        "With the action drop, S1 throws away what it has for the stopped queue. This protects the rest of the network, but H3 is still broken.",
        "The frames come from H3. There a test program, pfc_gen.py, plays the broken card: pfc_gen.py --stop ends it. The watchdog restores the queue when no pause frame came for the restoration time.",
      ],
      check: (c) =>
        !!watched(c) && !watched(c)!.handler && pausedFraction(c.dev("S1"), "Ethernet2", 3) === 0 && /\b9\d\d\s+Mbits\/sec.*sender/.test(c.shell("H1", "iperf3 -c 192.168.3.10 -S 104 -t 1")),
    },
  ],
  topology: "H1 eth0 192.168.1.10 - Ethernet0 S1 Ethernet2 - eth0 H3 192.168.3.10. DSCP 26 goes to queue UC3 of Ethernet2. PFC is on for priority 3 on Ethernet2.",
  expected: "A TCP transfer with DSCP 26 (iperf3 -S 104) from H1 to H3 reaches about 940 Mbit/s.",
  diagnostics: [
    { device: "H1", shell: "iperf3 -c 192.168.3.10 -S 104 -t 2", look: "The transfer does not move. Compare it with a transfer without -S 104.", shows: /0\.00\s+bits\/sec\s+\d+\s+sender/ },
    { device: "S1", shell: "pfcwd show config", look: "Is there any port on which the watchdog runs?", shows: /RESTORATION TIME\n[- ]+$/ },
  ],
  traceHint: "Run `tcpdump -i eth0 -c 1 ether proto 0x8808` on H3: its card sends PFC pause frames for priority 3. The switch does not forward them, so you see them only on this link.",
  rootCause: "The network card of H3 sends PFC pause frames for priority 3 without end, and no PFC watchdog runs on Ethernet2 of S1.",
  solution: [
    { device: "S1", shell: ["show pfc counters", "pfcwd start --action drop Ethernet2 200 --restoration-time 400"], waitMs: 3000 },
    { device: "S1", shell: ["pfcwd show stats"] },
    { device: "H3", shell: ["pfc_gen.py --stop"], waitMs: 2000 },
  ],
  explanation:
    "PFC makes a queue lossless: a receiver that is full sends a pause frame, and the sender waits. A broken receiver can send pause frames without end. Then the queue never sends again, S1 has to pause H1 too, and the standstill spreads through the network. This is a PFC storm. The watchdog looks at every lossless queue: packets wait, none leaves and pause frames come in for the detection time. Then it drops the packets of this one queue, so that the others are safe, and gives the queue back when the pause frames stop.",
});
