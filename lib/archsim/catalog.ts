/**
 * Component catalog: every hardware block on the motherboard and every software
 * block in the SONiC stack, with its geometry in ONE shared SVG coordinate space
 * (hardware x 0..1060, software x 1075..1695) plus its educational description.
 * The hardware / software / combined views are just viewBox crops of that space,
 * so an animation path can cross from syncd straight down to the ASIC.
 */
import type { VendorProfile } from "./vendors";

export type CompKind = "hw" | "fw" | "sw" | "db";

export interface Comp {
  id: string;
  name: string;
  kind: CompKind;
  /** container / board area it belongs to */
  group: string;
  x: number;
  y: number;
  w: number;
  h: number;
  summary: string;
  purpose: string;
  examples: string[];
  functions: string[];
  interactions: string[];
}

export interface Link {
  a: string;
  b: string;
  label: string;
  kind: "pcie" | "serdes" | "i2c" | "power" | "ddr" | "storage" | "spi" | "eth" | "uart" | "lpc";
}

export const VIEWBOX = {
  combined: { x: 0, y: 0, w: 1700, h: 1000 },
  hardware: { x: 0, y: 0, w: 1060, h: 1000 },
  software: { x: 1075, y: 20, w: 625, h: 820 },
};

export const PORT_COUNT = 32;
export const portName = (i: number) => `Ethernet${i * 4}`;
export const PORT_NAMES = Array.from({ length: PORT_COUNT }, (_, i) => portName(i));
/** Ports with a transceiver + cable plugged in (others are empty cages, oper down). */
export const CABLED = new Set([...PORT_NAMES.slice(0, 16), "Ethernet120", "Ethernet124"]);

/** Front-panel geometry: 16 columns × 2 rows of QSFP28 cages (port 1 top-left = Ethernet0). */
export function portRect(i: number) {
  const col = Math.floor(i / 2);
  const row = i % 2;
  return { x: 200 + col * 51 + 2, y: 852 + row * 50, w: 46, h: 42 };
}

type Info = Omit<Comp, "id" | "name" | "kind" | "group" | "x" | "y" | "w" | "h">;
function c(id: string, name: string, kind: CompKind, group: string, [x, y, w, h]: number[], info: Info): Comp {
  return { id, name, kind, group, x, y, w, h, ...info };
}

