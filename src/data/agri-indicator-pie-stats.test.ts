const outStat = jest.fn();
const outStatNullable = jest.fn();

jest.mock("./agri-stats-store", () => ({
  getOutStatisticCached: (opts: Record<string, unknown>): Promise<number> => outStat(opts),
  getOutStatisticCachedNullable: (opts: Record<string, unknown>): Promise<number | null> =>
    outStatNullable(opts),
}));

import {
  queryIndicatorOutStat,
  queryIndicatorOutStatNullable,
  queryIndicatorSumMaydon,
} from "./agri-indicator-stats";

const layer = { objectIdField: "FID" } as unknown as __esri.FeatureLayer;

beforeEach(() => {
  outStat.mockReset();
  outStatNullable.mockReset();
});

describe("indicator stats", () => {
  test("queryIndicatorOutStat defaults where and output field name", async () => {
    outStat.mockResolvedValue(7);
    await expect(
      queryIndicatorOutStat({ layer, where: "", statisticType: "count", onStatisticField: "id" }),
    ).resolves.toBe(7);
    expect(outStat).toHaveBeenCalledWith({
      layer,
      where: "1=1",
      statisticType: "count",
      onStatisticField: "id",
      outStatisticFieldName: "agg",
    });
  });

  test("queryIndicatorOutStatNullable preserves null and custom out name", async () => {
    outStatNullable.mockResolvedValue(null);
    await expect(
      queryIndicatorOutStatNullable({
        layer,
        where: "a=1",
        statisticType: "avg",
        onStatisticField: "hosil",
        outStatisticFieldName: "x",
      }),
    ).resolves.toBeNull();
    expect(outStatNullable).toHaveBeenCalledWith(
      expect.objectContaining({ where: "a=1", outStatisticFieldName: "x" }),
    );
  });

  test("queryIndicatorSumMaydon rounds and maps non-finite to 0", async () => {
    outStat.mockResolvedValueOnce(10.6).mockResolvedValueOnce(NaN);
    await expect(queryIndicatorSumMaydon({ layer, where: "" })).resolves.toBe(11);
    await expect(queryIndicatorSumMaydon({ layer, where: "" })).resolves.toBe(0);
    expect(outStat).toHaveBeenCalledWith(
      expect.objectContaining({ statisticType: "sum", onStatisticField: "maydon" }),
    );
  });
});
