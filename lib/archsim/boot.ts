/**
 * Power-on → SONiC ready, and the ONIE install / recovery flow. Boot writes the
 * initial DBs and hardware tables through the same pipeline as everything else,
 * so the simulator's "powered on" state is simply the result of running it.
 */
import { CABLED, PORT_NAMES } from "./catalog";
import { DEFAULT_TRAPS } from "./packet";
import { AsicWrite, Ctx, asicProgram } from "./pipeline";
import { CPU_PORT_OID, OT, SWITCH_OID, oid, portOid, setRow } from "./state";

const saiTrap = (t: string) => `SAI_HOSTIF_TRAP_TYPE_${t.toUpperCase()}`;

export function runBoot(ctx: Ctx): void {
  const { st, rec, v } = ctx;
  const s = rec.step.bind(rec);

  s({ kind: "control", title: "AC power applied: PSUs report power-good", detail: "Both PSUs come up on standby, then the main 12 V rail. PMBus telemetry becomes available.", nodes: ["psu1", "psu2"] });
  s({ kind: "control", title: "CPLD sequences the power rails", detail: "The CPLD enables the VRMs in order (ASIC core, SerDes, DDR, CPU) and holds the CPU and ASIC in reset until every rail is stable.", nodes: ["psu1", "vrm", "cpld"] });
  s({ kind: "control", title: "BMC boots (independent of the host CPU)", detail: "OpenBMC starts from its own flash and immediately monitors temperatures and fans — it keeps working even if the host CPU hangs.", nodes: ["bmc", "sensors", "fans"] });
  s({ kind: "control", title: "CPU leaves reset → BIOS/UEFI POST", detail: `${v.arch === "arm64" ? "U-Boot" : "BIOS/UEFI"} runs from SPI flash: CPU init, DDR4 memory training, chipset setup.`, nodes: ["cpld", "cpu", "bios", "ram"] });
  s({ kind: "control", title: "PCIe enumeration finds the switching ASIC", detail: `The ASIC appears as a PCIe endpoint (vendor ${v.pciVendorId}). This link is the only path between software and the forwarding plane.`, nodes: ["cpu", "pcie", "asic"], code: `lspci -nn | grep ${v.pciVendorId}\n01:00.0 Ethernet controller [0200]: ${v.asicShort} [${v.pciVendorId}:xxxx]` });
  s({ kind: "control", title: "BIOS hands off to GRUB on the SSD", detail: "GRUB menu: SONiC-OS (default), ONIE (install / rescue / uninstall).", nodes: ["bios", "ssd", "grub"], code: "  SONiC-OS-202405.0-broadcom   <default>\n  ONIE" });
  s({ kind: "control", title: "GRUB loads the SONiC kernel + initramfs", detail: "The root filesystem is a read-only squashfs with an overlay for changes.", nodes: ["grub", "sonic_os", "cpu"] }, () => setRow(st, "KERNEL", "boot|current", { os: "SONiC", image: `SONiC-OS (${v.installer})` }));
  s({ kind: "control", title: "Linux kernel loads platform + ASIC drivers", detail: `${v.kernelDriver} binds the PCIe device; platform drivers expose CPLD, I2C muxes, sensors and fans through sysfs.`, nodes: ["sonic_os", "netdev", "drivers", "pcie", "asic"] }, () =>
    setRow(st, "KERNEL", "module|asic", { driver: v.kernelDriver, pci: `01:00.0 [${v.pciVendorId}]` }),
  );
  s({ kind: "control", title: "systemd starts Docker and the database container", detail: "redis comes up with all SONiC DBs (they live in RAM).", nodes: ["netdev", "docker", "config_db", "appl_db", "state_db", "asic_db", "counters_db"] });
  s(
    {
      kind: "db",
      title: "config_db.json loaded into CONFIG_DB",
      detail: "`config load` / config-setup reads /etc/sonic/config_db.json from the SSD: device metadata, the PORT table (lanes, speed), CoPP groups.",
      nodes: ["ssd", "docker", "config_db"],
      code: "sonic-cfggen -j /etc/sonic/config_db.json --write-to-db",
    },
    () => {
      setRow(st, "CONFIG_DB", "DEVICE_METADATA|localhost", { hostname: "sonic", mac: st.routerMac, platform: `${v.arch}-${v.id}-sim-r0`, hwsku: `${v.id === "broadcom" ? "TH3" : "Falcon"}-32x100G`, type: "LeafRouter" });
      PORT_NAMES.forEach((p, i) => setRow(st, "CONFIG_DB", `PORT|${p}`, { alias: `Eth${i + 1}`, lanes: `${i * 4},${i * 4 + 1},${i * 4 + 2},${i * 4 + 3}`, speed: "100000", mtu: "9100", admin_status: "up", index: String(i + 1) }));
      for (const [t, d] of Object.entries(DEFAULT_TRAPS)) setRow(st, "CONFIG_DB", `COPP_TRAP|${t}`, { trap_ids: t, trap_group: `queue${d.queue}_${d.action}` });
    },
  );
  s(
    { kind: "control", title: `syncd: SAI create_switch → ${v.sdk.split(" (")[0]} init`, detail: `The SDK resets the ASIC over PCIe, loads ${v.asicConfig}, downloads SerDes firmware and initialises the MMU.`, nodes: ["docker", "syncd", "sai", "sdk", "drivers", "pcie", "asic"], code: `sai_switch_api->create_switch(INIT_SWITCH=true, SRC_MAC=${st.routerMac})\n${v.sdkCalls.init}` },
    () => {
      setRow(st, "ASIC_DB", `ASIC_STATE:SAI_OBJECT_TYPE_SWITCH:${SWITCH_OID}`, { SAI_SWITCH_ATTR_INIT_SWITCH: "true", SAI_SWITCH_ATTR_SRC_MAC_ADDRESS: st.routerMac.toUpperCase(), SAI_SWITCH_ATTR_CPU_PORT: CPU_PORT_OID });
      setRow(st, "KERNEL", "module|sdk", { status: "ASIC initialised" });
    },
  );
  s({ kind: "db", title: "portmgrd / portsyncd publish ports to APPL_DB", detail: "PortConfigDone tells orchagent all ports are known.", nodes: ["config_db", "portmgrd", "appl_db"] }, () => {
    PORT_NAMES.forEach((p, i) => setRow(st, "APPL_DB", `PORT_TABLE:${p}`, { lanes: `${i * 4},${i * 4 + 1},${i * 4 + 2},${i * 4 + 3}`, speed: "100000", mtu: "9100", admin_status: "up", oper_status: "down", alias: `Eth${i + 1}` }));
    setRow(st, "APPL_DB", "PORT_TABLE:PortConfigDone", { count: String(PORT_NAMES.length) });
  });
  const portWrites: AsicWrite[] = PORT_NAMES.flatMap((p, i): AsicWrite[] => [
    { op: "create", type: "PORT", id: portOid(p), attrs: { SAI_PORT_ATTR_HW_LANE_LIST: `4:${i * 4},${i * 4 + 1},${i * 4 + 2},${i * 4 + 3}`, SAI_PORT_ATTR_SPEED: "100000", SAI_PORT_ATTR_MTU: "9122" }, sdk: "port" },
    { op: "set", type: "PORT", id: portOid(p), attrs: { SAI_PORT_ATTR_ADMIN_STATE: "true" }, sdk: "port" },
  ]);
  asicProgram(ctx, "appl_db", "PortsOrch (create ports)", portWrites, "PORT_TABLE (32 ports)");
  s({ kind: "control", title: "Host interfaces: one Linux netdev per front-panel port", detail: `orchagent creates SAI HOSTIFs; the driver exposes them as Ethernet0 … Ethernet124 (${v.cpuPath}).`, nodes: ["orchagent", "asic_db", "syncd", "drivers", "netdev"] }, () => {
    PORT_NAMES.forEach((p, i) => {
      setRow(st, "ASIC_DB", `ASIC_STATE:SAI_OBJECT_TYPE_HOSTIF:${oid(OT.HOSTIF, i + 1)}`, { SAI_HOSTIF_ATTR_TYPE: "SAI_HOSTIF_TYPE_NETDEV", SAI_HOSTIF_ATTR_OBJ_ID: portOid(p), SAI_HOSTIF_ATTR_NAME: p });
      setRow(st, "KERNEL", `link|${p}`, { type: "netdev (hostif)", admin: "up", carrier: "down", mtu: "9100" });
    });
  });
  s({ kind: "db", title: "coppmgrd → APPL_DB COPP_TABLE", detail: "Control-plane policing groups: which packets are trapped/copied to which CPU queue at what rate.", nodes: ["config_db", "orchagent", "appl_db"] }, () => {
    for (const [t, d] of Object.entries(DEFAULT_TRAPS)) setRow(st, "APPL_DB", `COPP_TABLE:queue${d.queue}_${d.action}`, { queue: String(d.queue), trap_action: d.action, trap_ids: Object.keys(DEFAULT_TRAPS).filter((x) => DEFAULT_TRAPS[x].queue === d.queue && DEFAULT_TRAPS[x].action === d.action).join(","), cir: d.queue === 4 ? "600" : "6000" });
  });
  const trapWrites: AsicWrite[] = [...new Set(Object.values(DEFAULT_TRAPS).map((d) => d.queue))].map((q) => ({ op: "create", type: "HOSTIF_TRAP_GROUP", id: oid(OT.HOSTIF_TRAP_GROUP, q), attrs: { SAI_HOSTIF_TRAP_GROUP_ATTR_QUEUE: String(q) }, sdk: "trap" }) as AsicWrite);
  Object.entries(DEFAULT_TRAPS).forEach(([t, d], i) =>
    trapWrites.push({ op: "create", type: "HOSTIF_TRAP", id: oid(OT.HOSTIF_TRAP, i + 1), attrs: { SAI_HOSTIF_TRAP_ATTR_TRAP_TYPE: saiTrap(t), SAI_HOSTIF_TRAP_ATTR_PACKET_ACTION: `SAI_PACKET_ACTION_${d.action.toUpperCase()}`, SAI_HOSTIF_TRAP_ATTR_TRAP_GROUP: oid(OT.HOSTIF_TRAP_GROUP, d.queue) }, sdk: "trap" }),
  );
  asicProgram(ctx, "appl_db", "CoppOrch (install CPU traps)", trapWrites, "COPP_TABLE");
  const up = PORT_NAMES.filter((p) => CABLED.has(p));
  s(
    { kind: "control", title: `Link training: ${up.length} ports UP`, detail: "SerDes adapt equalisation with the transceivers / DACs, PCS locks and aligns lanes, RS-FEC engages. Cages without a module stay down.", nodes: ["asic", "macpcs", "serdes", "phy", "port:Ethernet0"], extra: up.map((p) => `port:${p}`), asic: ["a_in_serdes", "a_in_mac"] },
    () => {
      for (const p of PORT_NAMES) {
        const o = CABLED.has(p) ? "up" : "down";
        setRow(st, "APPL_DB", `PORT_TABLE:${p}`, { oper_status: o });
        setRow(st, "STATE_DB", `PORT_TABLE|${p}`, { state: "ok", netdev_oper_status: o, speed: "100000" });
        setRow(st, "KERNEL", `link|${p}`, { carrier: o });
      }
    },
  );
  s({ kind: "db", title: "xcvrd reads transceiver EEPROMs over I2C", detail: "Vendor, part number, cable type and DOM values go to STATE_DB TRANSCEIVER_INFO / _DOM_SENSOR.", nodes: ["pmon", "drivers", "i2c", "cpld", "port:Ethernet0"], extra: up.map((p) => `port:${p}`) }, () => {
    for (const p of up) {
      const dac = p === "Ethernet120" || p === "Ethernet124";
      setRow(st, "STATE_DB", `TRANSCEIVER_INFO|${p}`, { type: "QSFP28", manufacturer: dac ? "Amphenol" : "Finisar", model: dac ? "NDAAFF-0001" : "FTLC9551REPM", cable_type: dac ? "DAC 1m" : "100GBASE-SR4" });
    }
  });
  s({ kind: "db", title: "thermalctld / psud: sensors, fans, PSUs → STATE_DB", detail: "The thermal policy sets fan PWM based on the hottest sensor.", nodes: ["pmon", "drivers", "i2c", "sensors", "fans", "psu1", "psu2"] }, () => {
    const temps: [string, string][] = [["ASIC", "61.5"], ["CPU", "48.0"], ["Inlet", "27.5"], ["Outlet", "39.0"]];
    for (const [n, t] of temps) setRow(st, "STATE_DB", `TEMPERATURE_INFO|${n}`, { temperature: t, high_threshold: n === "ASIC" ? "105" : "80", warning_status: "False" });
    for (let i = 1; i <= 5; i++) setRow(st, "STATE_DB", `FAN_INFO|fan${i}`, { presence: "True", speed: "42", direction: "intake", status: "True" });
    for (const p of ["PSU 1", "PSU 2"]) setRow(st, "STATE_DB", `PSU_INFO|${p}`, { presence: "true", status: "true", power: p === "PSU 1" ? "182.0" : "176.5" });
  });
  s({ kind: "control", title: "Feature containers start: bgp (FRR), lldp, teamd, sflow, mgmt-framework, gnmi", detail: "Each runs in its own Docker container under systemd.", nodes: ["docker", "zebra", "bgpd", "lldpd", "teamd", "klish", "restconf", "gnmi"] }, () =>
    setRow(st, "DAEMON", "frr|status", { zebra: "running", bgpd: "running", ospfd: "running", staticd: "running" }),
  );
  s({ kind: "db", title: "Flex counters enabled → COUNTERS_DB", detail: "syncd starts polling port/queue counters. The switch is ready: `show interface status`.", nodes: ["syncd", "counters_db"] }, () => {
    setRow(st, "COUNTERS_DB", "COUNTERS_PORT_NAME_MAP", Object.fromEntries(PORT_NAMES.map((p) => [p, portOid(p)])));
    setRow(st, "STATE_DB", "FEATURE|system", { state: "ready" });
  });
  st.powered = true;
}

