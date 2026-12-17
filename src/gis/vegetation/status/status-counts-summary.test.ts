const esriRequestMock = jest.fn();
const getAccessWhereMock = jest.fn((): string => "1=1");

jest.mock("jimu-core", () => ({
  getAppStore: () => ({ getState: (): { user: null } => ({ user: null }) }),
}));
jest.mock("jimu-arcgis", () => ({
  loadArcGISJSAPIModules: () => Promise.resolve([esriRequestMock]),
}));
jest.mock("../../../shared/agri-access-config", () => ({
  getAccessWhere: () => getAccessWhereMock(),
}));

import { clearAgriPersistentCache } from "../../../data/agri-persistent-cache";
import {
  buildStatusCountsWhere,
  mapStatusCountRows,
  queryStatusCountsSummary,
  statusCountsRegionCache,
  statusCountsSummaryCache,
} from "./status-counts-summary";

const BASE = { year: 2025 };

beforeEach(() => {
  esriRequestMock.mockReset();
  getAccessWhereMock.mockReset();
  getAccessWhereMock.mockReturnValue("1=1");
  statusCountsSummaryCache.clear();
  statusCountsRegionCache.clear();
  localStorage.clear();
  clearAgriPersistentCache();
});

describe("buildStatusCountsWhere", () => {
  test("republic uses only the year", () => {
    expect(buildStatusCountsWhere(BASE)).toBe("year = 2025");
  });
  test("region and district", () => {
    expect(buildStatusCountsWhere({ ...BASE, region: 3, district: 12 })).toBe(
      "year = 2025 AND region_id='3' AND district_id='12'",
    );
  });
  test("single crop is trimmed", () => {
    expect(buildStatusCountsWhere({ ...BASE, cropIds: [" 5 "] })).toBe(
      "year = 2025 AND crop_id='5'",
    );
  });
  test("multi crop is deduped", () => {
    expect(buildStatusCountsWhere({ ...BASE, cropIds: ["a", "b", "a", " "] })).toBe(
      "year = 2025 AND crop_id IN ('a','b')",
    );
  });
  test("invalid year returns null", () => {
    expect(buildStatusCountsWhere({ year: 1800 })).toBeNull();
    expect(buildStatusCountsWhere({ year: 2025.5 })).toBeNull();
    expect(buildStatusCountsWhere({ year: Number.NaN })).toBeNull();
  });
  test("combines translated access", () => {
    getAccessWhereMock.mockReturnValue("region='1'");
    expect(buildStatusCountsWhere(BASE)).toBe("(region_id='1') AND (year = 2025)");
  });
  test("access 1=0 returns 1=0", () => {
    getAccessWhereMock.mockReturnValue("1=0");
    expect(buildStatusCountsWhere(BASE)).toBe("1=0");
  });
  test("access with unknown field returns null", () => {
    getAccessWhereMock.mockReturnValue("turi='x'");
    expect(buildStatusCountsWhere(BASE)).toBeNull();
  });
});

describe("mapStatusCountRows", () => {
  test("maps codes 1..4 and skips unknown codes without mutation", () => {
    const input = [
      { status_code: 1, field_count_sum: 5, area_ha_sum: 10.5 },
      { status_code: 2, field_count_sum: 4, area_ha_sum: 8 },
      { status_code: 3, field_count_sum: 3, area_ha_sum: 6 },
      { status_code: 4, field_count_sum: 2, area_ha_sum: 4 },
      { status_code: 0, field_count_sum: 9, area_ha_sum: 9 },
    ];
    const copy = JSON.parse(JSON.stringify(input));
    const out = mapStatusCountRows(input);
    expect(out).toEqual([
      { ndvi_status: "juda_yaxshi", count: 5, areaHa: 10.5, uniqueIds: [] },
      { ndvi_status: "yaxshi", count: 4, areaHa: 8, uniqueIds: [] },
      { ndvi_status: "orta", count: 3, areaHa: 6, uniqueIds: [] },
      { ndvi_status: "past", count: 2, areaHa: 4, uniqueIds: [] },
    ]);
    expect(input).toEqual(copy);
  });
});

