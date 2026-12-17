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
  fieldStatusByIdsCache,
  fieldStatusIdsCache,
  queryFieldStatusByIds,
  queryFieldStatusUniqueIds,
} from "./field-status-summary";

const BASE = { year: 2025, ndviStatus: "yaxshi" };
const rows = (ids: string[], start = 1) => ({
  data: {
    features: ids.map((uniqueid, i) => ({
      attributes: { uniqueid, objectid: start + i },
    })),
  },
});

beforeEach(() => {
  esriRequestMock.mockReset();
  getAccessWhereMock.mockReset();
  getAccessWhereMock.mockReturnValue("1=1");
  fieldStatusIdsCache.clear();
  fieldStatusByIdsCache.clear();
  localStorage.clear();
  clearAgriPersistentCache();
});

describe("queryFieldStatusUniqueIds", () => {
  test("builds where for region, district and crops", async () => {
    esriRequestMock.mockResolvedValue(rows(["a"]));
    await queryFieldStatusUniqueIds({
      ...BASE,
      region: 3,
      district: 12,
      cropIds: [" a ", "b", "a"],
    });
    const call = esriRequestMock.mock.calls[0];
    expect(call[0]).toMatch(/\/query$/);
    expect(call[1].query.where).toBe(
      "(year = 2025 AND status_code = 2 AND region_id='3' AND district_id='12' AND crop_id IN ('a','b')) AND objectid > -1",
    );
    expect(call[1].query.orderByFields).toBe("objectid ASC");
    expect(call[1].query.resultType).toBe("standard");
    expect(call[1].query).not.toHaveProperty("resultRecordCount");
  });
  test("5,685 rows come in one request", async () => {
    const ids = Array.from({ length: 5685 }, (_, i) => `id${i}`);
    esriRequestMock.mockResolvedValue(rows(ids));
    const res = await queryFieldStatusUniqueIds(BASE);
    expect(esriRequestMock).toHaveBeenCalledTimes(1);
    expect(res).toHaveLength(5685);
  });
  test("32,000 + 10 rows take two requests", async () => {
    const first = Array.from({ length: 32000 }, (_, i) => `id${i}`);
    esriRequestMock
      .mockResolvedValueOnce({ data: { ...rows(first).data, exceededTransferLimit: true } })
      .mockResolvedValueOnce(rows(Array.from({ length: 10 }, (_, i) => `x${i}`), 32001));
    const res = await queryFieldStatusUniqueIds(BASE);
    expect(esriRequestMock).toHaveBeenCalledTimes(2);
    expect(res).toHaveLength(32010);
  });
  test("stops when objectid does not advance", async () => {
    esriRequestMock.mockResolvedValue({
      data: { ...rows(["a"], 5).data, exceededTransferLimit: true },
    });
    await queryFieldStatusUniqueIds(BASE);
    expect(esriRequestMock.mock.calls.length).toBeLessThanOrEqual(2);
  });
  test("single crop uses equality", async () => {
    esriRequestMock.mockResolvedValue(rows([]));
    await queryFieldStatusUniqueIds({ ...BASE, cropIds: ["5"] });
    expect(esriRequestMock.mock.calls[0][1].query.where).toContain("crop_id='5'");
  });
  test("unknown status returns null without request", async () => {
    expect(await queryFieldStatusUniqueIds({ ...BASE, ndviStatus: "zzz" })).toBeNull();
    expect(esriRequestMock).not.toHaveBeenCalled();
  });
  test("status is lowercased and trimmed", async () => {
    esriRequestMock.mockResolvedValue(rows(["a"]));
    await queryFieldStatusUniqueIds({ ...BASE, ndviStatus: " PAST " });
    expect(esriRequestMock.mock.calls[0][1].query.where).toContain("status_code = 4");
  });
  test("invalid year returns null without request", async () => {
    expect(await queryFieldStatusUniqueIds({ ...BASE, year: 1800 })).toBeNull();
    expect(await queryFieldStatusUniqueIds({ ...BASE, year: 2025.5 })).toBeNull();
    expect(esriRequestMock).not.toHaveBeenCalled();
  });
  test("access 1=0 returns empty without request", async () => {
    getAccessWhereMock.mockReturnValue("1=0");
    expect(await queryFieldStatusUniqueIds(BASE)).toEqual([]);
    expect(esriRequestMock).not.toHaveBeenCalled();
  });
  test("access with unknown field returns null", async () => {
    getAccessWhereMock.mockReturnValue("turi='x'");
    expect(await queryFieldStatusUniqueIds(BASE)).toBeNull();
  });
  test("pages by objectid and dedupes ids", async () => {
    const first = Array.from({ length: 2000 }, (_, i) => `{ID-${i}}`);
    esriRequestMock
      .mockResolvedValueOnce({ data: { ...rows(first).data, exceededTransferLimit: true } })
      .mockResolvedValueOnce(rows(["id-0", " ", "new1", "new2"], 2001));
    const res = await queryFieldStatusUniqueIds(BASE);
    expect(esriRequestMock).toHaveBeenCalledTimes(2);
    expect(esriRequestMock.mock.calls[1][1].query.where).toContain("objectid > 2000");
    expect(res).toHaveLength(2002);
    expect(res?.[0]).toBe("{ID-0}");
    expect(res).toContain("new2");
  });
  test("data.error returns null and is not cached", async () => {
    esriRequestMock.mockResolvedValue({ data: { error: { message: "boom" } } });
    expect(await queryFieldStatusUniqueIds(BASE)).toBeNull();
    expect(await queryFieldStatusUniqueIds(BASE)).toBeNull();
    expect(esriRequestMock).toHaveBeenCalledTimes(2);
  });
  test("zero rows returns empty array", async () => {
    esriRequestMock.mockResolvedValue({ data: { features: [] } });
    expect(await queryFieldStatusUniqueIds(BASE)).toEqual([]);
  });
});

