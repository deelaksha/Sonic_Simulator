/**
 * Browser tests of /topology-lab: node scripts/e2e-topology.mjs [--shots DIR]
 *
 * Starts its own server (cloud switched off, sessions in a temporary folder) on E2E_PORT
 * (3199) and drives Chrome (CHROME_PATH, default /usr/bin/google-chrome). Covers what the
 * unit tests cannot: building a lab by hand (A), routing (B), the realistic view (C), two
 * tabs (D), save and reload (E), deleting (F), every feature lab (G), screen sizes (H).
 * Any console error or warning fails the test it happens in. --only TEXT runs matching tests.
 * With E2E_URL it tests that running server instead.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer from "puppeteer-core";

const port = process.env.E2E_PORT ?? "3199";
const base = process.env.E2E_URL ?? `http://localhost:${port}`;
const shots = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : null;
if (shots) mkdirSync(shots, { recursive: true });
const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : "";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let server;
const sessions = mkdtempSync(join(tmpdir(), "sonic-e2e-"));
if (!process.env.E2E_URL) {
  server = spawn("npx", ["tsx", "server.ts"], { env: { ...process.env, PORT: port, SESSION_DIR: sessions, NEXT_PUBLIC_CLOUD: "off" }, stdio: "ignore", detached: true });
}
const stop = () => {
  if (server) process.kill(-server.pid, "SIGTERM");
  rmSync(sessions, { recursive: true, force: true });
};
for (let i = 0; ; i++) {
  if (await fetch(`${base}/topology-lab`).then((r) => r.ok, () => false)) break;
  if (i > 120) (stop(), console.error("the server did not start"), process.exit(1));
  await wait(1000);
}

const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", headless: "new", args: ["--no-sandbox"] });
const problems = [];
let failed = 0;

async function open(ctx, path = "/topology-lab", size = { width: 1440, height: 900 }) {
  const p = await ctx.newPage();
  await p.setViewport(size);
  p.on("console", (m) => ["error", "warning"].includes(m.type()) && problems.push(`${m.type()}: ${m.text().slice(0, 300)}`));
  p.on("pageerror", (e) => problems.push(`page error: ${e.message.slice(0, 300)}`));
  p.on("response", (r) => r.status() >= 400 && problems.push(`HTTP ${r.status()} ${r.url()}`));
  await p.goto(base + path, { waitUntil: "load", timeout: 120_000 });
  await p.waitForFunction(() => !document.body.textContent.includes("Opening the lab") && document.querySelector("[data-testid=session-id]"), { timeout: 60_000 });
  return p;
}
const nodes = (p) => p.$$eval(".react-flow__node", (n) => n.map((x) => x.innerText.split("\n")[0]).sort());
const until = (p, f, ...args) => p.waitForFunction(f, { timeout: 15_000 }, ...args);
const button = async (p, label) => {
  const h = await p.evaluateHandle((l) => [...document.querySelectorAll("button, summary")].reverse().find((b) => b.offsetParent && (b.getAttribute("aria-label") === l || b.innerText.trim() === l)), label);
  if (!h.asElement()) throw new Error(`no button “${label}”`);
  await h.asElement().click();
};
/** File → New lab, and so on. */
const menu = async (p, name, item) => {
  await button(p, name);
  const h = await p.waitForFunction((i) => [...document.querySelectorAll("[role=menu] button")].find((b) => b.innerText.trim().startsWith(i)), { timeout: 5000 }, item);
  await h.asElement().click();
  await wait(200);
};
const field = async (p, label, value) => {
  const h = await p.evaluateHandle((l) => [...document.querySelectorAll("aside[aria-label=Inspector] label")].find((x) => x.innerText.trim().startsWith(l))?.querySelector("input"), label);
  if (!h.asElement()) throw new Error(`no field “${label}”`);
  await h.asElement().evaluate((i) => (i.focus(), i.select()));
  await p.keyboard.type(value);
  await p.keyboard.press("Enter");
  await wait(250);
};
/** Middle of the n-th cable port of a device, by name pattern. */
const handle = (p, dev, n) =>
  p.evaluate(
    (d, n) => {
      const node = [...document.querySelectorAll(".react-flow__node")].find((x) => new RegExp(`^${d}`, "i").test(x.innerText));
      const r = [...node.querySelectorAll('.react-flow__handle:not([title*="management"])')][n].getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    },
    dev,
    n,
  );
const cable = async (p, a, b) => {
  const [f, t] = [await handle(p, ...a), await handle(p, ...b)];
  await p.mouse.move(f.x, f.y);
  await p.mouse.down();
  await p.mouse.move((f.x + t.x) / 2, (f.y + t.y) / 2, { steps: 5 });
  await p.mouse.move(t.x, t.y, { steps: 5 });
  await p.mouse.up();
  await wait(500);
};
const cables = (p) => p.$$eval(".react-flow__edge", (e) => e.length);
const inspector = (p) => p.$eval("aside[aria-label=Inspector]", (e) => e.innerText);
const type = async (p, ...lines) => {
  await p.evaluate(() => [...document.querySelectorAll("input")].find((i) => i.ariaLabel?.startsWith("Terminal of")).focus());
  for (const l of lines) (await p.keyboard.type(l), await p.keyboard.press("Enter"));
};
const select = async (p, name) => {
  const h = await p.evaluateHandle((n) => [...document.querySelectorAll(".react-flow__node")].find((x) => x.innerText.startsWith(n)), name);
  const b = await h.asElement().boundingBox();
  await p.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
};
const session = (p) => p.$eval("[data-testid=session-id]", (e) => e.dataset.session);
const text = (p) => p.evaluate(() => document.body.innerText);
const eq = (a, b, what) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
};
const ok = (v, what) => {
  if (!v) throw new Error(what);
};

