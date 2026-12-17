const republicMock = jest.fn();
const mappingsMock = jest.fn();

jest.mock("../gis/agri-table-data-source", () => ({
  queryAgriRepublicRows: (): Promise<unknown> => republicMock(),
  queryAgriRegionDistrictMappings: (): Promise<unknown> => mappingsMock(),
}));

import {
  addDistrictRows,
  getKnownGeoRows,
  onDistrictRows,
  resetGeoDirectory,
} from "./agri-geo-directory";

const rep = (region: number, viloyat: string, count: number, year = "2025") => ({
  year, region, viloyat, cropId: "1", ha: 1, yieldSum: 1, yieldCount: 1, count,
});

beforeEach(() => {
  resetGeoDirectory();
  republicMock.mockReset();
  mappingsMock.mockReset();
  republicMock.mockResolvedValue([rep(1, "Toshkent", 2), rep(1, "Toshkent", 3, "2024"), rep(2, "Sirdaryo", 1)]);
});

describe("geo directory", () => {
  test("builds one viloyat row per spelling from the catalog without the full list query", async () => {
    const rows = await getKnownGeoRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(expect.objectContaining({ viloyat: "Toshkent", region: 1, tuman: "", count: 5 }));
    expect(Number.isNaN(rows[0].district)).toBe(true);
    expect(mappingsMock).not.toHaveBeenCalled();
  });

  test("falls back to the full list when the catalog is unavailable or fails", async () => {
    const full = [{ viloyat: "A", region: 1, tuman: "B", district: 2, count: 1 }];
    mappingsMock.mockResolvedValue(full);
    republicMock.mockResolvedValueOnce(null);
    expect(await getKnownGeoRows()).toEqual(full);
    resetGeoDirectory();
    republicMock.mockRejectedValueOnce(new Error("x"));
    expect(await getKnownGeoRows()).toEqual(full);
  });

  test("adds district rows summed per district, one per spelling, without duplicates", async () => {
    republicMock.mockResolvedValue([rep(7, "Farg'ona", 1), rep(7, "Fargona", 1)]);
    await addDistrictRows(7, [
      { district: 5, tuman: "Marg'ilon", count: 2 },
      { district: 5, tuman: "Marg'ilon", count: 3 },
    ]);
    await addDistrictRows(7, [{ district: 5, tuman: "Marg'ilon", count: 3 }]);
    const rows = (await getKnownGeoRows()).filter((r) => r.tuman);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.viloyat).sort()).toEqual(["Farg'ona", "Fargona"]);
    expect(rows[0].count).toBe(5);
  });

  test("listener gets only the new rows and can unsubscribe", async () => {
    const seen: unknown[][] = [];
    const off = onDistrictRows((rows) => seen.push(rows));
    await addDistrictRows(1, [{ district: 5, tuman: "Bekobod", count: 1 }]);
    await addDistrictRows(1, [
      { district: 5, tuman: "Bekobod", count: 1 },
      { district: 6, tuman: "Zangiota", count: 1 },
    ]);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual([expect.objectContaining({ tuman: "Zangiota" })]);
    off();
    await addDistrictRows(1, [{ district: 9, tuman: "Yangi", count: 1 }]);
    expect(seen).toHaveLength(2);
  });

  test("same tuman name in two viloyats keeps separate rows; reset clears them", async () => {
    await addDistrictRows(1, [{ district: 5, tuman: "Markaz", count: 1 }]);
    await addDistrictRows(2, [{ district: 9, tuman: "Markaz", count: 1 }]);
    const rows = (await getKnownGeoRows()).filter((r) => r.tuman === "Markaz");
    expect(rows.map((r) => [r.region, r.district])).toEqual([[1, 5], [2, 9]]);
    resetGeoDirectory();
    expect((await getKnownGeoRows()).filter((r) => r.tuman)).toHaveLength(0);
  });

  test("ignores rows without a district code or tuman and unknown regions", async () => {
    await addDistrictRows(1, [{ district: null, tuman: "X", count: 1 }, { district: 3, tuman: "", count: 1 }]);
    await addDistrictRows(99, [{ district: 3, tuman: "Y", count: 1 }]);
    expect((await getKnownGeoRows()).filter((r) => r.tuman)).toHaveLength(0);
  });
});
