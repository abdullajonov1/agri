const mockStats = jest.fn();
jest.mock("../../../../data/agri-table-facts", () => ({
  getTableStats: (f: unknown): unknown => mockStats(f),
}));

import type { GraffWidgetHost } from "../graff-host";
import type { AgriGraffWidgetState } from "../graff-state";
import type { TablePage } from "./farmer-page";
import {
  WHOLE_FILTER_MAX_ROWS,
  findLoadedRowPage,
  getTableOutFields,
  loadRowsPage,
  loadTableRows,
} from "./table-rows";

type Row = { attributes: Record<string, unknown> };
type Regional = AgriGraffWidgetState["regionalFilters"];
const reg = (r: Partial<Regional>): Regional => ({ viloyat: "", tuman: "", yil: "2024", uzspace: "", vh: "", ...r });

interface FakeLayer {
  objectIdField: string;
  createQuery: jest.Mock;
  queryFeatures: jest.Mock;
  queryFeatureCount: jest.Mock;
}

const rowsOf = (n: number, area: (i: number) => unknown = (i) => i): Row[] =>
  Array.from({ length: n }, (_, i) => ({
    attributes: { OID: i + 1, uniqueid: `{U${i + 1}}`, maydon: area(i + 1) },
  }));

const makeLayer = (features: Row[] = rowsOf(25), extra: Record<string, unknown> = {}): FakeLayer => ({
  objectIdField: "OID",
  createQuery: jest.fn(() => ({}) as Record<string, unknown>),
  queryFeatures: jest.fn(() => Promise.resolve({ features, ...extra })),
  queryFeatureCount: jest.fn(() => Promise.resolve(0)),
});

interface HostOptions {
  state?: Partial<AgriGraffWidgetState>;
  order?: string[];
  where?: string;
}
const makeHost = (layer: FakeLayer, opts: HostOptions = {}): GraffWidgetHost => {
  const host = {
    state: {
      featureLayer: layer,
      regionalFilters: reg({ viloyat: "A", tuman: "T" }),
      vhUniqueids: null,
      ...opts.state,
    },
    RECORDS_PER_PAGE: 10,
    buildWhereClause: jest.fn((): string => opts.where ?? "yil=2024 AND district=1"),
    getConfiguredFilterFields: (): string[] => ["tuman"],
    getDisplayFields: (): string[] => ["uniqueid", "maydon", "tuman"],
    getStatusFieldNameForCurrentDate: (): string | null => "st_x",
    getMaydonSortFieldName: (): string | null => "maydon",
    getTableOrderByFields: (): string[] => opts.order ?? ["OID"],
    normalizeUniqueidKey: (s: string): string => s.replace(/[{}]/g, "").toUpperCase(),
  };
  return host as unknown as GraffWidgetHost;
};
const oids = (page: TablePage | null): unknown[] => (page?.features ?? []).map((f) => f.attributes?.OID);
const DESC = ["maydon DESC", "OID ASC"];
const ASC = ["maydon ASC", "OID ASC"];

beforeEach(() => {
  mockStats.mockReset().mockResolvedValue({ count: 25 });
});

describe("getTableOutFields", () => {
  test("configured, display, object id and status fields, unique", () => {
    const host = makeHost(makeLayer());
    expect(getTableOutFields(host)).toEqual(["tuman", "uniqueid", "maydon", "OID", "st_x"]);
  });
});

