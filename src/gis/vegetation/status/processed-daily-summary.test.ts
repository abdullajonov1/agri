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

import { queryProcessedDailySummary } from "./processed-daily-summary";

const NOW = Date.UTC(2026, 11, 18, 10, 0); // 15:00 Tashkent, 2026-12-18
const day = (y: number, m: number, d: number): number => Date.UTC(y, m - 1, d);
const respond = (
  rows: Array<Record<string, unknown>>,
  extra: Record<string, unknown> = {},
): void => {
  esriRequestMock.mockResolvedValue({
    data: { features: rows.map((attributes) => ({ attributes })), ...extra },
  });
};

beforeEach(() => {
  esriRequestMock.mockReset();
  getAccessWhereMock.mockReset();
  getAccessWhereMock.mockReturnValue("1=1");
});

describe("queryProcessedDailySummary", () => {
  test("sends one request with the 14-day Tashkent window", async () => {
    respond([{ day: day(2026, 12, 18), region: "1703", field_count: 3 }]);
    await queryProcessedDailySummary(5, NOW);
    expect(esriRequestMock).toHaveBeenCalledTimes(1);
    const [url, opts] = esriRequestMock.mock.calls[0];
    expect(url).toContain("agri_processed_daily/MapServer/0/query");
    expect(opts.query).toMatchObject({
      f: "json",
      where: "day >= TIMESTAMP '2026-12-04 00:00:00'",
      outFields: "day,region,field_count",
      orderByFields: "day DESC",
      returnGeometry: false,
      resultRecordCount: 2000,
    });
  });

  test("uses Tashkent day near UTC midnight", async () => {
    respond([{ day: day(2026, 12, 18), region: "1", field_count: 1 }]);
    await queryProcessedDailySummary(1, Date.UTC(2026, 11, 17, 20, 0)); // 01:00 on 18th
    expect(esriRequestMock.mock.calls[0][1].query.where).toContain("'2026-12-04 00:00:00'");
  });

  test("maps epoch and string days, skips invalid", async () => {
    respond([
      { day: day(2026, 12, 18), region: "1703", field_count: 2 },
      { day: "2026-12-18T00:00:00Z", region: "1724", field_count: 5 },
      { day: "garbage", region: "1730", field_count: 9 },
    ]);
    const out = await queryProcessedDailySummary(1, NOW);
    expect(out).toEqual([
      {
        date: "2026-12-18",
        regions: [
          { regionCode: "1724", fieldCount: 5 },
          { regionCode: "1703", fieldCount: 2 },
        ],
        totalFields: 7,
      },
    ]);
  });

  test("builds a window ending at the latest day including empty days", async () => {
    respond([
      { day: day(2026, 12, 17), region: "1703", field_count: 1550 },
      { day: day(2026, 12, 14), region: "1703", field_count: 10 },
    ]);
    const out = await queryProcessedDailySummary(5, NOW);
    expect(out?.map((g) => g.date)).toEqual([
      "2026-12-17",
      "2026-12-16",
      "2026-12-15",
      "2026-12-14",
      "2026-12-13",
    ]);
    expect(out?.[1]).toEqual({ date: "2026-12-16", regions: [], totalFields: 0 });
    expect(out?.[0].totalFields).toBe(1550);
  });

  test("sorts by count desc then region asc, drops zero counts, trims region", async () => {
    respond([
      { day: day(2026, 12, 18), region: " 1730 ", field_count: 4 },
      { day: day(2026, 12, 18), region: "1703", field_count: 4 },
      { day: day(2026, 12, 18), region: "1724", field_count: 0 },
      { day: day(2026, 12, 18), region: "1735", field_count: 9 },
    ]);
    const out = await queryProcessedDailySummary(1, NOW);
    expect(out?.[0].regions.map((r) => r.regionCode)).toEqual(["1735", "1703", "1730"]);
    expect(out?.[0].totalFields).toBe(17);
  });

  test("access 1=0 returns [] without a request", async () => {
    getAccessWhereMock.mockReturnValue("1=0");
    await expect(queryProcessedDailySummary(5, NOW)).resolves.toEqual([]);
    expect(esriRequestMock).not.toHaveBeenCalled();
  });

  test("empty access sends the request", async () => {
    getAccessWhereMock.mockReturnValue("");
    respond([{ day: day(2026, 12, 18), region: "1", field_count: 1 }]);
    await expect(queryProcessedDailySummary(1, NOW)).resolves.not.toBeNull();
  });

  test("other access returns null without a request", async () => {
    getAccessWhereMock.mockReturnValue("region='1'");
    await expect(queryProcessedDailySummary(5, NOW)).resolves.toBeNull();
    expect(esriRequestMock).not.toHaveBeenCalled();
  });

  test("returns null on request failure, error body, empty rows or transfer limit", async () => {
    esriRequestMock.mockRejectedValue(new Error("boom"));
    await expect(queryProcessedDailySummary(5, NOW)).resolves.toBeNull();
    esriRequestMock.mockResolvedValue({ data: { error: { message: "bad" } } });
    await expect(queryProcessedDailySummary(5, NOW)).resolves.toBeNull();
    respond([]);
    await expect(queryProcessedDailySummary(5, NOW)).resolves.toBeNull();
    respond([{ day: day(2026, 12, 18), region: "1", field_count: 1 }], {
      exceededTransferLimit: true,
    });
    await expect(queryProcessedDailySummary(5, NOW)).resolves.toBeNull();
  });
});