describe("queryStatusCountsSummary", () => {
  const ok = {
    data: {
      features: [
        { attributes: { status_code: 2, field_count_sum: 4, area_ha_sum: 8 } },
      ],
    },
  };
  test("returns mapped rows on success", async () => {
    esriRequestMock.mockResolvedValue(ok);
    const res = await queryStatusCountsSummary(BASE);
    expect(res).toEqual({
      rows: [{ ndvi_status: "yaxshi", count: 4, areaHa: 8, uniqueIds: [] }],
      startDate: "",
      endDate: "",
    });
    expect(esriRequestMock.mock.calls[0][0]).toMatch(/\/query$/);
    expect(esriRequestMock.mock.calls[0][1].query.groupByFieldsForStatistics).toBe(
      "status_code",
    );
  });
  test("data.error returns null and is not cached", async () => {
    esriRequestMock.mockResolvedValue({ data: { error: { message: "boom" } } });
    expect(await queryStatusCountsSummary(BASE)).toBeNull();
    expect(await queryStatusCountsSummary(BASE)).toBeNull();
    expect(esriRequestMock).toHaveBeenCalledTimes(2);
  });
  test("zero features is a successful empty answer (no fallback)", async () => {
    esriRequestMock.mockResolvedValue({ data: { features: [] } });
    expect(await queryStatusCountsSummary(BASE)).toEqual({
      rows: [],
      startDate: "",
      endDate: "",
    });
    expect(esriRequestMock).toHaveBeenCalledTimes(1);
  });
  test("region with zero rows is empty after a single request", async () => {
    esriRequestMock.mockResolvedValue({ data: { features: [] } });
    const res = await queryStatusCountsSummary({ ...BASE, region: 3 });
    expect(res).toEqual({ rows: [], startDate: "", endDate: "" });
    expect(esriRequestMock).toHaveBeenCalledTimes(1);
  });
  test("region error returns null", async () => {
    esriRequestMock.mockRejectedValue(new Error("net"));
    expect(await queryStatusCountsSummary({ ...BASE, region: 3 })).toBeNull();
  });
});

describe("queryStatusCountsSummary region grouping", () => {
  const row = (d: string, c: string, s: number, n: number, a: number) => ({
    attributes: {
      district_id: d,
      crop_id: c,
      status_code: s,
      field_count_sum: n,
      area_ha_sum: a,
    },
  });
  const features = [
    row("11", "10", 1, 2, 20),
    row("11", "20", 1, 3, 30),
    row("11", "10", 2, 1, 5),
    row("12", "10", 1, 4, 40),
    row("12", "20", 2, 6, 60),
  ];
  test("region, district and crop share one request", async () => {
    esriRequestMock.mockResolvedValue({ data: { features } });
    const region = await queryStatusCountsSummary({ ...BASE, region: 1 });
    const district = await queryStatusCountsSummary({ ...BASE, region: 1, district: 11 });
    const crop = await queryStatusCountsSummary({
      ...BASE,
      region: 1,
      district: 11,
      cropIds: ["10"],
    });
    expect(esriRequestMock).toHaveBeenCalledTimes(1);
    expect(esriRequestMock.mock.calls[0][1].query.groupByFieldsForStatistics).toBe(
      "district_id,crop_id,status_code",
    );
    expect(region?.rows).toEqual([
      { ndvi_status: "juda_yaxshi", count: 9, areaHa: 90, uniqueIds: [] },
      { ndvi_status: "yaxshi", count: 7, areaHa: 65, uniqueIds: [] },
    ]);
    expect(district?.rows).toEqual([
      { ndvi_status: "juda_yaxshi", count: 5, areaHa: 50, uniqueIds: [] },
      { ndvi_status: "yaxshi", count: 1, areaHa: 5, uniqueIds: [] },
    ]);
    expect(crop?.rows).toEqual([
      { ndvi_status: "juda_yaxshi", count: 2, areaHa: 20, uniqueIds: [] },
      { ndvi_status: "yaxshi", count: 1, areaHa: 5, uniqueIds: [] },
    ]);
  });
  test("2000 or more rows fall back to the exact query", async () => {
    const many = Array.from({ length: 2000 }, (_, i) => row("11", String(i), 1, 1, 1));
    esriRequestMock
      .mockResolvedValueOnce({ data: { features: many } })
      .mockResolvedValueOnce({
        data: {
          features: [{ attributes: { status_code: 3, field_count_sum: 1, area_ha_sum: 2 } }],
        },
      });
    const res = await queryStatusCountsSummary({ ...BASE, region: 1, district: 11 });
    expect(esriRequestMock).toHaveBeenCalledTimes(2);
    expect(esriRequestMock.mock.calls[1][1].query.groupByFieldsForStatistics).toBe(
      "status_code",
    );
    expect(res?.rows).toEqual([
      { ndvi_status: "orta", count: 1, areaHa: 2, uniqueIds: [] },
    ]);
  });
  test("access 1=0 returns empty rows without request", async () => {
    getAccessWhereMock.mockReturnValue("1=0");
    expect(await queryStatusCountsSummary(BASE)).toEqual({
      rows: [],
      startDate: "",
      endDate: "",
    });
    expect(esriRequestMock).not.toHaveBeenCalled();
  });
  test("invalid year returns null without request", async () => {
    expect(await queryStatusCountsSummary({ year: 1 })).toBeNull();
    expect(esriRequestMock).not.toHaveBeenCalled();
  });
});
