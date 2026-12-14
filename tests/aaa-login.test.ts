/**
 * SSH logins on a switch through TACACS+ / RADIUS / local accounts, end to end on
 * the store. The packets on the wire are taken from the captures and decoded here
 * with node's crypto, straight from RFC 8907 §4.5 and RFC 2865 §3/§5.2, without
 * the simulator's own codecs.
 */
import "../lib/commands/sonic-cli/features";
import "../lib/labs";
import { createHash, createHmac } from "node:crypto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { resetAll } from "./helpers";
import { S, advance, byName, out } from "./control-helpers";
import { projectConfigDb as configDb } from "../lib/sonicdb/config-db";
import { projectCountersDb } from "../lib/sonicdb/asic-db";
import { describeControl } from "../lib/control/daemon";
import { redactText } from "../lib/diagnose/redact";

const run = (dev: string, cmd: string) => out(S().execCommand(byName(dev).id, cmd));
const klish = (...lines: string[]) => S().runCliScript(byName("S1").id, ["configure terminal", ...lines, "end"]);
const PW: Record<string, string> = { alice: "Alice-lab-15", bob: "Bob-lab-1", admin: "YourPaSsWoRd" };
const ssh = (user: string, cmd = "show version", pw = PW[user]) => run("ADMIN", `sshpass -p ${pw} ssh ${user}@192.168.1.1 ${cmd}`);
const OK = /SONiC Software Version/;
const DENIED = /^Permission denied, please try again\.$/m;
const log = (dev: string) => run(dev, "show logging");

const md5 = (...parts: (Buffer | string)[]) => createHash("md5").update(Buffer.concat(parts.map((p) => Buffer.from(p as string)))).digest();

/** L4 payloads a device sent to / from a port, in order, from the raw captured bytes. */
function wire(dev: string, proto: 6 | 17, port: number): { out: boolean; data: Buffer }[] {
  const id = byName(dev).id;
  return S().captures.flatMap((c) => {
    const b = c.frame.rawL3 && Buffer.from(c.frame.rawL3);
    if (c.deviceId !== id || !b || c.frame.ethernet.etherType !== "IPv4" || b[9] !== proto) return [];
    const l4 = b.subarray(20);
    if (l4.readUInt16BE(0) !== port && l4.readUInt16BE(2) !== port) return [];
    const data = Buffer.from(l4.subarray(proto === 6 ? (l4[12] >> 4) * 4 : 8));
    return data.length ? [{ out: c.dir === "tx", data }] : [];
  });
}

/** RFC 8907 §4.5: body XOR MD5(session, key, version, seq) | MD5(…, previous) | … */
function tacacs(data: Buffer, key: string) {
  const [version, type, seq, flags] = data;
  const session = data.subarray(4, 8);
  const body = Buffer.from(data.subarray(12));
  expect(data.readUInt32BE(8)).toBe(body.length);
  let pad = Buffer.alloc(0);
  for (let last = Buffer.alloc(0); pad.length < body.length; pad = Buffer.concat([pad, last])) last = md5(session, key, Buffer.from([version, seq]), last);
  return { version, type, seq, flags, session: session.toString("hex"), body: Buffer.from(body.map((x, i) => x ^ pad[i])) };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 17, 10, 0, 0));
  resetAll();
});
afterEach(() => vi.useRealTimers());

function lab(id: string, ...s1: string[]): void {
  S().loadFeatureLab(id);
  advance(3000);
  if (s1.length) klish(...s1);
  run("S1", "exit"); // KLISH → Linux shell
}
const TAC = ["tacacs-server key Lab-key-1", "tacacs-server host 192.168.100.250", "aaa authentication login default group tacacs+ local"];
const RAD = ["radius-server host 192.168.100.250 key Lab-key-1", "radius-server statistics enable", "aaa authentication login default group radius local"];

