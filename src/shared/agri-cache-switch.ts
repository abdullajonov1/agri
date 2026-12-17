/**
 * One switch for every Agri cache.
 *
 * Cache OFF: nothing is read from or saved to browser storage, and saved
 * RESULTS in memory are dropped at the start of every user action, so each
 * click asks the server again. Inside ONE action the panels still share one
 * request (in-flight maps are never cleared here).
 * Cache ON: today's behaviour.
 *
 * No imports from data/ or gis/ so this module can sit under both.
 */

/** Testing mode, set to true when the user activates the cache; must be true before a release. */
const CACHE_ON_BY_DEFAULT = false;

const STORAGE_KEY = "agri_cache";
const URL_PARAM = "agriCache";

const clears: Array<() => void> = [];
let cacheOn: boolean | null = null;

function defaultOn(): boolean {
  if (typeof process !== "undefined" && process.env?.NODE_ENV === "test") return true;
  return CACHE_ON_BY_DEFAULT;
}

function readSaved(): boolean | null {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "on") return true;
    if (saved === "off") return false;
  } catch {
    // Storage blocked: fall back to the default.
  }
  return null;
}

function saveChoice(on: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, on ? "on" : "off");
  } catch {
    // Storage blocked: the choice lives in memory for this page load.
  }
}

function readUrlChoice(): boolean | null {
  try {
    const value = new URLSearchParams(window.location.search).get(URL_PARAM);
    if (value === "on") return true;
    if (value === "off") return false;
  } catch {
    // No window (non-browser run): no URL choice.
  }
  return null;
}

export function isAgriCacheOn(): boolean {
  if (cacheOn === null) cacheOn = readSaved() ?? defaultOn();
  return cacheOn;
}

export function onCacheOffReset(clear: () => void): void {
  clears.push(clear);
}

const tracked = new WeakSet<object>();

/** Register a result cache for the reset; safe to call again for the same cache. */
export function trackResultCache<T extends { clear(): void }>(cache: T): T {
  if (tracked.has(cache)) return cache;
  tracked.add(cache);
  onCacheOffReset(() => { cache.clear(); });
  return cache;
}

function runAllClears(): void {
  clears.forEach((clear) => {
    try {
      clear();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn("[AgroV5] cache reset failed", err);
    }
  });
}

export function setAgriCacheOn(on: boolean): void {
  cacheOn = on;
  saveChoice(on);
  if (!on) runAllClears();
}

export function resetResultCachesIfOff(): void {
  if (!isAgriCacheOn()) runAllClears();
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === "Enter" || event.key === " ") resetResultCachesIfOff();
}

/** A pointerdown or an Enter/Space key starts a user action. Returns the remover. */
export function installCacheOffActionReset(target: Document): () => void {
  const onPointer = (): void => { resetResultCachesIfOff(); };
  target.addEventListener("pointerdown", onPointer, true);
  target.addEventListener("keydown", onKeydown, true);
  return () => {
    target.removeEventListener("pointerdown", onPointer, true);
    target.removeEventListener("keydown", onKeydown, true);
  };
}

const urlChoice = readUrlChoice();
if (urlChoice !== null) {
  cacheOn = urlChoice;
  saveChoice(urlChoice);
}