describe("loadTableRows", () => {
  test("one query: where, fields, no geometry, standard result type, no num/start", async () => {
    const layer = makeLayer();
    const host = makeHost(layer);
    const rows = await loadTableRows(host);
    expect(rows).toHaveLength(25);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
    const q = layer.queryFeatures.mock.calls[0][0] as Record<string, unknown>;
    expect(q).toMatchObject({
      where: "yil=2024 AND district=1",
      outFields: ["tuman", "uniqueid", "maydon", "OID", "st_x"],
      returnGeometry: false,
      orderByFields: ["OID"],
      resultType: "standard",
    });
    expect(q).not.toHaveProperty("num");
    expect(q).not.toHaveProperty("start");
  });

  test("simultaneous callers share one query", async () => {
    const layer = makeLayer();
    const host = makeHost(layer);
    await Promise.all([loadTableRows(host), loadTableRows(host), loadRowsPage(host, 1)]);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
  });

  test("a new WHERE loads once more, the same WHERE does not", async () => {
    const layer = makeLayer();
    let where = "a=1";
    const host = makeHost(layer);
    (host.buildWhereClause as jest.Mock).mockImplementation(() => where);
    await loadTableRows(host);
    await loadTableRows(host);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
    where = "b=2";
    await loadTableRows(host);
    await loadTableRows(host);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(2);
  });

  test("a new layer loads again", async () => {
    const layer = makeLayer();
    const host = makeHost(layer);
    await loadTableRows(host);
    const other = makeLayer();
    host.state.featureLayer = other as unknown as __esri.FeatureLayer;
    await loadTableRows(host);
    expect(other.queryFeatures).toHaveBeenCalledTimes(1);
  });

  test("expires after 10 minutes", async () => {
    const layer = makeLayer();
    const host = makeHost(layer);
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    await loadTableRows(host);
    now.mockReturnValue(1_000_000 + 9 * 60 * 1000);
    await loadTableRows(host);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_000_000 + 10 * 60 * 1000 + 1);
    await loadTableRows(host);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });

  test("exceededTransferLimit gives null and is not loaded again", async () => {
    const layer = makeLayer(rowsOf(5), { exceededTransferLimit: true });
    const host = makeHost(layer);
    await expect(loadTableRows(host)).resolves.toBeNull();
    await expect(loadTableRows(host)).resolves.toBeNull();
    expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
  });

  test("a failed query gives null and is tried again next time", async () => {
    const layer = makeLayer();
    layer.queryFeatures.mockRejectedValueOnce(new Error("boom"));
    const host = makeHost(layer);
    await expect(loadTableRows(host)).resolves.toBeNull();
    await expect(loadTableRows(host)).resolves.toHaveLength(25);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(2);
  });

  test("viloyat without status or tuman is not loaded", async () => {
    const layer = makeLayer();
    const host = makeHost(layer, { state: { regionalFilters: reg({ viloyat: "A" }) } });
    await expect(loadTableRows(host)).resolves.toBeNull();
    expect(layer.queryFeatures).not.toHaveBeenCalled();
  });

  test("no year or an empty WHERE is not loaded", async () => {
    const layer = makeLayer();
    const noYear = makeHost(layer, { state: { regionalFilters: reg({ tuman: "T", yil: "" }) } });
    await expect(loadTableRows(noYear)).resolves.toBeNull();
    const empty = makeHost(layer, { where: "1=0" });
    await expect(loadTableRows(empty)).resolves.toBeNull();
    expect(layer.queryFeatures).not.toHaveBeenCalled();
  });

  test("status with ids up to the limit is loaded, with more ids it is not", async () => {
    const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `u${i}`);
    const state = (n: number): Partial<AgriGraffWidgetState> => ({
      regionalFilters: reg({ viloyat: "A", vh: "st" }),
      vhUniqueids: ids(n),
    });
    const layer = makeLayer();
    await expect(loadTableRows(makeHost(layer, { state: state(WHOLE_FILTER_MAX_ROWS) }))).resolves.toHaveLength(25);
    const big = makeLayer();
    await expect(loadTableRows(makeHost(big, { state: state(WHOLE_FILTER_MAX_ROWS + 1) }))).resolves.toBeNull();
    expect(big.queryFeatures).not.toHaveBeenCalled();
  });

  test("a tuman is loaded up to the row limit, a bigger or unknown one goes to the server", async () => {
    mockStats.mockResolvedValue({ count: WHOLE_FILTER_MAX_ROWS });
    await expect(loadTableRows(makeHost(makeLayer()))).resolves.toHaveLength(25);
    expect(mockStats).toHaveBeenCalledWith(expect.objectContaining({ yil: "2024", viloyat: "A", tuman: "T" }));
    const big = makeLayer();
    mockStats.mockResolvedValue({ count: WHOLE_FILTER_MAX_ROWS + 1 });
    await expect(loadTableRows(makeHost(big))).resolves.toBeNull();
    mockStats.mockResolvedValue(null);
    await expect(loadTableRows(makeHost(big))).resolves.toBeNull();
    mockStats.mockRejectedValue(new Error("offline"));
    await expect(loadTableRows(makeHost(big))).resolves.toBeNull();
    expect(big.queryFeatures).not.toHaveBeenCalled();
  });

  test("tuman + status: the click on a field of another page sends nothing more", async () => {
    const layer = makeLayer();
    const ids = Array.from({ length: 25 }, (_, i) => `U${i + 1}`);
    const host = makeHost(layer, { state: { regionalFilters: reg({ viloyat: "A", tuman: "T", vh: "st" }), vhUniqueids: ids } });
    await loadRowsPage(host, 1);
    await expect(findLoadedRowPage(host, "u23")).resolves.toEqual({ page: 3 });
    expect(oids(await loadRowsPage(host, 3))).toContain(23);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
    expect(layer.queryFeatureCount).not.toHaveBeenCalled();
    expect(mockStats).not.toHaveBeenCalled();
  });

  test("a status whose ids are still pending is not loaded", async () => {
    const layer = makeLayer();
    const host = makeHost(layer, { state: { regionalFilters: reg({ tuman: "T", vh: "st" }), vhUniqueids: null } });
    await expect(loadTableRows(host)).resolves.toBeNull();
    expect(layer.queryFeatures).not.toHaveBeenCalled();
  });
});

