const mockRecord = jest.fn();
jest.mock("../../../../../gis/agri-table-data-source", () => ({
  queryAgriRecordByUniqueId: (id: string): unknown => mockRecord(id),
}));
const mockStats = jest.fn();
jest.mock("../../../../../data/agri-table-facts", () => ({
  getTableStats: (f: unknown): unknown => mockStats(f),
  resolveTableScope: (f: unknown): unknown => mockScope(f),
}));
const mockScope = jest.fn();
const mockStatusSummary = jest.fn();
jest.mock("../../../../../gis/vegetation/status/status-counts-summary", () => ({
  queryStatusCountsSummary: (p: unknown): unknown => mockStatusSummary(p),
}));
jest.mock("../../../../../gis/agri-debug-log", () => ({ agriVhIndicatorLog: jest.fn() }));

import { makeIndicatorHost } from "../../__test-utils__/indicator-host-stub";
import type { IndicatorConfig, VegetationStatsWidgetState } from "../../widget";
import { resolveSharedIndicatorValue } from "./indicator-shared-value";

const sumCfg: IndicatorConfig = { statOperation: "sum", attributeField: "maydon" };

const run = (
  state: Partial<VegetationStatsWidgetState> = {},
  config: IndicatorConfig = sumCfg,
  vhArea: number | null = null,
): Promise<number | null> => {
  const { host } = makeIndicatorHost({ selectedYil: "2025", ...state }, config, { _vhStatusAreaHa: vhArea });
  return resolveSharedIndicatorValue(host);
};

beforeEach(() => {
  jest.clearAllMocks();
  mockStats.mockResolvedValue({ sumHa: 321.5 });
  mockRecord.mockResolvedValue({ maydon: 7.25, yil: "2025" });
});

