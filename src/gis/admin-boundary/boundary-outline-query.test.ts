jest.mock("../feature-layer-data", () => ({
  isValidMapExtent: (e: { xmin?: number; xmax?: number } | null | undefined) =>
    !!e && Number.isFinite(e.xmin) && Number.isFinite(e.xmax) && (e.xmax as number) > (e.xmin as number),
}));

jest.mock("./boundary-persist", () => ({
  getPersistedOutline: jest.fn(() => Promise.resolve(null)),
  putPersistedOutline: jest.fn(() => Promise.resolve()),
}));

import type FeatureLayer from "esri/layers/FeatureLayer";
import type GraphicsLayer from "esri/layers/GraphicsLayer";
import type Graphic from "esri/Graphic";
import type Extent from "esri/geometry/Extent";
import type { AdminBoundaryView } from "./boundary-modules";
import { getPersistedOutline, putPersistedOutline } from "./boundary-persist";
import {
  drawLoadedOutline,
  extentFromFeatures,
  findLoadedDistrictFeatures,
  queryAndDrawOutline,
  queryLayerExtentOnly,
} from "./boundary-outline-query";

type Props = Record<string, unknown>;

interface FakeExtent {
  xmin: number;
  xmax: number;
  union(other: FakeExtent): FakeExtent;
  clone(): FakeExtent;
}

function ext(xmin: number, xmax: number): FakeExtent {
  return {
    xmin,
    xmax,
    union(o: FakeExtent) {
      return ext(Math.min(this.xmin, o.xmin), Math.max(this.xmax, o.xmax));
    },
    clone() {
      return ext(this.xmin, this.xmax);
    },
  };
}

const feat = (attrs: Props, extent: FakeExtent | null = ext(0, 1)): Graphic =>
  ({
    attributes: attrs,
    geometry: extent ? { type: "polygon", extent, centroid: { type: "point" } } : null,
    toJSON: () => ({ attributes: attrs, geometry: extent ? { rings: [] } : null }),
  }) as unknown as Graphic;

interface QueryResult {
  features: Graphic[];
  exceededTransferLimit?: boolean;
}

function fakeQueryLayer(
  pages: Array<QueryResult | Error>,
  opts: { fields?: string[]; extent?: FakeExtent | null } = {},
): { layer: FeatureLayer; queries: Props[]; queryExtent: jest.Mock } {
  const queries: Props[] = [];
  let call = 0;
  const queryExtent = jest.fn(() => Promise.resolve({ extent: opts.extent ?? null }));
  const layer = {
    objectIdField: "OID",
    fields: (opts.fields || []).map((name) => ({ name })),
    createQuery: () => ({}) as Props,
    queryFeatures: jest.fn((q: Props) => {
      queries.push({ ...q });
      const page = pages[Math.min(call++, pages.length - 1)];
      return page instanceof Error ? Promise.reject(page) : Promise.resolve(page);
    }),
    queryExtent,
  };
  return { layer: layer as unknown as FeatureLayer, queries, queryExtent };
}

class FakeGraphic {
  constructor(props: Props) {
    Object.assign(this, props);
  }

  static fromJSON(json: { attributes: Props; geometry: unknown }): Graphic {
    return feat(json.attributes, json.geometry ? ext(0, 1) : null);
  }
}

function outlineLayer(): { layer: GraphicsLayer; added: Props[]; state: { visible: boolean } } {
  const added: Props[] = [];
  const state = { visible: true };
  const layer = {
    add: (g: Props) => added.push(g),
    removeAll: () => {
      added.length = 0;
    },
    get visible() {
      return state.visible;
    },
    set visible(v: boolean) {
      state.visible = v;
    },
  };
  return { layer: layer as unknown as GraphicsLayer, added, state };
}

const GraphicCls = FakeGraphic as unknown as typeof Graphic;

describe("extentFromFeatures", () => {
  test("unions valid feature extents and skips invalid ones", () => {
    const merged = extentFromFeatures([feat({}, ext(0, 2)), feat({}, null), feat({}, ext(5, 9)), feat({}, ext(3, 3))]);
    expect(merged).toMatchObject({ xmin: 0, xmax: 9 });
  });

  test("returns null when nothing usable", () => {
    expect(extentFromFeatures([])).toBeNull();
    expect(extentFromFeatures([feat({}, null)])).toBeNull();
  });
});

