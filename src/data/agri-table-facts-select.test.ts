import {
  selectCropRows,
  selectRegionRows,
  selectTableStats,
  type TableFactRow,
} from "./agri-table-facts-select";

function row(p: Partial<TableFactRow>): TableFactRow {
  return {
    region: 1727,
    viloyat: "Toshkent",
    district: 1,
    tuman: "Bekobod",
    cropId: "10",
    ha: 0,
    yieldSum: 0,
    yieldCount: 0,
    count: 0,
    ...p,
  };
}

const ROWS: TableFactRow[] = [
  row({ district: 1, cropId: "10", ha: 5, yieldSum: 40, yieldCount: 2, count: 3 }),
  row({ district: 1, cropId: "20", ha: 3, yieldSum: 0, yieldCount: 0, count: 1 }),
  row({ district: 2, tuman: "Zangiota", cropId: "10", ha: 2, yieldSum: 20, yieldCount: 2, count: 2 }),
];

describe("selectTableStats", () => {
  test("sums everything without options", () => {
    expect(selectTableStats(ROWS, {})).toEqual({ sumHa: 10, avgYield: 15, count: 6 });
  });

  test("filters by district and crop ids", () => {
    expect(selectTableStats(ROWS, { district: 1, cropIds: ["10"] })).toEqual({
      sumHa: 5,
      avgYield: 20,
      count: 3,
    });
  });

  test("returns null average when no yield rows", () => {
    expect(selectTableStats(ROWS, { cropIds: ["20"] })).toEqual({
      sumHa: 3,
      avgYield: null,
      count: 1,
    });
  });

  test("returns zeros when nothing matches", () => {
    expect(selectTableStats(ROWS, { district: 99 })).toEqual({
      sumHa: 0,
      avgYield: null,
      count: 0,
    });
  });
});

describe("selectCropRows", () => {
  test("totals crops sorted desc and honours district", () => {
    expect(selectCropRows(ROWS, {})).toEqual([
      { key: "10", value: 7 },
      { key: "20", value: 3 },
    ]);
    expect(selectCropRows(ROWS, { district: 2 })).toEqual([{ key: "10", value: 2 }]);
  });

  test("drops non-positive crops", () => {
    expect(selectCropRows([row({ ha: 0 })], {})).toEqual([]);
  });
});

describe("selectRegionRows", () => {
  test("merges spelling variants of one region code", () => {
    const rows = [
      row({ region: 1727, viloyat: "Toshkent", cropId: "10", ha: 5 }),
      row({ region: 1727, viloyat: "Toshkent v.", cropId: "20", ha: 2 }),
      row({ region: 1730, viloyat: "Sirdaryo", ha: 3 }),
    ];
    const out = selectRegionRows(rows, "viloyat");
    expect(out.totalArea).toBe(10);
    expect(out.rows.map((r) => [r.name, r.maydon])).toEqual([
      ["Toshkent", 7],
      ["Sirdaryo", 3],
    ]);
    expect(out.rows[0].percentage).toBeCloseTo(70);
  });

  test("groups by tuman code in tuman view", () => {
    const out = selectRegionRows(ROWS, "tuman");
    expect(out.rows.map((r) => [r.name, r.maydon])).toEqual([
      ["Bekobod", 8],
      ["Zangiota", 2],
    ]);
  });
});