const HW: Comp[] = [
  c("psu1", "PSU 1", "hw", "Rear", [40, 40, 170, 150], {
    summary: "Hot-swappable AC/DC power supply (1+1 redundant).",
    purpose: "Converts mains AC to the 12 V main rail and a standby rail for the whole switch.",
    examples: ["Delta DPS-1100AB", "FSP 650W/1100W CRPS modules", "Murata D1U"],
    functions: ["12 V main + 12 V/5 V standby", "PMBus telemetry (V, A, W, temp, fan)", "Power-good signal to the CPLD", "Load sharing with PSU 2"],
    interactions: ["Feeds the VRMs", "Read by pmon/psud via PMBus (I2C) → STATE_DB PSU_INFO", "BMC monitors it independently"],
  }),
  c("psu2", "PSU 2", "hw", "Rear", [850, 40, 170, 150], {
    summary: "Redundant second power supply.",
    purpose: "Keeps the switch running if PSU 1 or its feed fails (1+1 redundancy).",
    examples: ["Delta DPS-1100AB", "Murata D1U"],
    functions: ["Current sharing", "Hot-swap", "PMBus telemetry"],
    interactions: ["Feeds the VRMs", "psud → STATE_DB PSU_INFO|PSU 2"],
  }),
  c("fans", "Fan tray (5×)", "hw", "Rear", [230, 40, 600, 110], {
    summary: "Hot-swappable fan modules moving air front-to-back (or back-to-front).",
    purpose: "Removes ~300–500 W of heat, mostly from the ASIC and optics.",
    examples: ["Delta / Nidec 40 mm counter-rotating fans", "Port-side intake (F2B) or exhaust (B2F) SKUs"],
    functions: ["PWM speed control", "Tachometer feedback", "Presence / airflow-direction detect"],
    interactions: ["Speed set by pmon/thermalctld via CPLD/I2C", "Reported in STATE_DB FAN_INFO", "BMC can take over thermal control"],
  }),
  c("vrm", "VRM / PoL regulators", "hw", "Mainboard", [880, 330, 120, 90], {
    summary: "Voltage regulator modules that step 12 V down to sub-1 V core rails.",
    purpose: "Deliver hundreds of amps at ~0.75–0.9 V to the ASIC core and rails for CPU, SerDes, DDR.",
    examples: ["Infineon XDPE multi-phase controllers", "Renesas ISL68xxx", "TI TPS53xxx"],
    functions: ["Multi-phase buck conversion", "AVS (adaptive voltage scaling)", "PMBus telemetry"],
    interactions: ["Fed by the PSUs", "Sequenced by the CPLD at power-on", "Powers ASIC, CPU, SerDes"],
  }),
  c("cpu", "CPU", "hw", "CPU module", [80, 300, 130, 120], {
    summary: "Control-plane processor that runs Linux and all of SONiC.",
    purpose: "Runs the NOS (kernel, Docker containers, routing protocols, management). It does NOT forward normal traffic — the ASIC does.",
    examples: ["Intel Atom C3558 / C3758", "Intel Xeon D-1527", "Marvell OCTEON / Armada (ARM64)", "NXP LX2160 (ARM64)"],
    functions: ["Runs Linux + Docker", "Programs the ASIC over PCIe", "Handles trapped control packets (LLDP, BGP, ARP …)", "Management (SSH, REST, gNMI)"],
    interactions: ["PCIe to the ASIC", "DDR4 to RAM", "SATA/NVMe to the SSD", "SPI to BIOS flash", "LPC/I2C to CPLD", "UART console", "1G NIC to the mgmt port"],
  }),
  c("ram", "DDR4 RAM", "hw", "CPU module", [230, 250, 170, 76], {
    summary: "System memory for the control plane (8–32 GB).",
    purpose: "Holds the kernel, containers, redis databases and FRR routing tables.",
    examples: ["DDR4-2400 SO-DIMM 8 GB/16 GB with ECC"],
    functions: ["Kernel + userspace memory", "Redis (all SONiC DBs live in RAM)", "Packet buffers for CPU-bound traffic"],
    interactions: ["Trained by BIOS at POST", "Used by every container"],
  }),
  c("bios", "BIOS / UEFI flash", "fw", "CPU module", [80, 440, 100, 52], {
    summary: "SPI NOR flash holding the BIOS/UEFI (or U-Boot on ARM).",
    purpose: "First code the CPU executes: POST, memory training, PCIe enumeration, then hands off to GRUB.",
    examples: ["AMI Aptio UEFI", "coreboot", "U-Boot (ARM platforms)", "Winbond/Macronix 16–32 MB SPI NOR"],
    functions: ["POST", "DDR training", "PCIe enumeration (finds the ASIC)", "Boot device selection"],
    interactions: ["Read by the CPU over SPI", "Hands off to GRUB on the SSD"],
  }),
  c("ssd", "M.2 SSD", "hw", "CPU module", [195, 436, 215, 76], {
    summary: "Boot storage (32–128 GB) with ONIE, GRUB and SONiC partitions.",
    purpose: "Stores the bootloader, ONIE and one or two SONiC images (A/B), plus /etc/sonic/config_db.json.",
    examples: ["Innodisk / Virtium industrial M.2 SATA or NVMe"],
    functions: ["GPT partitions: ONIE-BOOT, SONiC-OS", "Persistent config (config_db.json)", "Logs"],
    interactions: ["Read by BIOS/GRUB at boot", "Written by the ONIE installer"],
  }),
  c("grub", "GRUB", "fw", "CPU module", [203, 462, 62, 42], {
    summary: "Bootloader on the SSD (U-Boot on many ARM platforms).",
    purpose: "Chooses what to boot: the default SONiC image, an alternate image, or ONIE (install / rescue / uninstall).",
    examples: ["GRUB 2 (x86_64)", "U-Boot (ARM)"],
    functions: ["Boot menu", "Loads kernel + initramfs", "Passes the platform cmdline (console, onie_platform …)"],
    interactions: ["Started by BIOS", "Boots SONiC or ONIE", "`sonic-installer set-default` edits its config"],
  }),
  c("onie", "ONIE", "fw", "CPU module", [270, 462, 62, 42], {
    summary: "Open Network Install Environment — a tiny Linux used to install a NOS.",
    purpose: "Bare-metal provisioning: discovers and installs a NOS image, and provides rescue/uninstall.",
    examples: ["ONIE (opencomputeproject/onie)"],
    functions: ["DHCP / URL discovery of the installer", "Runs the NOS installer", "Rescue shell", "Reads the system EEPROM (onie-syseeprom)"],
    interactions: ["Booted by GRUB", "Uses the mgmt port for download", "Writes SONiC partition + GRUB entry"],
  }),
  c("sonic_os", "SONiC image", "fw", "CPU module", [337, 462, 66, 42], {
    summary: "Installed SONiC partition: kernel, squashfs rootfs and Docker images.",
    purpose: "The network operating system itself, installed by ONIE.",
    examples: ["sonic-broadcom.bin / sonic-marvell-arm64.bin"],
    functions: ["Linux kernel + initramfs", "fs.squashfs + overlay rw", "Pre-loaded Docker container images"],
    interactions: ["Loaded by GRUB", "Upgraded by `sonic-installer install`"],
  }),
  c("bmc", "BMC", "hw", "Mainboard", [440, 236, 120, 70], {
    summary: "Baseboard management controller — an independent management SoC.",
    purpose: "Out-of-band control: power-cycle, serial-over-LAN console, sensor and fan monitoring, even when the CPU is hung.",
    examples: ["ASPEED AST2500 / AST2600 running OpenBMC"],
    functions: ["Power control of the host CPU", "SOL console", "Sensor/fan monitoring", "Firmware update of BIOS/CPLD"],
    interactions: ["UART/LPC/USB to the CPU", "I2C to sensors and PSUs", "Shares/owns the mgmt Ethernet (NC-SI)"],
  }),
  c("cpld", "CPLD", "hw", "Mainboard", [440, 322, 120, 60], {
    summary: "Programmable logic for board glue functions.",
    purpose: "Power sequencing, resets, LEDs, fan PWM and QSFP sideband signals (present, reset, LP-mode, interrupt).",
    examples: ["Lattice MachXO2/MachXO3", "Intel MAX 10"],
    functions: ["Power-on sequencing", "Reset tree", "Port LEDs", "Transceiver sideband pins", "Watchdog"],
    interactions: ["Read/written by platform drivers (sysfs) via LPC/I2C", "Controls fans, PSU enables, QSFP resets"],
  }),
  c("eeprom", "System EEPROM", "hw", "Mainboard", [440, 396, 120, 40], {
    summary: "ONIE TLV EEPROM with the switch identity.",
    purpose: "Stores platform name, serial number, base MAC address and part number.",
    examples: ["24C02/24C64 I2C EEPROM with ONIE TlvInfo format"],
    functions: ["Base MAC (used for the router MAC)", "Serial / part number", "ONIE platform string"],
    interactions: ["Read by ONIE (onie-syseeprom)", "Read by SONiC `show platform syseeprom`"],
  }),
  c("i2c", "I2C mux tree", "hw", "Mainboard", [440, 450, 120, 40], {
    summary: "I2C multiplexers fanning one CPU I2C bus out to dozens of devices.",
    purpose: "Reaches every QSFP EEPROM, temperature sensor, PSU and the system EEPROM.",
    examples: ["NXP PCA9548 8-channel muxes"],
    functions: ["Transceiver EEPROM access (xcvrd)", "Sensor reads (thermalctld)", "PSU PMBus"],
    interactions: ["Driven by Linux i2c-mux drivers", "Used by pmon daemons"],
  }),
  c("sensors", "Temperature sensors", "hw", "Mainboard", [880, 250, 120, 56], {
    summary: "Thermal sensors at inlet, outlet, CPU and ASIC (plus the ASIC's on-die diode).",
    purpose: "Feed the thermal algorithm that sets fan speed and triggers shutdown on overheat.",
    examples: ["TI TMP75 / TMP464", "Maxim MAX6658", "ASIC internal sensor"],
    functions: ["Temperature readings", "Over-temperature alerts"],
    interactions: ["Read via I2C by thermalctld → STATE_DB TEMPERATURE_INFO", "Monitored by the BMC"],
  }),
  c("pcie", "PCIe link", "hw", "Mainboard", [400, 540, 140, 40], {
    summary: "PCIe Gen3 x2/x4 link between the CPU and the switching ASIC.",
    purpose: "The ONLY path between software and the forwarding hardware: register/table programming, DMA of CPU-bound packets, counter reads.",
    examples: ["PCIe Gen3 x4", "Some platforms add a PCIe switch for multiple ASICs"],
    functions: ["Memory-mapped register access", "Table writes (FDB, LPM, TCAM)", "DMA rings for punted / injected packets", "Interrupts (link change, FDB learn)"],
    interactions: ["CPU ⇄ ASIC", "Driven by the vendor kernel driver", "Every SAI call ends up here"],
  }),
  c("asic", "Switching ASIC", "hw", "ASIC", [600, 330, 230, 190], {
    summary: "The forwarding engine: parses, looks up and forwards every packet in hardware at line rate.",
    purpose: "Data plane. Billions of packets per second are switched/routed here without the CPU ever seeing them.",
    examples: ["Broadcom Tomahawk / Trident / Jericho", "Marvell Prestera Falcon / Aldrin / AC5", "NVIDIA Spectrum", "Intel Tofino"],
    functions: ["Parser", "VLAN / L2 FDB / L3 LPM lookups", "TCAM ACLs", "Shared packet buffer (MMU)", "Queues & schedulers", "Header rewrite", "Traps to CPU"],
    interactions: ["Programmed by syncd → SAI → SDK over PCIe", "SerDes lanes to the front-panel ports", "Raises FDB-learn / link events"],
  }),
  c("macpcs", "MAC / PCS", "hw", "ASIC", [600, 526, 230, 34], {
    summary: "Ethernet MAC and Physical Coding Sublayer blocks inside the ASIC.",
    purpose: "Frame delimiting, FCS check/generation, pause/PFC, 64b/66b encoding, RS-FEC, lane alignment.",
    examples: ["IEEE 802.3 MAC + PCS + RS-FEC (544,514)"],
    functions: ["FCS / CRC", "Runt & giant detection", "PFC / pause", "FEC", "Lane deskew"],
    interactions: ["Between the parser and the SerDes"],
  }),
  c("serdes", "SerDes", "hw", "ASIC", [600, 566, 230, 34], {
    summary: "Serializer/deserializer lanes (e.g. 256 × 50G PAM4).",
    purpose: "Turn parallel data into high-speed serial electrical signals on the PCB traces to the ports.",
    examples: ["50G/100G PAM4 SerDes", "4 lanes per 100G QSFP28 port"],
    functions: ["Serialization", "Equalization (TX FIR, RX CTLE/DFE)", "Link training", "PRBS testing"],
    interactions: ["Configured from config.bcm / profile (lane map, polarity)", "Connected to ports via retimers/PHYs"],
  }),
  c("phy", "PHY / retimers / gearbox", "hw", "Mainboard", [220, 680, 800, 50], {
    summary: "External PHYs, retimers or gearboxes on long SerDes traces.",
    purpose: "Restore signal integrity over long traces and convert lane speeds where the ASIC and optics differ.",
    examples: ["Broadcom BCM81724 gearbox", "Marvell 88X7120 retimer", "Credo retimers"],
    functions: ["CDR / retiming", "Gearboxing (e.g. 2×50G ↔ 4×25G)", "Additional FEC"],
    interactions: ["Managed by SONiC gearsyncd / gbsyncd when present", "Between SerDes and cages"],
  }),
  c("mgmt", "Mgmt port (eth0)", "hw", "Front panel", [40, 852, 70, 42], {
    summary: "Out-of-band 1G RJ45 management Ethernet.",
    purpose: "SSH / REST / gNMI / SNMP and ONIE downloads, independent of front-panel ports.",
    examples: ["Intel i210 / CPU-integrated 1G MAC"],
    functions: ["Linux eth0 (mgmt VRF)", "ONIE installer download", "sFlow / syslog export"],
    interactions: ["Connected to the CPU (not the ASIC)", "Optionally shared with the BMC via NC-SI"],
  }),
  c("console", "Console (RJ45)", "hw", "Front panel", [40, 904, 70, 42], {
    summary: "RS-232 serial console.",
    purpose: "Access to GRUB, ONIE and Linux when the network is unavailable.",
    examples: ["115200 8N1 RJ45 (Cisco pin-out)"],
    functions: ["Boot menu access", "Rescue / recovery"],
    interactions: ["UART on the CPU (also reachable via BMC SOL)"],
  }),
  c("usb", "USB", "hw", "Front panel", [120, 904, 56, 42], {
    summary: "USB-A port.",
    purpose: "Install images or recover from a USB stick.",
    examples: ["USB 2.0/3.0"],
    functions: ["ONIE USB install", "File transfer"],
    interactions: ["CPU USB controller"],
  }),
];

