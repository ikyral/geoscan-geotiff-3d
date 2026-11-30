import "@testing-library/jest-dom";

// Recent Node versions define their own global `localStorage` (undefined and warning without
// --localstorage-file), which hides the jsdom one: every test gets a plain in-memory storage.
const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear(),
  },
});
