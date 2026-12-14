"use client";
import { useMemo } from "react";
import type { Device } from "../models/device";
import { useLabStore } from "./lab-store";

/** Id, name and type of every device. Changes only when one of these does, and not with every packet that is counted. */
export function useDeviceNames(): Record<string, Pick<Device, "id" | "name" | "type">> {
  const json = useLabStore((s) => JSON.stringify(Object.values(s.network.devices).map(({ id, name, type }) => [id, { id, name, type }])));
  return useMemo(() => Object.fromEntries(JSON.parse(json)), [json]);
}