const SW_INFO: Record<string, [string, CompKind, string, Info]> = {
  click: ["Click CLI", "sw", "Northbound", {
    summary: "Classic SONiC CLI (`show`, `config`) written in Python Click.",
    purpose: "Writes CONFIG_DB directly via swsscommon (no YANG / translib in the path).",
    examples: ["config vlan add 100", "show vlan brief"],
    functions: ["Direct CONFIG_DB writes", "show commands reading every DB"],
    interactions: ["CONFIG_DB (direct)", "APPL/STATE/COUNTERS_DB for show"],
  }],
  klish: ["KLISH / IS-CLI", "sw", "Northbound", {
    summary: "Industry-standard CLI (KLISH framework) from sonic-mgmt-framework.",
    purpose: "Cisco-like modal CLI. XML command trees + Python actioners turn every command into a REST call.",
    examples: ["configure terminal", "interface Ethernet8", "switchport access Vlan 100"],
    functions: ["Parsing with typed parameters (ranges, IPs)", "Actioner scripts → RESTCONF", "Renders show output via Jinja templates"],
    interactions: ["→ REST server / translib", "← response codes / data"],
  }],
  restconf: ["RESTCONF server", "sw", "Northbound", {
    summary: "REST server (rest_server) exposing OpenConfig and sonic-* YANG over HTTPS.",
    purpose: "Programmatic configuration; also what KLISH uses internally.",
    examples: ["PATCH /restconf/data/openconfig-interfaces:interfaces/…"],
    functions: ["AuthN/AuthZ", "YANG-path routing to translib"],
    interactions: ["KLISH and external clients → translib"],
  }],
  gnmi: ["gNMI server", "sw", "Northbound", {
    summary: "gRPC Network Management Interface (telemetry container).",
    purpose: "Get/Set/Subscribe; streaming telemetry from the DBs.",
    examples: ["gnmic -a switch:8080 get --path /interfaces"],
    functions: ["Set via translib", "Subscribe to COUNTERS_DB / STATE_DB"],
    interactions: ["translib", "redis DBs"],
  }],
  translib: ["Translib", "sw", "Management framework", {
    summary: "Translation library at the core of the management framework.",
    purpose: "Receives a YANG-path request and drives transformers + CVL inside one DB transaction.",
    examples: ["translib.Update() / Replace() / Delete() / Get()"],
    functions: ["App modules / common app", "Transactions with locking", "Calls transformers and CVL"],
    interactions: ["← REST / gNMI", "→ transformer, CVL, CONFIG_DB"],
  }],
  yang: ["YANG models", "sw", "Management framework", {
    summary: "OpenConfig + SONiC YANG schemas (with annotation files).",
    purpose: "Define the configuration contract: types, ranges, leafrefs, must/when rules.",
    examples: ["openconfig-vlan.yang", "sonic-vlan.yang", "openconfig-interfaces-annot.yang"],
    functions: ["Schema for validation", "Annotations bind paths to transformer callbacks"],
    interactions: ["Used by translib, transformers and CVL"],
  }],
  cvl: ["CVL", "sw", "Management framework", {
    summary: "Config Validation Library.",
    purpose: "Validates CONFIG_DB-shaped data against sonic-*.yang before it is written: syntax, ranges, leafref dependencies, must expressions.",
    examples: ["Reject VLAN_MEMBER whose VLAN does not exist", "Reject deleting a VLAN that still has members"],
    functions: ["Syntax checks", "Semantic (dependent data) checks", "Error codes like CVL_SEMANTIC_DEPENDENT_DATA_MISSING"],
    interactions: ["Called by translib", "Reads current CONFIG_DB"],
  }],
  xfmr: ["Transformers", "sw", "Management framework", {
    summary: "Go transformer callbacks (xfmr_*.go).",
    purpose: "Map OpenConfig YANG paths ↔ CONFIG_DB tables/keys/fields.",
    examples: ["YangToDb_sw_vlans_xfmr", "xfmr_intf.go", "xfmr_acl.go"],
    functions: ["Key / field / subtree transformers", "Reverse mapping for GET"],
    interactions: ["Called by translib", "Output validated by CVL"],
  }],
  config_db: ["CONFIG_DB (4)", "db", "Database", {
    summary: "Redis DB 4 — the desired configuration (intent).",
    purpose: "Single source of configuration truth; saved to /etc/sonic/config_db.json by `write memory`.",
    examples: ["VLAN|Vlan100", "VLAN_MEMBER|Vlan100|Ethernet8", "PORT|Ethernet8"],
    functions: ["Keyspace notifications to subscribers"],
    interactions: ["Written by CLI / REST / gNMI", "Read by *mgrd, orchagent (ACL), bgpcfgd …"],
  }],
  appl_db: ["APPL_DB (0)", "db", "Database", {
    summary: "Redis DB 0 — application state for orchagent.",
    purpose: "Processed intent from managers and routing (fpmsyncd), consumed by orchagent.",
    examples: ["VLAN_TABLE:Vlan100", "ROUTE_TABLE:10.1.0.0/16", "NEIGH_TABLE:Vlan20:192.168.20.20"],
    functions: ["ProducerStateTable / ConsumerStateTable queues"],
    interactions: ["← vlanmgrd, intfmgrd, portmgrd, fpmsyncd, neighsyncd …", "→ orchagent"],
  }],
  state_db: ["STATE_DB (6)", "db", "Database", {
    summary: "Redis DB 6 — operational state.",
    purpose: "What actually happened: port oper state, learned FDB, transceiver info, temperatures.",
    examples: ["PORT_TABLE|Ethernet8", "FDB_TABLE|Vlan100:00:aa:..", "TEMPERATURE_INFO|ASIC"],
    functions: ["Cross-daemon readiness signalling"],
    interactions: ["Written by orchagent, managers, pmon", "Read by show commands"],
  }],
  asic_db: ["ASIC_DB (1)", "db", "Database", {
    summary: "Redis DB 1 — SAI objects requested by orchagent.",
    purpose: "The SAI view of the hardware; syncd programs the ASIC from it.",
    examples: ["ASIC_STATE:SAI_OBJECT_TYPE_VLAN:oid:0x26000000000064"],
    functions: ["sairedis request/response channel", "Notifications (FDB learn, port state)"],
    interactions: ["← orchagent (sairedis)", "→ syncd"],
  }],
  counters_db: ["COUNTERS_DB (2)", "db", "Database", {
    summary: "Redis DB 2 — statistics polled from the ASIC.",
    purpose: "Port, queue, ACL and drop counters filled by syncd's flex-counter thread.",
    examples: ["COUNTERS:oid:0x1000000000003", "COUNTERS_PORT_NAME_MAP"],
    functions: ["Periodic polling via SAI get_stats"],
    interactions: ["← syncd flex counters", "→ show interface counters, telemetry"],
  }],
  vlanmgrd: ["vlanmgrd", "sw", "swss", {
    summary: "VLAN manager in the swss container.",
    purpose: "Turns CONFIG_DB VLAN / VLAN_MEMBER into Linux bridge config and APPL_DB entries.",
    examples: ["bridge vlan add vid 100 dev Ethernet8 pvid untagged"],
    functions: ["Linux Bridge + VlanN netdevs", "APPL_DB VLAN_TABLE / VLAN_MEMBER_TABLE"],
    interactions: ["CONFIG_DB → kernel + APPL_DB"],
  }],
  intfmgrd: ["intfmgrd", "sw", "swss", {
    summary: "Interface (L3) manager.",
    purpose: "Applies IP addresses to kernel netdevs and publishes INTF_TABLE to APPL_DB.",
    examples: ["ip address add 192.168.10.1/24 dev Vlan10"],
    functions: ["Router-interface intent", "VRF binding"],
    interactions: ["CONFIG_DB *INTERFACE → kernel + APPL_DB INTF_TABLE"],
  }],
  portmgrd: ["portmgrd", "sw", "swss", {
    summary: "Port manager.",
    purpose: "Applies admin state / MTU / speed to netdevs and APPL_DB PORT_TABLE.",
    examples: ["ip link set dev Ethernet8 down"],
    functions: ["Admin status", "MTU", "Speed / FEC intent"],
    interactions: ["CONFIG_DB PORT → kernel + APPL_DB"],
  }],
  sflowmgrd: ["sflowmgrd", "sw", "swss", {
    summary: "sFlow manager.",
    purpose: "Publishes global and per-port sampling config to APPL_DB.",
    examples: ["SFLOW_SESSION_TABLE:Ethernet0 sample_rate=256"],
    functions: ["Speed-based default rates", "Per-port overrides"],
    interactions: ["CONFIG_DB SFLOW* → APPL_DB → SflowOrch"],
  }],
  vxlanmgrd: ["vxlanmgrd", "sw", "swss", {
    summary: "VXLAN manager.",
    purpose: "Creates VTEP netdevs and publishes tunnels / VNI maps.",
    examples: ["VXLAN_TUNNEL_MAP_TABLE:vtep1:map_10010_Vlan10"],
    functions: ["VTEP / VNI↔VLAN maps"],
    interactions: ["CONFIG_DB VXLAN_* → kernel + APPL_DB"],
  }],
  neighsyncd: ["neighsyncd", "sw", "swss", {
    summary: "Neighbour sync daemon.",
    purpose: "Listens to kernel ARP/ND (netlink) and mirrors neighbours to APPL_DB NEIGH_TABLE.",
    examples: ["NEIGH_TABLE:Vlan20:192.168.20.20 neigh=00:00:00:00:20:20"],
    functions: ["Netlink RTM_NEWNEIGH listener"],
    interactions: ["Kernel → APPL_DB → NeighOrch"],
  }],
  orchagent: ["orchagent", "sw", "swss", {
    summary: "The orchestration agent — heart of SWSS.",
    purpose: "Consumes APPL_DB (and some CONFIG_DB) tables and translates them into SAI objects in ASIC_DB via sairedis.",
    examples: ["PortsOrch", "VlanOrch", "IntfsOrch", "RouteOrch", "NeighOrch", "FdbOrch", "AclOrch", "SflowOrch", "VxlanOrch"],
    functions: ["Dependency resolution (e.g. route waits for neighbour)", "SAI object lifecycle", "Writes STATE_DB results"],
    interactions: ["APPL_DB → ASIC_DB", "← FDB / port notifications from syncd"],
  }],
  bgpcfgd: ["bgpcfgd", "sw", "bgp container", {
    summary: "Config daemon in the bgp container.",
    purpose: "Renders CONFIG_DB BGP/OSPF/static-route tables into FRR configuration (vtysh).",
    examples: ["router bgp 65001 / neighbor 10.0.0.2 remote-as 65002"],
    functions: ["CONFIG_DB → FRR"],
    interactions: ["CONFIG_DB → bgpd / ospfd / zebra"],
  }],
  bgpd: ["bgpd (FRR)", "sw", "bgp container", {
    summary: "FRRouting BGP daemon.",
    purpose: "Runs BGP sessions (TCP 179) and best-path selection.",
    examples: ["eBGP to spine / leaf", "EVPN for VXLAN"],
    functions: ["Session FSM", "UPDATE processing", "Best-path", "Hands routes to zebra"],
    interactions: ["Packets arrive via CPU trap", "→ zebra"],
  }],
  ospfd: ["ospfd (FRR)", "sw", "bgp container", {
    summary: "FRRouting OSPFv2 daemon.",
    purpose: "Link-state IGP: hellos, adjacencies, SPF.",
    examples: ["router ospf / network 10.0.0.0/31 area 0"],
    functions: ["Hello / DBD / LSA flooding", "SPF"],
    interactions: ["Packets (IP proto 89, 224.0.0.5) trapped to CPU", "→ zebra"],
  }],
  zebra: ["zebra (FRR)", "sw", "bgp container", {
    summary: "FRR RIB manager.",
    purpose: "Selects the best route per prefix from all protocols and pushes the FIB to the kernel and to fpmsyncd.",
    examples: ["show ip route"],
    functions: ["RIB → FIB", "FPM channel to fpmsyncd"],
    interactions: ["bgpd/ospfd/staticd → zebra → kernel + fpmsyncd"],
  }],
  fpmsyncd: ["fpmsyncd", "sw", "bgp container", {
    summary: "FPM sync daemon.",
    purpose: "Receives routes from zebra (FPM) and writes APPL_DB ROUTE_TABLE for orchagent.",
    examples: ["ROUTE_TABLE:172.16.0.0/16 nexthop=10.0.0.2 ifname=Ethernet12"],
    functions: ["FPM netlink decode"],
    interactions: ["zebra → APPL_DB → RouteOrch"],
  }],
  lldpd: ["lldp", "sw", "lldp container", {
    summary: "lldpd + lldp_syncd + lldpmgrd.",
    purpose: "Sends/receives LLDP on every port; publishes neighbours to APPL_DB LLDP_ENTRY_TABLE.",
    examples: ["show lldp table"],
    functions: ["LLDPDU tx/rx", "Neighbour table"],
    interactions: ["LLDP frames trapped by the ASIC", "→ APPL_DB"],
  }],
  hsflowd: ["hsflowd (sflow)", "sw", "sflow container", {
    summary: "Host sFlow agent.",
    purpose: "Receives sampled packets from the ASIC (psample/KNET), builds sFlow v5 datagrams and exports them to collectors on UDP 6343.",
    examples: ["sflowtool / ntopng / Kentik collectors"],
    functions: ["Flow samples", "Counter samples"],
    interactions: ["← sampled copies from the ASIC", "→ collector (mgmt or front-panel)"],
  }],
  teamd: ["teamd", "sw", "teamd container", {
    summary: "teamd + teammgrd + teamsyncd (LACP / PortChannel).",
    purpose: "Runs LACP and keeps LAG membership in APPL_DB.",
    examples: ["PortChannel10 with Ethernet8"],
    functions: ["LACP FSM", "Member up/down"],
    interactions: ["CONFIG_DB PORTCHANNEL* → teamd → APPL_DB LAG_*"],
  }],
  iccpd: ["iccpd (MC-LAG)", "sw", "iccpd container", {
    summary: "Inter-Chassis Control Protocol daemon + mclagsyncd.",
    purpose: "Synchronises MACs/ARP/port state with the MC-LAG peer and drives failover.",
    examples: ["mclag domain 1 / peer-link Ethernet120"],
    functions: ["ICCP session (TCP 8888)", "MAC/ARP sync", "Isolation on peer-link"],
    interactions: ["CONFIG_DB MCLAG_* → iccpd → mclagsyncd → orchagent"],
  }],
  ntpd: ["ntpd", "sw", "host services", {
    summary: "NTP time synchronisation.",
    purpose: "Accurate clocks for logs, certificates and telemetry.",
    examples: ["ntp server 10.0.0.1"],
    functions: ["NTP client"],
    interactions: ["Packets via mgmt port or trapped front-panel traffic"],
  }],
  pmon: ["pmon", "sw", "pmon container", {
    summary: "Platform monitor (xcvrd, thermalctld, psud, ledd, syseepromd).",
    purpose: "Talks to the platform hardware through vendor platform APIs (sonic_platform).",
    examples: ["show platform temperature", "show interfaces transceiver eeprom"],
    functions: ["Transceiver EEPROM", "Thermal + fan control", "PSU status"],
    interactions: ["I2C / CPLD sysfs → STATE_DB"],
  }],
  syncd: ["syncd", "sw", "syncd container", {
    summary: "Sync daemon — the only process that talks to the vendor SAI.",
    purpose: "Reads ASIC_DB requests, calls SAI, returns status; handles notifications and flex counters.",
    examples: ["saidump", "/var/log/swss/sairedis.rec"],
    functions: ["VID ↔ RID translation", "SAI API calls", "FDB / port-state notifications", "Flex counter polling"],
    interactions: ["ASIC_DB ⇄ SAI", "→ COUNTERS_DB"],
  }],
  sai: ["SAI", "sw", "syncd container", {
    summary: "Switch Abstraction Interface — vendor-neutral C API.",
    purpose: "One API (create_vlan, create_route_entry …) implemented by every silicon vendor.",
    examples: ["sai_vlan_api->create_vlan()", "sai_route_api->create_route_entry()"],
    functions: ["Object model (switch, port, vlan, route …)", "Attribute get/set", "Stats"],
    interactions: ["Called by syncd", "Implemented on top of the vendor SDK"],
  }],
  sdk: ["Vendor SDK", "sw", "syncd container", {
    summary: "Vendor-proprietary SDK that knows the ASIC's real tables and registers.",
    purpose: "Programs hardware tables over PCIe.",
    examples: ["Broadcom XGS SDK / SDKLT (bcm_*)", "Marvell CPSS (cpssDxCh*)"],
    functions: ["Table management", "SerDes / port bring-up", "Packet DMA", "Counter collection"],
    interactions: ["SAI → SDK → kernel driver → PCIe → ASIC"],
  }],
  netdev: ["Linux kernel", "sw", "Linux", {
    summary: "Debian Linux kernel: netdevs, bridge, IP stack, neighbour table.",
    purpose: "Hosts one netdev per front-panel port; runs the IP stack for control-plane traffic only.",
    examples: ["Ethernet0 … Ethernet124", "Bridge / Vlan100", "ip neigh"],
    functions: ["Netdevs mirror ASIC ports", "ARP/ND", "Sockets for BGP/LLDP", "tcpdump sees only CPU traffic"],
    interactions: ["← trapped packets from the driver", "→ neighsyncd (netlink)"],
  }],
  drivers: ["Drivers", "sw", "Linux", {
    summary: "ASIC + platform kernel drivers.",
    purpose: "PCIe/DMA access to the ASIC and I2C/CPLD/sensor access to the platform.",
    examples: ["linux-kernel-bde / knet (Broadcom)", "mvcpss (Marvell)", "i2c-mux-pca954x", "platform CPLD drivers"],
    functions: ["PCIe BAR mapping", "Packet DMA ↔ netdevs", "sysfs for platform devices"],
    interactions: ["SDK ⇄ driver ⇄ PCIe ⇄ ASIC", "pmon ⇄ driver ⇄ I2C"],
  }],
  docker: ["Docker engine", "sw", "Linux", {
    summary: "Container runtime.",
    purpose: "Every SONiC feature runs in its own container (database, swss, syncd, bgp, lldp …) managed by systemd.",
    examples: ["docker ps", "systemctl restart swss"],
    functions: ["Isolation", "Independent restart / upgrade"],
    interactions: ["Started by systemd", "Hosts every daemon"],
  }],
  hw_proxy: ["Hardware (via PCIe / I2C)", "hw", "Hardware", {
    summary: "Boundary between software and the physical switch.",
    purpose: "Below this line is silicon: ASIC, SerDes, PHYs, ports, sensors. Switch to the Hardware view to see them.",
    examples: [],
    functions: [],
    interactions: ["Drivers ⇄ PCIe ⇄ ASIC", "Drivers ⇄ I2C ⇄ platform"],
  }],
};

