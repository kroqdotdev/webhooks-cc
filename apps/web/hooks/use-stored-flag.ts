import { useCallback, useEffect, useState } from "react";

/** An on/off choice remembered per browser; off until the page has mounted and read it. */
export function useStoredFlag(key: string): [boolean, (next: boolean) => void] {
  const [flag, setFlagState] = useState(false);
  useEffect(() => {
    try {
      setFlagState(localStorage.getItem(key) === "true");
    } catch {
      // localStorage unavailable
    }
  }, [key]);
  const setFlag = useCallback(
    (next: boolean) => {
      setFlagState(next);
      try {
        localStorage.setItem(key, String(next));
      } catch {
        // localStorage unavailable
      }
    },
    [key]
  );
  return [flag, setFlag];
}
