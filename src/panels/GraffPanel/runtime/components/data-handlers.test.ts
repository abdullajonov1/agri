jest.mock("jimu-arcgis", () => ({}));
jest.mock("../graff-log", () => ({ graffLog: jest.fn(), graffDebugCatch: jest.fn() }));
const mockIsMapImage = jest.fn((): boolean => false);
jest.mock("../../../../gis/feature-layer-data", () => ({
  isMapImageOwnedLayer: (): boolean => mockIsMapImage(),
}));
const mockQueryIds = jest.fn();
jest.mock("../../../../gis/agri-table-data-source", () => ({
  buildSpatialJoinWhere: (ids: string[]): string => `uniqueid IN (${ids.join(",")})`,
  queryAgriUniqueIdsForWhere: (w: string): unknown => mockQueryIds(w),
  queryAgriRecordByUniqueId: jest.fn(),
}));
const mockFacts = jest.fn();
jest.mock("../../../../data/agri-table-facts", () => ({
  getTableStats: (f: unknown): unknown => mockFacts(f),
  resolveTableScope: jest.fn(),
}));
const mockFarmerFields = jest.fn();
jest.mock("../../../../data/agri-farmer-fields", () => ({
  getFarmerFields: (p: unknown): unknown => mockFarmerFields(p),
  FARMER_FIELD_OUT_FIELDS: ["uniqueid", "crop_id", "maydon", "objectid", "tuman", "f_name", "f_inn", "turi", "vh", "viloyat", "region", "district"],
}));
jest.mock("../../../../shared/agri-access-config", () => ({ getLockedViloyat: (): string => "" }));

import { asMock, makeStubHost } from "../__test-utils__/stub-host";
import type { GraffWidgetHost } from "../graff-host";
import type { AgriGraffWidgetState } from "../graff-state";
import * as dh from "./data-handlers";
import { resetResultCachesIfOff, setAgriCacheOn } from "../../../../shared/agri-cache-switch";
import { resolveTableScope } from "../../../../data/agri-table-facts";

type Regional = AgriGraffWidgetState["regionalFilters"];
const reg = (r: Partial<Regional>): Regional => ({ viloyat: "", tuman: "", yil: "", uzspace: "", vh: "", ...r });
const ev = (detail: Record<string, unknown> | null): CustomEvent => ({ detail }) as unknown as CustomEvent;

interface FakeLayer {
  objectIdField?: string;
  fields?: Array<{ name: string }>;
  definitionExpression?: string;
  createQuery: jest.Mock;
  queryFeatures: jest.Mock;
  queryFeatureCount: jest.Mock;
}
const makeLayer = (over: Partial<FakeLayer> = {}): FakeLayer => ({
  objectIdField: "OID",
  createQuery: jest.fn(() => ({}) as Record<string, unknown>),
  queryFeatures: jest.fn(() => Promise.resolve({ features: [] })),
  queryFeatureCount: jest.fn(() => Promise.resolve(0)),
  ...over,
});
const rowsOf = (n: number): { features: Array<{ attributes: Record<string, unknown> }> } => ({
  features: Array.from({ length: n }, (_, i) => ({ attributes: { OID: i + 1, uniqueid: `u${i + 1}` } })),
});
const asLayer = (l: FakeLayer): __esri.FeatureLayer => l as unknown as __esri.FeatureLayer;

const wired = (state: Partial<AgriGraffWidgetState> = {}, extra: Record<string, unknown> = {}): GraffWidgetHost =>
  makeStubHost(state, {
    normalizeApos: (s: string): string => s,
    makeRegionDistrictKey: (s: string): string => s.toLowerCase(),
    filtersChanged: (a: Regional, b: Regional): boolean => JSON.stringify(a) !== JSON.stringify(b),
    getConfiguredFilterFields: (): string[] => ["tuman"],
    RECORDS_PER_PAGE: 10,
    _tableDataRequestId: 0,
    buildWhereClause: jest.fn((): string => "yil=2024"),
    getDisplayFields: (): string[] => ["uniqueid", "tuman"],
    getStatusFieldNameForCurrentDate: (): string | null => null,
    getTableOrderByFields: (): string[] => ["OID"],
    ...extra,
  });

describe("fetchFilterOptions", () => {
  test("dedupes concurrent calls and clears the in-flight promise", async () => {
    let resolve: () => void = () => undefined;
    const pending = new Promise<void>((r) => {
      resolve = r;
    });
    const host = wired({}, { fetchFilterOptionsOnce: jest.fn(() => pending) });
    const a = dh.fetchFilterOptions(host);
    const b = dh.fetchFilterOptions(host);
    expect(b).toBe(a);
    expect(asMock(host.fetchFilterOptionsOnce)).toHaveBeenCalledTimes(1);
    resolve();
    await a;
    expect(host._filterOptionsPromise).toBeNull();
  });
});