const SW_LAYOUT: Record<string, number[]> = {
  click: [1095, 62, 136, 40],
  klish: [1240, 62, 136, 40],
  restconf: [1385, 62, 136, 40],
  gnmi: [1530, 62, 146, 40],
  translib: [1098, 146, 134, 40],
  yang: [1240, 146, 134, 40],
  cvl: [1382, 146, 134, 40],
  xfmr: [1524, 146, 150, 40],
  config_db: [1098, 238, 110, 38],
  appl_db: [1214, 238, 110, 38],
  state_db: [1330, 238, 110, 38],
  asic_db: [1446, 238, 110, 38],
  counters_db: [1562, 238, 112, 38],
  vlanmgrd: [1096, 326, 140, 26],
  intfmgrd: [1242, 326, 140, 26],
  portmgrd: [1096, 356, 140, 26],
  sflowmgrd: [1242, 356, 140, 26],
  vxlanmgrd: [1096, 386, 140, 26],
  neighsyncd: [1242, 386, 140, 26],
  orchagent: [1096, 416, 286, 28],
  bgpcfgd: [1404, 326, 134, 26],
  bgpd: [1544, 326, 130, 26],
  ospfd: [1404, 356, 134, 26],
  zebra: [1544, 356, 130, 26],
  fpmsyncd: [1404, 386, 270, 26],
  lldpd: [1088, 466, 96, 40],
  hsflowd: [1188, 466, 96, 40],
  teamd: [1288, 466, 96, 40],
  iccpd: [1388, 466, 96, 40],
  ntpd: [1488, 466, 96, 40],
  pmon: [1588, 466, 94, 40],
  syncd: [1098, 552, 180, 40],
  sai: [1290, 552, 180, 40],
  sdk: [1482, 552, 192, 40],
  netdev: [1098, 652, 180, 38],
  drivers: [1290, 652, 180, 38],
  docker: [1482, 652, 192, 38],
  hw_proxy: [1088, 752, 594, 46],
};