describe("queryLayerExtentOnly", () => {
  test("returns null for missing layer or empty where", async () => {
    expect(await queryLayerExtentOnly(null, "a=1")).toBeNull();
    const { layer } = fakeQueryLayer([]);
    expect(await queryLayerExtentOnly(layer, "1=0")).toBeNull();
  });

  test("returns a valid extent, null for invalid, null on error", async () => {
    const good = fakeQueryLayer([], { extent: ext(1, 2) });
    expect(await queryLayerExtentOnly(good.layer, "a=1")).toMatchObject({ xmin: 1, xmax: 2 });
    const bad = fakeQueryLayer([], { extent: ext(2, 1) });
    expect(await queryLayerExtentOnly(bad.layer, "a=1")).toBeNull();
    const err = fakeQueryLayer([]);
    err.queryExtent.mockRejectedValue(new Error("x"));
    expect(await queryLayerExtentOnly(err.layer, "a=1")).toBeNull();
  });
});

describe("queryAndDrawOutline", () => {
  test("hides the layer and returns empty result for 1=0 without geometry", async () => {
    const out = outlineLayer();
    const res = await queryAndDrawOutline({
      queryLayer: fakeQueryLayer([]).layer,
      outlineLayer: out.layer,
      Graphic: GraphicCls,
      where: "1=0",
      view: null,
      outlineWidth: 2,
      bordersVisible: true,
    });
    expect(res).toEqual({ extent: null, featureCount: 0, firstGeometry: null, features: [], labelFields: [] });
    expect(out.state.visible).toBe(false);
  });

  test("draws region outline and returns merged extent", async () => {
    const out = outlineLayer();
    const f1 = feat({ OID: 1 }, ext(0, 1));
    const { layer, queries } = fakeQueryLayer([{ features: [f1] }]);
    const res = await queryAndDrawOutline({
      queryLayer: layer,
      outlineLayer: out.layer,
      Graphic: GraphicCls,
      where: "parent_cod=1",
      view: null,
      outlineWidth: 2,
      bordersVisible: true,
    });
    expect(res.featureCount).toBe(1);
    expect(res.firstGeometry).toBe(f1.geometry);
    expect(res.extent).toMatchObject({ xmin: 0, xmax: 1 });
    expect(out.added).toHaveLength(1);
    expect(out.state.visible).toBe(true);
    expect(queries[0]).toMatchObject({ where: "parent_cod=1", outFields: ["OID"], num: 200, resultOffset: 0 });
  });

  test("pages through exceededTransferLimit results", async () => {
    const out = outlineLayer();
    const page1 = Array.from({ length: 200 }, () => feat({}));
    const { layer, queries } = fakeQueryLayer([
      { features: page1, exceededTransferLimit: true },
      { features: [feat({})] },
    ]);
    const res = await queryAndDrawOutline({
      queryLayer: layer,
      outlineLayer: out.layer,
      Graphic: GraphicCls,
      where: "x=1",
      view: null,
      outlineWidth: 1,
      bordersVisible: true,
    });
    expect(res.featureCount).toBe(201);
    expect(queries.map((q) => q.resultOffset)).toEqual([0, 200]);
  });

  test("retries with generalized offset after a failure and uses queryExtent fallback", async () => {
    const out = outlineLayer();
    const f = feat({}, null);
    (f as unknown as Props).geometry = { type: "polygon" };
    const { layer, queries } = fakeQueryLayer([new Error("timeout"), { features: [f] }], { extent: ext(4, 8) });
    const res = await queryAndDrawOutline({
      queryLayer: layer,
      outlineLayer: out.layer,
      Graphic: GraphicCls,
      where: "x=1",
      view: { resolution: 40 } as AdminBoundaryView,
      outlineWidth: 1,
      bordersVisible: false,
      geometry: { type: "polygon" } as unknown as Graphic["geometry"],
      spatialRelationship: "contains",
    });
    expect(queries[1]).toMatchObject({ maxAllowableOffset: 10, spatialRelationship: "contains" });
    expect(res.extent).toMatchObject({ xmin: 4, xmax: 8 });
    expect(out.state.visible).toBe(false);
  });

  test("labels region features on the outline layer when withLabels", async () => {
    const out = outlineLayer();
    const { layer, queries } = fakeQueryLayer([{ features: [feat({ TUMAN_NOMI: "Pop" })] }], {
      fields: ["TUMAN_NOMI", "other"],
    });
    const res = await queryAndDrawOutline({
      queryLayer: layer,
      outlineLayer: out.layer,
      Graphic: GraphicCls,
      where: "x=1",
      view: null,
      outlineWidth: 1,
      bordersVisible: true,
      withLabels: true,
    });
    expect(queries[0].outFields).toEqual(["*"]);
    expect(res.labelFields).toEqual(["TUMAN_NOMI"]);
    // outline + label text graphic
    expect(out.added).toHaveLength(2);
    expect(out.added[1].symbol).toMatchObject({ type: "text", text: "Pop" });
  });

  test("district style paints view.graphics overlays", async () => {
    const out = outlineLayer();
    const graphicsItems: Props[] = [];
    const view = {
      graphics: {
        add: (g: Props) => graphicsItems.push(g),
        remove: jest.fn(),
        toArray: () => graphicsItems.slice(),
      },
    } as unknown as AdminBoundaryView;
    const { layer } = fakeQueryLayer([{ features: [feat({ name: "Quva" }), feat({ name: "Rishton" })] }], {
      fields: ["name"],
    });
    const res = await queryAndDrawOutline({
      queryLayer: layer,
      outlineLayer: out.layer,
      Graphic: GraphicCls,
      where: "x=1",
      view,
      outlineWidth: 1,
      bordersVisible: true,
      districtStyle: true,
    });
    expect(res.featureCount).toBe(2);
    // outlines only on outline layer (no label text there for district style)
    expect(out.added).toHaveLength(2);
    expect(graphicsItems.length).toBeGreaterThanOrEqual(2);
  });
});