describe("queryFieldStatusByIds", () => {
  const statusRows = (pairs: Array<[string, number]>) => ({
    data: {
      features: pairs.map(([uniqueid, status_code]) => ({
        attributes: { uniqueid, status_code },
      })),
    },
  });

  test("posts one query for year and ids and maps rows", async () => {
    esriRequestMock.mockResolvedValue(statusRows([["a", 1], ["b", 4]]));
    const res = await queryFieldStatusByIds(2025, ["a", "b", "a"], "farmer-1");
    expect(esriRequestMock).toHaveBeenCalledTimes(1);
    const [url, options] = esriRequestMock.mock.calls[0];
    expect(url).toMatch(/\/query$/);
    expect(options.method).toBe("post");
    expect(options.query.where).toBe("year = 2025 AND uniqueid IN ('a','b')");
    expect(options.query.outFields).toBe("uniqueid,status_code");
    expect(res).toEqual([
      { uniqueid: "a", statusCode: 1 },
      { uniqueid: "b", statusCode: 4 },
    ]);
  });

  test("splits ids into chunks of 5000 and asks for standard results", async () => {
    esriRequestMock.mockResolvedValue(statusRows([]));
    const ids = Array.from({ length: 12000 }, (_, i) => `id${i}`);
    await queryFieldStatusByIds(2025, ids, "big");
    expect(esriRequestMock).toHaveBeenCalledTimes(3);
    expect(esriRequestMock.mock.calls[0][1].query.resultType).toBe("standard");
  });

  test("1,500 ids go in one request", async () => {
    esriRequestMock.mockResolvedValue(statusRows([]));
    await queryFieldStatusByIds(2025, Array.from({ length: 1500 }, (_, i) => `id${i}`), "m");
    expect(esriRequestMock).toHaveBeenCalledTimes(1);
  });

  test("splits a chunk in half when the answer exceeds the limit", async () => {
    esriRequestMock
      .mockResolvedValueOnce({ data: { features: [], exceededTransferLimit: true } })
      .mockResolvedValueOnce(statusRows([["a", 1]]))
      .mockResolvedValueOnce(statusRows([["c", 2]]));
    const res = await queryFieldStatusByIds(2025, ["a", "b", "c", "d"], "s");
    expect(esriRequestMock).toHaveBeenCalledTimes(3);
    expect(res).toEqual([
      { uniqueid: "a", statusCode: 1 },
      { uniqueid: "c", statusCode: 2 },
    ]);
  });

  test("does not loop when a single id keeps exceeding", async () => {
    esriRequestMock.mockResolvedValue({
      data: { features: [{ attributes: { uniqueid: "a", status_code: 1 } }], exceededTransferLimit: true },
    });
    await queryFieldStatusByIds(2025, ["a"], "one");
    expect(esriRequestMock).toHaveBeenCalledTimes(1);
  });

  test("caches by the farmer key", async () => {
    esriRequestMock.mockResolvedValue(statusRows([["a", 2]]));
    await queryFieldStatusByIds(2025, ["a"], "k");
    await queryFieldStatusByIds(2025, ["a"], "k");
    expect(esriRequestMock).toHaveBeenCalledTimes(1);
    await queryFieldStatusByIds(2025, ["a"], "other");
    expect(esriRequestMock).toHaveBeenCalledTimes(2);
  });

  test("returns null on a service error and does not cache it", async () => {
    esriRequestMock.mockResolvedValue({ data: { error: { message: "boom" } } });
    expect(await queryFieldStatusByIds(2025, ["a"], "k")).toBeNull();
    expect(await queryFieldStatusByIds(2025, ["a"], "k")).toBeNull();
    expect(esriRequestMock).toHaveBeenCalledTimes(2);
  });

  test("returns null for an invalid year and empty for no ids or denied access", async () => {
    expect(await queryFieldStatusByIds(1800, ["a"], "k")).toBeNull();
    expect(await queryFieldStatusByIds(2025, [], "k")).toEqual([]);
    getAccessWhereMock.mockReturnValue("1=0");
    expect(await queryFieldStatusByIds(2025, ["a"], "k")).toEqual([]);
    expect(esriRequestMock).not.toHaveBeenCalled();
  });
});
