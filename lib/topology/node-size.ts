import { Device } from "../models/device";

/** Width of a device on the canvas: every port needs room to be clicked. */
export function nodeWidth(d: Device): number {
  return Math.max(150, d.interfaces.filter((i) => !i.management && !i.logical).length * 13 + 16);
}
