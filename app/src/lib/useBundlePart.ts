// A timetable for a screen: the newest downloaded copy, else the one in the app, and it swaps
// in a newer one when it arrives while the screen is open.

import { useEffect, useState } from "react";
import { type DataPart, subscribeDataBundle } from "./dataBundle";

export function useBundlePart<T>(part: DataPart, load: () => Promise<T>): T | null {
  const [value, setValue] = useState<T | null>(null);
  useEffect(() => {
    let alive = true;
    const read = () =>
      void load()
        .then((v) => alive && setValue(() => v))
        .catch(() => undefined);
    read();
    const stop = subscribeDataBundle((changed) => {
      if (changed.includes(part)) read();
    });
    return () => {
      alive = false;
      stop();
    };
  }, [part, load]);
  return value;
}