describe("ssh without AAA servers", () => {
  it("local account: right password, wrong password, unknown user", () => {
    lab("tacacs");
    expect(ssh("admin")).toMatch(OK);
    expect(ssh("admin", "show version", "wrong")).toMatch(DENIED);
    expect(ssh("alice")).toMatch(DENIED);
    const l = log("S1");
    expect(l).toMatch(/sshd\[\d+\]: Accepted password for admin from 192\.168\.1\.10 port \d+ ssh2/);
    expect(l).toMatch(/Failed password for admin from 192\.168\.1\.10/);
    expect(l).toMatch(/Invalid user alice from 192\.168\.1\.10[\s\S]*Failed password for invalid user alice/);
    expect(wire("S1", 6, 49)).toEqual([]); // no server is asked
  });

  it("is a real TCP/22 connection: closed port, ACL, shut port and missing route fail as ssh does", () => {
    lab("tacacs");
    expect(run("S1", "ssh admin@192.168.1.10")).toBe("ssh: connect to host 192.168.1.10 port 22: Connection refused");
    expect(run("AUTH1", "ssh admin@10.1.1.1")).toBe("ssh: connect to host 10.1.1.1 port 22: Network is unreachable");
    klish("ip access-list NO-SSH", "seq 10 deny tcp any any eq 22", "seq 20 permit ip any any", "exit", "interface Ethernet 0", "ip access-group NO-SSH in");
    expect(ssh("admin")).toBe("ssh: connect to host 192.168.1.1 port 22: Connection timed out");
    klish("interface Ethernet 0", "no ip access-group NO-SSH in");
    expect(ssh("admin")).toMatch(OK);
    run("S1", "sudo config interface shutdown Ethernet0");
    expect(ssh("admin")).toMatch(/^ssh: connect to host 192\.168\.1\.1 port 22: (No route to host|Connection timed out|Network is unreachable)$/);
  });

  it("never puts the password or the command on the wire in clear: the payload says that encryption is not simulated", () => {
    lab("tacacs");
    ssh("admin", "show clock");
    const all = wire("ADMIN", 6, 22).map((p) => p.data.toString());
    expect(all[0]).toMatch(/^SSH-2\.0-OpenSSH/);
    expect(new Set(all.slice(2))).toEqual(new Set(["SSH (encryption not simulated)"]));
  });

  it("ssh without a password asks for it; the report hides the password", () => {
    lab("tacacs");
    const asked = S().execCommand(byName("ADMIN").id, "ssh admin@192.168.1.1 show version").passwordPrompt!;
    expect(asked).toEqual({ text: "admin@192.168.1.1's password: ", command: "ssh admin@192.168.1.1 show version" });
    expect(run("ADMIN", `sshpass -p "it's wrong" ${asked.command}`)).toMatch(/Permission denied/); // as the terminal runs it
    expect(redactText("$ sshpass -p Secret-1 ssh admin@192.168.1.1")).not.toContain("Secret-1");
    expect(redactText("$ tac_plus key Secret-1")).not.toContain("Secret-1");
  });

  it("a command that cuts the connection loses its answer", () => {
    lab("tacacs");
    expect(ssh("admin", "sudo config interface shutdown Ethernet0")).toMatch(/Broken pipe/);
    expect(byName("S1").interfaces.find((i) => i.name === "Ethernet0")?.adminState).toBe("down");
  });
});

