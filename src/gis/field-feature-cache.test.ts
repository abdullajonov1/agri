import {
  clearFieldFeatureCache,
  getFieldFeatureByUniqueid,
  hasFullFieldFeature,
  rememberFieldFeature,
} from "./field-feature-cache";
import { resetResultCachesIfOff, setAgriCacheOn } from "../shared/agri-cache-switch";

type Obj = Record<string, unknown>;

const makeLayer = (
  responder: (where: string) => unknown[] | Error,
  extra: Obj = {},
): { layer: __esri.FeatureLayer; wheres: string[] } => {
  const wheres: string[] = [];
  const layer = {
    url: "https://svc/MapServer/3",
    layerId: 3,
    createQuery: (): Obj => ({}),
    queryFeatures: jest.fn((q: Obj) => {
      wheres.push(String(q.where));
      const out = responder(String(q.where));
      return out instanceof Error ? Promise.reject(out) : Promise.resolve({ features: out });
    }),
    ...extra,
  } as unknown as __esri.FeatureLayer;
  return { layer, wheres };
};

const feat = { attributes: { objectid: 1 }, geometry: { type: "polygon" } };

describe("getFieldFeatureByUniqueid", () => {
  beforeEach(() => clearFieldFeatureCache());

  test("one plain equality query shared by repeated lookups", async () => {
    const { layer, wheres } = makeLayer(() => [feat]);
    const [a, b] = await Promise.all([
      getFieldFeatureByUniqueid(layer, "{ABC}"),
      getFieldFeatureByUniqueid(layer, "abc"),
    ]);
    expect(a).toBe(feat);
    expect(b).toBe(feat);
    expect(wheres).toEqual(["uniqueid='ABC'"]);
  });

  test("falls back to the UPPER/braced form only when plain finds nothing", async () => {
    const { layer, wheres } = makeLayer((w) => (w.startsWith("(UPPER") ? [feat] : []));
    expect(await getFieldFeatureByUniqueid(layer, "abc")).toBe(feat);
    expect(wheres).toHaveLength(2);
    expect(wheres[1]).toContain("UPPER(uniqueid)=UPPER('{abc}')");
  });

  test("a field found by a map click is not looked up again", async () => {
    const clicked = { ...feat, attributes: { objectid: 1, uniqueid: "{ABC}" } } as unknown as __esri.Graphic;
    const { layer, wheres } = makeLayer(() => [feat]);
    rememberFieldFeature(layer, clicked);
    expect(await getFieldFeatureByUniqueid(layer, "abc")).toBe(clicked);
    expect(wheres).toEqual([]);
  });

  test("a click result without geometry or uniqueid is not remembered", async () => {
    const { layer, wheres } = makeLayer(() => [feat]);
    rememberFieldFeature(layer, { attributes: { uniqueid: "abc" } } as unknown as __esri.Graphic);
    rememberFieldFeature(layer, feat as unknown as __esri.Graphic);
    await getFieldFeatureByUniqueid(layer, "abc");
    expect(wheres).toHaveLength(1);
  });

  test("empty results are not cached", async () => {
    const { layer } = makeLayer(() => []);
    expect(await getFieldFeatureByUniqueid(layer, "x")).toBeNull();
    expect(await getFieldFeatureByUniqueid(layer, "x")).toBeNull();
    expect(layer.queryFeatures).toHaveBeenCalledTimes(4);
  });

  test("errors reject and are not cached", async () => {
    const bad = makeLayer(() => new Error("net"));
    await expect(getFieldFeatureByUniqueid(bad.layer, "x")).rejects.toThrow("net");
    const good = makeLayer(() => [feat]);
    expect(await getFieldFeatureByUniqueid(good.layer, "x")).toBe(feat);
  });

  test("keeps at most 30 entries", async () => {
    const { layer } = makeLayer(() => [feat]);
    for (let i = 0; i < 31; i += 1) await getFieldFeatureByUniqueid(layer, `id${i}`);
    expect(layer.queryFeatures).toHaveBeenCalledTimes(31);
    await getFieldFeatureByUniqueid(layer, "id0");
    expect(layer.queryFeatures).toHaveBeenCalledTimes(32);
    await getFieldFeatureByUniqueid(layer, "id30");
    expect(layer.queryFeatures).toHaveBeenCalledTimes(32);
  });

  test("expires after 10 minutes", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1000);
    const { layer } = makeLayer(() => [feat]);
    await getFieldFeatureByUniqueid(layer, "x");
    now.mockReturnValue(1000 + 10 * 60 * 1000 + 1);
    await getFieldFeatureByUniqueid(layer, "x");
    expect(layer.queryFeatures).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });

  test("blank uniqueid returns null without querying", async () => {
    const { layer } = makeLayer(() => [feat]);
    expect(await getFieldFeatureByUniqueid(layer, " {} ")).toBeNull();
    expect(layer.queryFeatures).not.toHaveBeenCalled();
  });
});