export function runOnie(ctx: Ctx): void {
  const { st, rec, v } = ctx;
  const s = rec.step.bind(rec);
  s({ kind: "control", title: "Operator selects ONIE: Install OS", detail: "From the GRUB menu on the serial console (or `sudo onie-select -i` / `grub-reboot ONIE` from a running NOS, or remotely via BMC serial-over-LAN).", nodes: ["console", "cpu", "grub", "onie"] }, () =>
    setRow(st, "KERNEL", "boot|current", { os: "ONIE", mode: "install" }),
  );
  s({ kind: "control", title: "ONIE boots its own small Linux", detail: "Kernel + BusyBox from the ONIE partition. It reads the system EEPROM (TlvInfo) to learn its identity: platform string, base MAC, serial.", nodes: ["onie", "i2c", "eeprom"], code: `onie-syseeprom\n  Platform Name  ${v.arch}-${v.id}-sim-r0\n  Base MAC       ${st.routerMac}` });
  s({ kind: "control", title: "Discovery: DHCP on the management port", detail: "ONIE runs DHCP on eth0. The installer URL comes from DHCP option 114 (default-url), or ONIE tries well-known file names on the DHCP/TFTP/HTTP servers, IPv6 link-local neighbours and USB.", nodes: ["onie", "cpu", "mgmt"], code: "DHCP: option 114 = http://10.0.0.10/sonic/" });
  s({ kind: "control", title: "Waterfall of installer names", detail: `onie-installer-${v.arch}-${v.id}_sim-r0 → onie-installer-${v.arch}-${v.id}_sim → onie-installer-${v.id} → onie-installer-${v.arch} → onie-installer`, nodes: ["onie", "mgmt", "usb"] });
  s({ kind: "data", title: `Download ${v.installer} over HTTP`, detail: "The self-extracting installer (~1 GB) streams in through the management NIC into RAM.", nodes: ["mgmt", "cpu", "ram"] });
  s({ kind: "control", title: "Installer verifies the image", detail: "Checksum + platform compatibility (onie_platform / machine.conf). A mismatched image is refused here.", nodes: ["onie", "cpu"] });
  s({ kind: "control", title: "Installer writes the SSD", detail: "Creates the SONiC-OS GPT partition (ONIE-BOOT is preserved), extracts kernel, fs.squashfs and docker images, adds a GRUB entry and makes it the default.", nodes: ["cpu", "ssd", "sonic_os", "grub"] }, () =>
    setRow(st, "KERNEL", "boot|installed", { image: `SONiC-OS (${v.installer})`, partition: "/dev/sda3", grub_default: "SONiC-OS" }),
  );
  s({ kind: "control", title: "Reboot into SONiC (first boot)", detail: "First boot generates a default config_db.json from the HwSKU, then the normal boot sequence runs (see scenario 1).", nodes: ["grub", "sonic_os", "netdev"] }, () => setRow(st, "KERNEL", "boot|current", { os: "SONiC", mode: "normal" }));
  s({ kind: "error", title: "Recovery: SONiC no longer boots", detail: "A corrupted image or bad upgrade. Options: boot the alternate image (`sonic-installer set-next-boot`), or ONIE Rescue mode from GRUB for a shell, then `onie-nos-install http://server/sonic.bin` to reinstall. ONIE: Uninstall OS wipes the NOS partition.", nodes: ["console", "grub", "onie", "mgmt", "ssd"], code: "ONIE:/ # onie-nos-install http://10.0.0.10/sonic/" + v.installer });
  s({ kind: "control", title: "Remote recovery via the BMC", detail: "If nobody is on site, the BMC provides power cycling and serial-over-LAN to reach GRUB/ONIE remotely.", nodes: ["bmc", "cpu", "console"], code: "ipmitool -I lanplus -H bmc sol activate" });
}
