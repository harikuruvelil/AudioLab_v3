import { useEffect, useState } from "react";

/** Subscribe to any `subscribe(listener) => unsubscribe` source. */
export function useSource<T>(
  subscribe: ((listener: (value: T) => void) => () => void) | null,
  initial: T,
): T {
  const [value, setValue] = useState<T>(initial);
  useEffect(() => (subscribe ? subscribe(setValue) : undefined), [subscribe]);
  return value;
}