/** Software containers drawn as frames behind their daemons. */
export const SW_FRAMES = [
  { label: "Northbound management interfaces", x: 1088, y: 40, w: 594, h: 70 },
  { label: "mgmt-framework container", x: 1088, y: 122, w: 594, h: 72 },
  { label: "database container (redis)", x: 1088, y: 214, w: 594, h: 70 },
  { label: "swss container", x: 1088, y: 302, w: 302, h: 150 },
  { label: "bgp container (FRR)", x: 1396, y: 302, w: 286, h: 118 },
  { label: "feature containers", x: 1088, y: 456, w: 594, h: 56 },
  { label: "syncd container", x: 1088, y: 528, w: 594, h: 72 },
  { label: "Linux kernel / host OS", x: 1088, y: 628, w: 594, h: 72 },
];

const SW: Comp[] = Object.entries(SW_INFO).map(([id, [name, kind, group, info]]) => {
  const [x, y, w, h] = SW_LAYOUT[id];
  return { id, name, kind, group, x, y, w, h, ...info };
});

const PORTS: Comp[] = PORT_NAMES.map((name, i) => {
  const r = portRect(i);
  return {
    id: `port:${name}`,
    name: `${name} (port ${i + 1})`,
    kind: "hw" as const,
    group: "Front panel",
    ...r,
    summary: `QSFP28 100G cage — SONiC name ${name}, lanes ${i * 4}-${i * 4 + 3}.`,
    purpose: "Front-panel port: houses a pluggable optic or DAC cable; its 4 SerDes lanes go to the ASIC.",
    examples: ["100GBASE-SR4 optic", "100G DAC", "4×25G breakout"],
    functions: ["Transceiver EEPROM (read via I2C by xcvrd)", "Link LED", "Present / reset / LP-mode sideband via CPLD"],
    interactions: ["SerDes → PHY/retimer → cage", "Netdev with the same name in Linux", "PORT|" + name + " in CONFIG_DB"],
  };
});

