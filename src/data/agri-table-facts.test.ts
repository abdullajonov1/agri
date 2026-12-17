const queryMock = jest.fn();
let accessWhere = "1=1";
let republic: Array<Record<string, unknown>> | null = null;
const republicMock = jest.fn(() => Promise.resolve(republic));

jest.mock("./agri-query-gateway", () => ({
  dedupedQueryFeatures: (layer: unknown, spec: Record<string, unknown>): Promise<unknown> =>
    queryMock(layer, spec),
}));
jest.mock("../shared/agri-access-config", () => ({
  getAccessWhere: jest.fn(() => accessWhere),
  combineAccessWhere: jest.fn((where: string): string => `(${accessWhere}) AND (${where})`),
}));
jest.mock("../gis/agri-table-data-source", () => ({
  queryAgriRepublicRows: () => republicMock(),
  getAgriTableDataLayer: jest.fn(() =>
    Promise.resolve({
      layer: { url: "https://example.test/Table/0", objectIdField: "OBJECTID", fields: [] },
      fields: [],
    }),
  ),
}));
const geoRows: Array<Record<string, unknown>> = [];
const addDistrictRowsMock = jest.fn(
  (region: number, facts: Array<{ district: number | null; tuman: string }>): Promise<void> => {
    for (const f of facts) {
      geoRows.push({ viloyat: "Toshkent", region, tuman: f.tuman, district: f.district, count: 1 });
    }
    return Promise.resolve();
  },
);
jest.mock("./agri-geo-directory", () => ({
  addDistrictRows: (region: number, facts: Array<{ district: number | null; tuman: string }>) =>
    addDistrictRowsMock(region, facts),
}));
jest.mock("./agri-bootstrap", () => ({
  getAgriDashboardBootstrap: jest.fn(() =>
    Promise.resolve({
      regionDistrictRows: [
        { viloyat: "Toshkent", region: 1727, tuman: "", district: Number.NaN, count: 1 },
        { viloyat: "Sirdaryo", region: 1724, tuman: "", district: Number.NaN, count: 1 },
        ...geoRows,
      ],
      turiCropRows: [{ turi: "Paxta", cropId: "3" }],
    }),
  ),
}));

import { clearAgriStatsStoreCache } from "./agri-stats-store";
import { resetStatsQueryScheduler } from "./agri-query-scheduler";
import {
  ensureDistrictRows,
  getTableFacts,
  getTableStats,
  resolveTableScope,
} from "./agri-table-facts";

const ROWS = [
  { district: 5, tuman: "Bekobod", crop_id: "3", ha: 10, yld_sum: 100, yld_cnt: 4, n: 4 },
  { district: 5, tuman: "Bekobod", crop_id: "7", ha: 5, yld_sum: 0, yld_cnt: 0, n: 2 },
  { district: 6, tuman: "Zangiota", crop_id: "3", ha: 1, yld_sum: 10, yld_cnt: 1, n: 1 },
];

function setResult(rows: Array<Record<string, unknown>>): void {
  queryMock.mockResolvedValue({ features: rows.map((attributes) => ({ attributes })) });
}

beforeEach(() => {
  geoRows.length = 0;
  addDistrictRowsMock.mockClear();
  queryMock.mockReset();
  accessWhere = "1=1";
  republic = null;
  republicMock.mockClear();
  localStorage.clear();
  clearAgriStatsStoreCache();
  resetStatsQueryScheduler();
  setResult(ROWS);
});