describe("fetchFilterOptionsOnce", () => {
  test("does nothing when unmounted or not connected", async () => {
    const a = wired({ connectionStatus: "idle" });
    await dh.fetchFilterOptionsOnce(a);
    const b = wired({ connectionStatus: "connected" }, { _isMounted: false });
    await dh.fetchFilterOptionsOnce(b);
    expect(asMock(a.setState)).not.toHaveBeenCalled();
    expect(asMock(b.setState)).not.toHaveBeenCalled();
  });
  test("reports an error when no filter fields are configured", async () => {
    const host = wired({ connectionStatus: "connected" }, { getConfiguredFilterFields: (): string[] => [] });
    await dh.fetchFilterOptionsOnce(host);
    expect(host.state.error).toBeTruthy();
    expect(host.state.loading).toBe(false);
  });
  test("graph mode defers table loads and fetches regional timeseries", async () => {
    const timer = setTimeout(() => undefined, 10000);
    const host = wired({ connectionStatus: "connected", viewMode: "graph" }, { initializationTimer: timer });
    await dh.fetchFilterOptionsOnce(host);
    expect(host.state.initialDataLoaded).toBe(true);
    expect(host.state.loadingVegetation).toBe(true);
    expect(host.initializationTimer).toBeNull();
    expect(asMock(host.fetchRegionalTimeseries)).toHaveBeenCalled();
    expect(asMock(host.fetchData)).not.toHaveBeenCalled();
  });
  test("graph mode with selected polygon keeps vegetation state and skips regional fetch", async () => {
    const host = wired({ connectionStatus: "connected", viewMode: "graph", selecteduniqueid: "u", loadingVegetation: false });
    await dh.fetchFilterOptionsOnce(host);
    expect(host.state.loadingVegetation).toBe(false);
    expect(asMock(host.fetchRegionalTimeseries)).not.toHaveBeenCalled();
  });
  test("table mode without layer reports missing data source", async () => {
    const host = wired({ connectionStatus: "connected", viewMode: "table" });
    await dh.fetchFilterOptionsOnce(host);
    expect(host.state.loadingFilters).toBe(false);
    expect(host.state.error).toBeTruthy();
  });
  test("table mode loads options per field then fetches data", async () => {
    const host = wired(
      { connectionStatus: "connected", viewMode: "table", featureLayer: asLayer(makeLayer()) },
      { getConfiguredFilterFields: (): string[] => ["a", "b"], getUniqueValues: jest.fn((f: string) => Promise.resolve(f === "a" ? ["1"] : null)) },
    );
    await dh.fetchFilterOptionsOnce(host);
    expect(host.state.filterOptions).toEqual({ a: ["1"], b: [] });
    expect(host.state.initialDataLoaded).toBe(true);
    expect(asMock(host.fetchData)).toHaveBeenCalled();
  });
  test("table mode surfaces errors and honors unmount mid-flight", async () => {
    const host = wired(
      { connectionStatus: "connected", viewMode: "table", featureLayer: asLayer(makeLayer()) },
      { getUniqueValues: jest.fn(() => Promise.reject(new Error("bad"))) },
    );
    await dh.fetchFilterOptionsOnce(host);
    expect(host.state.error).toContain("bad");
    const gone = wired(
      { connectionStatus: "connected", viewMode: "table", featureLayer: asLayer(makeLayer()) },
      { getUniqueValues: jest.fn(() => Promise.resolve(["x"])) },
    );
    asMock(gone.getUniqueValues).mockImplementation(() => {
      gone._isMounted = false;
      return Promise.resolve(["x"]);
    });
    await dh.fetchFilterOptionsOnce(gone);
    expect(gone.state.initialDataLoaded).toBe(false);
  });
  test("viewMode switched to graph during load triggers regional fetch", async () => {
    const host = wired(
      { connectionStatus: "connected", viewMode: "table", featureLayer: asLayer(makeLayer()) },
      {},
    );
    asMock(host.getUniqueValues).mockImplementation(() => {
      host.state = { ...host.state, viewMode: "graph" };
      return Promise.resolve(["x"]);
    });
    await dh.fetchFilterOptionsOnce(host);
    expect(asMock(host.fetchRegionalTimeseries)).toHaveBeenCalled();
  });
});

describe("getUniqueValues", () => {
  test("queries the feature layer with distinct values, de-duplicated and sorted", async () => {
    const q: Record<string, unknown> = {};
    const layer = makeLayer({
      createQuery: jest.fn(() => q),
      queryFeatures: jest.fn(() =>
        Promise.resolve({ features: [{ attributes: { f: "b" } }, { attributes: { f: "a" } }, { attributes: { f: "b" } }, { attributes: { f: "" } }, { attributes: { f: null } }] }),
      ),
    });
    const host = wired({ featureLayer: asLayer(layer) });
    expect(await dh.getUniqueValues(host, "f")).toEqual(["a", "b"]);
    expect(q).toMatchObject({ where: "1=1", returnDistinctValues: true, orderByFields: ["f"], returnGeometry: false });
  });
  test("returns [] when layer query throws", async () => {
    const layer = makeLayer({ queryFeatures: jest.fn(() => Promise.reject(new Error("x"))) });
    expect(await dh.getUniqueValues(wired({ featureLayer: asLayer(layer) }), "f")).toEqual([]);
  });
  test("falls back to data source records", async () => {
    const ds = { query: jest.fn(() => Promise.resolve({ records: [{ getData: (): Record<string, string> => ({ f: "z" }) }, { getData: (): Record<string, string> => ({ f: "y" }) }, { getData: (): null => null }] })) };
    const host = wired({ dataSource: ds as unknown as AgriGraffWidgetState["dataSource"] });
    expect(await dh.getUniqueValues(host, "f")).toEqual(["y", "z"]);
    expect(ds.query).toHaveBeenCalledWith(expect.objectContaining({ returnDistinctValues: true, orderByFields: ["f"] }));
  });
  test("data source edge cases return []", async () => {
    expect(await dh.getUniqueValues(wired(), "f")).toEqual([]);
    const none = { query: jest.fn(() => Promise.resolve(null)) };
    expect(await dh.getUniqueValues(wired({ dataSource: none as unknown as AgriGraffWidgetState["dataSource"] }), "f")).toEqual([]);
    const bad = { query: jest.fn(() => Promise.reject(new Error("x"))) };
    expect(await dh.getUniqueValues(wired({ dataSource: bad as unknown as AgriGraffWidgetState["dataSource"] }), "f")).toEqual([]);
  });
});

