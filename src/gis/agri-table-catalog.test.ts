type Attrs = Record<string, unknown>;

interface FakeLayer {
  objectIdField?: string;
  createQuery: () => Record<string, unknown>;
  queryFeatures: jest.Mock<Promise<{ features: Array<{ attributes: Attrs }> }>, [Record<string, unknown>]>;
}

const layerRef: { current: FakeLayer | null } = { current: null };

jest.mock("../shared/agri-singleton-layer-loader", () => ({
  createSingletonLayerLoader: () => () => Promise.resolve({ layer: layerRef.current, fields: [] }),
}));
jest.mock("../shared/agri-access-config", () => ({
  combineAccessWhere: (where: string) => `ACCESS AND (${where})`,
  getAccessWhere: () => "1=1",
  getLockedViloyat: () => "",
  onAccessWhereChange: () => () => undefined,
}));

type CatalogModule = typeof import("./agri-table-catalog");

function loadFresh(): CatalogModule {
  let mod: CatalogModule | undefined;
  jest.isolateModules(() => {
    mod = jest.requireActual<CatalogModule>("./agri-table-catalog");
  });
  if (!mod) throw new Error("module did not load");
  return mod;
}

function useLayer(rows: Attrs[]): FakeLayer {
  const layer: FakeLayer = {
    objectIdField: "objectid",
    createQuery: () => ({}),
    queryFeatures: jest.fn((_query: Record<string, unknown>) =>
      Promise.resolve({ features: rows.map((attributes) => ({ attributes })) }),
    ),
  };
  layerRef.current = layer;
  return layer;
}

const ROWS: Attrs[] = [
  { yil: "2026", region: 1727, viloyat: "Toshkent", turi: "Paxta", crop_id: 2, ha: 10, yld_sum: 100, yld_cnt: 4, n: 4 },
  { yil: "2025", region: 1727, viloyat: "Toshkent", turi: "Paxta", crop_id: 2, ha: 8, yld_sum: 80, yld_cnt: 3, n: 3 },
  { yil: "2025", region: 1724, viloyat: "Sirdaryo", turi: "Bug'doy", crop_id: 3, ha: 5, yld_sum: 0, yld_cnt: 0, n: 2 },
];

beforeEach(() => {
  layerRef.current = null;
  localStorage.clear();
});

describe("agri table catalog", () => {
  test("one query gives crops, years and national rows for every year", async () => {
    const layer = useLayer(ROWS);
    const m = loadFresh();
    const crops = await m.queryAgriTuriCropMappings();
    const years = await m.queryAgriTableYears();
    const republic = await m.queryAgriRepublicRows();
    expect(crops).toEqual([{ turi: "Paxta", cropId: "2" }, { turi: "Bug'doy", cropId: "3" }]);
    expect(years).toEqual(["2025", "2026"]);
    expect(republic).toHaveLength(3);
    expect(republic?.[0]).toEqual({
      year: "2026", region: 1727, viloyat: "Toshkent", cropId: "2",
      ha: 10, yieldSum: 100, yieldCount: 4, count: 4,
    });
    expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
    expect(layer.queryFeatures.mock.calls[0][0]).toMatchObject({
      groupByFieldsForStatistics: ["yil", "region", "viloyat", "turi", "crop_id"],
    });
    const stats = layer.queryFeatures.mock.calls[0][0].outStatistics as Array<{ outStatisticFieldName: string }>;
    expect(stats.map((s) => s.outStatisticFieldName)).toEqual(["ha", "yld_sum", "yld_cnt", "n"]);
  });

  test("a reload reads the saved catalog without a query", async () => {
    const layer = useLayer(ROWS);
    await loadFresh().queryAgriRepublicRows();
    const reloaded = loadFresh();
    expect(await reloaded.queryAgriRepublicRows()).toHaveLength(3);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
  });

  test("a saved catalog without republic is ignored", async () => {
    const layer = useLayer(ROWS);
    const m = loadFresh();
    const where = "ACCESS AND (1=1)";
    for (const ns of ["table-catalog", "table-catalog-v2"]) {
      localStorage.setItem(
        `agri_v5_pc:${ns}:${where}`,
        JSON.stringify({
          expiresAt: Date.now() + 60_000,
          savedAt: Date.now(),
          value: { crops: [{ turi: "Old", cropId: "9" }], years: ["1999"] },
        }),
      );
    }
    expect(await m.queryAgriTableYears()).toEqual(["2025", "2026"]);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(1);
  });

  test("2000 or more rows: republic unavailable, crops and years kept", async () => {
    const many = Array.from({ length: 2000 }, (_, i) => ({
      yil: "2026", region: i, viloyat: `V${i}`, turi: "Paxta", crop_id: 2, ha: 1, yld_sum: 1, yld_cnt: 1, n: 1,
    }));
    useLayer(many);
    const m = loadFresh();
    expect(await m.queryAgriRepublicRows()).toBeNull();
    expect(await m.queryAgriTableYears()).toEqual(["2026"]);
    expect(await m.queryAgriTuriCropMappings()).toEqual([{ turi: "Paxta", cropId: "2" }]);
  });
});

export {};
