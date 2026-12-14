/**
 * Interface MTU: the largest IP packet (without the Ethernet header) a port
 * sends or takes. One value drives forwarding, every show command and the
 * database projections.
 */
import { Device, isSwitch } from "./device";
import { NetInterface } from "./interface";

/** Linux default: host and router NICs, and a switch's management port. */
export const HOST_MTU = 1500;
/** PORT.mtu default on SONiC front-panel ports, PortChannels and VLAN interfaces. */
export const SWITCH_PORT_MTU = 9100;
/** `config interface mtu` click.IntRange(68, 9216) (sonic-utilities config/main.py). */
export const MTU_MIN = 68;
export const MTU_MAX = 9216;

export function mtuOf(device: Device, iface: NetInterface): number {
  return iface.mtu ?? (isSwitch(device.type) && !iface.management ? SWITCH_PORT_MTU : HOST_MTU);
}