describe("fetchData", () => {
  beforeEach(() => {
    mockFacts.mockReset();
    mockFacts.mockResolvedValue(null);
  });
  const connectedTable = (over: Partial<AgriGraffWidgetState> = {}): Partial<AgriGraffWidgetState> => ({
    connectionStatus: "connected",
    viewMode: "table",
    regionalFilters: reg({ yil: "2024" }),
    ...over,
  });

  test("early exits: unmounted, disconnected, non-table", async () => {
    const a = wired(connectedTable(), { _isMounted: false });
    await dh.fetchData(a);
    expect(asMock(a.setState)).not.toHaveBeenCalled();
    const b = wired({ connectionStatus: "idle", loading: true });
    await dh.fetchData(b);
    expect(b.state.loading).toBe(false);
    expect(b._hasCompletedTableFetch).toBe(true);
    const c = wired(connectedTable({ viewMode: "graph", loading: true }));
    await dh.fetchData(c);
    expect(c.state.loading).toBe(false);
  });
  test("errors when no configured fields", async () => {
    const host = wired(connectedTable(), { getConfiguredFilterFields: (): string[] => [] });
    await dh.fetchData(host);
    expect(host.state.error).toBeTruthy();
    expect(host._hasCompletedTableFetch).toBe(true);
  });
  test("no year and no search clears records and applies map filters", async () => {
    const host = wired(connectedTable({ regionalFilters: reg({}), records: [{ uniqueid: "x" }] }));
    await dh.fetchData(host);
    expect(asMock(host.applyMapFilters)).toHaveBeenCalled();
    expect(host.state.records).toEqual([]);
    expect(host.state.totalRecordCount).toBe(0);
  });
  test("pending VH ids keeps the spinner without querying", async () => {
    const layer = makeLayer();
    const host = wired(connectedTable({ regionalFilters: reg({ yil: "2024", vh: "x" }), featureLayer: asLayer(layer) }));
    await dh.fetchData(host);
    expect(host.state.loading).toBe(true);
    expect(layer.queryFeatures).not.toHaveBeenCalled();
  });
  test("early-return call invalidates an in-flight table request", async () => {
    let resolveQuery: (v: { features: unknown[] }) => void = () => undefined;
    const layer = makeLayer({
      queryFeatures: jest.fn(() => new Promise<{ features: unknown[] }>((r) => { resolveQuery = r; })),
    });
    const host = wired(connectedTable({ featureLayer: asLayer(layer) }));
    const inFlight = dh.fetchData(host);
    await new Promise((r) => setTimeout(r, 0));
    expect(layer.queryFeatures).toHaveBeenCalled();
    host.setState({ connectionStatus: "idle" });
    await dh.fetchData(host);
    resolveQuery({ features: [{ attributes: { OID: 1, uniqueid: "old" } }] });
    await inFlight;
    expect(host.state.records).toEqual([]);
  });
  test("missing layer reports an error", async () => {
    const host = wired(connectedTable());
    await dh.fetchData(host);
    expect(host.state.error).toContain("AgriGraff4");
    expect(host.state.loading).toBe(false);
  });
  test("queries count then page, maps oid and sets records", async () => {
    const q: Record<string, unknown> = {};
    const layer = makeLayer({
      createQuery: jest.fn(() => q),
      queryFeatureCount: jest.fn(() => Promise.resolve(35)),
      queryFeatures: jest.fn(() => Promise.resolve({ features: [{ attributes: { OID: 5, uniqueid: "a", tuman: "T" } }] })),
    });
    const host = wired(connectedTable({ featureLayer: asLayer(layer), currentPage: 3 }), { _pendingScrollUniqueid: null });
    await dh.fetchData(host, { preservePage: true });
    expect(layer.definitionExpression).toBe("yil=2024");
    expect(host.state.records).toEqual([{ OID: 5, uniqueid: "a", tuman: "T", objectid: 5 }]);
    expect(host.state.totalRecordCount).toBe(35);
    expect(host.state.currentPage).toBe(3);
    expect(q).toMatchObject({ num: 10, start: 20, returnGeometry: false });
    expect(q.outFields).toEqual(["tuman", "uniqueid", "OID"]);
    expect(host._hasCompletedTableFetch).toBe(true);
  });
  test("clamps page to total pages and adds status field", async () => {
    const q: Record<string, unknown> = {};
    const layer = makeLayer({
      createQuery: jest.fn(() => q),
      queryFeatureCount: jest.fn(() => Promise.resolve(5)),
    });
    const host = wired(connectedTable({ featureLayer: asLayer(layer), currentPage: 9 }), { getStatusFieldNameForCurrentDate: (): string => "st_x" });
    await dh.fetchData(host, { preservePage: true });
    expect(host.state.currentPage).toBe(1);
    expect(q.outFields).toContain("st_x");
  });
  test("skips setting definitionExpression on map-image layers and tolerates count failure", async () => {
    mockIsMapImage.mockReturnValueOnce(true);
    const layer = makeLayer({ queryFeatureCount: jest.fn(() => Promise.reject(new Error("c"))) });
    const host = wired(connectedTable({ featureLayer: asLayer(layer) }));
    await dh.fetchData(host);
    expect(layer.definitionExpression).toBeUndefined();
    expect(host.state.totalRecordCount).toBe(0);
  });
  test("tolerates definitionExpression assignment failure", async () => {
    const layer = makeLayer();
    Object.defineProperty(layer, "definitionExpression", {
      set: () => {
        throw new Error("ro");
      },
    });
    const host = wired(connectedTable({ featureLayer: asLayer(layer) }));
    await dh.fetchData(host);
    expect(host.state.error).toBeNull();
  });
  test("drops rows from other districts for a named tuman", async () => {
    const layer = makeLayer({
      queryFeatureCount: jest.fn(() => Promise.resolve(3)),
      queryFeatures: jest.fn(() =>
        Promise.resolve({
          features: [
            { attributes: { OID: 1, tuman: "Urganch tumani" } },
            { attributes: { OID: 2, tuman: "Xiva tumani" } },
            { attributes: { OID: 3, tuman: "" } },
          ],
        }),
      ),
    });
    const host = wired(connectedTable({ featureLayer: asLayer(layer), regionalFilters: reg({ yil: "2024", tuman: "Urganch" }) }));
    await dh.fetchData(host);
    expect(host.state.records.map((r) => r.objectid)).toEqual([1, 3]);
  });
  test("a tuman filter loads all rows in one query and pages in memory", async () => {
    mockFacts.mockResolvedValue({ count: 25 });
    const features = Array.from({ length: 25 }, (_, i) => ({ attributes: { OID: i + 1, uniqueid: `u${i + 1}`, tuman: "T" } }));
    const layer = makeLayer({ queryFeatures: jest.fn(() => Promise.resolve({ features })) });
    const host = wired(connectedTable({ featureLayer: asLayer(layer), regionalFilters: reg({ yil: "2024", tuman: "T" }) }), {
      getMaydonSortFieldName: (): string | null => null,
      normalizeUniqueidKey: (s: string): string => s,
      buildWhereClause: jest.fn((): string => "yil=2024 AND district=1"),
    });
    await dh.fetchData(host);
    expect(host.state.totalRecordCount).toBe(25);
    expect(host.state.records).toHaveLength(10);
    await dh.fetchData(host, { preservePage: true });
    host.state.currentPage = 3;
    await dh.fetchData(host, { preservePage: true });
    expect(host.state.records).toHaveLength(5);
    expect(host.state.currentPage).toBe(3);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
    expect(layer.queryFeatureCount).not.toHaveBeenCalled();
    const q = layer.queryFeatures.mock.calls[0][0] as Record<string, unknown>;
    expect(q.resultType).toBe("standard");
    expect(q).not.toHaveProperty("num");
  });
  test("pending scroll: scrolls when record present, else ensures visibility", async () => {
    const layer = makeLayer({ queryFeatures: jest.fn(() => Promise.resolve({ features: [{ attributes: { OID: 1, uniqueid: "u1" } }] })) });
    const present = wired(connectedTable({ featureLayer: asLayer(layer) }), {
      _pendingScrollUniqueid: "u1",
      recordMatchesUniqueid: (r: { uniqueid?: string }, id: string): boolean => r.uniqueid === id,
    });
    await dh.fetchData(present);
    expect(asMock(present.scheduleScrollSelectedRowIntoCenter)).toHaveBeenCalled();
    expect(present._pendingScrollUniqueid).toBeNull();
    const absent = wired(connectedTable({ featureLayer: asLayer(layer) }), {
      _pendingScrollUniqueid: "zz",
      resolveTablePageForUniqueid: jest.fn((): Promise<number | null> => Promise.resolve(1)),
      recordMatchesUniqueid: (): boolean => false,
    });
    await dh.fetchData(absent);
    expect(asMock(absent.ensureSelectedRowVisible)).toHaveBeenCalledWith("zz");
  });
  test("field selection on page 38 loads one count and one page at that page", async () => {
    const q: Record<string, unknown> = {};
    const layer = makeLayer({
      createQuery: jest.fn(() => q),
      queryFeatureCount: jest.fn(() => Promise.resolve(500)),
      queryFeatures: jest.fn(() => Promise.resolve({ features: [{ attributes: { OID: 9, uniqueid: "u9" } }] })),
    });
    const resolvePage = jest.fn((): Promise<number | null> => Promise.resolve(38));
    const host = wired(connectedTable({ featureLayer: asLayer(layer) }), {
      _pendingScrollUniqueid: "u9",
      resolveTablePageForUniqueid: resolvePage,
      recordMatchesUniqueid: (r: { uniqueid?: string }, id: string): boolean => r.uniqueid === id,
    });
    await dh.fetchData(host);
    expect(resolvePage).toHaveBeenCalledWith("u9");
    expect(layer.queryFeatureCount).toHaveBeenCalledTimes(1);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
    expect(q.start).toBe(370);
    expect(host.state.currentPage).toBe(38);
    expect(asMock(host.ensureSelectedRowVisible)).not.toHaveBeenCalled();
    expect(host._pendingScrollUniqueid).toBeNull();
  });
  test("unresolvable pending id loads page 1 and clears the pending id", async () => {
    const layer = makeLayer({ queryFeatureCount: jest.fn(() => Promise.resolve(500)) });
    const host = wired(connectedTable({ featureLayer: asLayer(layer) }), {
      _pendingScrollUniqueid: "zz",
      resolveTablePageForUniqueid: jest.fn((): Promise<number | null> => Promise.resolve(null)),
    });
    await dh.fetchData(host);
    expect(host.state.currentPage).toBe(1);
    expect(host._pendingScrollUniqueid).toBeNull();
    expect(asMock(host.ensureSelectedRowVisible)).not.toHaveBeenCalled();
  });
  test("a run that went stale during the page lookup is ignored", async () => {
    const layer = makeLayer();
    const host = wired(connectedTable({ featureLayer: asLayer(layer) }), {
      _pendingScrollUniqueid: "u1",
      resolveTablePageForUniqueid: jest.fn((): Promise<number | null> => {
        host._tableDataRequestId += 1;
        return Promise.resolve(5);
      }),
    });
    await dh.fetchData(host);
    expect(layer.queryFeatures).not.toHaveBeenCalled();
    expect(layer.queryFeatureCount).not.toHaveBeenCalled();
  });
  test("paging with the same where does not repeat the count", async () => {
    const layer = makeLayer({ queryFeatureCount: jest.fn(() => Promise.resolve(95)) });
    const host = wired(connectedTable({ featureLayer: asLayer(layer), currentPage: 2 }), { _pendingScrollUniqueid: null });
    await dh.fetchData(host, { preservePage: true });
    host.setState({ currentPage: 3 });
    await dh.fetchData(host, { preservePage: true });
    expect(layer.queryFeatureCount).toHaveBeenCalledTimes(1);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(2);
    expect(host.state.totalRecordCount).toBe(95);
  });
  test("count failure clears the cache so the next run counts again", async () => {
    const count = jest.fn()
      .mockImplementationOnce(() => Promise.resolve(40))
      .mockImplementationOnce(() => Promise.reject(new Error("c")))
      .mockImplementation(() => Promise.resolve(40));
    const layer = makeLayer({ queryFeatureCount: count, queryFeatures: jest.fn(() => Promise.resolve(rowsOf(10))) });
    const host = wired(connectedTable({ featureLayer: asLayer(layer) }), { _pendingScrollUniqueid: null });
    asMock(host.buildWhereClause).mockImplementation(() => "a");
    await dh.fetchData(host);
    asMock(host.buildWhereClause).mockImplementation(() => "b");
    await dh.fetchData(host);
    expect(host.state.records).toHaveLength(10);
    expect(host.state.totalRecordCount).toBe(0);
    await dh.fetchData(host);
    expect(count).toHaveBeenCalledTimes(3);
  });
  test("query failure sets error; stale request ignored", async () => {
    const layer = makeLayer({ queryFeatures: jest.fn(() => Promise.reject(new Error("boom"))) });
    const host = wired(connectedTable({ featureLayer: asLayer(layer) }));
    await dh.fetchData(host);
    expect(host.state.error).toBe("boom");
    const stale = makeLayer({
      queryFeatures: jest.fn(() => {
        return Promise.reject(new Error("late"));
      }),
    });
    const h2 = wired(connectedTable({ featureLayer: asLayer(stale) }));
    asMock(h2.buildWhereClause).mockImplementation(() => {
      h2._tableDataRequestId += 1;
      return "w";
    });
    await dh.fetchData(h2);
    expect(h2.state.error).toBeNull();
  });
  test("opening the table with facts sends the page query only", async () => {
    mockFacts.mockResolvedValueOnce({ count: 42 });
    const layer = makeLayer();
    const host = wired(connectedTable({ featureLayer: asLayer(layer), regionalFilters: reg({ yil: "2024", viloyat: "A" }) }), { _pendingScrollUniqueid: null });
    await dh.fetchData(host);
    expect(mockFacts).toHaveBeenCalledWith({ yil: "2024", viloyat: "A", tuman: "", lockedViloyat: "" });
    expect(layer.queryFeatureCount).not.toHaveBeenCalled();
    expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
    expect(host.state.totalRecordCount).toBe(42);
  });
  test("a farmer filter counts with a query, not the facts", async () => {
    const layer = makeLayer({
      queryFeatureCount: jest.fn(() => Promise.resolve(17)),
      queryFeatures: jest.fn(() => Promise.resolve(rowsOf(10))),
    });
    const host = wired(connectedTable({ featureLayer: asLayer(layer), farmerInn: "123" }), { _pendingScrollUniqueid: null });
    await dh.fetchData(host);
    expect(mockFacts).not.toHaveBeenCalled();
    expect(layer.queryFeatureCount).toHaveBeenCalledTimes(1);
    expect(host.state.totalRecordCount).toBe(17);
  });
  test("repeated fetchData with unchanged inputs shares one page query", async () => {
    const layer = makeLayer({
      queryFeatureCount: jest.fn(() => Promise.resolve(15)),
      queryFeatures: jest.fn(() => Promise.resolve(rowsOf(10))),
    });
    const host = wired(connectedTable({ featureLayer: asLayer(layer) }), { _pendingScrollUniqueid: null });
    await Promise.all([dh.fetchData(host), dh.fetchData(host), dh.fetchData(host)]);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
    expect(layer.queryFeatureCount).toHaveBeenCalledTimes(1);
    expect(host.state.totalRecordCount).toBe(15);
    expect(host.state.loading).toBe(false);
  });
  test("sorting and paging still query the new page", async () => {
    const layer = makeLayer({ queryFeatureCount: jest.fn(() => Promise.resolve(95)), queryFeatures: jest.fn(() => Promise.resolve(rowsOf(10))) });
    const host = wired(connectedTable({ featureLayer: asLayer(layer) }), { _pendingScrollUniqueid: null });
    await dh.fetchData(host);
    host.setState({ currentPage: 2 });
    await dh.fetchData(host, { preservePage: true });
    (host as unknown as { getTableOrderByFields: () => string[] }).getTableOrderByFields = (): string[] => ["maydon DESC"];
    await dh.fetchData(host);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(3);
    expect(layer.queryFeatureCount).toHaveBeenCalledTimes(1);
  });
  test("a failed page query is not cached", async () => {
    const queryFeatures = jest.fn()
      .mockImplementationOnce(() => Promise.reject(new Error("boom")))
      .mockImplementation(() => Promise.resolve({ features: [] }));
    const layer = makeLayer({ queryFeatures });
    const host = wired(connectedTable({ featureLayer: asLayer(layer) }), { _pendingScrollUniqueid: null });
    await dh.fetchData(host);
    expect(host.state.error).toBe("boom");
    await dh.fetchData(host);
    expect(queryFeatures).toHaveBeenCalledTimes(2);
    expect(host.state.error).toBeNull();
  });
  describe("a committed farmer is paged from the loaded rows", () => {
    const farmerRow = (n: number, maydon: number | null): { uniqueid: string; cropId: string; maydon: number; attributes: Record<string, unknown> } => ({
      uniqueid: `u${n}`,
      cropId: "1",
      maydon: maydon ?? 0,
      attributes: { uniqueid: `u${n}`, objectid: n, maydon, tuman: "T", f_name: "N", f_inn: "123", turi: "x", vh: "1", viloyat: "V" },
    });
    const rows25 = (): ReturnType<typeof farmerRow>[] =>
      Array.from({ length: 25 }, (_, i) => farmerRow(i + 1, (i * 7) % 5));
    const farmerHost = (
      layer: FakeLayer,
      over: Partial<AgriGraffWidgetState> = {},
      order: string[] = ["maydon ASC", "objectid ASC"],
    ): GraffWidgetHost =>
      wired(
        connectedTable({
          featureLayer: asLayer(layer),
          farmerInn: "123",
          searchText: " 123 ",
          isSearchActive: true,
          regionalFilters: reg({ yil: "2024", viloyat: "A" }),
          ...over,
        }),
        { _pendingScrollUniqueid: null, getTableOrderByFields: (): string[] => order },
      );
    beforeEach(() => {
      mockFarmerFields.mockReset();
      mockFarmerFields.mockResolvedValue(rows25());
      (resolveTableScope as jest.Mock).mockResolvedValue({ year: "2024", region: 1, district: null });
    });
    afterEach(() => {
      (resolveTableScope as jest.Mock).mockReset();
    });

    test("sends no count and no page query; right count and ascending order", async () => {
      const layer = makeLayer();
      const host = farmerHost(layer);
      await dh.fetchData(host);
      expect(layer.queryFeatureCount).not.toHaveBeenCalled();
      expect(layer.queryFeatures).not.toHaveBeenCalled();
      expect(mockFarmerFields).toHaveBeenCalledWith({ yil: "2024", region: 1, district: null, inn: "123" });
      expect(host.state.totalRecordCount).toBe(25);
      const maydons = host.state.records.map((r) => Number(r.maydon));
      expect(maydons).toHaveLength(10);
      expect(maydons).toEqual([...maydons].sort((a, b) => a - b));
      expect(host.state.records[0].objectid).toBeDefined();
    });
    test("descending order and page 2", async () => {
      const layer = makeLayer();
      const host = farmerHost(layer, {}, ["maydon DESC", "objectid ASC"]);
      await dh.fetchData(host);
      const first = host.state.records.map((r) => Number(r.maydon));
      expect(first).toEqual([...first].sort((a, b) => b - a));
      host.setState({ currentPage: 2 });
      await dh.fetchData(host, { preservePage: true });
      const all = rows25().map((r) => r.attributes).sort((a, b) =>
        Number(b.maydon) - Number(a.maydon) || Number(a.objectid) - Number(b.objectid));
      expect(host.state.records.map((r) => r.objectid)).toEqual(all.slice(10, 20).map((r) => r.objectid));
      expect(host.state.currentPage).toBe(2);
      expect(layer.queryFeatures).not.toHaveBeenCalled();
    });
    test("the default object id order is paged in memory, also with a null maydon", async () => {
      mockFarmerFields.mockResolvedValue([farmerRow(3, 1), farmerRow(1, null), farmerRow(2, 9)]);
      const layer = makeLayer();
      const host = farmerHost(layer, {}, ["objectid"]);
      await dh.fetchData(host);
      expect(host.state.records.map((r) => r.objectid)).toEqual([1, 2, 3]);
      expect(layer.queryFeatureCount).not.toHaveBeenCalled();
      expect(layer.queryFeatures).not.toHaveBeenCalled();
    });
    test("does not mutate the loaded rows", async () => {
      const rows = rows25();
      mockFarmerFields.mockResolvedValue(rows);
      const before = rows.map((r) => r.uniqueid);
      await dh.fetchData(farmerHost(makeLayer(), {}, ["maydon DESC", "objectid ASC"]));
      expect(rows.map((r) => r.uniqueid)).toEqual(before);
    });
    test("a null maydon falls back to the server query", async () => {
      mockFarmerFields.mockResolvedValue([farmerRow(1, null), farmerRow(2, 3)]);
      const layer = makeLayer({ queryFeatureCount: jest.fn(() => Promise.resolve(2)) });
      await dh.fetchData(farmerHost(layer));
      expect(layer.queryFeatureCount).not.toHaveBeenCalled();
      expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
    });
    test("vh, crop filter, free text, other order or failure use the server", async () => {
      const cases: Array<[Partial<AgriGraffWidgetState>, string[]?]> = [
        [{ regionalFilters: reg({ yil: "2024", viloyat: "A", vh: "1" }), vhUniqueids: [] }],
        [{ regionalFilters: reg({ yil: "2024", viloyat: "A", uzspace: "c" }) }],
        [{ searchText: "123 extra" }],
        [{}, ["f_name ASC", "objectid ASC"]],
      ];
      for (const [over, order] of cases) {
        const layer = makeLayer({ queryFeatureCount: jest.fn(() => Promise.resolve(3)) });
        await dh.fetchData(farmerHost(layer, over, order));
        expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
      }
      mockFarmerFields.mockRejectedValue(new Error("down"));
      const layer = makeLayer({ queryFeatureCount: jest.fn(() => Promise.resolve(3)) });
      await dh.fetchData(farmerHost(layer));
      expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
    });
    test("a null scope or a missing out field uses the server", async () => {
      (resolveTableScope as jest.Mock).mockResolvedValue(null);
      const a = makeLayer();
      await dh.fetchData(farmerHost(a));
      expect(a.queryFeatures).toHaveBeenCalledTimes(1);
      (resolveTableScope as jest.Mock).mockResolvedValue({ year: "2024", region: 1, district: null });
      const b = makeLayer();
      const host = farmerHost(b);
      (host as unknown as { getDisplayFields: () => string[] }).getDisplayFields = (): string[] => ["uniqueid", "not_loaded"];
      await dh.fetchData(host);
      expect(b.queryFeatures).toHaveBeenCalledTimes(1);
    });
  });
  test("active search without year still queries", async () => {
    const layer = makeLayer();
    const host = wired(connectedTable({ featureLayer: asLayer(layer), regionalFilters: reg({}), isSearchActive: true, searchText: "ali" }));
    await dh.fetchData(host);
    expect(layer.queryFeatures).toHaveBeenCalled();
  });
});

