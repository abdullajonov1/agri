const regionMappingsMock = jest.fn();
const republicMock = jest.fn();
const turiMappingsMock = jest.fn();

jest.mock("../gis/agri-table-data-source", () => ({
  queryAgriRegionDistrictMappings: (): Promise<unknown> => regionMappingsMock(),
  queryAgriRepublicRows: (): Promise<unknown> => republicMock(),
  queryAgriTuriCropMappings: (): Promise<unknown> => turiMappingsMock(),
}));

import { setAccessConfig } from "../shared/agri-access-config";
import { addDistrictRows } from "./agri-geo-directory";
import {
  clearAgriDashboardBootstrapCache,
  getAgriBootstrapKey,
  getAgriDashboardBootstrap,
} from "./agri-bootstrap";

const REPUBLIC = [
  { year: "2025", region: 1, viloyat: "A", cropId: "7", ha: 1, yieldSum: 1, yieldCount: 1, count: 4 },
];
const VILOYAT_ROWS = [
  { viloyat: "A", region: 1, tuman: "", district: Number.NaN, count: 4 },
];
const TURI_ROWS = [{ turi: "Paxta", cropId: "7" }];

beforeEach(() => {
  localStorage.clear();
  clearAgriDashboardBootstrapCache();
  regionMappingsMock.mockReset();
  republicMock.mockReset();
  turiMappingsMock.mockReset();
  republicMock.mockResolvedValue(REPUBLIC);
  turiMappingsMock.mockResolvedValue(TURI_ROWS);
});

describe("getAgriDashboardBootstrap", () => {
  test("first load uses the catalog only: no full tuman list query", async () => {
    const [a, b] = await Promise.all([getAgriDashboardBootstrap(), getAgriDashboardBootstrap()]);
    expect(a).toEqual({ regionDistrictRows: VILOYAT_ROWS, turiCropRows: TURI_ROWS });
    expect(b.turiCropRows).toBe(a.turiCropRows);
    expect(regionMappingsMock).not.toHaveBeenCalled();
    expect(turiMappingsMock).toHaveBeenCalledTimes(1);
  });

  test("later calls include the tumans added since", async () => {
    await getAgriDashboardBootstrap();
    await addDistrictRows(1, [{ district: 5, tuman: "B", count: 2 }]);
    const next = await getAgriDashboardBootstrap();
    expect(next.regionDistrictRows).toEqual([
      ...VILOYAT_ROWS,
      { viloyat: "A", region: 1, tuman: "B", district: 5, count: 2 },
    ]);
  });

  test("uses the full list when the catalog is unavailable", async () => {
    const full = [{ viloyat: "A", region: 1, tuman: "B", district: 2, count: 1 }];
    republicMock.mockResolvedValue(null);
    regionMappingsMock.mockResolvedValue(full);
    expect((await getAgriDashboardBootstrap()).regionDistrictRows).toEqual(full);
  });

  test("saves viloyat rows and crops; a refresh reuses crops without a query", async () => {
    await getAgriDashboardBootstrap();
    await jest.isolateModulesAsync(async () => {
      const fresh = await import("./agri-bootstrap");
      const boot = await fresh.getAgriDashboardBootstrap();
      expect(boot.turiCropRows).toEqual(TURI_ROWS);
    });
    expect(turiMappingsMock).toHaveBeenCalledTimes(1);
    const saved = Object.keys(localStorage).map((k) => localStorage.getItem(k) ?? "").join("");
    expect(saved).toContain("Paxta");
    expect(saved).not.toContain('"tuman":"B"');
  });

  test("ignores a full list saved under the old key", async () => {
    localStorage.setItem(
      "agri_v5_pc:bootstrap:mappings-v3-x",
      JSON.stringify({ regionDistrictRows: [{ viloyat: "Z", region: 9, tuman: "T", district: 1, count: 1 }], turiCropRows: [] }),
    );
    const boot = await getAgriDashboardBootstrap();
    expect(boot.regionDistrictRows.find((r) => r.viloyat === "Z")).toBeUndefined();
  });

  test("failure is not cached so the next call retries", async () => {
    turiMappingsMock.mockRejectedValueOnce(new Error("offline"));
    await expect(getAgriDashboardBootstrap()).rejects.toThrow("offline");
    await expect(getAgriDashboardBootstrap()).resolves.toEqual(
      expect.objectContaining({ turiCropRows: TURI_ROWS }),
    );
    expect(turiMappingsMock).toHaveBeenCalledTimes(2);
  });

  test("clear drops memory, saved copy and added tumans", async () => {
    await getAgriDashboardBootstrap();
    await addDistrictRows(1, [{ district: 5, tuman: "B", count: 2 }]);
    clearAgriDashboardBootstrapCache();
    const boot = await getAgriDashboardBootstrap();
    expect(boot.regionDistrictRows).toEqual(VILOYAT_ROWS);
    expect(turiMappingsMock).toHaveBeenCalledTimes(2);
  });
});

describe("access-aware bootstrap", () => {
  const restricted = {
    fullAccessGroups: [],
    rules: [{ field: "viloyat", rules: [{ groups: ["g1"], include: ["Andijon"] }] }],
  };

  test("different access WHERE gives a different key with the v4 prefix", () => {
    setAccessConfig({ fullAccessGroups: [], rules: [] });
    const open = getAgriBootstrapKey();
    setAccessConfig(restricted);
    const locked = getAgriBootstrapKey();
    expect(open).toMatch(/^mappings-v4-/);
    expect(locked).not.toBe(open);
  });

  test("changing access re-queries crops; same access does not", async () => {
    setAccessConfig({ fullAccessGroups: [], rules: [] });
    await getAgriDashboardBootstrap();
    setAccessConfig({ fullAccessGroups: [], rules: [] });
    await getAgriDashboardBootstrap();
    expect(turiMappingsMock).toHaveBeenCalledTimes(1);
    setAccessConfig(restricted);
    await getAgriDashboardBootstrap();
    expect(turiMappingsMock).toHaveBeenCalledTimes(2);
  });
});
