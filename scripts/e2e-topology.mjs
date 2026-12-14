/**
 * Browser tests of /topology-lab: node scripts/e2e-topology.mjs [--shots DIR]
 *
 * Starts its own server (cloud switched off, sessions in a temporary folder) on E2E_PORT
 * (3199) and drives Chrome (CHROME_PATH, default /usr/bin/google-chrome). Covers what the
 * unit tests cannot: mandatory scenarios 15 (tabs), 18 (a terminal change reaches every
 * view) and 19 (full screen, responsive), canvas editing, reload, console errors.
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
  const h = await p.evaluateHandle((l) => [...document.querySelectorAll("button, summary")].find((b) => b.offsetParent && (b.getAttribute("aria-label") === l || b.innerText.trim() === l)), label);
  if (!h.asElement()) throw new Error(`no button “${label}”`);
  await h.asElement().click();
};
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
  await type(p, "ping -c 1 192.168.100.101");
  await until(p, () => document.body.innerText.includes("1 received, 0% packet loss"));
  const at = () => p.$eval('[aria-label="Packet playback"]', (e) => e.innerText.match(/(\d+)\/(\d+)/)?.[0]);
  await button(p, "Pause");
  const paused = await at();
  await wait(1500);
  eq(await at(), paused, "hop while paused");
  await button(p, "Next hop");
  ok((await at()) !== paused, "“next hop” must move on");
  ok(await p.$eval("[data-testid=timeline]", (e) => !!e.querySelector('[class*="bg-accent-2/15"]')), "the packet list must mark the hop shown");
  await button(p, "Trace this packet");
  await until(p, () => /Trace/.test(document.querySelector('aside[aria-label="Inspector"]')?.innerText ?? ""));
  await shot(p, "trace");
});

await test("15. two tabs of one session stay in step; another session does not see it", async (ctx) => {
  const a = await open(ctx);
  const b = await open(ctx, `/topology-lab#${await session(a)}`);
  eq(await nodes(b), ["PC1", "PC2", "SW1"], "second tab");
  await b.bringToFront();
  await button(b, "Devices");
  await button(b, "Add a PC");
  await until(b, () => document.querySelectorAll(".react-flow__node").length === 4);
  await a.bringToFront();
  await until(a, () => document.querySelectorAll(".react-flow__node").length === 4);
  eq(await nodes(a), await nodes(b), "devices in both tabs");
  const other = await browser.createBrowserContext();
  const c = await open(other);
  eq((await nodes(c)).length, 3, "devices of another visitor");
  ok((await session(c)) !== (await session(a)), "session IDs must differ");
  await other.close();
});

await test("18. a command in the terminal reaches canvas, databases and config changes", async (ctx) => {
  const p = await open(ctx);
  await select(p, "SW1");
  await until(p, () => [...document.querySelectorAll("input")].some((i) => i.ariaLabel === "Terminal of SW1"));
  await type(p, "configure terminal", "interface Vlan 20", "exit", "interface Ethernet 1", "switchport access Vlan 20");
  await until(p, () => [...document.querySelectorAll(".react-flow__edgelabel-renderer *")].some((e) => e.textContent === "VLAN 20"));
  await button(p, "Database");
  await until(p, () => [...document.querySelectorAll("button")].some((b) => b.innerText === "What a change did"));
  await button(p, "What a change did");
  await until(p, () => document.querySelector("[data-testid=dock]").innerText.includes("VLAN_MEMBER"));
  await shot(p, "databases");
  const tab = await p.evaluateHandle(() => [...document.querySelectorAll('[data-testid=dock] [role="tab"]')].find((t) => t.innerText.startsWith("Config changes")));
  await tab.asElement().click();
  await until(p, () => /Vlan ?20/i.test(document.querySelector("[data-testid=dock]").innerText));
});

await test("19. full screen and screen sizes: nothing cut off, everything reachable", async (ctx) => {
  const p = await open(ctx);
  for (const [width, height] of [[1920, 1080], [1440, 900], [1280, 720], [1024, 768], [820, 1180], [390, 844]]) {
    await p.setViewport({ width, height });
    await wait(700);
    for (const mode of ["Topology", "Realistic"]) {
      await button(p, mode);
      await wait(600);
      const bad = await p.evaluate(() => {
        const out = [];
        if (document.documentElement.scrollWidth > innerWidth) out.push(`page is ${document.documentElement.scrollWidth - innerWidth}px too wide`);
        for (const e of document.querySelectorAll("header button, header input, nav button, [aria-label=View] button, [role=tab]")) {
          const r = e.getBoundingClientRect();
          const scrolls = e.closest(".overflow-x-auto, .overflow-y-auto");
          if (e.offsetParent && !scrolls && (r.left < 0 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1)) out.push(e.ariaLabel || e.innerText);
        }
        return out;
      });
      eq(bad, [], `${width}×${height} ${mode}`);
    }
    await shot(p, `size-${width}`);
  }
  await p.setViewport({ width: 1440, height: 900 });
  for (const mode of ["Topology", "Realistic"]) {
    await button(p, mode);
    await button(p, "Full screen");
    ok(!(await p.$("header")), "full screen hides the top bar");
    ok(await p.$('input[aria-label^="Terminal of"]'), "full screen keeps the terminal");
    await shot(p, `fullscreen-${mode}`);
    await p.evaluate(() => document.activeElement?.blur());
    await p.keyboard.press("Escape");
    await until(p, () => !!document.querySelector("header"));
  }
});

await test("canvas: drop at the pointer when zoomed, connect, occupied port, undo, redo, delete", async (ctx) => {
  const p = await open(ctx);
  await p.click(".react-flow__controls-zoomout");
  await wait(600);
  await button(p, "Devices");
  await wait(600);
  const spot = { x: 640, y: 480 };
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

  const handle = (dev, i) =>
    p.evaluate(
      (d, n) => {
        const node = [...document.querySelectorAll(".react-flow__node")].find((x) => new RegExp(`^${d}`, "i").test(x.innerText));
        const r = [...node.querySelectorAll('.react-flow__handle:not([title*="management"])')][n].getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      },
      dev,
      i,
    );
  const drag = async (a, b) => {
    await p.mouse.move(a.x, a.y);
    await p.mouse.down();
    await p.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 5 });
    await p.mouse.move(b.x, b.y, { steps: 5 });
    await p.mouse.up();
    await wait(500);
  };
  const cables = () => p.$$eval(".react-flow__edge", (e) => e.length);
  eq(await cables(), 2, "cables before");
  await drag(await handle("(Server|SRV)", 0), await handle("SW1", 0)); // Ethernet0 is in use
  eq(await cables(), 2, "cables after using an occupied port");
  await drag(await handle("(Server|SRV)", 0), await handle("SW1", 2));
  eq(await cables(), 3, "cables after connecting");
  await p.evaluate(() => document.activeElement?.blur());
  await p.keyboard.down("Control");
  await p.keyboard.press("z");
  await p.keyboard.up("Control");
  await until(p, () => document.querySelectorAll(".react-flow__edge").length === 2);
  await button(p, "Redo (Ctrl+Shift+Z)");
  await until(p, () => document.querySelectorAll(".react-flow__edge").length === 3);
  await select(p, "PC2");
  await button(p, "Delete PC2");
  await until(p, () => document.querySelectorAll(".react-flow__node").length === 3 && document.querySelectorAll(".react-flow__edge").length === 2);
});

await test("save and reload brings back the same lab and terminal", async (ctx) => {
  const p = await open(ctx);
  await type(p, "ip neigh");
  await button(p, "Devices");
  await button(p, "Add a Router");
  await button(p, "Save");
  await until(p, () => /In this browser|Saved/.test(document.querySelector("[data-testid=save-status]").innerText));
  const [before, id] = [await nodes(p), await session(p)];
  await p.reload({ waitUntil: "load" });
  await until(p, () => document.querySelectorAll(".react-flow__node").length === 4);
  eq(await nodes(p), before, "devices");
  eq(await session(p), id, "session");
  await select(p, "PC1");
  await until(p, () => !!document.querySelector('input[aria-label="Terminal of PC1"]'));
  ok((await text(p)).includes("$ ip neigh"), "terminal history must be back");
  await button(p, "My labs");
  await until(p, () => !!document.querySelector("[role=dialog]"));
  await button(p, "New lab");
  await until(p, () => document.querySelectorAll(".react-flow__node").length === 0);
  await p.evaluate((h) => void (location.hash = h), id); // a link pasted into the open tab
  await until(p, () => document.querySelectorAll(".react-flow__node").length === 4);
  eq(await session(p), id, "session of the pasted link");
});

await test("every panel and dialog opens; light theme is remembered", async (ctx) => {
  const p = await open(ctx);
  for (const l of ["Features", "Learning", "Settings", "Database"]) (await button(p, l), await wait(700));
  for (const t of ["Packet", "Traffic", "sFlow", "Device"]) (await button(p, t), await wait(300));
  await button(p, "My labs");
  await until(p, () => !!document.querySelector('[role=dialog][aria-label="My labs"]'));
  await p.keyboard.press("Escape");
  await button(p, "Find out why something fails, and get a report to share");
  await until(p, () => !!document.querySelector("[data-testid=diagnose-summary]"));
  await p.keyboard.press("Escape");
  await until(p, () => !document.querySelector("[role=dialog]"));
  await select(p, "SW1");
  await button(p, "Look at the hardware of SW1");
  await wait(2500);
  await shot(p, "hardware");
  await p.keyboard.press("Escape");
  await button(p, "Use the light theme");
  await p.reload({ waitUntil: "load" });
  await until(p, () => document.documentElement.dataset.theme === "light");
  await shot(p, "light");
});

await test("pasting several lines runs each of them", async (ctx) => {
  const p = await open(ctx);
  await p.evaluate(() => {
    const i = [...document.querySelectorAll("input")].find((x) => x.ariaLabel?.startsWith("Terminal of"));
    i.focus();
    const data = new DataTransfer();
    data.setData("text", "hostname\nip route\nping -c 1 192.168.100.101\n");
    i.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await until(p, () => /proto kernel/.test(document.body.innerText) && /1 received, 0% packet loss/.test(document.body.innerText));
});

await browser.close();
stop();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