describe("applyMapFilters", () => {
  test("no layer and no data source is a no-op", async () => {
    const host = wired();
    await dh.applyMapFilters(host);
    expect(asMock(host.buildWhereClause)).not.toHaveBeenCalled();
  });
  test("skips when VH ids are pending", async () => {
    const host = wired({ featureLayer: asLayer(makeLayer()), regionalFilters: reg({ vh: "x" }), vhUniqueids: null });
    await dh.applyMapFilters(host);
    expect(asMock(host.buildWhereClause)).not.toHaveBeenCalled();
  });
  test("applies where to layer and data source", async () => {
    const layer = makeLayer();
    const setDef = jest.fn();
    const host = wired({ featureLayer: asLayer(layer), dataSource: { setDefinitionExpression: setDef } as unknown as AgriGraffWidgetState["dataSource"] });
    await dh.applyMapFilters(host);
    expect(layer.definitionExpression).toBe("yil=2024");
    expect(setDef).toHaveBeenCalledWith("yil=2024");
  });
  test("mirrors a uniqueid join onto spatial layers when viloyat selected", async () => {
    mockQueryIds.mockResolvedValue(["a", "b"]);
    const spatial = makeLayer({ definitionExpression: "old" });
    const owned = makeLayer({ definitionExpression: "keep" });
    const host = wired({
      featureLayer: asLayer(makeLayer()),
      spatialClickLayers: [asLayer(spatial), asLayer(owned)],
      regionalFilters: reg({ viloyat: "A", yil: "2024" }),
    });
    mockIsMapImage.mockImplementation((): boolean => false);
    await dh.applyMapFilters(host);
    expect(spatial.definitionExpression).toBe("uniqueid IN (a,b)");
    expect(mockQueryIds).toHaveBeenCalledWith("yil=2024");
  });
  test("uses 1=1 / 1=0 directly and skips map-image layers; swallows errors", async () => {
    const spatial = makeLayer();
    const filters = reg({ viloyat: "A" });
    const all = wired({ featureLayer: asLayer(makeLayer()), spatialClickLayers: [asLayer(spatial)], regionalFilters: filters }, { buildWhereClause: (): string => "1=0" });
    await dh.applyMapFilters(all);
    expect(spatial.definitionExpression).toBe("1=0");
    const blank = wired({ featureLayer: asLayer(makeLayer()), spatialClickLayers: [asLayer(spatial)], regionalFilters: filters }, { buildWhereClause: (): string => "" });
    await dh.applyMapFilters(blank);
    expect(spatial.definitionExpression).toBe("1=1");
    const owned = makeLayer();
    mockIsMapImage.mockImplementation((): boolean => true);
    await dh.applyMapFilters(wired({ spatialClickLayers: [asLayer(owned)], featureLayer: asLayer(makeLayer()), regionalFilters: filters }));
    expect(owned.definitionExpression).toBeUndefined();
    mockIsMapImage.mockImplementation((): boolean => false);
    mockQueryIds.mockRejectedValue(new Error("x"));
    await expect(dh.applyMapFilters(wired({ spatialClickLayers: [asLayer(makeLayer())], featureLayer: asLayer(makeLayer()), regionalFilters: filters }))).resolves.toBeUndefined();
  });
  test("layer assignment failure is non-fatal", async () => {
    const layer = makeLayer();
    Object.defineProperty(layer, "definitionExpression", {
      set: () => {
        throw new Error("ro");
      },
    });
    const host = wired({ featureLayer: asLayer(layer) });
    await expect(dh.applyMapFilters(host)).resolves.toBeUndefined();
  });
});