describe("getFieldFeatureByUniqueid canonical layer key", () => {
  beforeEach(() => clearFieldFeatureCache());

  test("both url spellings of one layer share one query", async () => {
    const { layer, wheres } = makeLayer(() => [feat], { layerId: 36 });
    await getFieldFeatureByUniqueid(layer, "x", "https://svc/MapServer/36");
    await getFieldFeatureByUniqueid(layer, "x", "https://svc/MapServer");
    expect(wheres).toEqual(["uniqueid='x'"]);
  });

  test("missing layerId takes the id from the url", async () => {
    const { layer, wheres } = makeLayer(() => [feat], { layerId: undefined });
    await getFieldFeatureByUniqueid(layer, "x", "https://svc/MapServer/36");
    const other = makeLayer(() => [feat], { layerId: 36 });
    await getFieldFeatureByUniqueid(other.layer, "x", "https://svc/MapServer");
    expect(wheres).toHaveLength(1);
    expect(other.wheres).toHaveLength(0);
  });

  test("different sublayers stay separate", async () => {
    const a = makeLayer(() => [feat], { layerId: 36 });
    const b = makeLayer(() => [feat], { layerId: 35 });
    await getFieldFeatureByUniqueid(a.layer, "x", "https://svc/MapServer/36");
    await getFieldFeatureByUniqueid(b.layer, "x", "https://svc/MapServer/35");
    expect(a.wheres).toHaveLength(1);
    expect(b.wheres).toHaveLength(1);
  });

  test("trailing slash, query string and letter case do not change the key", async () => {
    const { layer, wheres } = makeLayer(() => [feat], { layerId: 36 });
    await getFieldFeatureByUniqueid(layer, "x", "https://SVC/MapServer/36/");
    await getFieldFeatureByUniqueid(layer, "x", "https://svc/mapserver?token=1");
    expect(wheres).toHaveLength(1);
  });
});

describe("hasFullFieldFeature", () => {
  const g = (o: Obj): __esri.Graphic => o as unknown as __esri.Graphic;
  test("true with geometry and all fields requested", () => {
    expect(hasFullFieldFeature(g(feat), ["*"])).toBe(true);
  });
  test("true when every requested field is present", () => {
    expect(hasFullFieldFeature(g(feat), ["objectid"])).toBe(true);
  });
  test("false without geometry or with missing fields", () => {
    expect(hasFullFieldFeature(g({ attributes: { objectid: 1 } }), ["*"])).toBe(false);
    expect(hasFullFieldFeature(g(feat), ["other"])).toBe(false);
    expect(hasFullFieldFeature(null, ["*"])).toBe(false);
  });
});

describe("field feature cache switch", () => {
  beforeEach(() => clearFieldFeatureCache());
  afterEach(() => setAgriCacheOn(true));

  test("cache off: asks again after a reset", async () => {
    setAgriCacheOn(false);
    const { layer, wheres } = makeLayer(() => [feat]);
    await getFieldFeatureByUniqueid(layer, "abc");
    await getFieldFeatureByUniqueid(layer, "abc");
    expect(wheres).toHaveLength(1);
    resetResultCachesIfOff();
    await getFieldFeatureByUniqueid(layer, "abc");
    expect(wheres).toHaveLength(2);
  });

  test("cache on: a reset does not ask again", async () => {
    const { layer, wheres } = makeLayer(() => [feat]);
    await getFieldFeatureByUniqueid(layer, "abc");
    resetResultCachesIfOff();
    await getFieldFeatureByUniqueid(layer, "abc");
    expect(wheres).toHaveLength(1);
  });
});
