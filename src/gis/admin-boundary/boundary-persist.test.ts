import { setAgriCacheOn } from "../../shared/agri-cache-switch";
import { getPersistedOutline, putPersistedOutline } from "./boundary-persist";

type Handler = (() => void) | null;

interface FakeRequest<T> {
  result: T;
  error: Error | null;
  onsuccess: Handler;
  onerror: Handler;
  onupgradeneeded?: Handler;
}

function installFakeIndexedDb(opts: { failOpen?: boolean } = {}): Map<string, unknown> {
  const data = new Map<string, unknown>();
  const finish = <T,>(req: FakeRequest<T>, result: T): void => {
    setTimeout(() => {
      req.result = result;
      req.onsuccess?.();
    }, 0);
  };
  const store = {
    get: (k: string) => {
      const req: FakeRequest<unknown> = { result: undefined, error: null, onsuccess: null, onerror: null };
      finish(req, data.get(k));
      return req;
    },
    put: (v: unknown, k: string) => {
      const req: FakeRequest<unknown> = { result: undefined, error: null, onsuccess: null, onerror: null };
      data.set(k, v);
      finish(req, k);
      return req;
    },
  };
  const db = {
    createObjectStore: jest.fn(),
    close: jest.fn(),
    transaction: () => ({ objectStore: () => store }),
  };
  (globalThis as unknown as { indexedDB: unknown }).indexedDB = {
    open: () => {
      const req: FakeRequest<typeof db> = { result: db, error: new Error("open"), onsuccess: null, onerror: null };
      setTimeout(() => {
        if (opts.failOpen) req.onerror?.();
        else {
          req.onupgradeneeded?.();
          req.onsuccess?.();
        }
      }, 0);
      return req;
    },
  };
  return data;
}

afterEach(() => {
  delete (globalThis as unknown as { indexedDB?: unknown }).indexedDB;
  setAgriCacheOn(true);
  jest.restoreAllMocks();
});

describe("boundary-persist", () => {
  test("round trips a value", async () => {
    installFakeIndexedDb();
    await putPersistedOutline("k", [{ a: 1 }]);
    expect(await getPersistedOutline("k")).toEqual([{ a: 1 }]);
  });

  test("returns null for an unknown key", async () => {
    installFakeIndexedDb();
    expect(await getPersistedOutline("none")).toBeNull();
  });

  test("ignores an entry older than 30 days", async () => {
    installFakeIndexedDb();
    const now = Date.now();
    jest.spyOn(Date, "now").mockReturnValue(now);
    await putPersistedOutline("k", [1]);
    jest.spyOn(Date, "now").mockReturnValue(now + 31 * 24 * 60 * 60 * 1000);
    expect(await getPersistedOutline("k")).toBeNull();
  });

  test("cache off: get returns null and put writes nothing", async () => {
    const data = installFakeIndexedDb();
    setAgriCacheOn(false);
    await putPersistedOutline("k", [1]);
    expect(data.size).toBe(0);
    setAgriCacheOn(true);
    await putPersistedOutline("k", [1]);
    setAgriCacheOn(false);
    expect(await getPersistedOutline("k")).toBeNull();
  });

  test("missing indexedDB resolves to null and no-op", async () => {
    await expect(putPersistedOutline("k", [1])).resolves.toBeUndefined();
    expect(await getPersistedOutline("k")).toBeNull();
  });

  test("indexedDB errors resolve to null and no-op", async () => {
    installFakeIndexedDb({ failOpen: true });
    await expect(putPersistedOutline("k", [1])).resolves.toBeUndefined();
    expect(await getPersistedOutline("k")).toBeNull();
  });
});