describe("getTableStats", () => {
  test("serves region, district and crop changes from one query", async () => {
    const base = { yil: "2026", viloyat: "Toshkent" };

    const region = await getTableStats(base);
    const district = await getTableStats({ ...base, tuman: "Bekobod" });
    const cropOn = await getTableStats({ ...base, tuman: "Bekobod", turi: "Paxta" });
    const cropOff = await getTableStats({ ...base, tuman: "Bekobod" });

    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(region?.sumHa).toBe(16);
    expect(district?.sumHa).toBe(15);
    expect(cropOn).toMatchObject({ sumHa: 10, avgYield: 25, count: 4 });
    expect(cropOff?.sumHa).toBe(15);
  });

  test("shares one query between concurrent callers", async () => {
    const filter = { yil: "2026", viloyat: "Toshkent" };
    await Promise.all([getTableStats(filter), getTableStats(filter)]);
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  test("runs a second query for a different region", async () => {
    await getTableStats({ yil: "2026", viloyat: "Toshkent" });
    await getTableStats({ yil: "2026", viloyat: "Sirdaryo" });
    expect(queryMock).toHaveBeenCalledTimes(2);
  });

  test("returns null for an unresolvable crop", async () => {
    const out = await getTableStats({ yil: "2026", viloyat: "Toshkent", turi: "Noma'lum" });
    expect(out).toBeNull();
    expect(queryMock).not.toHaveBeenCalled();
  });

  test("returns null when the query fails", async () => {
    queryMock.mockRejectedValue(new Error("boom"));
    expect(await getTableStats({ yil: "2026", viloyat: "Toshkent" })).toBeNull();
  });
});

describe("resolveTableScope", () => {
  test("resolves codes and rejects bad input", async () => {
    expect(await resolveTableScope({ yil: "2026", viloyat: "Toshkent", tuman: "Bekobod", turi: "Paxta" })).toEqual({
      year: "2026",
      region: 1727,
      district: 5,
      cropIds: ["3"],
    });
    expect(await resolveTableScope({ yil: "26", viloyat: "Toshkent" })).toBeNull();
    expect(await resolveTableScope({ yil: "2026", tuman: "Bekobod" })).toBeNull();
    expect(await resolveTableScope({ yil: "2026", viloyat: "Nowhere" })).toBeNull();
    expect(await resolveTableScope({ yil: "2026", viloyat: "1727" })).toMatchObject({ region: 1727 });
  });
});

describe("getTableFacts", () => {
  test("builds the exact WHERE and grouping with open access", async () => {
    await getTableFacts("2026", 1727);
    const spec = queryMock.mock.calls[0][1] as Record<string, unknown>;
    expect(spec.where).toBe("yil = '2026' AND region = '1727'");
    expect(spec.groupByFieldsForStatistics).toEqual(["district", "tuman", "crop_id"]);
  });

  test("groups by region when no region is set", async () => {
    await getTableFacts("2026", null);
    const spec = queryMock.mock.calls[0][1] as Record<string, unknown>;
    expect(spec.where).toBe("yil = '2026'");
    expect(spec.groupByFieldsForStatistics).toEqual(["region", "viloyat", "crop_id"]);
  });

  test("national facts come from the catalog rows with no query", async () => {
    republic = [
      { year: "2026", region: 1727, viloyat: "Toshkent", cropId: "3", ha: 10, yieldSum: 100, yieldCount: 4, count: 4 },
      { year: "2026", region: 1727, viloyat: "Toshkent", cropId: "3", ha: 5, yieldSum: 20, yieldCount: 1, count: 2 },
      { year: "2025", region: 1727, viloyat: "Toshkent", cropId: "3", ha: 99, yieldSum: 1, yieldCount: 1, count: 1 },
    ];
    expect(await getTableFacts("2026", null)).toEqual([
      { region: 1727, viloyat: "Toshkent", district: null, tuman: "", cropId: "3", ha: 15, yieldSum: 120, yieldCount: 5, count: 6 },
    ]);
    expect((await getTableFacts("2025", null))[0].ha).toBe(99);
    expect(queryMock).not.toHaveBeenCalled();
  });

  test("falls back to the query when the catalog has nothing for the year or is unavailable", async () => {
    republic = [{ year: "2025", region: 1, viloyat: "A", cropId: "3", ha: 1, yieldSum: 1, yieldCount: 1, count: 1 }];
    await getTableFacts("2026", null);
    republic = null;
    await getTableFacts("2024", null);
    expect(queryMock).toHaveBeenCalledTimes(2);
  });

  test("restricted access keeps the separate query", async () => {
    accessWhere = "viloyat = 'Toshkent'";
    republic = [{ year: "2026", region: 1, viloyat: "A", cropId: "3", ha: 1, yieldSum: 1, yieldCount: 1, count: 1 }];
    await getTableFacts("2026", null);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(republicMock).not.toHaveBeenCalled();
  });

  test("ANDs the access rule unless locked", async () => {
    accessWhere = "viloyat = 'Toshkent'";
    await getTableFacts("2026", 1727);
    await getTableFacts("2026", 1727, { lockedViloyat: "Toshkent" });
    expect((queryMock.mock.calls[0][1] as { where: string }).where).toBe(
      "(viloyat = 'Toshkent') AND (yil = '2026' AND region = '1727')",
    );
    expect((queryMock.mock.calls[1][1] as { where: string }).where).toBe(
      "yil = '2026' AND region = '1727'",
    );
  });

  test("skips the query when access is denied", async () => {
    accessWhere = "1=0";
    expect(await getTableFacts("2026", 1727)).toEqual([]);
    expect(queryMock).not.toHaveBeenCalled();
  });

  test("reads attributes case-insensitively", async () => {
    setResult([{ DISTRICT: 5, TUMAN: "Bekobod", CROP_ID: "3", HA: 2, YLD_SUM: 4, YLD_CNT: 2, N: 2 }]);
    expect(await getTableFacts("2026", 1727)).toEqual([
      { region: 1727, viloyat: "", district: 5, tuman: "Bekobod", cropId: "3", ha: 2, yieldSum: 4, yieldCount: 2, count: 2 },
    ]);
  });
});

describe("district directory feed", () => {
  test("getTableFacts adds the region's tumans before returning, also from cache", async () => {
    await getTableFacts("2025", 1727);
    await getTableFacts("2025", 1727);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(addDistrictRowsMock).toHaveBeenCalledTimes(2);
    expect(addDistrictRowsMock.mock.calls[0][0]).toBe(1727);
    expect(addDistrictRowsMock.mock.calls[0][1]).toEqual(
      expect.arrayContaining([expect.objectContaining({ tuman: "Bekobod", district: 5 })]),
    );
  });

  test("national facts do not feed the directory", async () => {
    await getTableFacts("2025", null);
    expect(addDistrictRowsMock).not.toHaveBeenCalled();
  });

  test("ensureDistrictRows loads the region once, shared with the totals", async () => {
    await ensureDistrictRows("2025", 1727);
    await getTableFacts("2025", 1727);
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  test("a tuman opened directly costs one region query shared with its totals", async () => {
    const scope = await resolveTableScope({ yil: "2025", viloyat: "Toshkent", tuman: "Zangiota" });
    expect(scope).toEqual(expect.objectContaining({ region: 1727, district: 6 }));
    const stats = await getTableStats({ yil: "2025", viloyat: "Toshkent", tuman: "Zangiota" });
    expect(stats).not.toBeNull();
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  test("a tuman name shared with another loaded viloyat resolves inside its own viloyat", async () => {
    geoRows.push({ viloyat: "Sirdaryo", region: 1724, tuman: "Zangiota", district: 99, count: 1 });
    const scope = await resolveTableScope({ yil: "2026", viloyat: "Toshkent", tuman: "Zangiota" });
    expect(scope?.district).toBe(6);
  });

  test("a failing tuman directory does not fail the totals", async () => {
    addDistrictRowsMock.mockRejectedValueOnce(new Error("catalog down"));
    await expect(getTableFacts("2026", 1727)).resolves.toHaveLength(3);
  });

  test("an unknown tuman still resolves to null after the region was loaded", async () => {
    const scope = await resolveTableScope({ yil: "2025", viloyat: "Toshkent", tuman: "Nowhere" });
    expect(scope).toBeNull();
    expect(queryMock).toHaveBeenCalledTimes(1);
  });
});