describe("filter state handlers", () => {
  test("handleFilterChange updates localFilters and throttles fetch", async () => {
    const host = wired({ connectionStatus: "connected", localFilters: { a: "1" } });
    await dh.handleFilterChange(host, "b", "2");
    expect(host.state.localFilters).toEqual({ a: "1", b: "2" });
    expect(host.state.loading).toBe(true);
    expect(asMock(host.throttledFetchData)).toHaveBeenCalled();
    const idle = wired({ connectionStatus: "idle" });
    await dh.handleFilterChange(idle, "b", "2");
    expect(asMock(idle.setState)).not.toHaveBeenCalled();
  });
  test("handleResetFilters blanks everything and refetches", async () => {
    const host = wired({ connectionStatus: "connected", records: [{ uniqueid: "x" }], regionalFilters: reg({ viloyat: "A" }), vhUniqueids: ["x"] }, { getConfiguredFilterFields: (): string[] => ["a", "b"] });
    await dh.handleResetFilters(host);
    expect(host.state.localFilters).toEqual({ a: "", b: "" });
    expect(host.state.regionalFilters).toEqual(reg({}));
    expect(host.state.vhUniqueids).toBeNull();
    expect(host.state.records).toEqual([]);
    expect(host._allowClearOnce).toBe(true);
    expect(asMock(host.applyMapFilters)).toHaveBeenCalled();
    expect(asMock(host.throttledFetchData)).toHaveBeenCalled();
    const idle = wired({ connectionStatus: "idle" });
    await dh.handleResetFilters(idle);
    expect(asMock(idle.setState)).not.toHaveBeenCalled();
  });
  test("filtersChanged compares regional slices", () => {
    expect(dh.filtersChanged(wired(), reg({ yil: "1" }), reg({ yil: "2" }))).toBe(true);
    expect(dh.filtersChanged(wired(), reg({ yil: "1" }), reg({ yil: "1" }))).toBe(false);
  });
  test("handleGeoFilterChanged normalizes payload", () => {
    const host = wired({ regionalFilters: reg({ viloyat: "A", yil: "1" }), selectedIndices: ["savi"] });
    dh.handleGeoFilterChanged(host, ev({ source: "GeoFilter", massivNom: "B", tumanNomi: "T", year: 2024, category: "c", vh: "z" }));
    expect(host.state.regionalFilters).toEqual({ viloyat: "B", tuman: "T", yil: "2024", uzspace: "c", vh: "z" });
    expect(host.state.selectedIndices).toEqual(["savi"]);
    expect(asMock(host.throttledFetchData)).toHaveBeenCalled();
  });
  test("handleGeoFilterChanged resets indices when returning to republic; ignores others", () => {
    const host = wired({ regionalFilters: reg({ viloyat: "A", yil: "1" }), selectedIndices: ["savi"] });
    dh.handleGeoFilterChanged(host, ev({ source: "GeoFilter", yil: "1" }));
    expect(host.state.selectedIndices).toEqual(["ndvi"]);
    const other = wired();
    dh.handleGeoFilterChanged(other, ev({ source: "Other" }));
    dh.handleGeoFilterChanged(other, ev(null));
    dh.handleGeoFilterChanged(other, ev({ source: "GeoFilter" }));
    expect(asMock(other.setState)).not.toHaveBeenCalled();
    const gone = wired({}, { _isMounted: false });
    dh.handleGeoFilterChanged(gone, ev({ source: "GeoFilter", yil: "5" }));
    expect(asMock(gone.setState)).not.toHaveBeenCalled();
  });
  test("handleResetAll clears filters only when changed", () => {
    const host = wired({ regionalFilters: reg({ viloyat: "A" }), selectedIndices: ["evi"] });
    dh.handleResetAll(host);
    expect(host.state.regionalFilters).toEqual(reg({}));
    expect(host.state.selectedIndices).toEqual(["ndvi"]);
    expect(asMock(host.refetchDebounced)).toHaveBeenCalled();
    const clean = wired();
    dh.handleResetAll(clean);
    expect(asMock(clean.setState)).not.toHaveBeenCalled();
    const yearOnly = wired({ regionalFilters: reg({ yil: "1" }), selectedIndices: ["evi"] });
    dh.handleResetAll(yearOnly);
    expect(yearOnly.state.selectedIndices).toEqual(["evi"]);
  });
});