describe("generalized district queries", () => {
  const run = (layer: FeatureLayer, extra: Props = {}) =>
    queryAndDrawOutline({
      queryLayer: layer,
      outlineLayer: outlineLayer().layer,
      Graphic: GraphicCls,
      where: "soato >= 1708000",
      view: null,
      outlineWidth: 1,
      bordersVisible: true,
      ...extra,
    });

  test("sends maxAllowableOffset and keeps it in the cache key", async () => {
    const { layer, queries } = fakeQueryLayer([{ features: [feat({ OID: 1 })] }]);
    await run(layer, { maxAllowableOffset: 5 });
    await run(layer, { maxAllowableOffset: 5 });
    expect(queries).toHaveLength(1);
    expect(queries[0].maxAllowableOffset).toBe(5);
    await run(layer);
    expect(queries).toHaveLength(2);
    expect(queries[1].maxAllowableOffset).toBeUndefined();
  });

  test("a stale run computes the extent but draws nothing", async () => {
    const out = outlineLayer();
    const { layer } = fakeQueryLayer([{ features: [feat({ OID: 1 }, ext(0, 3))] }]);
    const res = await queryAndDrawOutline({
      queryLayer: layer,
      outlineLayer: out.layer,
      Graphic: GraphicCls,
      where: "x=1",
      view: null,
      outlineWidth: 1,
      bordersVisible: true,
      isStale: () => true,
    });
    expect(out.added).toHaveLength(0);
    expect(res.extent).toMatchObject({ xmin: 0, xmax: 3 });
  });
});