describe("loadRowsPage", () => {
  test("pages, sorting and back cost no further query", async () => {
    const layer = makeLayer();
    const host = makeHost(layer);
    const first = await loadRowsPage(host, 1);
    expect(first).toMatchObject({ totalCount: 25, safePage: 1 });
    const third = await loadRowsPage(host, 3);
    expect(third).toMatchObject({ totalCount: 25, safePage: 3 });
    expect(oids(third)).toEqual([21, 22, 23, 24, 25]);
    (host as unknown as { getTableOrderByFields: () => string[] }).getTableOrderByFields = (): string[] => DESC;
    expect(oids(await loadRowsPage(host, 1))).toEqual([25, 24, 23, 22, 21, 20, 19, 18, 17, 16]);
    (host as unknown as { getTableOrderByFields: () => string[] }).getTableOrderByFields = (): string[] => ASC;
    expect(oids(await loadRowsPage(host, 1))[0]).toBe(1);
    (host as unknown as { getTableOrderByFields: () => string[] }).getTableOrderByFields = (): string[] => ["OID"];
    expect(oids(await loadRowsPage(host, 1))[0]).toBe(1);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
  });

  test("clamps the page and never mutates the loaded rows", async () => {
    const layer = makeLayer(rowsOf(25));
    const host = makeHost(layer, { order: DESC });
    const page = await loadRowsPage(host, 99);
    expect(page?.safePage).toBe(3);
    const rows = await loadTableRows(host);
    expect(rows?.map((r) => r.attributes.OID).slice(0, 3)).toEqual([1, 2, 3]);
  });

  test("empty areas: first when descending, last when ascending, object id between them", async () => {
    const areas: Record<number, unknown> = { 1: null, 2: 5, 3: "", 4: undefined, 5: 5, 6: 0 };
    const layer = makeLayer(rowsOf(6, (i) => areas[i]));
    const desc = await loadRowsPage(makeHost(layer, { order: DESC }), 1);
    expect(oids(desc)).toEqual([1, 3, 4, 2, 5, 6]);
    const asc = await loadRowsPage(makeHost(layer, { order: ASC }), 1);
    expect(oids(asc)).toEqual([6, 2, 5, 1, 3, 4]);
  });

  test("an unknown order goes to the server", async () => {
    const layer = makeLayer();
    const host = makeHost(layer, { order: ["tuman DESC", "OID ASC"] });
    await expect(loadRowsPage(host, 1)).resolves.toBeNull();
  });

  test("not eligible or exceeded gives null", async () => {
    const layer = makeLayer();
    const host = makeHost(layer, { state: { regionalFilters: reg({ viloyat: "A" }) } });
    await expect(loadRowsPage(host, 1)).resolves.toBeNull();
    const big = makeLayer(rowsOf(3), { exceededTransferLimit: true });
    await expect(loadRowsPage(makeHost(big), 1)).resolves.toBeNull();
  });
});

describe("findLoadedRowPage", () => {
  test("finds the page without any further query, in both orders", async () => {
    const layer = makeLayer();
    const host = makeHost(layer);
    await loadRowsPage(host, 1);
    await expect(findLoadedRowPage(host, "{u23}")).resolves.toEqual({ page: 3 });
    (host as unknown as { getTableOrderByFields: () => string[] }).getTableOrderByFields = (): string[] => DESC;
    await expect(findLoadedRowPage(host, "U23")).resolves.toEqual({ page: 1 });
    expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
  });

  test("a field outside the filter has no page", async () => {
    const host = makeHost(makeLayer());
    await expect(findLoadedRowPage(host, "{nope}")).resolves.toEqual({ page: null });
  });

  test("null when the rows are not available", async () => {
    const host = makeHost(makeLayer(), { state: { regionalFilters: reg({ viloyat: "A" }) } });
    await expect(findLoadedRowPage(host, "U1")).resolves.toBeNull();
  });
});