export const COMPONENTS: Comp[] = [...HW, ...SW, ...PORTS];
export const COMP: Record<string, Comp> = Object.fromEntries(COMPONENTS.map((x) => [x.id, x]));

export const LINKS: Link[] = [
  { a: "psu1", b: "vrm", label: "12 V", kind: "power" },
  { a: "psu2", b: "vrm", label: "12 V", kind: "power" },
  { a: "vrm", b: "asic", label: "0.8 V core", kind: "power" },
  { a: "cpu", b: "ram", label: "DDR4", kind: "ddr" },
  { a: "cpu", b: "bios", label: "SPI", kind: "spi" },
  { a: "cpu", b: "ssd", label: "SATA/NVMe", kind: "storage" },
  { a: "cpu", b: "pcie", label: "PCIe Gen3 x4", kind: "pcie" },
  { a: "pcie", b: "asic", label: "PCIe", kind: "pcie" },
  { a: "cpu", b: "cpld", label: "LPC / I2C", kind: "lpc" },
  { a: "cpu", b: "i2c", label: "I2C", kind: "i2c" },
  { a: "i2c", b: "eeprom", label: "I2C", kind: "i2c" },
  { a: "i2c", b: "sensors", label: "I2C", kind: "i2c" },
  { a: "cpld", b: "fans", label: "PWM / tach", kind: "i2c" },
  { a: "bmc", b: "cpu", label: "LPC / UART / USB", kind: "uart" },
  { a: "bmc", b: "sensors", label: "I2C / IPMB", kind: "i2c" },
  { a: "cpu", b: "mgmt", label: "SGMII 1G", kind: "eth" },
  { a: "cpu", b: "console", label: "UART", kind: "uart" },
  { a: "asic", b: "macpcs", label: "", kind: "serdes" },
  { a: "macpcs", b: "serdes", label: "", kind: "serdes" },
  { a: "serdes", b: "phy", label: "SerDes lanes", kind: "serdes" },
];

/** Map a node to something visible in the current view (all software runs ON the CPU). */
export function resolveNode(id: string, view: "combined" | "hardware" | "software"): string {
  const comp = COMP[id];
  if (!comp) return id;
  if (view === "hardware" && (comp.kind === "sw" || comp.kind === "db") && id !== "hw_proxy") return "cpu";
  if (view === "software" && (comp.kind === "hw" || comp.kind === "fw")) return "hw_proxy";
  return id;
}

export function compName(id: string, v: VendorProfile): string {
  if (id === "asic") return `ASIC — ${v.asicShort}`;
  if (id === "cpu") return `CPU — ${v.cpuShort}`;
  if (id === "sdk") return v.id === "broadcom" ? "Broadcom SDK" : "Marvell CPSS";
  return COMP[id]?.name ?? id;
}

export function center(id: string): { x: number; y: number } {
  const k = COMP[id];
  if (!k) return { x: 0, y: 0 };
  return { x: k.x + k.w / 2, y: k.y + k.h / 2 };
}
