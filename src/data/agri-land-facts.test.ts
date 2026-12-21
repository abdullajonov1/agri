const queryMock = jest.fn();
let accessWhere = "1=1";

jest.mock("./agri-query-gateway", () => ({
  dedupedQueryFeatures: (layer: unknown, spec: Record<string, unknown>): Promise<unknown> =>
    queryMock(layer, spec),
}));
jest.mock("../shared/agri-access-config", () => ({
  getAccessWhere: jest.fn(() => accessWhere),
  combineAccessWhere: jest.fn((where: string): string => `(${accessWhere}) AND (${where})`),
}));
jest.mock("../gis/agri-reserve-land-data-source", () => ({
  getAgriReserveLandLayer: jest.fn(() =>
    Promise.resolve({ layer: { url: "https://example.test/Reserve/0", fields: [] }, fields: [] }),
  ),
}));
jest.mock("../gis/agri-unused-land-data-source", () => ({
  getAgriUnusedLandLayer: jest.fn(() =>
    Promise.resolve({
      layer: { url: "https://example.test/Unused/0", fields: [{ name: "yil", type: "small-integer" }] },
      fields: [],
    }),
  ),
}));
jest.mock("../gis/agri-table-data-source", () => ({
  getAgriTableDataLayer: jest.fn(),
}));
jest.mock("./agri-bootstrap", () => ({
  getAgriDashboardBootstrap: jest.fn(() =>
    Promise.resolve({
      regionDistrictRows: [
        { viloyat: "Toshkent", region: 1727, tuman: "Bekobod", district: 5, count: 1 },
        { viloyat: "Sirdaryo", region: 1724, tuman: "Guliston", district: 3, count: 1 },
      ],
      turiCropRows: [],
    }),
  ),
}));

import { clearAgriStatsStoreCache } from "./agri-stats-store";
import { resetStatsQueryScheduler } from "./agri-query-scheduler";
import {
  getLandFacts,
  getLandScope,
  selectLandCropRows,
  getLandShapeCount,
  selectLandRegionRows,
  selectLandShapeCount,
  selectLandSum,
  type LandFactRow,
} from "./agri-land-facts";

const RESERVE = [
  { region: 1727, district: 5, tuman: "Bekobod", turi: "Bug‘doy", crop_id: "Bug‘doy", ha: 10, n: 3 },
  { region: 1727, district: 5, tuman: "Bekobod", turi: "Paxta", crop_id: "Paxta", ha: 5, n: 3 },
  { region: 1727, district: 6, tuman: "Zangiota", turi: "Paxta", crop_id: "Paxta", ha: 1, n: 3 },
  { region: 1724, district: 3, tuman: "Guliston", turi: "Paxta", crop_id: "Paxta", ha: 4, n: 3 },
];

function setResult(rows: Array<Record<string, unknown>>): void {
  queryMock.mockResolvedValue({ features: rows.map((attributes) => ({ attributes })) });
}

beforeEach(() => {
  queryMock.mockReset();
  accessWhere = "1=1";
  localStorage.clear();
  clearAgriStatsStoreCache();
  resetStatsQueryScheduler();
  setResult(RESERVE);
});