describe("label-layer-only district overview", () => {
  function setup() {
    const graphicsItems: Props[] = [];
    const layers: Props[] = [];
    const map = {
      layers: { find: (p: (l: Props) => boolean) => layers.find(p), get length() { return layers.length; } },
      add: (l: Props) => layers.push(l),
      remove: jest.fn(),
      reorder: jest.fn(),
    };
    const view = {
      map,
      graphics: { add: (g: Props) => graphicsItems.push(g), remove: jest.fn(), toArray: () => graphicsItems.slice() },
    } as unknown as AdminBoundaryView;
    return { view, graphicsItems, layers };
  }
  const options = (view: AdminBoundaryView, layer: FeatureLayer, out: GraphicsLayer, flClass: unknown): Parameters<typeof queryAndDrawOutline>[0] => ({
    queryLayer: layer,
    outlineLayer: out,
    Graphic: GraphicCls,
    FeatureLayer: flClass as typeof FeatureLayer,
    where: "x=1",
    view,
    outlineWidth: 0.75,
    bordersVisible: true,
    districtStyle: true,
    withLabels: true,
    labelLayerOnly: true,
  });

  test("publishes only the client label FeatureLayer", async () => {
    const { view, graphicsItems, layers } = setup();
    const out = outlineLayer();
    const { layer } = fakeQueryLayer([{ features: [feat({ name: "Quva" })] }], { fields: ["name"] });
    class FakeFL {
      constructor(props: Props) {
        Object.assign(this, props);
      }
    }
    await queryAndDrawOutline(options(view, layer, out.layer, FakeFL));
    expect(out.added).toHaveLength(0);
    expect(graphicsItems).toHaveLength(0);
    expect(layers).toHaveLength(1);
  });

  test("falls back to view.graphics when the label layer publishes nothing", async () => {
    const { view, graphicsItems } = setup();
    const { layer } = fakeQueryLayer([{ features: [feat({ name: "Quva" })] }], { fields: ["name"] });
    await queryAndDrawOutline(options(view, layer, outlineLayer().layer, null));
    expect(graphicsItems.length).toBeGreaterThanOrEqual(1);
  });
});

describe("findLoadedDistrictFeatures", () => {
  const filter = { parentCod: 1708, viloyat: "Andijon", districtNames: [], districtCodes: [] };
  const loadViloyat = (layer: FeatureLayer) =>
    queryAndDrawOutline({
      queryLayer: layer,
      outlineLayer: outlineLayer().layer,
      Graphic: GraphicCls,
      where: "soato >= 1708000",
      view: null,
      outlineWidth: 1,
      bordersVisible: true,
      districtStyle: true,
      withLabels: true,
      viloyatFilter: filter,
    });
  const quva = feat({ soato: 1708212, tuman_nomi: "Quva tumani" });
  const rishton = feat({ soato: 1708220, tuman_nomi: "Rishton tumani" });
  const target = { parentCod: 1708, districtCode: "1708220", tuman: "Rishton" };

  test("returns null when nothing was loaded for the viloyat", async () => {
    const { layer } = fakeQueryLayer([]);
    expect(await findLoadedDistrictFeatures(layer, target)).toBeNull();
  });

  test("returns the district polygon of a loaded viloyat without a query", async () => {
    const { layer, queries } = fakeQueryLayer([{ features: [quva, rishton] }]);
    await loadViloyat(layer);
    expect(await findLoadedDistrictFeatures(layer, target)).toEqual([rishton]);
    expect(await findLoadedDistrictFeatures(layer, { ...target, districtCode: null, tuman: "Quva" })).toEqual([quva]);
    expect(queries).toHaveLength(1);
  });

  test("waits for a load still in flight", async () => {
    const { layer, queries } = fakeQueryLayer([{ features: [quva, rishton] }]);
    const loading = loadViloyat(layer);
    expect(await findLoadedDistrictFeatures(layer, target)).toEqual([rishton]);
    await loading;
    expect(queries).toHaveLength(1);
  });

  test("returns null when the load failed or the district is not in it", async () => {
    const failing = fakeQueryLayer([new Error("down")]);
    await loadViloyat(failing.layer);
    expect(await findLoadedDistrictFeatures(failing.layer, target)).toBeNull();
    const ok = fakeQueryLayer([{ features: [quva] }]);
    await loadViloyat(ok.layer);
    expect(await findLoadedDistrictFeatures(ok.layer, target)).toBeNull();
  });
});