describe("resolveSharedIndicatorValue", () => {
  it("uses table stats when neither VH nor uniqueid is set", async () => {
    const value = await run({ selectedViloyat: "1727", selectedTuman: "1727220", selectedYerToifas: "A", selectedYerToifalari: ["A"] });
    expect(value).toBe(321.5);
    expect(mockStats).toHaveBeenCalledWith({ yil: "2025", viloyat: "1727", tuman: "1727220", turi: "A", turlar: ["A"] });
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it("returns null when table stats are unavailable", async () => {
    mockStats.mockResolvedValue(null);
    expect(await run()).toBeNull();
  });

  it("reads the selected polygon row for a uniqueid", async () => {
    const value = await run({ selectedUniqueid: "{abc}" });
    expect(value).toBe(7.25);
    expect(mockRecord).toHaveBeenCalledWith("{abc}");
    expect(mockStats).not.toHaveBeenCalled();
  });

  it("uses the polygon row when its crop is among the selected crops", async () => {
    mockRecord.mockResolvedValue({ maydon: 4, yil: "2025", turi: "Bugdoy" });
    expect(await run({ selectedUniqueid: "x", selectedYerToifalari: ["bugdoy"] })).toBe(4);
    expect(await run({ selectedUniqueid: "x", selectedYerToifas: "BUGDOY" })).toBe(4);
    expect(mockStats).not.toHaveBeenCalled();
  });

  it("returns the empty total without a query when the polygon crop is not selected", async () => {
    mockRecord.mockResolvedValue({ maydon: 4, yil: "2025", turi: "Paxta" });
    expect(await run({ selectedUniqueid: "x", selectedYerToifalari: ["Bugdoy"] })).toBe(0);
    expect(mockStats).not.toHaveBeenCalled();
  });

  it("returns null when the polygon row is missing or from another year", async () => {
    mockRecord.mockResolvedValueOnce(null);
    expect(await run({ selectedUniqueid: "x" })).toBeNull();
    mockRecord.mockResolvedValueOnce({ maydon: 1, yil: "2024" });
    expect(await run({ selectedUniqueid: "x" })).toBeNull();
    mockRecord.mockResolvedValueOnce({ maydon: "n/a", yil: "2025" });
    expect(await run({ selectedUniqueid: "x" })).toBeNull();
  });

  it("returns null when the polygon lookup fails", async () => {
    mockRecord.mockRejectedValueOnce(new Error("net"));
    expect(await run({ selectedUniqueid: "x" })).toBeNull();
  });

  it("uses the status bar area for an active VH without querying", async () => {
    const value = await run({ selectedVegetationStatus: "4-Past", vhUniqueids: null }, sumCfg, 19750);
    expect(value).toBe(19750);
    expect(mockStats).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it("falls back when VH is active but the bar area is missing", async () => {
    expect(await run({ selectedVegetationStatus: "4-Past" }, sumCfg, null)).toBeNull();
    expect(mockStats).not.toHaveBeenCalled();
  });

  describe("status picked before the crop (the bar is not crop-scoped)", () => {
    const state = { selectedVegetationStatus: "3-O'rta", selectedViloyat: "J", selectedTuman: "G", selectedYerToifalari: ["Bug'doy"] };
    const runVh = async (isYearSummary: boolean): Promise<number | null> => {
      const { host } = makeIndicatorHost({ selectedYil: "2026", ...state }, sumCfg, {
        _vhStatusAreaHa: null,
        _vhIsYearSummary: isYearSummary,
      });
      return resolveSharedIndicatorValue(host);
    };

    beforeEach(() => {
      mockScope.mockResolvedValue({ year: "2026", region: 1708, district: 1708209, cropIds: ["6"] });
      mockStatusSummary.mockResolvedValue({ rows: [{ ndvi_status: "orta", areaHa: 29316 }], startDate: "", endDate: "" });
    });

    it("takes the total from the shared status summary", async () => {
      expect(await runVh(true)).toBe(29316);
      expect(mockStatusSummary).toHaveBeenCalledWith({ year: 2026, region: 1708, district: 1708209, cropIds: ["6"] });
      expect(mockStats).not.toHaveBeenCalled();
    });

    it("a status without fields is 0, not a query", async () => {
      mockStatusSummary.mockResolvedValue({ rows: [{ ndvi_status: "past", areaHa: 5 }], startDate: "", endDate: "" });
      expect(await runVh(true)).toBe(0);
    });

    it("is not used for a locked day or a farmer, nor when the summary is unavailable", async () => {
      expect(await runVh(false)).toBeNull();
      expect(mockStatusSummary).not.toHaveBeenCalled();
      mockStatusSummary.mockResolvedValue(null);
      expect(await runVh(true)).toBeNull();
      mockScope.mockResolvedValue(null);
      expect(await runVh(true)).toBeNull();
    });
  });

  describe("VH with a polygon selected", () => {
    const vhState = { selectedVegetationStatus: "4-Past", selectedUniqueid: "ab-1", vhUniqueids: ["{AB-1}", "cd-2"] };

    it("uses the loaded record when the field is in the status list", async () => {
      expect(await run(vhState, sumCfg, 5)).toBe(7.25);
      expect(mockRecord).toHaveBeenCalledWith("ab-1");
    });

    it("matches braced and upper-case ids", async () => {
      expect(await run({ ...vhState, selectedUniqueid: "{CD-2}" }, sumCfg, 5)).toBe(7.25);
    });

    it("returns 0 without a record lookup when the field is not in the list", async () => {
      expect(await run({ ...vhState, selectedUniqueid: "zz-9" }, sumCfg, 5)).toBe(0);
      expect(mockRecord).not.toHaveBeenCalled();
    });

    it("returns null while the id list is pending", async () => {
      expect(await run({ ...vhState, vhUniqueids: null }, sumCfg, 5)).toBeNull();
      expect(mockRecord).not.toHaveBeenCalled();
    });

    it("returns 0 when the record crop is not a selected crop", async () => {
      mockRecord.mockResolvedValue({ maydon: 4, yil: "2025", turi: "Paxta" });
      expect(await run({ ...vhState, selectedYerToifalari: ["Bugdoy"] }, sumCfg, 5)).toBe(0);
    });
  });

  it.each<[string, Partial<VegetationStatsWidgetState>, IndicatorConfig]>([
    ["count operation", {}, { statOperation: "count", attributeField: "maydon" }],
    ["other field", {}, { statOperation: "sum", attributeField: "yld" }],
    ["group by", {}, { ...sumCfg, groupByField: "turi" }],
    ["custom filter expression", {}, { ...sumCfg, filterExpression: "x > 1" }],
    ["custom tur field", {}, { ...sumCfg, yerToifasField: "tur" }],
    ["crop selected", { selectedCropType: "Bugdoy" }, sumCfg],
    ["no year", { selectedYil: "" }, sumCfg],
  ])("falls back for %s", async (_name, state, config) => {
    expect(await run(state, config, 5)).toBeNull();
    expect(mockStats).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it("accepts empty and 1=1 filter expressions and the default turi field", async () => {
    expect(await run({}, { ...sumCfg, filterExpression: " 1=1 ", yerToifasField: "turi" })).toBe(321.5);
    expect(await run({}, { ...sumCfg, filterExpression: "" })).toBe(321.5);
  });
});
