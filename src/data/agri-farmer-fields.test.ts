const queryMock = jest.fn();
let accessWhere = "1=1";
let accessListener: (() => void) | null = null;

jest.mock("./agri-query-gateway", () => ({
  dedupedQueryFeatures: (layer: unknown, spec: Record<string, unknown>): Promise<unknown> =>
    queryMock(layer, spec),
}));
jest.mock("../shared/agri-access-config", () => ({
  getAccessWhere: jest.fn(() => accessWhere),
  combineAccessWhere: jest.fn((where: string): string => `(${accessWhere}) AND (${where})`),
  onAccessWhereChange: (listener: () => void): (() => void) => {
    accessListener = listener;
    return () => undefined;
  },
}));
jest.mock("../gis/agri-table-data-source", () => ({
  getAgriTableDataLayer: jest.fn(() =>
    Promise.resolve({ layer: { url: "https://example.test/Table/0" }, fields: [] }),
  ),
}));

import { FARMER_FIELD_OUT_FIELDS, getFarmerFields, resetFarmerFieldsCache } from "./agri-farmer-fields";

const row = (n: number): { attributes: Record<string, unknown> } => ({
  attributes: { uniqueid: `u${n}`, crop_id: "3", maydon: n, objectid: n },
});
const setRows = (rows: Array<{ attributes: Record<string, unknown> }>): void => {
  queryMock.mockResolvedValue({ features: rows });
};
const base = { yil: "2026", region: 1727, district: 5, inn: "123" };

beforeEach(() => {
  queryMock.mockReset();
  accessWhere = "1=1";
  resetFarmerFieldsCache();
  setRows([row(1), row(2)]);
});

describe("getFarmerFields", () => {
  test("sends one query with year, region, district and inn", async () => {
    const fields = await getFarmerFields(base);

    expect(queryMock).toHaveBeenCalledTimes(1);
    const spec = queryMock.mock.calls[0][1] as Record<string, unknown>;
    expect(spec.where).toContain("yil = '2026'");
    expect(spec.where).toContain("region = '1727'");
    expect(spec.where).toContain("district = '5'");
    expect(spec.where).toContain("UPPER(f_inn)=UPPER('123')");
    expect(spec.outFields).toEqual([...FARMER_FIELD_OUT_FIELDS]);
    expect(FARMER_FIELD_OUT_FIELDS).toEqual([
      "uniqueid", "crop_id", "maydon", "objectid", "tuman", "f_name", "f_inn",
      "turi", "vh", "viloyat", "region", "district", "yil",
    ]);
    expect(fields).toEqual([
      { uniqueid: "u1", cropId: "3", maydon: 1, attributes: row(1).attributes },
      { uniqueid: "u2", cropId: "3", maydon: 2, attributes: row(2).attributes },
    ]);
  });

  test("omits region and district when not given and escapes the inn", async () => {
    await getFarmerFields({ yil: "2026", inn: "a'b" });
    const where = (queryMock.mock.calls[0][1] as { where: string }).where;
    expect(where).not.toContain("region");
    expect(where).not.toContain("district");
    expect(where).toContain("UPPER('a''b')");
  });

  test("pages by objectid while a page is full", async () => {
    const page = Array.from({ length: 2000 }, (_v, i) => row(i + 1));
    queryMock
      .mockResolvedValueOnce({ features: page, exceededTransferLimit: true })
      .mockResolvedValueOnce({ features: [row(2001)] });

    const fields = await getFarmerFields(base);

    expect(queryMock).toHaveBeenCalledTimes(2);
    expect((queryMock.mock.calls[1][1] as { where: string }).where).toContain("objectid > 2000");
    expect(fields).toHaveLength(2001);
  });

  test("asks for standard results without a record count", async () => {
    await getFarmerFields(base);
    const spec = queryMock.mock.calls[0][1] as Record<string, unknown>;
    expect(spec.resultType).toBe("standard");
    expect(spec).not.toHaveProperty("resultRecordCount");
  });

  test("5,685 rows come in one request", async () => {
    queryMock.mockResolvedValue({ features: Array.from({ length: 5685 }, (_v, i) => row(i + 1)) });
    expect(await getFarmerFields(base)).toHaveLength(5685);
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  test("a server that ignores resultType is paged until done", async () => {
    const page = Array.from({ length: 2000 }, (_v, i) => row(i + 1));
    queryMock
      .mockResolvedValueOnce({ features: page, exceededTransferLimit: true })
      .mockResolvedValueOnce({ features: [row(2001)], exceededTransferLimit: false });
    expect(await getFarmerFields(base)).toHaveLength(2001);
    expect(queryMock).toHaveBeenCalledTimes(2);
  });

  test("stops when the page is empty or objectid does not advance", async () => {
    queryMock.mockResolvedValue({ features: [row(1)], exceededTransferLimit: true });
    await getFarmerFields(base);
    expect(queryMock.mock.calls.length).toBeLessThanOrEqual(2);
  });

  test("caches per key and shares concurrent callers", async () => {
    await Promise.all([getFarmerFields(base), getFarmerFields(base)]);
    await getFarmerFields(base);
    expect(queryMock).toHaveBeenCalledTimes(1);
    await getFarmerFields({ ...base, inn: "999" });
    expect(queryMock).toHaveBeenCalledTimes(2);
  });

  test("keeps at most 20 keys", async () => {
    for (let i = 0; i < 21; i += 1) await getFarmerFields({ ...base, inn: `i${i}` });
    queryMock.mockClear();
    await getFarmerFields({ ...base, inn: "i0" });
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  test("drops a failed query from the cache", async () => {
    queryMock.mockRejectedValueOnce(new Error("down"));
    await expect(getFarmerFields(base)).rejects.toThrow("down");
    await expect(getFarmerFields(base)).resolves.toHaveLength(2);
    expect(queryMock).toHaveBeenCalledTimes(2);
  });

  test("clears the cache when access changes", async () => {
    await getFarmerFields(base);
    accessListener?.();
    await getFarmerFields(base);
    expect(queryMock).toHaveBeenCalledTimes(2);
  });

  test("returns nothing without a query when access is denied or inn is blank", async () => {
    accessWhere = "1=0";
    expect(await getFarmerFields(base)).toEqual([]);
    expect(await getFarmerFields({ ...base, inn: "  " })).toEqual([]);
    expect(queryMock).not.toHaveBeenCalled();
  });
});

// The columns the dashboard table requests (seen live); a missing one sends the table back to the server.
test.each(["uniqueid", "tuman", "f_name", "f_inn", "maydon", "turi", "vh", "viloyat", "yil", "objectid"])(
  "the farmer rows carry the table column %s",
  (column) => {
    expect(FARMER_FIELD_OUT_FIELDS).toContain(column);
  },
);