describe("refetch", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  test("refetchDebounced debounces refetchNow by 150ms", () => {
    const host = wired();
    dh.refetchDebounced(host);
    dh.refetchDebounced(host);
    jest.advanceTimersByTime(149);
    expect(asMock(host.refetchNow)).not.toHaveBeenCalled();
    jest.advanceTimersByTime(2);
    expect(asMock(host.refetchNow)).toHaveBeenCalledTimes(1);
  });
  test("refetchNow sets loading and fetches when connected", () => {
    const host = wired({ connectionStatus: "connected" });
    dh.refetchNow(host);
    expect(host.state.loading).toBe(true);
    expect(asMock(host.fetchData)).toHaveBeenCalled();
    const idle = wired({ connectionStatus: "idle" });
    dh.refetchNow(idle);
    expect(asMock(idle.setState)).not.toHaveBeenCalled();
  });
});

describe("url and field resolvers", () => {
  test("buildApiUrlWithFilters", () => {
    const host = wired({ regionalFilters: reg({ viloyat: "A", yil: "2024", vh: "x" }) });
    expect(dh.buildApiUrlWithFilters(host, "/api")).toBe("/api?viloyat=A&yil=2024&vh=x");
    expect(dh.buildApiUrlWithFilters(wired(), "/api")).toBe("/api");
  });
  test("getCategoryFieldName prefers turi over others", () => {
    const fl = { fields: [{ name: "Type" }, { name: "TURI" }] } as unknown as __esri.FeatureLayer;
    expect(dh.getCategoryFieldName(wired({ featureLayer: fl }))).toBe("TURI");
    expect(dh.getCategoryFieldName(wired({ featureLayer: { fields: [{ name: "z" }] } as unknown as __esri.FeatureLayer }))).toBeNull();
    expect(dh.getCategoryFieldName(wired())).toBeNull();
  });
  test("getVhFieldName", () => {
    const fl = { fields: [{ name: "a" }, { name: "Vh" }] } as unknown as __esri.FeatureLayer;
    expect(dh.getVhFieldName(wired({ featureLayer: fl }))).toBe("Vh");
    expect(dh.getVhFieldName(wired({ featureLayer: { fields: [] } as unknown as __esri.FeatureLayer }))).toBeNull();
    expect(dh.getVhFieldName(wired())).toBeNull();
  });
  test("getPolygonJoinFieldName", () => {
    expect(dh.getPolygonJoinFieldName(wired())).toBe("uniqueid");
    expect(dh.getPolygonJoinFieldName(wired({ featureLayer: { fields: [{ name: "UniqueID" }] } as unknown as __esri.FeatureLayer }))).toBe("UniqueID");
    expect(dh.getPolygonJoinFieldName(wired({ featureLayer: { fields: [{ name: "x" }] } as unknown as __esri.FeatureLayer }))).toBe("uniqueid");
  });
});

