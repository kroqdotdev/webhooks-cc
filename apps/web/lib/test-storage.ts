/** An in-memory localStorage or sessionStorage for unit tests, over a map the test can read and set. */
export function memoryStorage(map = new Map<string, string>()) {
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: unknown) => void map.set(key, String(value)),
    removeItem: (key: string) => void map.delete(key),
  };
}
