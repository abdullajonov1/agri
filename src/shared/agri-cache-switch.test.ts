type SwitchModule = typeof import("./agri-cache-switch");

const KEY = "agri_cache";

function load(url = "/"): SwitchModule {
  window.history.replaceState(null, "", url);
  let mod!: SwitchModule;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require("./agri-cache-switch") as SwitchModule;
  });
  return mod;
}

describe("agri cache switch", () => {
  const env = process.env.NODE_ENV;
  beforeEach(() => {
    localStorage.clear();
    process.env.NODE_ENV = "production";
  });
  afterEach(() => {
    process.env.NODE_ENV = env;
    jest.restoreAllMocks();
    window.history.replaceState(null, "", "/");
  });

  it("is off by default outside tests", () => {
    expect(load().isAgriCacheOn()).toBe(false);
  });

  it("is on by default in the test environment", () => {
    process.env.NODE_ENV = "test";
    expect(load().isAgriCacheOn()).toBe(true);
  });

  it("uses the saved choice", () => {
    localStorage.setItem(KEY, "on");
    expect(load().isAgriCacheOn()).toBe(true);
  });

  it("URL parameter sets and saves the choice", () => {
    expect(load("/?agriCache=on").isAgriCacheOn()).toBe(true);
    expect(localStorage.getItem(KEY)).toBe("on");
    expect(load("/?agriCache=off").isAgriCacheOn()).toBe(false);
    expect(localStorage.getItem(KEY)).toBe("off");
  });

  it("falls back to the default when storage throws", () => {
    jest.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    const mod = load("/?agriCache=on");
    expect(mod.isAgriCacheOn()).toBe(true);
    mod.setAgriCacheOn(false);
    expect(mod.isAgriCacheOn()).toBe(false);
  });

  it("resets only when the cache is off", () => {
    const mod = load("/?agriCache=on");
    const clear = jest.fn();
    mod.onCacheOffReset(clear);
    mod.resetResultCachesIfOff();
    expect(clear).not.toHaveBeenCalled();
    mod.setAgriCacheOn(false);
    clear.mockClear();
    mod.resetResultCachesIfOff();
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("turning off runs all clears", () => {
    const mod = load("/?agriCache=on");
    const clear = jest.fn();
    mod.onCacheOffReset(clear);
    mod.setAgriCacheOn(false);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(KEY)).toBe("off");
  });

  it("a failing clear does not stop the others", () => {
    const mod = load("/?agriCache=off");
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const after = jest.fn();
    mod.onCacheOffReset(() => {
      throw new Error("boom");
    });
    mod.onCacheOffReset(after);
    mod.resetResultCachesIfOff();
    expect(after).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
  });

  it("trackResultCache registers a map clear and returns the cache", () => {
    const mod = load("/?agriCache=off");
    const map = mod.trackResultCache(new Map([["a", 1]]));
    mod.resetResultCachesIfOff();
    expect(map.size).toBe(0);
  });

  it("registers the same cache only once", () => {
    const mod = load("/?agriCache=off");
    const cache = { clear: jest.fn() };
    mod.trackResultCache(cache);
    mod.trackResultCache(cache);
    mod.resetResultCachesIfOff();
    expect(cache.clear).toHaveBeenCalledTimes(1);
  });

  it("installs and removes capture listeners", () => {
    const mod = load("/?agriCache=off");
    const clear = jest.fn();
    mod.onCacheOffReset(clear);
    const remove = mod.installCacheOffActionReset(document);
    document.dispatchEvent(new Event("pointerdown"));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: " " }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    expect(clear).toHaveBeenCalledTimes(3);
    remove();
    document.dispatchEvent(new Event("pointerdown"));
    expect(clear).toHaveBeenCalledTimes(3);
  });
});