describe("TACACS+", () => {
  it("login over TCP/49: AUTHOR for the account, then AUTHEN PAP with bytes as in RFC 8907", () => {
    lab("tacacs", ...TAC);
    expect(ssh("alice")).toMatch(OK);
    const p = wire("S1", 6, 49).map((x) => ({ out: x.out, ...tacacs(x.data, "Lab-key-1") }));
    expect(p.map((x) => [x.out, x.type, x.seq])).toEqual([[true, 2, 1], [false, 2, 2], [true, 1, 1], [false, 1, 2]]);
    expect(p[0].session).toBe(p[1].session);
    expect(p[0].session).not.toBe(p[2].session);
    // AUTHOR REQUEST: method TACACSPLUS; user, port, address, args
    expect(p[0].body[0]).toBe(6);
    expect(p[0].body.toString("latin1")).toContain("alicessh192.168.1.10service=shellprotocol=sshcmd=");
    // AUTHOR RESPONSE: PASS_ADD, one argument
    expect([...p[1].body]).toEqual([1, 1, 0, 0, 0, 0, 11, ...Buffer.from("priv-lvl=15")]);
    // AUTHEN START: LOGIN, priv 0, PAP, PPP; version 12.1
    expect(p[2].version).toBe(0xc1);
    expect([...p[2].body.subarray(0, 8)]).toEqual([1, 0, 2, 3, 5, 3, 12, 12]);
    expect(p[2].body.subarray(8).toString()).toBe("alicessh192.168.1.10Alice-lab-15");
    expect([...p[3].body]).toEqual([1, 0, 0, 0, 0, 0]); // PASS
    // the password is not readable in the packet
    expect(wire("S1", 6, 49).some((x) => x.data.includes("Alice-lab-15"))).toBe(false);
    expect(log("AUTH1")).toMatch(/login query for 'alice' port ssh from 192\.168\.100\.1 accepted/);
  });

  it("auth-type login (ASCII) asks for the password, chap sends a digest", () => {
    lab("tacacs", ...TAC, "tacacs-server auth-type login");
    expect(ssh("alice")).toMatch(OK);
    const ascii = wire("S1", 6, 49).map((x) => tacacs(x.data, "Lab-key-1")).filter((x) => x.type === 1);
    expect(ascii.map((x) => x.seq)).toEqual([1, 2, 3, 4]);
    expect(ascii[1].body[0]).toBe(5); // GETPASS
    expect(ascii[2].body.subarray(5).toString()).toBe("Alice-lab-15");
    expect(ssh("alice", "show version", "wrong")).toMatch(DENIED);

    klish("tacacs-server auth-type chap");
    const before = wire("S1", 6, 49).length;
    expect(ssh("alice")).toMatch(OK);
    const start = wire("S1", 6, 49).slice(before).map((x) => tacacs(x.data, "Lab-key-1")).find((x) => x.type === 1)!;
    const data = start.body.subarray(-start.body[7]);
    expect(start.body[2]).toBe(3);
    expect(data.subarray(-16)).toEqual(md5(data.subarray(0, 1), "Alice-lab-15", data.subarray(1, -16)));
  });

  it("priv-lvl decides the rights: 15 may sudo, 1 may only read", () => {
    lab("tacacs", ...TAC);
    ssh("alice", "sudo config vlan add 10");
    expect(byName("S1").config.vlans?.some((v) => v.id === 10)).toBe(true);
    expect(ssh("bob", "sudo config vlan add 20")).toMatch(/sudo: a password is required/);
    expect(ssh("bob", "config vlan add 20")).toMatch(/Root privileges are required/);
    expect(ssh("bob", "ip link set Ethernet0 down")).toMatch(/Operation not permitted/);
    expect(byName("S1").config.vlans?.some((v) => v.id === 20)).toBeFalsy();
    expect(ssh("bob", "show vlan brief | grep 10")).toMatch(/\b10\b/);
  });

  it("a reject ends the login, also for a local account, unless failthrough is on", () => {
    lab("tacacs", ...TAC);
    expect(ssh("alice", "show version", "wrong")).toMatch(DENIED);
    expect(ssh("admin")).toMatch(DENIED); // the server does not know admin
    expect(log("AUTH1")).toMatch(/login query for 'admin' port ssh from 192\.168\.100\.1 rejected/);
    klish("aaa authentication failthrough enable");
    expect(ssh("admin")).toMatch(OK);
  });

  it("no answer: the configured timeout passes, then the next server, then the local account", () => {
    lab("tacacs", ...TAC, "tacacs-server timeout 3");
    run("S1", "sudo config interface shutdown eth0");
    expect(ssh("alice")).toMatch(DENIED); // known only on the server
    const r = ssh("admin");
    expect(r).toMatch(OK);
    expect(log("S1")).toMatch(/pam_sm_authenticate: connection to srv 0 failed/);
    run("S1", "sudo config interface startup eth0");

    run("AUTH1", "tac_plus stop");
    expect(ssh("admin")).toMatch(OK); // connection refused → local
    klish("tacacs-server host 192.168.100.251 priority 1");
    expect(ssh("alice")).toMatch(OK); // second server
    expect(log("AUTH2")).toMatch(/'alice' port ssh .* accepted/);
    expect(ssh("admin")).toMatch(DENIED); // and that one rejects admin
  });

  it("a server that does not answer costs its timeout; the higher priority number is asked first", () => {
    lab("tacacs", ...TAC, "tacacs-server host 192.168.100.77 priority 9 timeout 3");
    run("S1", "sudo ip neigh add 192.168.100.77 lladdr 02:00:00:00:00:77 dev eth0"); // SYNs leave, nobody answers
    const r = ssh("admin", "show version", "wrong");
    expect(r).toMatch(/took 3 s/);
    expect(r).toMatch(DENIED);
    expect(log("S1")).toMatch(/connection to srv 0 failed/);
    klish("no tacacs-server host 192.168.100.77", "tacacs-server host 192.168.100.251 priority 9");
    expect(ssh("alice")).toMatch(OK);
    expect(log("AUTH2")).toMatch(/'alice' port ssh .* accepted/);
    expect(log("AUTH1")).not.toMatch(/'alice'/);
  });

  it("vrf mgmt: the request uses the routes of that VRF only", () => {
    lab("tacacs", ...TAC, "no tacacs-server host 192.168.100.250", "tacacs-server host 192.168.100.250 vrf mgmt");
    expect(ssh("alice")).toMatch(DENIED); // eth0 is not in VRF mgmt
    run("S1", "sudo config vrf add mgmt");
    run("S1", "sudo config vrf member add mgmt eth0");
    expect(ssh("alice")).toMatch(OK);
  });

  it("wrong key: the server logs 'check keys', the switch cannot read the answer and goes on to local", () => {
    lab("tacacs", ...TAC, "tacacs-server key Wrong-key");
    expect(ssh("alice")).toMatch(DENIED);
    expect(ssh("admin")).toMatch(OK);
    expect(log("AUTH1")).toMatch(/Invalid AUTHEN\/START packet \(check keys\)/);
    expect(log("S1")).toMatch(/tac_authen_read: inconsistent reply body, incorrect key\?/);
    const replies = wire("S1", 6, 49).filter((x) => !x.out).map((x) => tacacs(x.data, "Lab-key-1")).filter((x) => x.type === 1);
    expect(replies[0].body[0]).toBe(7); // ERROR, readable only with the server's key
  });

  it("deleting the server or the login method stops the requests", () => {
    lab("tacacs", ...TAC);
    ssh("alice");
    klish("no tacacs-server host 192.168.100.250");
    const n = wire("S1", 6, 49).length;
    expect(ssh("alice")).toMatch(DENIED);
    expect(ssh("admin")).toMatch(OK);
    expect(wire("S1", 6, 49).length).toBe(n);
    expect(configDb(byName("S1")).TACPLUS_SERVER).toBeUndefined();
    klish("no tacacs-server key");
    expect(configDb(byName("S1")).TACPLUS?.global?.passkey).toBeUndefined();
  });

  it("show running-configuration prints what configures it again", () => {
    lab("aaa", "tacacs-server host 192.168.100.251 priority 2 timeout 9", "tacacs-server source-interface Management 0", ...RAD.slice(0, 2), "aaa authentication failthrough enable");
    const show = () => {
      run("S1", "sonic-cli");
      const text = ["tacacs-server", "radius-server", "aaa"].map((k) => run("S1", `show running-configuration ${k}`));
      run("S1", "exit");
      return text;
    };
    const before = show();
    expect(before.join("\n")).toMatch(/tacacs-server source-interface Management 0\n/);
    expect(before.join("\n")).toMatch(/aaa authentication login default group tacacs\+ local/);
    for (const k of ["tacacs", "radius", "aaa"]) delete byName("S1").config.features![k];
    expect(show().join("")).not.toMatch(/server host/);
    klish(...before.flatMap((t) => t.split("\n")).filter((l) => /^(tacacs|radius|aaa)/.test(l)));
    expect(show()).toEqual(before);
  });

  it("source-interface sets the source address of the packets", () => {
    lab("tacacs", ...TAC, "interface Loopback 1", "ip address 10.255.0.1/32", "exit", "tacacs-server source-interface Loopback 1");
    expect(configDb(byName("S1")).TACPLUS.global.src_intf).toBe("Loopback1");
    const src = () => S().captures.filter((c) => c.deviceId === byName("S1").id && c.dir === "tx" && c.frame.tcp?.dstPort === 49).map((c) => c.frame.ipv4!.srcIp);
    ssh("admin"); // AUTH1 has no route back to the loopback
    expect(new Set(src())).toEqual(new Set(["10.255.0.1"]));
    klish("no tacacs-server source-interface");
    ssh("alice");
    expect(src().pop()).toBe("192.168.100.1");
  });

  it("command authorization asks for every command of a remote user; accounting records start and stop", () => {
    lab("tacacs", ...TAC);
    run("S1", "sudo config aaa authorization tacacs+");
    run("S1", "sudo config aaa accounting 'tacacs+ local'");
    expect(configDb(byName("S1")).AAA).toMatchObject({ authorization: { login: "tacacs+" }, accounting: { login: "tacacs+,local" } });
    run("AUTH1", 'tac_plus user bob password Bob-lab-1 priv-lvl 1 cmd "show version"');
    expect(ssh("bob")).toMatch(OK);
    expect(ssh("bob", "show clock")).toBe("/usr/local/bin/show authorize failed by TACACS+ with given arguments, not executing");
    const file = run("AUTH1", "tac_plus accounting").split("\n");
    expect(file[0]).toMatch(/192\.168\.100\.1\tbob\tssh\t192\.168\.1\.10\tstart\tstart_time=\d+\ttask_id=\d+\tservice=shell\tprotocol=ssh\tcmd=show version/);
    expect(file[1]).toMatch(/\tstop\tstop_time=/);
    const acct = wire("S1", 6, 49).map((x) => tacacs(x.data, "Lab-key-1")).filter((x) => x.type === 3 && x.seq === 1);
    expect(acct.map((x) => x.body[0])).toEqual([2, 4, 2, 4]);
    expect(log("S1")).toMatch(/Audisp-tacplus: Accounting: user: bob, tty: ssh, host: 192\.168\.1\.10, command: show version, type: 2/);
    run("S1", "sudo config aaa accounting disable");
    ssh("bob");
    expect(run("AUTH1", "tac_plus accounting").split("\n").length).toBe(file.length);
  });
});

