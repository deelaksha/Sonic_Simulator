/**
 * A device can have several terminals, like several SSH sessions: the first has the id of the
 * device, the others "<device id>~2", "~3"… Each has its own screen, history, mode and tcpdump.
 */
export const deviceOfTerminal = (terminalId: string): string => terminalId.split("~")[0];
export const terminalNumber = (terminalId: string): number => Number(terminalId.split("~")[1] ?? 1);
export const terminalId = (deviceId: string, n: number): string => (n > 1 ? `${deviceId}~${n}` : deviceId);