describe("getLandFacts", () => {
  test("one query serves region, district and crop selections", async () => {
    const rows = (await getLandFacts("reserve", "2026")) as LandFactRow[];
    await getLandFacts("reserve", "2026");

    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(selectLandSum(rows, {})).toBe(20);
    expect(selectLandSum(rows, { region: 1727 })).toBe(16);
    expect(selectLandSum(rows, { region: 1727, district: 5 })).toBe(15);
    expect(selectLandSum(rows, { region: 1727, district: 5, turlar: ["Bug'doy"] })).toBe(10);
    expect(selectLandSum(rows, { region: 1727, turlar: ["Nope"] })).toBeNull();
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  test("builds reserve where and grouping", async () => {
    await getLandFacts("reserve", "2026");
    const spec = queryMock.mock.calls[0][1] as Record<string, unknown>;
    expect(spec.where).toBe("yil LIKE '2026%'");
    expect(spec.groupByFieldsForStatistics).toEqual(["region", "district", "tuman", "turi", "crop_id"]);
  });

  test("unused kind is queried separately, by numeric year field", async () => {
    await getLandFacts("reserve", "2026");
    setResult([{ region: 1727, district: 5, tuman: "Bekobod", ha: 7 }]);
    const unused = await getLandFacts("unused", "2026");
    const spec = queryMock.mock.calls[1][1] as Record<string, unknown>;

    expect(queryMock).toHaveBeenCalledTimes(2);
    expect(spec.where).toBe("yil = 2026");
    expect(spec.groupByFieldsForStatistics).toEqual(["region", "district", "tuman"]);
    expect(unused).toEqual([{ region: 1727, district: 5, tuman: "Bekobod", turi: "", cropId: "", ha: 7, n: 0 }]);
  });

  test("returns [] without a query when access is denied or year missing", async () => {
    expect(await getLandFacts("reserve", "")).toEqual([]);
    accessWhere = "1=0";
    expect(await getLandFacts("reserve", "2026")).toEqual([]);
    expect(queryMock).not.toHaveBeenCalled();
  });

  test("returns null when the server row limit is reached", async () => {
    setResult(Array.from({ length: 2000 }, (_, i) => ({ region: 1, district: i, tuman: `t${i}`, turi: "", crop_id: "", ha: 1 })));
    expect(await getLandFacts("reserve", "2026")).toBeNull();
  });
});

describe("selectors", () => {
  const rows: LandFactRow[] = RESERVE.map((r) => ({
    region: r.region, district: r.district, tuman: r.tuman, turi: r.turi, cropId: r.crop_id, ha: r.ha, n: r.n,
  }));

  test("region rows group by region code, spelling variants give one total", () => {
    const variants: LandFactRow[] = [
      { region: 1727, district: 5, tuman: "Bekobod", turi: "", cropId: "", ha: 3, n: 1 },
      { region: 1727, district: 6, tuman: "Zangiota", turi: "", cropId: "", ha: 2, n: 1 },
    ];
    const out = selectLandRegionRows(variants, { regionNames: { 1727: "Toshkent" } });
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]).toMatchObject({ maydon: 5 });
    expect(out.totalArea).toBe(5);
  });

  test("region rows list districts when a region is chosen", () => {
    const out = selectLandRegionRows(rows, { region: 1727 });
    expect(out.rows.map((r) => r.maydon)).toEqual([15, 1]);
    expect(out.totalArea).toBe(16);
  });

  test("crop rows aggregate by crop within scope", () => {
    expect(selectLandCropRows(rows, { region: 1727, district: 5 })).toEqual([
      { cropId: "Bug‘doy", turi: "Bug‘doy", ha: 10 },
      { cropId: "Paxta", turi: "Paxta", ha: 5 },
    ]);
  });
});

describe("shape counts", () => {
  test("the grouped query also counts shapes, no extra request", async () => {
    await getLandFacts("reserve", "2026");
    const spec = queryMock.mock.calls[0][1] as { outStatistics: unknown[] };
    expect(spec.outStatistics).toContainEqual({
      statisticType: "count", onStatisticField: "objectid", outStatisticFieldName: "n",
    });
  });

  test("counts for viloyat and tuman by name or code, null when unknown", async () => {
    const before = queryMock.mock.calls.length;
    expect(await getLandShapeCount("reserve", { yil: "2026", viloyat: "Toshkent" })).toBe(9);
    expect(await getLandShapeCount("reserve", { yil: "2026", viloyat: "Toshkent", tuman: "Bekobod" })).toBe(6);
    expect(await getLandShapeCount("reserve", { yil: "2026", viloyat: "Nowhere" })).toBeNull();
    expect(queryMock.mock.calls.length - before).toBe(1);
    expect(selectLandShapeCount([], { region: 1 })).toBeNull();
  });
});

describe("getLandScope", () => {
  test("resolves region and district without failing on crops", async () => {
    expect(
      await getLandScope({ yil: "2026", viloyat: "Toshkent", tuman: "Bekobod", turi: "Unknown" }),
    ).toMatchObject({ year: "2026", region: 1727, district: 5 });
    expect(await getLandScope({ yil: "x" })).toBeNull();
  });
});
