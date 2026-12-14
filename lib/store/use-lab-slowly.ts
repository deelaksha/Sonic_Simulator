"use client";
import { useEffect, useState } from "react";
import { useLabStore } from "./lab-store";

type Lab = ReturnType<typeof useLabStore.getState>;
const EVERY_MS = 250;

/**
 * Like useLabStore, for long lists that are only read: continuous traffic changes the store up to
 * 20 times a second, and this follows it 4 times a second. After a quiet time a change shows at once.
 */
export function useLabSlowly<T>(select: (s: Lab) => T): T {
  const [value, setValue] = useState(() => select(useLabStore.getState()));
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = 0;
    const read = () => {
      timer = undefined;
      last = performance.now();
      setValue(() => select(useLabStore.getState()));
    };
    read();
    const stop = useLabStore.subscribe(() => {
      timer ??= setTimeout(read, Math.max(0, last + EVERY_MS - performance.now()));
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the selectors are constant
  }, []);
  return value;
}