describe("RADIUS", () => {
  const attrs = (p: Buffer) => {
    const r: Record<number, Buffer> = {};
    for (let i = 20; i < p.length; i += p[i + 1]) r[p[i]] = p.subarray(i + 2, i + p[i + 1]);
    return r;
  };
  /** RFC 3579 §3.2 over the packet with the Request Authenticator and a zero attribute value. */
  const mac = (p: Buffer, requestAuth: Buffer, secret: string) => {
    const q = Buffer.from(p);
    requestAuth.copy(q, 4);
    q.fill(0, q.indexOf(attrs(p)[80]), q.indexOf(attrs(p)[80]) + 16);
    return createHmac("md5", secret).update(q).digest();
  };

  it("login over UDP/1812 with bytes as in RFC 2865, privilege level from the Accept, statistics", () => {
    lab("radius", ...RAD);
    expect(ssh("alice", "sudo config vlan add 10")).not.toMatch(/denied|password/);
    expect(byName("S1").config.vlans?.some((v) => v.id === 10)).toBe(true);
    const [req, ans] = wire("S1", 17, 1812).map((x) => x.data);
    const auth = req.subarray(4, 20);
    expect([req[0], ans[0], ans[1]]).toEqual([1, 2, req[1]]);
    expect(req.readUInt16BE(2)).toBe(req.length);
    const a = attrs(req);
    expect(a[1].toString()).toBe("alice");
    const pad = md5("Lab-key-1", auth);
    expect(Buffer.from(a[2].map((x, i) => x ^ pad[i])).toString().replace(/\0+$/, "")).toBe("Alice-lab-15");
    expect([...a[4]]).toEqual([192, 168, 100, 1]); // NAS-IP-Address = eth0
    expect(a[80]).toEqual(mac(req, auth, "Lab-key-1"));
    expect(ans.subarray(4, 20)).toEqual(md5(ans.subarray(0, 4), auth, ans.subarray(20), "Lab-key-1"));
    expect(attrs(ans)[80]).toEqual(mac(ans, auth, "Lab-key-1"));
    expect(attrs(ans)[136].readUInt32BE(0)).toBe(15);

    expect(ssh("bob", "sudo config vlan add 20")).toMatch(/a password is required/);
    expect(ssh("bob", "show version", "wrong")).toMatch(DENIED);
    expect(projectCountersDb(byName("S1")).RADIUS_SERVER_STATS["192.168.100.250"]).toEqual({ access_requests: "3", access_accepts: "2", access_rejects: "1" });
    expect(run("S1", "show radius")).toMatch(/Statistics for RADIUS_SERVER address 192\.168\.100\.250\n +access_requests 3/);
    const frame = S().captures.find((c) => c.frame.udp?.dstPort === 1812)!.frame;
    expect(describeControl(frame, false)).toMatch(/^RADIUS, Access-Request \(1\), id: 0x[0-9a-f]{2} length: \d+$/);
    expect(describeControl(frame, true)).toMatch(/User-Name Attribute \(1\), length: 7, Value: alice/);
  });

  it("a longer password is hidden in chained blocks, and chap sends a digest", () => {
    lab("radius", ...RAD);
    const long = "A-password-of-more-than-16-bytes";
    run("AUTH1", `freeradius user carl password ${long} priv-lvl 1`);
    expect(ssh("carl", "show version", long)).toMatch(OK);
    const req = wire("S1", 17, 1812)[0].data;
    const h = attrs(req)[2];
    const p1 = md5("Lab-key-1", req.subarray(4, 20));
    const p2 = md5("Lab-key-1", h.subarray(0, 16));
    expect(Buffer.from(h.map((x, i) => x ^ (i < 16 ? p1[i] : p2[i - 16]))).toString()).toBe(long);

    klish("radius-server auth-type chap");
    const n = wire("S1", 17, 1812).length;
    expect(ssh("alice")).toMatch(OK);
    const chap = wire("S1", 17, 1812)[n].data;
    const a = attrs(chap);
    expect(a[2]).toBeUndefined();
    expect(a[3].subarray(1)).toEqual(md5(a[3].subarray(0, 1), "Alice-lab-15", chap.subarray(4, 20)));
  });

  it("server stopped: 1 + retransmit requests, timeout each, then the local account", () => {
    lab("radius", ...RAD, "radius-server retransmit 2", "radius-server timeout 4");
    run("AUTH1", "freeradius stop");
    const r = ssh("admin");
    expect(r).toMatch(OK);
    expect(r).toMatch(/took 12 s/);
    expect(wire("S1", 17, 1812).length).toBe(3);
    expect(log("S1")).toMatch(/RADIUS server 192\.168\.100\.250 failed to respond/);
    expect(projectCountersDb(byName("S1")).RADIUS_SERVER_STATS["192.168.100.250"]).toEqual({ access_requests: "3", retried_access_requests: "2", timeouts: "1" });
    klish("no radius-server retransmit", "no radius-server host 192.168.100.250");
    const n = wire("S1", 17, 1812).length;
    expect(ssh("admin")).toMatch(OK);
    expect(wire("S1", 17, 1812).length).toBe(n);
  });

  it("wrong key: FreeRADIUS drops the request, so the switch times out", () => {
    lab("radius", ...RAD, "radius-server host 192.168.100.250 key Wrong-key");
    expect(ssh("alice")).toMatch(DENIED);
    expect(log("AUTH1")).toMatch(/invalid Message-Authenticator! +\(Shared secret is incorrect\.\)/);
    expect(wire("S1", 17, 1812).every((x) => x.out)).toBe(true);
    expect(ssh("admin")).toMatch(OK);
  });

  it("mschapv2 is named as not simulated and does not let anybody in", () => {
    lab("radius", ...RAD, "radius-server auth-type mschapv2");
    expect(ssh("alice")).toMatch(/mschapv2 is not simulated[\s\S]*Permission denied/);
  });
});

describe("the servers on a host", () => {
  it("ss shows the port; a switch has no such command; start needs a key", () => {
    lab("aaa");
    expect(run("AUTH1", "ss -lntu")).toMatch(/tcp +LISTEN .*0\.0\.0\.0:49 .*tac_plus/);
    expect(run("AUTH2", "ss -lntu")).toMatch(/udp +UNCONN .*0\.0\.0\.0:1812 .*freeradius/);
    run("AUTH1", "tac_plus stop");
    expect(run("AUTH1", "ss -lntu")).not.toMatch(/:49 /);
    expect(run("S1", "tac_plus start")).toMatch(/command not found/);
    expect(run("ADMIN", "freeradius start")).toMatch(/set the shared secret first/);
  });
});
