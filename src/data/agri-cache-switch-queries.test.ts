import { setAgriCacheOn, installCacheOffActionReset } from "../shared/agri-cache-switch";
import { getAgriPersistentCache, setAgriPersistentCache } from "./agri-persistent-cache";
import { getGroupedStatsCached } from "./agri-stats-store";


jest.mock("./agri-query-gateway", () => ({ dedupedQueryFeatures: jest.fn() }));
jest.mock("./agri-query-scheduler", () => ({
  withStatsQuerySlot: (fn: () => Promise<unknown>) => fn(),
}));

import { dedupedQueryFeatures } from "./agri-query-gateway";

const query = dedupedQueryFeatures as unknown as jest.Mock;

const run = (): Promise<unknown> =>
  getGroupedStatsCached({
    layer: { url: "http://x/FeatureServer/0" } as unknown as __esri.FeatureLayer,
    where: "1=1",
    groupBy: ["a"],
    outStatistics: [{ statisticType: "sum", onStatisticField: "b", outStatisticFieldName: "s" }],
  });

describe("cache switch with the stats store", () => {
  let remove: () => void;
  beforeEach(() => {
    localStorage.clear();
    query.mockReset();
    query.mockResolvedValue({ features: [{ attributes: { a: 1 } }] });
    setAgriCacheOn(false); // drops results left by earlier tests
    remove = installCacheOffActionReset(document);
  });
  afterEach(() => {
    remove();
    setAgriCacheOn(true);
  });

  it("persistent cache ignores get and set when off", () => {
    setAgriCacheOn(true);
    expect(setAgriPersistentCache("ns", "k", { v: 1 })).toBe(true);
    setAgriCacheOn(false);
    expect(getAgriPersistentCache("ns", "k")).toBeNull();
    expect(setAgriPersistentCache("ns", "k2", { v: 2 })).toBe(false);
  });

  it("cache off: one query per action, a new one after pointerdown", async () => {
    setAgriCacheOn(false);
    await Promise.all([run(), run()]);
    expect(query).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new Event("pointerdown"));
    await run();
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("cache on: no extra query after pointerdown", async () => {
    setAgriCacheOn(true);
    await run();
    document.dispatchEvent(new Event("pointerdown"));
    await run();
    expect(query).toHaveBeenCalledTimes(1);
  });
});
