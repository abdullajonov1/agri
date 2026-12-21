/**
 * Tiny IndexedDB key-value store for admin boundary outlines. Borders never
 * change, so a saved result lets the next visit skip the slow boundary query.
 * Every failure (no indexedDB, private mode, quota) resolves to null / no-op.
 */
import { agroV5Log } from "../agri-debug-log";
import { isAgriCacheOn } from "../../shared/agri-cache-switch";

const DB_NAME = "agri-boundaries";
const STORE_NAME = "outlines";
const BOUNDARY_STORE_VERSION = 1;
const BOUNDARY_PERSIST_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

interface PersistedEntry {
  savedAt: number;
  value: unknown;
}

let hasLoggedFailure = false;

function logFailureOnce(phase: string, err: unknown): void {
  if (hasLoggedFailure) return;
  hasLoggedFailure = true;
  agroV5Log(
    "boundary-persist:failed",
    { phase, error: err instanceof Error ? err.message : String(err) },
    "tuman",
  );
}

function storeKey(key: string): string {
  return `v${BOUNDARY_STORE_VERSION}|${key}`;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => { resolve(request.result); };
    request.onerror = () => { reject(request.error ?? new Error("indexedDB open failed")); };
  });
}

function runRequest<T>(
  mode: IDBTransactionMode,
  make: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const request = make(db.transaction(STORE_NAME, mode).objectStore(STORE_NAME));
        request.onsuccess = () => {
          db.close();
          resolve(request.result);
        };
        request.onerror = () => {
          db.close();
          reject(request.error ?? new Error("indexedDB request failed"));
        };
      }),
  );
}

function isEntry(raw: unknown): raw is PersistedEntry {
  return (
    typeof raw === "object" &&
    raw !== null &&
    typeof (raw as PersistedEntry).savedAt === "number" &&
    "value" in raw
  );
}

export async function getPersistedOutline(key: string): Promise<unknown | null> {
  if (!isAgriCacheOn() || typeof indexedDB === "undefined") return null;
  try {
    const raw: unknown = await runRequest("readonly", (s) => s.get(storeKey(key)));
    if (!isEntry(raw)) return null;
    if (Date.now() - raw.savedAt > BOUNDARY_PERSIST_MAX_AGE_MS) return null;
    return raw.value ?? null;
  } catch (err) {
    logFailureOnce("get", err);
    return null;
  }
}

export async function putPersistedOutline(key: string, value: unknown): Promise<void> {
  if (!isAgriCacheOn() || typeof indexedDB === "undefined") return;
  try {
    const entry: PersistedEntry = { savedAt: Date.now(), value };
    await runRequest("readwrite", (s) => s.put(entry, storeKey(key)));
  } catch (err) {
    logFailureOnce("put", err);
  }
}