async function test(name, fn) {
  if (!name.includes(only)) return;
  const ctx = await browser.createBrowserContext(); // own storage: like a new visitor
  const before = problems.length;
  const t = Date.now();
  try {
    await fn(ctx);
    const mine = [...new Set(problems.slice(before))];
    if (mine.length) throw new Error(`console problems:\n    ${mine.join("\n    ")}`);
    console.log(`  ok    ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    failed++;
    console.log(`  FAIL  ${name}\n    ${e.message}`);
    if (shots) for (const p of await ctx.pages()) await p.screenshot({ path: join(shots, `fail-${failed}.png`) }).catch(() => {});
  }
  await ctx.close();
}
const shot = (p, n) => shots && p.screenshot({ path: join(shots, `${n}.png`) });

await test("first visit: sample lab, ping, packet playback", async (ctx) => {
  const p = await open(ctx);
  eq(await nodes(p), ["PC1", "PC2", "SW1"], "devices");
  ok(!(await text(p)).includes("could not be opened"), "a plain visit must not complain about a link");
  await select(p, "PC1");
  await type(p, "ping -c 1 192.168.100.101");
  await until(p, () => document.body.innerText.includes("1 received, 0% packet loss"));
  const at = () => p.$eval('[aria-label="Packet playback"]', (e) => e.innerText.match(/(\d+)\/(\d+)/)?.[0]);
  await button(p, "Pause");
  const paused = await at();
  await wait(1500);
  eq(await at(), paused, "hop while paused");
  await button(p, "Next hop");
  ok((await at()) !== paused, "“next hop” must move on");
  ok(await p.$eval("[data-testid=timeline]", (e) => !!e.querySelector('[class*="bg-accent-2/15"]')), "the event list must mark the hop shown");
  await button(p, "Trace this packet");
  await until(p, () => !!document.querySelector("[data-testid=packet-trace]"));
  await shot(p, "trace");
});

await test("A. build a lab by hand: two PCs, a switch, cables, addresses, VLAN, ping, trace", async (ctx) => {
  const p = await open(ctx);
  await menu(p, "File", "New lab");
  await until(p, () => document.body.innerText.includes("This lab is empty"));
  await button(p, "Add devices");
  for (const d of ["PC", "PC", "SONiC switch"]) (await button(p, `Add a ${d}`), await wait(250));
  await until(p, () => !!document.querySelector("[role=dialog][aria-label='Add a switch']"));
  await shot(p, "switch-dialog");
  await button(p, "Add switch");
  await wait(700);
  eq(await nodes(p), ["PC1", "PC2", "SW1"], "devices");
  await cable(p, ["PC1", 0], ["SW1", 0]);
  await cable(p, ["PC2", 0], ["SW1", 1]);
  eq(await cables(p), 2, "cables");
  for (const n of [1, 2]) (await select(p, `PC${n}`), await wait(300), await field(p, "IP and mask", `10.0.0.${n}/24`));
  await select(p, "SW1");
  await button(p, "Interfaces");
  for (const e of ["Ethernet0", "Ethernet1"]) {
    const h = await p.evaluateHandle((e) => [...document.querySelectorAll("aside[aria-label=Inspector] li > button")].find((b) => b.innerText.includes(e)), e);
    await h.asElement().click();
    await wait(200);
    await field(p, "Access VLAN", "20");
  }
  await select(p, "PC1");
  await wait(300);
  await type(p, "ping -c 2 10.0.0.2");
  await until(p, () => document.body.innerText.includes("2 received, 0% packet loss"));
  await button(p, "Trace this packet");
  await until(p, () => /VLAN 20/.test(document.querySelector("[data-testid=packet-trace]")?.innerText ?? ""));
  await shot(p, "build");
  await button(p, "Show everything");
  const changes = await p.evaluateHandle(() => [...document.querySelectorAll("button")].find((b) => b.ariaLabel?.startsWith("Configuration changes (")));
  await changes.asElement().click();
  await until(p, () => /VLAN_MEMBER\|Vlan20\|Ethernet1/.test(document.querySelector("[role=region][aria-label='Configuration changes']").innerText));
  await shot(p, "changes");
});

await test("B. two subnets behind one switch: ARP, routing, and which headers change", async (ctx) => {
  const p = await open(ctx);
  await select(p, "PC1");
  await wait(300);
  await field(p, "IP and mask", "10.1.0.2/24");
  await field(p, "Gateway", "10.1.0.1");
  await select(p, "PC2");
  await wait(300);
  await field(p, "IP and mask", "10.2.0.2/24");
  await field(p, "Gateway", "10.2.0.1");
  await select(p, "SW1");
  await wait(400);
  await type(p, "configure terminal", "interface Ethernet 0", "ip address 10.1.0.1/24", "exit", "interface Ethernet 1", "ip address 10.2.0.1/24", "end");
  await select(p, "PC1");
  await wait(300);
  await type(p, "ping -c 2 10.2.0.2");
  await until(p, () => /2 received, 0% packet loss/.test(document.body.innerText));
  ok((await text(p)).includes("ttl=63"), "a routed reply has TTL 63");
  // the last ICMP request in the trace: MACs and TTL rewritten by the switch, addresses not
  await p.evaluate(() => document.querySelector("[aria-label='Trace this packet']").click());
  await until(p, () => !!document.querySelector("select[aria-label=Packet]"));
  const key = await p.$eval("select[aria-label=Packet]", (s) => [...s.options].filter((o) => /echo request/.test(o.text)).at(-1).value);
  await p.select("select[aria-label=Packet]", key);
  await until(p, () => /Headers rewritten/.test(document.querySelector("[data-testid=packet-trace]").innerText));
  await p.$eval("[data-testid=packet-trace] summary", (e) => e.click());
  const t = await p.$eval("[data-testid=packet-trace]", (e) => e.innerText);
  for (const w of ["ttl", "Ethernet source", "Ethernet destination", "checksum"]) ok(new RegExp(w, "i").test(t), `“${w}” must be among the changes:\n${t}`);
  ok(!/IPv4 source/i.test(t) && !/IPv4 destination/i.test(t), `routing must not change IP addresses:\n${t}`);
  await shot(p, "routing");
});

await test("C. realistic view: full screen, terminal, hardware, packet, switching back", async (ctx) => {
  const p = await open(ctx);
  await button(p, "Realistic");
  await wait(2500);
  await button(p, "Full screen");
  ok(!(await p.$("header")), "full screen hides the top bar");
  await p.evaluate(() => [...document.querySelectorAll("[data-dev]")].find((d) => d.innerText.includes("PC1") || d.getAttribute("title")?.includes("PC1"))?.click());
  await select(p, "PC1").catch(() => {});
  if (!(await p.$('input[aria-label="Terminal of PC1"]'))) await p.evaluate(() => [...document.querySelectorAll("[role=tab]")].find((t) => t.innerText.trim() === "PC1")?.click());
  await until(p, () => !!document.querySelector('input[aria-label="Terminal of PC1"]'));
  await type(p, "ping -c 1 192.168.100.101");
  await until(p, () => document.body.innerText.includes("1 received, 0% packet loss"));
  ok(await p.$('[aria-label="Packet playback"]'), "the packet can be played in the realistic view");
  await shot(p, "realistic-fullscreen");
  const at = await p.evaluate(() => {
    const r = [...document.querySelectorAll("[data-dev]")].at(-1).getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await p.mouse.click(at.x, at.y, { button: "right" });
  await until(p, () => !!document.querySelector("[role=menu]"));
  const look = await p.evaluateHandle(() => [...document.querySelectorAll("[role=menu] button")].find((b) => b.innerText.includes("Look at the hardware")));
  await look.asElement().click();
  await until(p, () => !!document.querySelector("[aria-label='Device shown']"));
  const sw = await p.$eval("[aria-label='Device shown']", (s) => [...s.options].find((o) => o.text === "SW1").value);
  await p.select("[aria-label='Device shown']", sw);
  await button(p, "Front");
  await wait(900);
  await p.evaluate(() => document.querySelector(".sw-stage [data-port]").click());
  await until(p, () => !!document.querySelector("[data-testid=port-details]"));
  await button(p, "Inside");
  await wait(900);
  await shot(p, "hardware");
  ok(!(await p.$("header")), "still in full screen after changing the device");
  await button(p, "Back");
  await wait(300);
  await button(p, "Topology");
  await button(p, "Leave full screen (Esc)");
  await until(p, () => !!document.querySelector("header") && document.querySelectorAll(".react-flow__node").length === 3);
  await select(p, "PC1");
  await wait(300);
  ok((await text(p)).includes("1 received, 0% packet loss"), "the terminal text is kept");
});

await test("views: zoom is kept when going to the realistic view and back", async (ctx) => {
  const p = await open(ctx);
  await button(p, "Zoom out");
  await button(p, "Zoom out");
  await wait(500);
  const zoom = () => p.$eval(".react-flow__viewport", (e) => e.style.transform);
  const before = await zoom();
  await button(p, "Realistic");
  await wait(1500);
  await button(p, "Zoom in");
  const scene = () => p.$eval("[data-overlay]", (e) => e.innerText.match(/\d+%/)[0]);
  const z = await scene();
  await button(p, "Topology");
  await wait(700);
  eq(await zoom(), before, "topology view");
  await button(p, "Realistic");
  await wait(900);
  eq(await scene(), z, "realistic view");
});

await test("D. two tabs: tcpdump in one sees traffic made in the other; another visitor sees nothing", async (ctx) => {
  const a = await open(ctx);
  const b = await open(ctx, `/topology-lab#${await session(a)}`);
  eq(await nodes(b), ["PC1", "PC2", "SW1"], "second tab");
  await a.bringToFront();
  await select(a, "PC2");
  await wait(300);
  await type(a, "tcpdump -i eth0 -nn icmp");
  await wait(500);
  await b.bringToFront();
  await select(b, "PC1");
  await wait(300);
  await type(b, "ping -c 2 192.168.100.101");
  await until(b, () => document.body.innerText.includes("2 received, 0% packet loss"));
  await a.bringToFront();
  await until(a, () => (document.body.innerText.match(/ICMP echo (request|reply), id/g) ?? []).length >= 4);
  const lines = (await text(a)).match(/IP 192.*ICMP echo (request|reply), id \d+, seq \d+/g) ?? [];
  eq(lines.length, 4, "frames captured, each once");
  await shot(a, "capture-other-tab");
  await button(a, "Packet capture");
  await until(a, () => document.querySelectorAll("[data-testid=capture-panel] tbody tr").length >= 8);
  // Save PCAP: look at the bytes of the file instead of downloading it.
  await a.evaluate(() => {
    URL.createObjectURL = (blob) => (blob.arrayBuffer().then((x) => (window.savedPcap = [...new Uint8Array(x)])), "#");
  });
  await button(a, "Save PCAP");
  await until(a, () => window.savedPcap?.length > 24);
  eq(await a.evaluate(() => window.savedPcap.slice(0, 4)), [0xd4, 0xc3, 0xb2, 0xa1], "pcap magic number");
  await a.evaluate(() => [...document.querySelectorAll("input")].find((i) => i.ariaLabel === "Terminal of PC2").focus());
  await a.keyboard.down("Control");
  await a.keyboard.press("c");
  await a.keyboard.up("Control");
  await until(a, () => document.body.innerText.includes("4 packets captured"));
  await b.bringToFront();
  await button(b, "Devices");
  await button(b, "Add a PC");
  await until(b, () => document.querySelectorAll(".react-flow__node").length === 4);
  await a.bringToFront();
  await until(a, () => document.querySelectorAll(".react-flow__node").length === 4);
  const other = await browser.createBrowserContext();
  const c = await open(other);
  eq((await nodes(c)).length, 3, "devices of another visitor");
  ok((await session(c)) !== (await session(a)), "session IDs must differ");
  await other.close();
});

await test("a command in the terminal reaches canvas, databases and configuration changes", async (ctx) => {
  const p = await open(ctx);
  await select(p, "SW1");
  await until(p, () => [...document.querySelectorAll("input")].some((i) => i.ariaLabel === "Terminal of SW1"));
  await button(p, "Database");
  await until(p, () => !!document.querySelector("[data-testid=db-explorer]"));
  await wait(400);
  await type(p, "configure terminal", "interface Vlan 20", "exit", "interface Ethernet 1", "switchport access Vlan 20");
  await until(p, () => [...document.querySelectorAll(".react-flow__edgelabel-renderer *")].some((e) => e.textContent === "VLAN 20"));
  await until(p, () => /VLAN_MEMBER\|Vlan20\|Ethernet1\s*added/.test(document.querySelector("[data-testid=db-explorer]").innerText)); // marked as new
  await shot(p, "database");
  await p.select("select[aria-label='Other databases']", "Switching chip");
  await until(p, () => /VLAN\|20/.test(document.querySelector("[data-testid=db-explorer]").innerText));
  await button(p, "What a change did");
  await until(p, () => document.querySelector("[data-testid=dock]").innerText.includes("VLAN_MEMBER"));
});

/** Type into one terminal, chosen by its name ("PC2 (2)" is the second terminal of PC2). */
const typeIn = async (p, name, ...lines) => {
  const found = await p.evaluate((n) => [...document.querySelectorAll("input")].find((i) => i.ariaLabel === `Terminal of ${n}`)?.focus() ?? [...document.querySelectorAll("input")].some((i) => i.ariaLabel === `Terminal of ${n}`), name);
  if (found === false) throw new Error(`no terminal ${name}; open: ${await p.$$eval("[data-terminal]", (t) => t.map((x) => x.dataset.terminal).join(", "))}`);
  for (const l of lines) (await p.keyboard.type(l), await p.keyboard.press("Enter"));
};
const pane = (p, name) => p.$eval(`[data-terminal="${name}"]`, (e) => e.innerText);

await test("split terminals: tcpdump, continuous traffic and a link change at the same time", async (ctx) => {
  const p = await open(ctx);
  await select(p, "PC2");
  await wait(300);
  await until(p, () => !!document.querySelector('[data-terminal="PC2"]'));
  await typeIn(p, "PC2", "tcpdump -i eth0 -nn icmp");
  await wait(300);
  await button(p, "Split: one more terminal next to this one"); // PC1, which is open but hidden
  await wait(300);
  await button(p, "Split: one more terminal next to this one"); // PC1 (2)
  await wait(300);
  const second = await p.$eval("[aria-label='Open another terminal']", (s) => [...s.options].find((o) => o.text === "PC2 (2)").value);
  await p.select("[aria-label='Open another terminal']", second); // in place of PC1 (2)
  await until(p, () => document.querySelectorAll("[data-terminal]").length === 3);
  await typeIn(p, "PC1", "ping -c 2 192.168.100.101");
  await until(p, () => /2 received/.test(document.querySelector('[data-terminal="PC1"]').innerText));
  ok(/ICMP echo request/.test(await pane(p, "PC2")), "the capture in the first pane sees the ping of the second");

  await select(p, "PC1"); // the traffic generator sends from the selected host
  await wait(300);
  await button(p, "Traffic");
  await until(p, () => !!document.querySelector("[aria-label='Destination IP address']"));
  await p.$eval("[aria-label='Destination IP address']", (i) => i.select());
  await p.type("[aria-label='Destination IP address']", "192.168.100.101");
  await p.select("[aria-label='When to stop']", "continuous");
  await button(p, "Start");
  await until(p, () => Number(/(\d+) packets sent/.exec(document.querySelector("header").innerText)?.[1]) > 20);
  await typeIn(p, "PC2 (2)", "ip link set eth0 down");
  await until(p, () => document.body.innerText.includes("Dropped on the path"));
  const before = (await pane(p, "PC2")).split("\n").length;
  await typeIn(p, "PC2 (2)", "ip link set eth0 up");
  await until(p, (n) => document.querySelector('[data-terminal="PC2"]').innerText.split("\n").length > n + 5, before);
  await button(p, "Stop");
  await shot(p, "split-terminals");
});

await test("hardware: board parts and the chip follow the lab, the terminal stays", async (ctx) => {
  const p = await open(ctx);
  await select(p, "SW1");
  await wait(300);
  await button(p, "Open the hardware view");
  await until(p, () => !!document.querySelector("[aria-label='SW1 hardware view']"));
  await button(p, "Inside");
  await p.click("[data-part=ram]"); // a part of the board drawing
  await until(p, () => /RAM|memory/i.test(document.querySelector("[data-testid=part-details]")?.innerText ?? ""));
  await button(p, "Chip");
  await until(p, () => !!document.querySelector("[data-testid=asic-view]"));
  await typeIn(p, "SW1", "configure terminal", "interface Vlan 30", "end");
  await until(p, () => /VLAN and STP\s*1 entry/.test(document.querySelector("[data-testid=asic-view]").innerText));
  await p.evaluate(() => [...document.querySelectorAll("[data-testid=asic-view] button")].find((b) => b.innerText.startsWith("VLAN and STP")).click());
  await until(p, () => /\b30\b/.test(document.querySelector("[data-testid=stage-details]")?.innerText ?? ""));
  ok(await p.$('[data-terminal="SW1"]'), "the terminal is still there next to the hardware view");
  await shot(p, "hardware-chip");
});

const SIZES = [[1920, 1080], [1440, 900], [1366, 768], [1280, 720], [1024, 768], [768, 1024], [820, 1180], [390, 844], [844, 390]];
await test("H. screen sizes: nothing cut off, nothing wider than the screen", async (ctx) => {
  const p = await open(ctx);
  await select(p, "PC1");
  for (const [width, height] of SIZES) {
    await p.setViewport({ width, height });
    await wait(700);
    for (const mode of ["Topology", "Realistic"]) {
      await button(p, mode);
      await wait(600);
      const bad = await p.evaluate(() => {
        const out = [];
        if (document.documentElement.scrollWidth > innerWidth) out.push(`page is ${document.documentElement.scrollWidth - innerWidth}px too wide`);
        for (const e of document.querySelectorAll("header button, header input, nav button, [aria-label=View] button, [role=tab], [role=toolbar] button")) {
          const r = e.getBoundingClientRect();
          const scrolls = e.closest(".overflow-x-auto, .overflow-y-auto");
          if (e.offsetParent && !scrolls && (r.left < 0 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1)) out.push(e.ariaLabel || e.innerText);
        }
        const canvas = document.querySelector("[aria-label=Workspace]").getBoundingClientRect();
        if (canvas.height < 150 || canvas.width < 280) out.push(`canvas is only ${Math.round(canvas.width)}×${Math.round(canvas.height)}`);
        return out;
      });
      eq(bad, [], `${width}×${height} ${mode}`);
    }
    await button(p, "Topology");
    await wait(500);
    await shot(p, `size-${width}x${height}`);
  }
});

await test("H. panels: resize, hide, show again; the same in full screen and after a reload", async (ctx) => {
  const p = await open(ctx);
  await select(p, "PC1");
  await until(p, () => !!document.querySelector("aside[aria-label=Inspector]"));
  const size = (sel, side) => p.$eval(sel, (e, side) => Math.round(e.getBoundingClientRect()[side]), side);
  const drag = async (label, dx, dy) => {
    const b = await (await p.$(`[role=separator][aria-label="${label}"]`)).boundingBox();
    const [x, y] = [b.x + b.width / 2, b.y + b.height / 2];
    await p.mouse.move(x, y);
    await p.mouse.down();
    await p.mouse.move(x + dx, y + dy, { steps: 4 });
    await p.mouse.up();
    await wait(150);
  };
  const [w, h] = [await size("aside[aria-label=Inspector]", "width"), await size("[data-testid=dock]", "height")];
  await drag("Resize the inspector", -80, 0);
  await drag("Resize the bottom panel", 0, -60);
  eq([await size("aside[aria-label=Inspector]", "width"), await size("[data-testid=dock]", "height")], [w + 80, h + 60], "sizes after dragging");
  await button(p, "Full screen");
  eq([await size("aside[aria-label=Inspector]", "width"), await size("[data-testid=dock]", "height")], [w + 80, h + 60], "sizes in full screen");
  await button(p, "Leave full screen (Esc)");
  await button(p, "Hide the inspector");
  ok(!(await p.$("aside[aria-label=Inspector]")), "inspector hidden");
  await button(p, "Show the inspector");
  ok(await p.$("aside[aria-label=Inspector]"), "inspector back");
  await button(p, "Hide the bottom panel");
  eq(await size("[data-testid=dock]", "height"), 0, "bottom panel hidden");
  await button(p, "Terminal");
  eq(await size("[data-testid=dock]", "height"), h + 60, "bottom panel back");
  await p.mouse.click(500, 480); // the background: nothing selected, nothing to inspect
  await until(p, () => !document.querySelector("aside[aria-label=Inspector]"));
  await p.reload({ waitUntil: "load" });
  await until(p, () => document.querySelectorAll(".react-flow__node").length === 3);
  await select(p, "PC1");
  await wait(400);
  eq(await size("aside[aria-label=Inspector]", "width"), w + 80, "inspector size after a reload");
});

await test("phone: select, open the inspector, type on an on-screen keyboard", async (ctx) => {
  const p = await open(ctx, "/topology-lab", { width: 390, height: 844, isMobile: true, hasTouch: true });
  await select(p, "PC1");
  await wait(300);
  const bar = await p.evaluate(() => [document.querySelector(".react-flow__node-toolbar").getBoundingClientRect().left, document.querySelector(".react-flow").getBoundingClientRect().left]);
  ok(bar[0] >= bar[1], `device buttons cut off: ${bar}`);
  ok(!(await p.$("aside[aria-label=Inspector]")), "the inspector must not cover the canvas by itself");
  await button(p, "Show the inspector");
  ok((await inspector(p)).includes("IP and mask"), "inspector");
  await button(p, "Hide the inspector");
  await button(p, "Type in the terminal of PC1");
  await until(p, () => document.querySelector("[data-testid=dock]").getBoundingClientRect().height > 100);
  await p.evaluate(() => [...document.querySelectorAll("input")].find((i) => i.ariaLabel === "Terminal of PC1").focus());
  for (const c of "hostnamee") await p.keyboard.sendCharacter(c); // an on-screen keyboard sends text, not keys
  await p.keyboard.press("Backspace");
  await p.keyboard.press("Enter");
  await until(p, () => /\$ hostname\n/.test(document.body.innerText));
  await shot(p, "phone-terminal");
});

await test("canvas: drop when zoomed, connect, occupied port, undo, redo, menus, delete", async (ctx) => {
  const p = await open(ctx);
  // the view fits the lab while it opens: zoom out only once it stands still, or the fit undoes it
  const view = () => p.evaluate(() => document.querySelector(".react-flow__viewport").style.transform);
  for (let last = "", now = await view(); now !== last; await wait(300)) (last = now), (now = await view());
  await button(p, "Zoom out");
  await wait(600);
  await button(p, "Devices");
  await wait(600);
  const spot = { x: 640, y: 560 };
  await p.evaluate(({ x, y }) => {
    const dt = new DataTransfer();
    document.querySelector("[data-device=server]").dispatchEvent(new DragEvent("dragstart", { dataTransfer: dt, bubbles: true }));
    const target = document.querySelector(".react-flow");
    for (const t of ["dragover", "drop"]) target.dispatchEvent(new DragEvent(t, { dataTransfer: dt, bubbles: true, cancelable: true, clientX: x, clientY: y }));
  }, spot);
  await until(p, () => document.querySelectorAll(".react-flow__node").length === 4);
  const at = await p.evaluate(() => {
    const r = [...document.querySelectorAll(".react-flow__node")].find((n) => /^(Server|SRV)/i.test(n.innerText)).getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
  ok(Math.abs(at.x + at.w / 2 - spot.x) < at.w && Math.abs(at.y + at.h / 2 - spot.y) < at.h * 1.5, `dropped at ${JSON.stringify(spot)} but placed at ${JSON.stringify(at)}`);
  eq(await cables(p), 2, "cables before");
  await cable(p, ["(Server|SRV)", 0], ["SW1", 0]); // Ethernet0 is in use
  eq(await cables(p), 2, "cables after using an occupied port");
  await cable(p, ["(Server|SRV)", 0], ["SW1", 2]);
  eq(await cables(p), 3, "cables after connecting");
  await p.evaluate(() => document.activeElement?.blur());
  await p.keyboard.down("Control");
  await p.keyboard.press("z");
  await p.keyboard.up("Control");
  await until(p, () => document.querySelectorAll(".react-flow__edge").length === 2);
  await button(p, "Redo (Ctrl+Shift+Z)");
  await until(p, () => document.querySelectorAll(".react-flow__edge").length === 3);
  // right-click a device; the zoomed-out view next to the open panels may not show it
  await button(p, "Show everything");
  await wait(500);
  const b = await (await p.evaluateHandle(() => [...document.querySelectorAll(".react-flow__node")].find((n) => n.innerText.startsWith("PC2")))).asElement().boundingBox();
  await p.mouse.click(b.x + b.width / 2, b.y + 12, { button: "right" });
  await until(p, () => !!document.querySelector("[role=menu][aria-label=Device]"));
  await shot(p, "device-menu");
  await button(p, "Delete PC2");
  await until(p, () => document.querySelectorAll(".react-flow__node").length === 3 && document.querySelectorAll(".react-flow__edge").length === 2);
});

await test("F. deleting cables and devices leaves nothing behind", async (ctx) => {
  const p = await open(ctx);
  await select(p, "PC1");
  await wait(300);
  await type(p, "ping -c 1 192.168.100.101");
  await until(p, () => document.body.innerText.includes("1 received, 0% packet loss"));
  // pick the cable of PC1 with a click, shut one end from the panel, then remove it
  const c = await p.$eval(".react-flow__edge path.react-flow__edge-interaction", (e) => {
    const m = e.getScreenCTM();
    const q = e.getPointAtLength(e.getTotalLength() * 0.3);
    return { x: q.x * m.a + m.e, y: q.y * m.d + m.f };
  });
  await p.mouse.click(c.x, c.y);
  await until(p, () => /Link is up/.test(document.querySelector("[data-testid=cable-panel]")?.innerText ?? ""));
  await shot(p, "cable");
  await button(p, "Shut down");
  await until(p, () => /Link is down/.test(document.querySelector("[data-testid=cable-panel]").innerText));
  await button(p, "Bring up");
  await until(p, () => /Link is up/.test(document.querySelector("[data-testid=cable-panel]").innerText));
  const remove = await p.evaluateHandle(() => [...document.querySelectorAll("[data-testid=cable-panel] button")].find((b) => b.innerText.trim() === "Remove"));
  await remove.asElement().click();
  await until(p, () => document.querySelectorAll(".react-flow__edge").length === 1 && !document.querySelector("[data-testid=cable-panel]"));
  await select(p, "PC1");
  await wait(300);
  ok(/Connected to\s*nothing/.test(await inspector(p)), "the port is free again");
  await type(p, "ip link show eth0");
  await until(p, () => /NO-CARRIER/.test(document.body.innerText));
  await type(p, "tcpdump -i eth0");
  await wait(300);
  await button(p, "Delete PC1");
  await until(p, () => document.querySelectorAll(".react-flow__node").length === 2);
  ok(![...(await p.$$eval("[role=tab]", (t) => t.map((x) => x.innerText.trim())))].includes("PC1"), "the terminal of a deleted device is closed");
  await select(p, "SW1");
  await button(p, "Tables");
  await wait(1500);
  ok(!/02:00:00:00:00:01/.test(await inspector(p)), "the switch forgot the MAC address of the deleted PC");
});

await test("E. save and reload brings back the same lab and terminal", async (ctx) => {
  const p = await open(ctx);
  await select(p, "PC1");
  await wait(300);
  await type(p, "ip neigh");
  await button(p, "Devices");
  await button(p, "Add a Router");
  await menu(p, "File", "Save");
  await until(p, () => /In this browser|Saved/.test(document.querySelector("[data-testid=save-status]").innerText));
  const [before, id] = [await nodes(p), await session(p)];
  await p.reload({ waitUntil: "load" });
  await until(p, () => document.querySelectorAll(".react-flow__node").length === 4);
  eq(await nodes(p), before, "devices");
  eq(await session(p), id, "session");
  await select(p, "PC1");
  await until(p, () => !!document.querySelector('input[aria-label="Terminal of PC1"]'));
  ok((await text(p)).includes("$ ip neigh"), "terminal history must be back");
  await button(p, "Add a Server").catch(async () => (await button(p, "Devices"), await wait(300), await button(p, "Add a Server")));
  await menu(p, "File", "New lab"); // with unsaved changes: ask first
  await until(p, () => !!document.querySelector("[role=dialog][aria-label='Save the current lab first?']"));
  await button(p, "Cancel");
  eq((await nodes(p)).length, 5, "Cancel keeps the lab");
  await menu(p, "File", "New lab");
  await button(p, "Don't save");
  await until(p, () => document.querySelectorAll(".react-flow__node").length === 0);
  await p.evaluate((h) => void (location.hash = h), id); // a link pasted into the open tab
  await until(p, () => document.querySelectorAll(".react-flow__node").length === 4);
  eq(await session(p), id, "session of the pasted link");
  await button(p, "Saved labs");
  await until(p, () => document.querySelector("[role=dialog]")?.innerText.includes("open now"));
  await shot(p, "saved-labs");
});

await test("hardware in a tab of its own is the same switch, not another one", async (ctx) => {
  const p = await open(ctx);
  await select(p, "SW1");
  await wait(300);
  await p.evaluate(() => [...document.querySelectorAll(".react-flow__node")].find((n) => n.innerText.startsWith("SW1")).dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  await until(p, () => /#session_\w+\/dev\d+$/.test(location.hash));
  await until(p, () => !!document.querySelector('[aria-label^="Open in a new tab"]'));
  const opened = new Promise((r) => ctx.on("targetcreated", (t) => t.type() === "page" && r(t)));
  await button(p, "Open in a new tab (same lab, kept in step)");
  const q = await (await opened).page();
  await q.setViewport({ width: 1440, height: 900 });
  q.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
  await until(q, () => document.title.startsWith("SW1 hardware"));
  eq(await q.evaluate(() => location.hash), await p.evaluate(() => location.hash), "same session and device");
  await p.bringToFront();
  await type(p, "exit", "sudo config vlan add 77", "sudo config interface shutdown Ethernet3");
  await q.bringToFront();
  await q.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.ariaLabel?.startsWith("Configuration changes")).click());
  await until(q, () => /VLAN\|Vlan77/.test(document.body.innerText));
  await until(q, () => /PORT\|Ethernet3/.test(document.body.innerText));
  ok(/CONFIG_DB\s*VLAN\|Vlan77/.test(await text(q)), "the changes say which database they are in");
  ok((await text(q)).includes("sudo config vlan add 77"), "the terminal is the same one");
  await shot(q, "hardware-tab");
  await button(q, "Back");
  await until(q, () => /#session_\w+$/.test(location.hash));
  ok(/\/dev\d+$/.test(await p.evaluate(() => location.hash)), "the other tab still shows the hardware");
  await q.close();
  await p.reload({ waitUntil: "load" });
  await until(p, () => document.title.startsWith("SW1 hardware"));
});

await test("inspector: closed with nothing selected, stays when pinned, also after a reload", async (ctx) => {
  const p = await open(ctx);
  await p.mouse.click(700, 140); // the sample lab starts with PC1 selected
  await until(p, () => !document.querySelector("aside[aria-label=Inspector]"));
  await select(p, "PC1");
  await wait(300);
  ok(await p.$("aside[aria-label=Inspector]"), "closed with a device selected");
  await button(p, "Keep the inspector open");
  await p.mouse.click(700, 140);
  await until(p, () => document.querySelector("aside[aria-label=Inspector]")?.innerText.includes("Nothing selected"));
  await p.reload({ waitUntil: "load" });
  await until(p, () => !!document.querySelector("aside[aria-label=Inspector]"));
  await button(p, "Unpin: hide the inspector when nothing is selected");
  await until(p, () => !document.querySelector("aside[aria-label=Inspector]"));
});

await test("share: says who can open the lab and that it does not expire", async (ctx) => {
  const p = await open(ctx);
  await button(p, "Share");
  await until(p, () => /Private\. Only this browser/.test(document.querySelector("[role=dialog] [data-testid=access]")?.innerText ?? ""));
  ok((await p.$eval("[role=dialog]", (e) => e.innerText)).includes("does not expire"), "lifetime");
  await shot(p, "share");
});

await test("Ctrl+C stops the output of a ping and gives the prompt back", async (ctx) => {
  const p = await open(ctx);
  await select(p, "PC1");
  await wait(300);
  await type(p, "ping -c 20 192.168.100.101");
  await until(p, () => /icmp_seq=3 /.test(document.body.innerText));
  await p.keyboard.down("Control");
  await p.keyboard.press("c");
  await p.keyboard.up("Control");
  await until(p, () => /\^C\n\(simulator\) the command had already run; \d+ more lines not shown\n--- 192/.test(document.body.innerText.replace(/\n+/g, "\n")));
  ok(!/icmp_seq=20 /.test(await text(p)), "replies after Ctrl+C");
  await type(p, "hostname");
  await until(p, () => /\$ hostname\n/.test(document.body.innerText));
});

await test("packet summary: who, what, and how it ended", async (ctx) => {
  const p = await open(ctx);
  await select(p, "PC1");
  await wait(300);
  await type(p, "ping -c 1 192.168.100.101");
  await until(p, () => /1 received, 0% packet loss/.test(document.body.innerText));
  await button(p, "Events");
  await until(p, () => !!document.querySelector("[data-testid=timeline] button"));
  await p.$eval("[data-testid=timeline] button", (b) => b.click());
  await until(p, () => !!document.querySelector("select[aria-label=Packet]"));
  const key = await p.$eval("select[aria-label=Packet]", (s) => [...s.options].find((o) => /echo request/.test(o.text)).value);
  await p.select("select[aria-label=Packet]", key);
  await until(p, () => /ICMP · IPv4 ID 0x[0-9a-f]{4}[\s\S]*trace T-[\s\S]*192\.168\.100\.100 → 192\.168\.100\.101[\s\S]*reached PC2/.test(document.querySelector("[data-testid=packet-summary]")?.innerText ?? ""));
  await shot(p, "packet-summary");
});

await test("every panel and dialog opens; light theme is remembered", async (ctx) => {
  const p = await open(ctx);
  for (const l of ["Learning", "Settings", "Devices"]) (await button(p, l), await wait(500));
  for (const t of ["Packet capture", "Traffic", "Events", "Database"]) (await button(p, t), await wait(600));
  await button(p, "Traffic");
  await wait(300);
  await button(p, "sFlow monitoring");
  await wait(300);
  for (const [open, title] of [["Feature labs", "Feature labs"], ["Saved labs", "Saved labs"]]) {
    await button(p, open);
    await until(p, (t) => !!document.querySelector(`[role=dialog][aria-label="${t}"]`), title);
    await wait(300);
    await shot(p, `dialog-${title.replace(" ", "-").toLowerCase()}`);
    await p.keyboard.press("Escape");
    await until(p, () => !document.querySelector("[role=dialog]"));
  }
  await button(p, "Diagnose: find out why something fails, and get a report to share");
  await until(p, () => !!document.querySelector("[data-testid=diagnose-summary]"));
  await p.keyboard.press("Escape");
  await until(p, () => !document.querySelector("[role=dialog]"));
  await menu(p, "View", "Light theme");
  await p.reload({ waitUntil: "load" });
  await until(p, () => document.documentElement.dataset.theme === "light");
  await until(p, () => document.querySelectorAll(".react-flow__node").length > 0);
  await select(p, "SW1");
  await wait(600);
  await shot(p, "light");
});

await test("starting an exercise does not silently replace an unsaved lab", async (ctx) => {
  const p = await open(ctx);
  await button(p, "Devices");
  await button(p, "Add a PC");
  await button(p, "Learning");
  await wait(600);
  await button(p, "Start");
  await until(p, () => !!document.querySelector("[role=dialog][aria-label='Save the current lab first?']"));
  await button(p, "Cancel");
  eq((await nodes(p)).length, 4, "the lab is kept");
  await button(p, "Start");
  await button(p, "Don't save");
  await until(p, () => /Objectives|Fixed when/.test(document.querySelector("aside[aria-label=Learning]").innerText));
});

await test("reloading an untouched lab gives no warning, a link to an unknown lab does", async (ctx) => {
  const warned = (p) => p.evaluate(() => document.body.innerText.includes("could not be opened"));
  const p = await open(ctx);
  await p.reload({ waitUntil: "load" });
  await until(p, () => document.querySelectorAll(".react-flow__node").length > 0);
  await wait(500);
  ok(!(await warned(p)), "warning after a reload");
  const q = await open(ctx, "/topology-lab#session_1794000000000_unknown1");
  ok(await warned(q), "no warning for an unknown lab");
});

await test("pasting several lines runs each of them", async (ctx) => {
  const p = await open(ctx);
  await select(p, "PC1");
  await wait(300);
  await p.evaluate(() => {
    const i = [...document.querySelectorAll("input")].find((x) => x.ariaLabel?.startsWith("Terminal of"));
    i.focus();
    const data = new DataTransfer();
    data.setData("text", "hostname\nip route\nping -c 1 192.168.100.101\n");
    i.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await until(p, () => /proto kernel/.test(document.body.innerText) && /1 received, 0% packet loss/.test(document.body.innerText));
});

await test("G. every feature lab opens from the library, with nothing on top of each other", async (ctx) => {
  const p = await open(ctx);
  await button(p, "Feature labs");
  await until(p, () => !!document.querySelector("[role=dialog] ul, [role=dialog] [data-feature]"));
  const ids = await p.$$eval("[role=dialog] [data-feature]", (b) => b.map((x) => x.dataset.feature));
  ok(ids.length >= 38, `${ids.length} features in the library`);
  await p.keyboard.press("Escape");
  const bad = [];
  for (const id of ids) {
    await until(p, () => !document.querySelector("[role=dialog]"));
    await button(p, "Feature labs");
    await until(p, (i) => !!document.querySelector(`[role=dialog] [data-feature="${i}"]`), id);
    await p.$eval(`[role=dialog] [data-feature="${id}"]`, (b) => b.click());
    await wait(80);
    await button(p, "Load lab");
    await wait(250);
    if (await p.$("[role=dialog][aria-label='Save the current lab first?']")) (await button(p, "Don't save"), await wait(250));
    await wait(900);
    const r = await p.evaluate(() => {
      const box = (e) => ((r) => ({ t: e.innerText.split("\n")[0], l: r.left, r: r.right, u: r.top, d: r.bottom }))(e.getBoundingClientRect());
      const over = (a, b) => Math.min(a.r, b.r) - Math.max(a.l, b.l) > 3 && Math.min(a.d, b.d) - Math.max(a.u, b.u) > 3;
      const n = [...document.querySelectorAll(".react-flow__node")].map(box);
      const l = [...document.querySelectorAll(".react-flow__edgelabel-renderer > div")].map(box);
      const out = [];
      if (n.length < 2) out.push(`${n.length} devices`);
      n.forEach((a, i) => n.slice(i + 1).forEach((b) => over(a, b) && out.push(`${a.t} on ${b.t}`)));
      l.forEach((a, i) => l.slice(i + 1).forEach((b) => over(a, b) && out.push(`label ${a.t} on ${b.t}`)));
      l.forEach((a) => n.forEach((b) => over(a, b) && out.push(`label ${a.t} on ${b.t}`)));
      return out;
    });
    if (r.length) bad.push(`${id}: ${r.slice(0, 4).join(", ")}${r.length > 4 ? ` and ${r.length - 4} more` : ""}`);
  }
  eq(bad, [], "overlaps");
});

await browser.close();
stop();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
