/**
 * Browser tests of /lab: npm run build, then node scripts/e2e-lab.mjs [--shots DIR] [--only TEXT]
 *
 * Every test runs twice: against the session server (server.ts) and against plain `next start`,
 * where the lab keeps its sessions in the browser as it does on Vercel. Any console error or
 * warning fails the test it happens in.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer from "puppeteer-core";

const arg = (n) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : "");
const [shots, only] = [arg("--shots"), arg("--only")];
if (shots) mkdirSync(shots, { recursive: true });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), "sonic-e2e-lab-"));
const env = { ...process.env, NODE_ENV: "production", NEXT_PUBLIC_CLOUD: "off", SESSION_DIR: dir };
const servers = [
  { mode: "server", port: 3197, cmd: ["tsx", "server.ts"] },
  { mode: "browser", port: 3198, cmd: ["next", "start", "-p", "3198"] },
].map((s) => ({ ...s, proc: spawn("npx", s.cmd, { env: { ...env, PORT: String(s.port) }, stdio: "ignore", detached: true }) }));
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", headless: "new", args: ["--no-sandbox"] });
let failed = 0;
let problems = [];

const text = (p) => p.evaluate(() => document.body.innerText);
const ok = (v, what) => {
  if (!v) throw new Error(what);
};
const until = (p, f, ...a) => p.waitForFunction(f, { timeout: 15_000 }, ...a);
const has = (p, s) => until(p, (s) => document.body.innerText.includes(s), s).catch(() => Promise.reject(new Error(`“${s}” does not appear`)));
const button = async (p, label) => {
  const h = await p.waitForFunction((l) => [...document.querySelectorAll("button")].reverse().find((b) => b.offsetParent && !b.disabled && (b.getAttribute("aria-label") === l || b.innerText.trim() === l)), { timeout: 8000 }, label).catch(() => Promise.reject(new Error(`no button “${label}”`)));
  await h.evaluate((b) => b.click());
  await wait(200);
};
const answer = async (p, label) => {
  const h = await p.waitForFunction((l) => [...document.querySelectorAll("[role=dialog] button")].find((b) => b.innerText.trim() === l), { timeout: 5000 }, label);
  await h.evaluate((b) => b.click());
};
const cli = async (p, ...lines) => {
  await until(p, () => !!document.querySelector('input[aria-label="Simulated SONiC CLI input"]'));
  await p.focus('input[aria-label="Simulated SONiC CLI input"]');
  for (const l of lines) (await p.keyboard.type(l), await p.keyboard.press("Enter"));
};

for (const { mode, port } of servers) {
  const base = `http://localhost:${port}`;
  for (let i = 0; !(await fetch(`${base}/lab`).then((r) => r.ok, () => false)); i++) (i > 60 && (console.error("the server did not start; run npm run build first"), process.exit(1)), await wait(1000));
  const open = async (ctx, path, size = { width: 1440, height: 900 }) => {
    const p = await ctx.newPage();
    await p.setViewport(size);
    p.on("console", (m) => ["error", "warning"].includes(m.type()) && !(mode === "browser" && m.location().url?.endsWith("/api/sessions")) && problems.push(`${m.text().slice(0, 300)} ${m.location().url ?? ""}`));
    p.on("pageerror", (e) => problems.push(`page error: ${e.message.slice(0, 300)}`));
    await p.goto(base + path, { waitUntil: "load", timeout: 60_000 });
    return p;
  };
  const create = async (ctx) => {
    const p = await open(ctx, "/lab");
    await has(p, "No sessions yet");
    await button(p, "Create session");
    await until(p, () => location.pathname.startsWith("/lab/session/") && document.body.innerText.includes("System ready"));
    return { p, id: new URL(p.url()).pathname.split("/")[3] };
  };
  const test = async (name, fn) => {
    const full = `[${mode}] ${name}`;
    if (!full.includes(only)) return;
    const ctx = await browser.createBrowserContext();
    problems = [];
    const t = Date.now();
    try {
      await fn(ctx);
      ok(!problems.length, `console problems:\n    ${[...new Set(problems)].join("\n    ")}`);
      console.log(`  ok    ${full} (${Date.now() - t} ms)`);
    } catch (e) {
      failed++;
      console.log(`  FAIL  ${full}\n    ${e.message}`);
      if (shots) for (const p of await ctx.pages()) await p.screenshot({ path: join(shots, `fail-${failed}.png`) }).catch(() => {});
    }
    await ctx.close();
  };
  const shot = (p, n) => shots && p.screenshot({ path: join(shots, `${mode}-${n}.png`) });

  await test("two tabs share one switch: CLI, tables, reload", async (ctx) => {
    const { p, id } = await create(ctx);
    const b = await open(ctx, `/lab/session/${id}/databases`);
    await p.bringToFront();
    await p.goto(`${base}/lab/session/${id}/terminal`);
    ok((await p.$$('input[aria-label="Simulated SONiC CLI input"]')).length <= 1, "one terminal on the terminal page");
    await cli(p, "configure terminal", "vlan 100", "exit", "interface Ethernet4", "switchport access Vlan 100", "end", "show vlan brief");
    await shot(p, "terminal");
    await b.bringToFront();
    await has(b, "VLAN|Vlan100");
    await b.reload();
    await has(b, "VLAN|Vlan100");
    await b.close();
    await p.bringToFront();
    await p.reload();
    await has(p, "switchport access Vlan 100");
  });

  await test("panels follow the work: no inspector, no player until there is something to show; pin", async (ctx) => {
    const { p } = await create(ctx);
    await shot(p, "overview");
    const insp = () => p.$("aside[aria-label=Inspector]");
    ok(!(await insp()), "no inspector without a selection");
    ok(!(await p.$("[aria-label='Seek step']")), "no step player without steps");
    await p.evaluate(() => document.querySelector("button[title^='Ethernet0:']").click());
    await until(p, () => !!document.querySelector("aside[aria-label=Inspector]"));
    await button(p, "Keep the inspector open");
    await p.reload();
    await until(p, () => !!document.querySelector("aside[aria-label=Inspector]"));
    await button(p, "Hide the inspector");
    ok(!(await insp()), "inspector hidden");
    await button(p, "Terminal");
    await cli(p, "configure terminal", "vlan 30", "end");
    await until(p, () => !!document.querySelector("[aria-label='Seek step']"));
    await shot(p, "player");
  });

  await test("keep, make temporary, rename, snapshot, duplicate, delete", async (ctx) => {
    const { p, id } = await create(ctx);
    await has(p, "Deleted in 2");
    await button(p, "Keep");
    await until(p, () => /Kept/.test(document.querySelector("[data-testid=lifetime]").innerText));
    await p.goto(`${base}/lab/session/${id}/sessions`);
    await has(p, "Kept until you delete it");
    await shot(p, "sessions");
    await p.focus("input[aria-label='Rename session']");
    await p.keyboard.down("Control");
    await p.keyboard.press("a");
    await p.keyboard.up("Control");
    await p.keyboard.type("my lab");
    await button(p, "Rename");
    await has(p, "Renamed.");
    await button(p, "Save snapshot");
    await has(p, "Snapshot 1");
    await button(p, "Duplicate");
    await until(p, (id) => !location.pathname.includes(id), id);
    await p.goto(`${base}/lab`);
    await has(p, "Copy of my lab");
    await has(p, "Never, kept"); // a list row, changed while its session is open nowhere
    await button(p, "Make temporary");
    await until(p, () => !document.body.innerText.includes("Never, kept"));
    await button(p, "Delete my lab");
    await answer(p, "Delete");
    await until(p, () => !document.querySelector("[aria-label='Delete my lab']"));
    await p.goto(`${base}/lab/session/${id}/overview`);
    await has(p, "Session not found");
  });

  await test("deleting a session tells its other tab", async (ctx) => {
    const { p, id } = await create(ctx);
    const b = await open(ctx, `/lab/session/${id}/sessions`);
    await has(b, "Lifetime");
    await button(b, "Delete");
    await answer(b, "Delete");
    await until(b, () => location.pathname === "/lab");
    await p.bringToFront();
    await has(p, "Session deleted");
  });

  await test("a failed list is not an empty list, and can be tried again", async (ctx) => {
    if (mode === "browser") return; // no request to fail
    const { p } = await create(ctx);
    await p.setRequestInterception(true);
    let down = true;
    p.on("request", (r) => (down && r.url().endsWith("/api/sessions") ? r.respond({ status: 503, contentType: "application/json", body: '{"error":"server busy"}' }) : r.continue()));
    await p.goto(`${base}/lab`);
    await has(p, "The sessions could not be loaded");
    const t = await text(p);
    ok(!t.includes("Loading…") && !t.includes("No sessions yet"), "neither loading nor empty");
    await shot(p, "list-failed");
    down = false;
    await button(p, "Try again");
    await has(p, "YOUR SESSIONS (1)");
    ok(!(await text(p)).includes("could not be loaded"), "the error goes away");
    problems = problems.filter((x) => !x.includes("503"));
  });

  await test("private until shared", async (ctx) => {
    if (mode === "browser") return; // another browser has its own storage
    const { p, id } = await create(ctx);
    const other = await browser.createBrowserContext();
    const v = await open(other, `/lab/session/${id}/terminal`);
    await has(v, "This session is private");
    await shot(v, "private");
    await p.goto(`${base}/lab/session/${id}/sessions`);
    await until(p, () => !!document.querySelector("#shared"));
    await p.select("#shared", "link");
    await has(p, "Anybody with the link can now use this switch");
    await v.reload();
    await cli(v, "show version");
    await v.goto(`${base}/lab/session/${id}/sessions`);
    await has(v, "Only its owner can rename");
    await p.select("#shared", "private");
    await has(v, "This session is private");
    await other.close();
    problems = problems.filter((x) => !x.includes("403")); // the refused request itself
  });

  await test("packet, stream, capture with Ctrl+C", async (ctx) => {
    const { p, id } = await create(ctx);
    await p.goto(`${base}/lab/session/${id}/terminal`);
    await cli(p, "tcpdump -i Ethernet0");
    await has(p, "Ctrl+C to stop");
    await p.keyboard.down("Control");
    await p.keyboard.press("c");
    await p.keyboard.up("Control");
    await until(p, () => !document.body.innerText.includes("Ctrl+C to stop"));
    await p.goto(`${base}/lab/session/${id}/traffic`);
    await wait(800);
    await shot(p, "traffic");
  });

  await test("phone and tablet: no view wider than the screen", async (ctx) => {
    const { p, id } = await create(ctx);
    for (const [width, height] of [[390, 844], [820, 1180], [1024, 768]])
      for (const page of ["overview", "sessions", "terminal", "motherboard", "traffic", "databases"]) {
        await p.setViewport({ width, height });
        await p.goto(`${base}/lab/session/${id}/${page}`);
        await wait(500);
        const over = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        ok(over <= 0, `${page} at ${width}: ${over}px too wide`);
        if (page === "overview") await shot(p, `overview-${width}`);
      }
  });
}

await browser.close();
for (const s of servers) process.kill(-s.proc.pid, "SIGTERM");
rmSync(dir, { recursive: true, force: true });
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
