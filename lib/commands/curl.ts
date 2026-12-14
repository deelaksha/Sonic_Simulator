/**
 * `curl` — an HTTP/1.1 GET or HEAD over the simulated TCP stack: SYN, request,
 * answer, FIN are real segments on the cables, and the page is what the server's
 * nginx sent (lib/protocols/tcp-stack.ts). TLS is not simulated.
 */
import { CommandHandler, CommandResult, OutputLine, line, err, muted } from "./types";
import { isValidIpv4 } from "../models/ip";
import { SimEvent } from "../engine/events";
import { tcpClose, tcpConnect, tcpSend } from "../protocols/tcp-stack";

const WHY = { refused: "Connection refused", timeout: "Connection timed out", "arp-failed": "No route to host", "no-route": "Network is unreachable", "iface-down": "Network is unreachable", "no-src-ip": "Network is unreachable" };

export const curlCommand: CommandHandler = {
  name: "curl",
  summary: "Transfer data from a server (HTTP over the simulated TCP)",
  usage: "curl [-I|--head] [-v|--verbose] [-s|--silent] <url>",
  help: [
    "CURL",
    "",
    "Usage:",
    "  curl [-I] [-v] [-s] <url>",
    "",
    "Options:",
    "  -I, --head      Show response headers only",
    "  -v, --verbose   Make the operation talkative (show request and response headers)",
    "  -s, --silent    Silent mode (no error text)",
    "",
    "Servers run nginx on TCP/80. Only http:// works: TLS is not simulated.",
  ],
  run(args, ctx): CommandResult {
    const has = (...names: string[]) => args.some((a) => names.includes(a));
    const bad = args.find((a) => a.startsWith("-") && !["-I", "--head", "-v", "--verbose", "-s", "--silent"].includes(a));
    if (bad) return { output: [err(`curl: option ${bad}: is unknown`), err("curl: try 'curl --help' for more information")] };
    const url = args.find((a) => !a.startsWith("-"));
    if (!url) return { output: [err("curl: try 'curl --help' for more information")] };

    const fail = (code: number, text: string, events?: SimEvent[]): CommandResult => ({ output: has("-s", "--silent") ? [] : [err(`curl: (${code}) ${text}`)], events });
    const m = /^(?:(\w+):\/\/)?([^/:?#]+)(?::(\d+))?([^#]*)/.exec(url);
    if (!m) return fail(3, "URL rejected: Malformed input to a URL function");
    const [, scheme = "http", host, portText, rest] = m;
    if (scheme.toLowerCase() === "https") return fail(35, "(simulator) TLS is not simulated — use http://");
    if (scheme.toLowerCase() !== "http") return fail(1, `Protocol "${scheme}" not supported`);
    const port = Number(portText ?? 80);
    const path = rest.startsWith("/") ? rest : `/${rest}`;

    const events: SimEvent[] = [];
    let ip = host;
    if (!isValidIpv4(host)) {
      const dns = ctx.runSim((sim) => sim.runDnsResolve(ctx.device.id, host));
      events.push(...dns.events);
      if (!dns.value.ok || !dns.value.address) return fail(6, `Could not resolve host: ${host}`, events);
      ip = dns.value.address;
    }

    const head = has("-I", "--head");
    const request = [`${head ? "HEAD" : "GET"} ${path} HTTP/1.1`, `Host: ${host}${portText ? `:${port}` : ""}`, "User-Agent: curl/8.5.0", "Accept: */*"];
    const r = ctx.runSim((sim) => {
      const c = tcpConnect(sim, ctx.device, ip, port);
      if (!c.ok) return c;
      tcpSend(sim, ctx.device, c.conn, `${request.join("\r\n")}\r\n\r\n`);
      tcpClose(sim, ctx.device, c.conn);
      return { ok: true as const, rx: c.conn.rx, timedOut: c.conn.timedOut };
    });
    events.push(...r.events);
    if (!r.value.ok) return fail(r.value.reason === "timeout" ? 28 : 7, `Failed to connect to ${host} port ${port}: ${WHY[r.value.reason]}`, events);

    const { rx } = r.value;
    const out: OutputLine[] = [];
    const verbose = has("-v", "--verbose");
    if (verbose) out.push(muted(`* Connected to ${host} (${ip}) port ${port}`), ...request.map((t) => muted(`> ${t}`)), muted(">"));
    if (!rx && r.value.timedOut) return { output: [...out, ...fail(28, "Operation timed out with 0 bytes received").output], events };
    if (!rx) return { output: [...out, ...fail(52, "Empty reply from server").output], events };
    const end = rx.indexOf("\r\n\r\n");
    if (!rx.startsWith("HTTP/") || end < 0) return { output: [...out, ...fail(1, "Received HTTP/0.9 when not allowed").output], events };
    const headers = rx.slice(0, end).split("\r\n");
    if (verbose) out.push(...headers.map((t) => muted(`< ${t}`)), muted("<"));
    if (head) out.push(...headers.map((t) => line(t)));
    else out.push(...rx.slice(end + 4).replace(/\n$/, "").split("\n").map((t) => line(t)));
    return { output: out, events };
  },
};