describe("drawLoadedOutline", () => {
  test("draws already loaded features with no query and returns their extent", () => {
    const out = outlineLayer();
    const { layer, queries } = fakeQueryLayer([]);
    const res = drawLoadedOutline(
      {
        queryLayer: layer,
        outlineLayer: out.layer,
        Graphic: GraphicCls,
        where: "",
        view: null,
        outlineWidth: 0.85,
        bordersVisible: true,
        districtStyle: true,
        withLabels: true,
      },
      [feat({ name: "Quva" }, ext(2, 4))],
    );
    expect(queries).toHaveLength(0);
    expect(out.added).toHaveLength(1);
    expect(res).toMatchObject({ featureCount: 1, extent: { xmin: 2, xmax: 4 } });
  });
});

import { resetResultCachesIfOff, setAgriCacheOn } from "../../shared/agri-cache-switch";

export type { Extent };

describe("outline query cache", () => {
  const run = (layer: FeatureLayer, where: string) =>
    queryAndDrawOutline({
      queryLayer: layer,
      outlineLayer: outlineLayer().layer,
      Graphic: GraphicCls,
      where,
      view: null,
      outlineWidth: 2,
      bordersVisible: true,
    });

  test("second identical call sends no query and returns a new array", async () => {
    const { layer, queries } = fakeQueryLayer([{ features: [feat({ OID: 1 })] }]);
    const first = await run(layer, "soato = 1");
    const second = await run(layer, "soato = 1");
    expect(queries).toHaveLength(1);
    expect(second.features).not.toBe(first.features);
    expect(second.featureCount).toBe(1);
  });

  test("a different where queries again", async () => {
    const { layer, queries } = fakeQueryLayer([{ features: [feat({ OID: 1 })] }]);
    await run(layer, "soato = 1");
    await run(layer, "soato = 2");
    expect(queries).toHaveLength(2);
  });

  test("failure is not cached and is retried", async () => {
    const { layer, queries } = fakeQueryLayer([new Error("x"), new Error("x"), { features: [feat({ OID: 1 })] }]);
    const first = await run(layer, "soato = 1");
    expect(first.featureCount).toBe(0);
    const callsAfterFirst = queries.length;
    const second = await run(layer, "soato = 1");
    expect(queries.length).toBeGreaterThan(callsAfterFirst);
    expect(second.featureCount).toBe(1);
  });

  test("extent-only lookup reuses the loaded outline features without queryExtent", async () => {
    const { layer, queryExtent } = fakeQueryLayer(
      [{ features: [feat({ OID: 1 }, ext(0, 2)), feat({ OID: 2 }, null), feat({ OID: 3 }, ext(5, 9))] }],
      { extent: ext(100, 200) },
    );
    await run(layer, "soato = 1");
    const extent = await queryLayerExtentOnly(layer, "soato = 1");
    expect(extent).toMatchObject({ xmin: 0, xmax: 9 });
    expect(queryExtent).not.toHaveBeenCalled();
  });

  test("extent-only lookup waits for an outline still in flight", async () => {
    const { layer, queryExtent } = fakeQueryLayer([{ features: [feat({ OID: 1 }, ext(1, 4))] }]);
    const drawing = run(layer, "soato = 1");
    const extent = await queryLayerExtentOnly(layer, "soato = 1");
    await drawing;
    expect(extent).toMatchObject({ xmin: 1, xmax: 4 });
    expect(queryExtent).not.toHaveBeenCalled();
  });

  test("extent-only lookup queries when the outline has no usable extent", async () => {
    const { layer, queryExtent } = fakeQueryLayer([{ features: [feat({ OID: 1 }, null)] }], { extent: ext(7, 8) });
    await run(layer, "soato = 1");
    expect(await queryLayerExtentOnly(layer, "soato = 1")).toMatchObject({ xmin: 7, xmax: 8 });
    expect(queryExtent).toHaveBeenCalledTimes(1);
  });

  test("extent-only lookups are cached per where", async () => {
    const { layer, queryExtent } = fakeQueryLayer([], { extent: ext(1, 2) });
    await queryLayerExtentOnly(layer, "a=1");
    await queryLayerExtentOnly(layer, "a=1");
    expect(queryExtent).toHaveBeenCalledTimes(1);
    await queryLayerExtentOnly(layer, "a=2");
    expect(queryExtent).toHaveBeenCalledTimes(2);
  });
});