describe("table count and page cache switch", () => {
  beforeEach(() => {
    mockFacts.mockReset();
    mockFacts.mockResolvedValue(null);
  });
  afterEach(() => setAgriCacheOn(true));
  const setup = (): { layer: FakeLayer; host: GraffWidgetHost } => {
    const layer = makeLayer({
      queryFeatureCount: jest.fn(() => Promise.resolve(5)),
      queryFeatures: jest.fn(() => Promise.resolve(rowsOf(10))),
    });
    return { layer, host: wired({ connectionStatus: "connected", viewMode: "table", regionalFilters: reg({ yil: "2024" }), featureLayer: asLayer(layer) }) };
  };

  test("cache off: a reset asks for the page again but keeps the total on screen", async () => {
    setAgriCacheOn(false);
    const { layer, host } = setup();
    await dh.fetchData(host);
    expect(layer.queryFeatureCount).toHaveBeenCalledTimes(1);
    resetResultCachesIfOff();
    await dh.fetchData(host);
    expect(layer.queryFeatureCount).toHaveBeenCalledTimes(1);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(2);
  });

  test("cache on: a reset does not ask again", async () => {
    const { layer, host } = setup();
    await dh.fetchData(host);
    resetResultCachesIfOff();
    await dh.fetchData(host);
    expect(layer.queryFeatureCount).toHaveBeenCalledTimes(1);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
  });
});

describe("table total", () => {
  beforeEach(() => {
    mockFacts.mockReset();
    mockFacts.mockResolvedValue(null);
  });
  afterEach(() => setAgriCacheOn(true));
  const open = (layer: FakeLayer, where = "status IN (1)"): GraffWidgetHost =>
    wired(
      { connectionStatus: "connected", viewMode: "table", regionalFilters: reg({ yil: "2024" }), featureLayer: asLayer(layer) },
      { _pendingScrollUniqueid: null, buildWhereClause: jest.fn((): string => where) },
    );
  const pageReturning = (n: number): jest.Mock => jest.fn(() => Promise.resolve(rowsOf(n)));

  test("a short first page is the total and sends no count", async () => {
    const layer = makeLayer({ queryFeatures: pageReturning(7) });
    const host = open(layer);
    await dh.fetchData(host);
    expect(layer.queryFeatureCount).not.toHaveBeenCalled();
    expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
    expect(host.state.totalRecordCount).toBe(7);
  });
  test("a full first page sends one count after the page", async () => {
    const layer = makeLayer({ queryFeatures: pageReturning(10), queryFeatureCount: jest.fn(() => Promise.resolve(64)) });
    const host = open(layer);
    await dh.fetchData(host);
    expect(layer.queryFeatureCount).toHaveBeenCalledTimes(1);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
    expect(host.state.totalRecordCount).toBe(64);
    expect(host.state.records).toHaveLength(10);
  });
  test("page 2, sort and a field jump reuse the total of the same where", async () => {
    const layer = makeLayer({ queryFeatures: pageReturning(10), queryFeatureCount: jest.fn(() => Promise.resolve(64)) });
    const host = open(layer);
    await dh.fetchData(host);
    host.setState({ currentPage: 2 });
    await dh.fetchData(host, { preservePage: true });
    (host as unknown as { getTableOrderByFields: () => string[] }).getTableOrderByFields = (): string[] => ["maydon DESC"];
    await dh.fetchData(host);
    (host as unknown as { _pendingScrollUniqueid: string | null })._pendingScrollUniqueid = "u3";
    (host as unknown as { resolveTablePageForUniqueid: () => Promise<number> }).resolveTablePageForUniqueid = (): Promise<number> => Promise.resolve(5);
    await dh.fetchData(host);
    expect(layer.queryFeatureCount).toHaveBeenCalledTimes(1);
    expect(host.state.totalRecordCount).toBe(64);
    expect(host.state.currentPage).toBe(5);
  });
  test("the remembered total survives the cache switch being off", async () => {
    setAgriCacheOn(false);
    const layer = makeLayer({ queryFeatures: pageReturning(10), queryFeatureCount: jest.fn(() => Promise.resolve(64)) });
    const host = open(layer);
    await dh.fetchData(host);
    resetResultCachesIfOff();
    host.setState({ currentPage: 2 });
    await dh.fetchData(host, { preservePage: true });
    expect(layer.queryFeatureCount).toHaveBeenCalledTimes(1);
  });
  test("a changed where gets a new total", async () => {
    const count = jest.fn().mockResolvedValueOnce(64).mockResolvedValueOnce(30);
    const layer = makeLayer({ queryFeatures: pageReturning(10), queryFeatureCount: count });
    const host = open(layer, "a");
    await dh.fetchData(host);
    asMock(host.buildWhereClause).mockImplementation(() => "b");
    await dh.fetchData(host);
    expect(count).toHaveBeenCalledTimes(2);
    expect(host.state.totalRecordCount).toBe(30);
  });
  test("a failed count still shows the rows and is asked again next time", async () => {
    const count = jest.fn().mockRejectedValueOnce(new Error("c")).mockResolvedValueOnce(64);
    const layer = makeLayer({ queryFeatures: pageReturning(10), queryFeatureCount: count });
    const host = open(layer);
    await dh.fetchData(host);
    expect(host.state.records).toHaveLength(10);
    expect(host.state.error).toBeNull();
    host.setState({ currentPage: 2 });
    await dh.fetchData(host, { preservePage: true });
    expect(count).toHaveBeenCalledTimes(2);
    expect(host.state.totalRecordCount).toBe(64);
  });
  test("a wanted page beyond the end ends on the last page", async () => {
    const layer = makeLayer({ queryFeatures: pageReturning(4), queryFeatureCount: jest.fn(() => Promise.resolve(34)) });
    const host = open(layer);
    host.setState({ currentPage: 9 });
    await dh.fetchData(host, { preservePage: true });
    expect(host.state.currentPage).toBe(4);
    expect(host.state.totalRecordCount).toBe(34);
  });
  test("geography-only filters take the total from the facts", async () => {
    mockFacts.mockResolvedValue({ count: 42 });
    const layer = makeLayer({ queryFeatures: pageReturning(10) });
    const host = open(layer, "yil=2024");
    await dh.fetchData(host);
    expect(layer.queryFeatureCount).not.toHaveBeenCalled();
    expect(host.state.totalRecordCount).toBe(42);
  });
});