describe("outline query cache switch", () => {
  afterEach(() => setAgriCacheOn(true));
  const runWhere = (layer: FeatureLayer) =>
    queryAndDrawOutline({
      queryLayer: layer,
      outlineLayer: outlineLayer().layer,
      Graphic: GraphicCls,
      where: "soato = 9",
      view: null,
      outlineWidth: 2,
      bordersVisible: true,
    });

  test("cache off: asks again after a reset, shares inside one action", async () => {
    setAgriCacheOn(false);
    const { layer, queries } = fakeQueryLayer([{ features: [feat({ OID: 1 })] }]);
    await Promise.all([runWhere(layer), runWhere(layer)]);
    expect(queries).toHaveLength(1);
    resetResultCachesIfOff();
    await runWhere(layer);
    expect(queries).toHaveLength(2);
  });

  test("cache on: a reset does not ask again", async () => {
    const { layer, queries } = fakeQueryLayer([{ features: [feat({ OID: 1 })] }]);
    await runWhere(layer);
    resetResultCachesIfOff();
    await runWhere(layer);
    expect(queries).toHaveLength(1);
  });
});

describe("outline query persistence", () => {
  const getMock = getPersistedOutline as jest.Mock;
  const putMock = putPersistedOutline as jest.Mock;
  beforeEach(() => {
    getMock.mockReset().mockResolvedValue(null);
    putMock.mockReset().mockResolvedValue(undefined);
  });
  const run = (layer: FeatureLayer, where: string, geometry?: unknown) =>
    queryAndDrawOutline({
      queryLayer: layer,
      outlineLayer: outlineLayer().layer,
      Graphic: GraphicCls,
      where,
      view: null,
      outlineWidth: 2,
      bordersVisible: true,
      geometry: geometry as never,
    });
  const flush = () => new Promise((r) => setTimeout(r, 0));

  test("a persisted entry is used with no query", async () => {
    const { layer, queries } = fakeQueryLayer([{ features: [feat({ OID: 9 })] }]);
    getMock.mockResolvedValue([{ attributes: { OID: 1 }, geometry: { rings: [] } }]);
    const result = await run(layer, "p = 1");
    expect(queries).toHaveLength(0);
    expect(result.featureCount).toBe(1);
    expect(result.features[0].attributes).toEqual({ OID: 1 });
    expect(getMock.mock.calls[0][0]).toContain("p = 1");
  });

  test("first call persists the successful result", async () => {
    const { layer } = fakeQueryLayer([{ features: [feat({ OID: 1 })] }]);
    await run(layer, "p = 2");
    await flush();
    expect(putMock).toHaveBeenCalledTimes(1);
    expect(putMock.mock.calls[0][1]).toEqual([{ attributes: { OID: 1 }, geometry: { rings: [] } }]);
  });

  test("failed or empty results are not persisted", async () => {
    await run(fakeQueryLayer([new Error("x")]).layer, "p = 3");
    await run(fakeQueryLayer([{ features: [] }]).layer, "p = 4");
    await flush();
    expect(putMock).not.toHaveBeenCalled();
  });

  test("geometry queries never read or write the store", async () => {
    const { layer } = fakeQueryLayer([{ features: [feat({ OID: 1 })] }]);
    await run(layer, "p = 5", { type: "polygon" });
    await flush();
    expect(getMock).not.toHaveBeenCalled();
    expect(putMock).not.toHaveBeenCalled();
  });

  test("a store read failure falls back to the query", async () => {
    getMock.mockRejectedValue(new Error("idb"));
    const { layer, queries } = fakeQueryLayer([{ features: [feat({ OID: 1 })] }]);
    const result = await run(layer, "p = 6");
    expect(queries).toHaveLength(1);
    expect(result.featureCount).toBe(1);
  });
});
