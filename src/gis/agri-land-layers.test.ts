const mockLoad = jest.fn<Promise<unknown[]>, [string[]]>();
jest.mock("jimu-arcgis", () => ({
  loadArcGISJSAPIModules: (mods: string[]) => mockLoad(mods),
}));
jest.mock("jimu-core", () => ({ React: jest.requireActual("react") }));
const mockAccess = jest.fn((where: string, _fields: string[]): string => where);
const mockGetAccess = jest.fn((): string => "1=1");
jest.mock("../shared/agri-access-config", () => ({
  ...jest.requireActual("../shared/agri-access-config"),
  combineAccessWhereIfFieldsExist: (where: string, fields: string[]): string =>
    mockAccess(where, fields),
  getAccessWhere: (): string => mockGetAccess(),
}));

const mockShapeCount = jest.fn(async (): Promise<number | null> => null);
const mockLandScope = jest.fn(async (..._a: unknown[]): Promise<unknown> => null);
jest.mock("../data/agri-land-facts", () => ({
  getLandScope: (...args: unknown[]): Promise<unknown> => mockLandScope(...args),
  getLandShapeCount: (...args: unknown[]): Promise<number | null> =>
    (mockShapeCount as unknown as (...a: unknown[]) => Promise<number | null>)(...args),
}));

const mockReserveQuery = jest.fn();
const mockUnusedQuery = jest.fn();
jest.mock("./agri-reserve-land-data-source", () => ({
  ...jest.requireActual("./agri-reserve-land-data-source"),
  getAgriReserveLandLayer: (): Promise<unknown> => mockReserveQuery(),
}));
jest.mock("./agri-unused-land-data-source", () => ({
  ...jest.requireActual("./agri-unused-land-data-source"),
  getAgriUnusedLandLayer: (): Promise<unknown> => mockUnusedQuery(),
}));

const mockCanImage = jest.fn((_url: string): boolean => false);
const mockShowImage = jest.fn(async (_o: Record<string, unknown>): Promise<unknown> => null);
jest.mock("./agri-land-image-layer", () => ({
  ...jest.requireActual("./agri-land-image-layer"),
  canShowLandImage: (url: string): boolean => mockCanImage(url),
  showLandImageLayer: (o: Record<string, unknown>): Promise<unknown> => mockShowImage(o),
}));
const mockImageRenderer = jest.fn(async (..._a: unknown[]): Promise<unknown> => null);
jest.mock("./agri-land-crop-renderer", () => ({
  getLandImageRenderer: (...args: unknown[]): Promise<unknown> => mockImageRenderer(...args),
}));

import { setAgriCacheOn } from "../shared/agri-cache-switch";
import { beginAgriSelectionZoom } from "./agri-map-zoom-signal";
import {
  buildLandLayerWhere,
  forgetTooLargeLandSelections,
  holdInactiveLandLayersHidden,
  syncAgriLandLayers,
  type AgriLandScope,
} from "./agri-land-layers";

beforeEach(() => {
  mockCanImage.mockReset().mockReturnValue(false);
  mockShowImage.mockReset().mockResolvedValue(null);
  mockImageRenderer.mockReset().mockResolvedValue(null);
  forgetTooLargeLandSelections();
  mockLandScope.mockReset().mockResolvedValue(null);
  const unavailable = async (): Promise<never> => { throw new Error("no query layer"); };
  mockReserveQuery.mockReset().mockImplementation(unavailable);
  mockUnusedQuery.mockReset().mockImplementation(unavailable);
});

const SCOPE: AgriLandScope = { yil: "2026", viloyat: "Sirdaryo viloyati", tuman: "", lockedViloyat: "" };

const textFields = [
  { name: "yil", type: "string" },
  { name: "viloyat", type: "string" },
  { name: "tuman", type: "string" },
  { name: "district", type: "string" },
] as __esri.Field[];

interface FakeLayer {
  type: string;
  url: string;
  title: string;
  visible: boolean;
  definitionExpression: string;
  fields: __esri.Field[];
  load: jest.Mock;
}

const fakeLayer = (over: Partial<FakeLayer>): FakeLayer => ({
  type: "feature",
  url: "",
  title: "",
  visible: false,
  definitionExpression: "",
  fields: textFields,
  load: jest.fn(async (): Promise<void> => undefined),
  ...over,
});

const viewOf = (layers: FakeLayer[], add = jest.fn()): __esri.MapView =>
  ({ map: { allLayers: { toArray: () => layers }, add } }) as unknown as __esri.MapView;

describe("buildLandLayerWhere", () => {
  it("scopes a text year column to year and viloyat", () => {
    const where = buildLandLayerWhere({ fields: textFields }, SCOPE);
    expect(where).toContain("yil LIKE '2026%'");
    expect(where).toContain("viloyat");
    expect(where).toContain("Sirdaryo");
  });

  it("applies the access rules using the layer's own fields", () => {
    mockAccess.mockReturnValueOnce("ACCESS");
    expect(buildLandLayerWhere({ fields: textFields }, SCOPE)).toBe("ACCESS");
    expect(mockAccess.mock.calls.pop()?.[1]).toEqual(["yil", "viloyat", "tuman", "district"]);
  });

  it("compares a numeric `year` column as a number", () => {
    const fields = [{ name: "Year", type: "integer" }] as __esri.Field[];
    expect(buildLandLayerWhere({ fields }, { ...SCOPE, viloyat: "" })).toContain("Year = 2026");
  });

  it("prefers the locked viloyat", () => {
    const where = buildLandLayerWhere({ fields: textFields }, { ...SCOPE, lockedViloyat: "Andijon viloyati" });
    expect(where).toContain("Andijon");
    expect(where).not.toContain("Sirdaryo");
  });

  it("skips access AND when geography is already locked", () => {
    mockAccess.mockClear();
    mockAccess.mockImplementation((where: string) => where);
    mockGetAccess.mockReturnValue("region = 1727");
    const where = buildLandLayerWhere(
      { fields: textFields },
      { ...SCOPE, lockedViloyat: "Toshkent viloyati" },
    );
    expect(where).toContain("Toshkent");
    expect(where).toContain("yil LIKE '2026%'");
    expect(mockAccess).not.toHaveBeenCalled();
  });

  it("uses `district` for a numeric tuman and `tuman` for a name", () => {
    expect(buildLandLayerWhere({ fields: textFields }, { ...SCOPE, tuman: "1724" })).toContain("district = '1724'");
    expect(buildLandLayerWhere({ fields: textFields }, { ...SCOPE, tuman: "Guliston" })).toContain("Guliston");
  });

  it("compares a numeric `district` column without quotes", () => {
    const fields = [...textFields.slice(0, 3), { name: "district", type: "integer" }] as __esri.Field[];
    expect(buildLandLayerWhere({ fields }, { ...SCOPE, tuman: "1724" })).toContain("district = 1724");
  });

  it("a tuman the layer cannot filter by matches nothing (not the whole viloyat)", () => {
    const noDistrict = textFields.filter((f) => f.name !== "district");
    expect(buildLandLayerWhere({ fields: noDistrict }, { ...SCOPE, tuman: "1724" })).toContain("1=0");
    const noTuman = textFields.filter((f) => f.name !== "tuman");
    expect(buildLandLayerWhere({ fields: noTuman }, { ...SCOPE, tuman: "Guliston" })).toContain("1=0");
  });

  describe("with region/district codes", () => {
    const regionFields = (type: string): __esri.Field[] => [
      { name: "yil", type: "string" },
      { name: "viloyat", type: "string" },
      { name: "region", type },
    ] as __esri.Field[];
    const NAME_SCOPE = { ...SCOPE, viloyat: "Qoraqalpog'iston Respublikasi" };

    it("uses a numeric region code instead of the viloyat name", () => {
      const where = buildLandLayerWhere({ fields: regionFields("integer") }, NAME_SCOPE, { region: 1735, district: null });
      expect(where).toContain("region = 1735");
      expect(where).not.toContain("viloyat");
    });

    it("quotes the region code for a text field", () => {
      const where = buildLandLayerWhere({ fields: regionFields("string") }, NAME_SCOPE, { region: 1735, district: null });
      expect(where).toContain("region = '1735'");
      expect(where).not.toContain("viloyat");
    });

    it("uses the district code instead of the tuman name", () => {
      const fields = [...regionFields("integer"), { name: "tuman", type: "string" }, { name: "district", type: "integer" }] as __esri.Field[];
      const where = buildLandLayerWhere({ fields }, { ...NAME_SCOPE, tuman: "Nukus" }, { region: 1735, district: 1735401 });
      expect(where).toContain("district = 1735401");
      expect(where).not.toContain("Nukus");
    });

    it("keeps names for a layer without a region field", () => {
      const where = buildLandLayerWhere({ fields: textFields }, SCOPE, { region: 1735, district: null });
      expect(where).toContain("Sirdaryo");
      expect(where).not.toContain("region");
    });
  });

  it("is empty until the layer has a year column and a year is chosen", () => {
    expect(buildLandLayerWhere({ fields: textFields }, { ...SCOPE, yil: "" })).toBe("");
    expect(buildLandLayerWhere({ fields: [] }, SCOPE)).toBe("");
  });
});

describe("syncAgriLandLayers codes", () => {
  const withRegion = (): FakeLayer => fakeLayer({
    url: "https://x/Agriculture/Agri_reserve_land/FeatureServer/1",
    fields: [{ name: "yil", type: "string" }, { name: "viloyat", type: "string" }, { name: "region", type: "integer" }] as __esri.Field[],
  });

  it("filters by the codes from getLandScope", async () => {
    mockLandScope.mockResolvedValue({ year: "2026", region: 1735, district: null, turlar: [] });
    const r = withRegion();
    await syncAgriLandLayers(viewOf([r]), "reserve", SCOPE);
    expect(r.definitionExpression).toContain("region = 1735");
    expect(r.definitionExpression).not.toContain("viloyat");
    expect(mockLandScope).toHaveBeenCalledWith(expect.objectContaining({ yil: "2026", viloyat: "Sirdaryo viloyati" }));
  });

  it("falls back to names when codes are unknown", async () => {
    const r = withRegion();
    await syncAgriLandLayers(viewOf([r]), "reserve", SCOPE);
    expect(r.definitionExpression).toContain("Sirdaryo");
  });

  it("falls back to names when resolving the codes fails", async () => {
    mockLandScope.mockRejectedValue(new Error("bootstrap failed"));
    const r = withRegion();
    await syncAgriLandLayers(viewOf([r]), "reserve", SCOPE);
    expect(r.definitionExpression).toContain("Sirdaryo");
  });
});

describe("syncAgriLandLayers", () => {
  const reserve = (): FakeLayer => fakeLayer({
    url: "https://x/Agriculture/Agri_reserve_land/FeatureServer/1",
  });
  const unused = (): FakeLayer => fakeLayer({ title: "Agri unused land" });

  it("shows the active layer filtered and hides the other one", async () => {
    const r = reserve();
    const u = { ...unused(), visible: true };
    await syncAgriLandLayers(viewOf([r, u]), "reserve", SCOPE);
    expect(r.visible).toBe(true);
    expect(r.definitionExpression).toContain("yil LIKE '2026%'");
    expect(u.visible).toBe(false);
  });

  it("switching overlays swaps the visible layer", async () => {
    const r = reserve();
    const u = unused();
    await syncAgriLandLayers(viewOf([r, u]), "reserve", SCOPE);
    await syncAgriLandLayers(viewOf([r, u]), "unused", SCOPE);
    expect(r.visible).toBe(false);
    expect(u.visible).toBe(true);
  });

  it("hides the field layers so only the land polygons stay on the map", async () => {
    const r = reserve();
    const fields = fakeLayer({ title: "agri sirdaryo 2026 year", visible: true });
    const roads = fakeLayer({ title: "roads", visible: true });
    await syncAgriLandLayers(viewOf([r, fields, roads]), "reserve", SCOPE);
    expect(r.visible).toBe(true);
    expect(fields.visible).toBe(false);
    expect(roads.visible).toBe(true);
  });

  it("leaves the field layers alone when no overlay is on", async () => {
    const fields = fakeLayer({ title: "agri sirdaryo 2026 year", visible: true });
    await syncAgriLandLayers(viewOf([fields]), null, SCOPE);
    expect(fields.visible).toBe(true);
  });

  it("hides both when nothing is active", async () => {
    const r = { ...reserve(), visible: true };
    const u = { ...unused(), visible: true };
    await syncAgriLandLayers(viewOf([r, u]), null, SCOPE);
    expect([r.visible, u.visible]).toEqual([false, false]);
  });

  it("narrows the reserve layer to the crop picked on the chart", async () => {
    const r = reserve();
    await syncAgriLandLayers(viewOf([r]), "reserve", SCOPE, "turi IN ('Paxta')");
    expect(r.definitionExpression).toContain("yil LIKE '2026%'");
    expect(r.definitionExpression.endsWith(") AND (turi IN ('Paxta'))")).toBe(true);
  });

  it("colours the filtered layer before showing it", async () => {
    const r = reserve();
    const seen: boolean[] = [];
    const beforeShow = jest.fn(async (layer: __esri.FeatureLayer) => {
      seen.push(layer.visible);
    });
    await syncAgriLandLayers(viewOf([r]), "reserve", SCOPE, "", beforeShow);
    expect(seen).toEqual([false]);
    expect(r.definitionExpression).toContain("yil LIKE '2026%'");
    expect(r.visible).toBe(true);
  });

  it("asks for the colour fields with the shapes, so no extra attribute queries follow", async () => {
    const r = reserve() as FakeLayer & { renderer?: unknown; outFields?: string[] | null };
    r.outFields = ["objectid"];
    await syncAgriLandLayers(viewOf([r]), "reserve", SCOPE, "", async (layer) => {
      (layer as unknown as { renderer: unknown }).renderer = {
        type: "unique-value",
        valueExpression: 'var t = $feature["turi"]; var c = $feature["crop_id"]; return t;',
      };
    });
    expect(r.outFields).toEqual(["objectid", "turi", "crop_id"]);
    expect(r.visible).toBe(true);
  });

  it("asks for the crop colour columns before the colours are built", async () => {
    const r = reserve() as FakeLayer & { outFields?: string[] | null };
    r.fields = [...textFields, { name: "turi", type: "string" }, { name: "crop_id", type: "string" }] as __esri.Field[];
    const seen: unknown[] = [];
    await syncAgriLandLayers(viewOf([r]), "reserve", SCOPE, "", async (layer) => {
      seen.push(layer.outFields);
    });
    expect(seen).toEqual([["turi", "crop_id"]]);
  });

  it("keeps all fields when the layer already asks for every field", async () => {
    const r = reserve() as FakeLayer & { renderer?: unknown; outFields?: string[] | null };
    r.outFields = ["*"];
    r.renderer = { type: "unique-value", field: "turi" };
    await syncAgriLandLayers(viewOf([r]), "reserve", SCOPE);
    expect(r.outFields).toEqual(["*"]);
  });

  it("reads a plain renderer field", async () => {
    const u = unused() as FakeLayer & { renderer?: unknown; outFields?: string[] | null };
    u.renderer = { type: "unique-value", field: "turi" };
    await syncAgriLandLayers(viewOf([u]), "unused", SCOPE);
    expect(u.outFields).toEqual(["turi"]);
  });

  it("still shows the polygons when colouring fails", async () => {
    const u = unused();
    await syncAgriLandLayers(viewOf([u]), "unused", SCOPE, "", async () => {
      throw new Error("no rows");
    });
    expect(u.visible).toBe(true);
  });

  it("does not colour a layer with nothing to show", async () => {
    const beforeShow = jest.fn(async () => undefined);
    await syncAgriLandLayers(viewOf([reserve()]), "reserve", { ...SCOPE, yil: "" }, "", beforeShow);
    expect(beforeShow).not.toHaveBeenCalled();
  });

  it("ignores a crop pick for the unused layer and before a year is known", async () => {
    const u = unused();
    await syncAgriLandLayers(viewOf([u]), "unused", SCOPE, "turi IN ('Paxta')");
    expect(u.definitionExpression).not.toContain("Paxta");
    const r = reserve();
    await syncAgriLandLayers(viewOf([r]), "reserve", { ...SCOPE, yil: "" }, "turi IN ('Paxta')");
    expect(r.definitionExpression).toBe("1=0");
  });

  it("republic: draws nothing on the map and loads nothing", async () => {
    const r = { ...reserve(), visible: true };
    const add = jest.fn();
    const republic = { ...SCOPE, viloyat: "" };
    mockLoad.mockClear();
    await syncAgriLandLayers(viewOf([r], add), "reserve", republic);
    expect(r.visible).toBe(false);
    expect(r.load).not.toHaveBeenCalled();
    await syncAgriLandLayers(viewOf([], add), "unused", republic);
    expect(add).not.toHaveBeenCalled();
    expect(mockLoad).not.toHaveBeenCalled();
  });

  it("a locked viloyat is not the republic", async () => {
    const r = reserve();
    await syncAgriLandLayers(viewOf([r]), "reserve", { ...SCOPE, viloyat: "", lockedViloyat: "Andijon viloyati" });
    expect(r.visible).toBe(true);
  });

  it("draws nothing before a year is known", async () => {
    const r = reserve();
    await syncAgriLandLayers(viewOf([r]), "reserve", { ...SCOPE, yil: "" });
    expect(r.definitionExpression).toBe("1=0");
  });

  it("ignores a non-feature layer that only shares the name", async () => {
    class FakeFeatureLayer {
      url: string;
      visible: boolean;
      definitionExpression = "";
      fields = textFields;
      constructor(props: { url: string; visible: boolean }) {
        this.url = props.url;
        this.visible = props.visible;
      }
      load(): Promise<void> {
        return Promise.resolve();
      }
    }
    mockLoad.mockResolvedValue([FakeFeatureLayer]);
    const add = jest.fn();
    const group = fakeLayer({ type: "group", title: "Agri reserve land" });
    await syncAgriLandLayers(viewOf([group], add), "reserve", SCOPE);
    const added = add.mock.calls[0][0] as FakeFeatureLayer;
    expect(added.url).toMatch(/Agri_reserve_land\/FeatureServer\/1$/);
    expect(added.visible).toBe(true);
    expect(group.visible).toBe(false);
  });

  describe("lazy creation", () => {
    class LazyLayer {
      type = "feature";
      url: string;
      visible: boolean;
      definitionExpression = "";
      fields = textFields;
      load = jest.fn((): Promise<void> => Promise.resolve());
      constructor(props: { url: string; visible: boolean }) {
        this.url = props.url;
        this.visible = props.visible;
      }
    }
    const setup = () => {
      const created: LazyLayer[] = [];
      mockLoad.mockReset();
      mockLoad.mockResolvedValue([
        function make(props: { url: string; visible: boolean }): LazyLayer {
          const layer = new LazyLayer(props);
          created.push(layer);
          return layer;
        },
      ]);
      const map = {
        allLayers: { toArray: () => created },
        add: jest.fn(),
        remove: jest.fn(),
      };
      return { created, map, view: { map } as unknown as __esri.MapView };
    };

    it("creates no layer while both overlays are off, even when the filter changes", async () => {
      const { created, map, view } = setup();
      await syncAgriLandLayers(view, null, SCOPE);
      await syncAgriLandLayers(view, null, { ...SCOPE, yil: "2025" });
      await syncAgriLandLayers(view, null, { ...SCOPE, tuman: "Guliston" }, "turi IN ('Paxta')");
      expect(created).toHaveLength(0);
      expect(map.add).not.toHaveBeenCalled();
      expect(mockLoad).not.toHaveBeenCalled();
    });

    it("creates the layer once on first switch-on with the current filter, then reuses it", async () => {
      const { created, map, view } = setup();
      await syncAgriLandLayers(view, null, SCOPE);
      const scope = { ...SCOPE, yil: "2025" };
      await syncAgriLandLayers(view, "reserve", scope);
      expect(created).toHaveLength(1);
      expect(created[0].definitionExpression).toContain("yil LIKE '2025%'");
      expect(created[0].visible).toBe(true);
      await syncAgriLandLayers(view, null, scope);
      expect(created[0].visible).toBe(false);
      await syncAgriLandLayers(view, "reserve", scope);
      expect(created).toHaveLength(1);
      expect(map.add).toHaveBeenCalledTimes(1);
      expect(created[0].visible).toBe(true);
    });
  });

  it("a newer sync wins over one still loading", async () => {
    let finishLoad: () => void = () => undefined;
    const r = reserve();
    r.load.mockImplementation(() => new Promise<void>((resolve) => { finishLoad = resolve; }));
    const u = unused();
    const first = syncAgriLandLayers(viewOf([r, u]), "reserve", SCOPE);
    await syncAgriLandLayers(viewOf([r, u]), "unused", SCOPE);
    finishLoad();
    await first;
    expect(r.visible).toBe(false);
    expect(u.visible).toBe(true);
  });

  it("a layer it added that failed to load is dropped and rebuilt on the next sync", async () => {
    let attempt = 0;
    class FlakyFeatureLayer {
      url: string;
      visible: boolean;
      definitionExpression = "";
      fields = textFields;
      readonly fails = attempt++ === 0;
      constructor(props: { url: string; visible: boolean }) {
        this.url = props.url;
        this.visible = props.visible;
      }
      load(): Promise<void> {
        return this.fails ? Promise.reject(new Error("Token Required")) : Promise.resolve();
      }
    }
    mockLoad.mockResolvedValue([FlakyFeatureLayer]);
    const layers: FlakyFeatureLayer[] = [];
    const map = {
      allLayers: { toArray: () => [] },
      add: jest.fn((layer: FlakyFeatureLayer) => layers.push(layer)),
      remove: jest.fn((layer: FlakyFeatureLayer) => layers.splice(layers.indexOf(layer), 1)),
    };
    const view = { map } as unknown as __esri.MapView;
    await expect(syncAgriLandLayers(view, "unused", SCOPE)).rejects.toThrow("Token Required");
    expect(map.remove).toHaveBeenCalledTimes(1);
    await syncAgriLandLayers(view, "unused", SCOPE);
    expect(map.add).toHaveBeenCalledTimes(2);
    expect(layers).toHaveLength(1);
    expect(layers[0].visible).toBe(true);
  });
});

describe("syncAgriLandLayers waits for the view to stop moving", () => {
  const originalRaf = globalThis.requestAnimationFrame;
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  };

  interface MovingView {
    view: __esri.MapView;
    setStationary: (value: boolean) => void;
  }

  const movingView = (layers: FakeLayer[], stationary: boolean): MovingView => {
    const waiters: Array<() => void> = [];
    const state = { stationary };
    const view = {
      map: { allLayers: { toArray: () => layers }, add: jest.fn() },
      get stationary(): boolean {
        return state.stationary;
      },
    } as unknown as __esri.MapView;
    mockLoad.mockReset();
    mockLoad.mockResolvedValue([
      {
        whenOnce: (getter: () => boolean): Promise<boolean> =>
          new Promise<boolean>((resolve) => {
            waiters.push(() => {
              if (getter()) resolve(true);
            });
          }),
      },
    ]);
    return {
      view,
      setStationary: (value: boolean): void => {
        state.stationary = value;
        waiters.forEach((check) => check());
      },
    };
  };

  const reserveLayer = (): FakeLayer =>
    fakeLayer({ url: "https://x/Agriculture/Agri_reserve_land/FeatureServer/1" });

  beforeEach(() => {
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback): number => {
      cb(0);
      return 0;
    }) as typeof requestAnimationFrame;
  });

  afterEach(() => {
    globalThis.requestAnimationFrame = originalRaf;
    jest.useRealTimers();
  });

  it("hides the layer before the filter changes and before colouring runs", async () => {
    const r = { ...reserveLayer(), visible: true };
    const seenAtFilter: boolean[] = [];
    let expression = "";
    Object.defineProperty(r, "definitionExpression", {
      get: () => expression,
      set: (value: string) => {
        seenAtFilter.push(r.visible);
        expression = value;
      },
    });
    const seenAtColour: boolean[] = [];
    const { view } = movingView([r], true);
    await syncAgriLandLayers(view, "reserve", SCOPE, "", async (layer) => {
      seenAtColour.push(layer.visible);
    });
    expect(seenAtFilter).toEqual([false]);
    expect(seenAtColour).toEqual([false]);
    expect(r.visible).toBe(true);
  });

  it("shows the layer only once the view is stationary", async () => {
    const r = reserveLayer();
    const { view, setStationary } = movingView([r], false);
    const pending = syncAgriLandLayers(view, "reserve", SCOPE);
    await flush();
    expect(r.visible).toBe(false);
    setStationary(true);
    await expect(pending).resolves.toBe(r);
    expect(r.visible).toBe(true);
  });

  it("shows the layer after the 3 s cap even if the view never stops", async () => {
    jest.useFakeTimers();
    const r = reserveLayer();
    const { view } = movingView([r], false);
    const pending = syncAgriLandLayers(view, "reserve", SCOPE);
    await jest.advanceTimersByTimeAsync(3200);
    expect(r.visible).toBe(false);
    await jest.advanceTimersByTimeAsync(200);
    await expect(pending).resolves.toBe(r);
    expect(r.visible).toBe(true);
  });

  it("a newer sync during the wait wins and the old one shows nothing", async () => {
    const r = reserveLayer();
    const u = fakeLayer({ title: "Agri unused land" });
    const { view, setStationary } = movingView([r, u], false);
    const first = syncAgriLandLayers(view, "reserve", SCOPE);
    await flush();
    const second = syncAgriLandLayers(view, "unused", SCOPE);
    await flush();
    setStationary(true);
    await expect(first).resolves.toBeNull();
    await expect(second).resolves.toBe(u);
    expect(r.visible).toBe(false);
    expect(u.visible).toBe(true);
  });

  it("does not show the tiled layer while a selection zoom is pending", async () => {
    const r = reserveLayer();
    const { view } = movingView([r], true);
    const end = beginAgriSelectionZoom();
    const pending = syncAgriLandLayers(view, "reserve", SCOPE);
    await new Promise<void>((resolve) => { setTimeout(resolve, 500); });
    expect(r.visible).toBe(false);
    end();
    await expect(pending).resolves.toBe(r);
    expect(r.visible).toBe(true);
  });

  it("a view without `stationary` shows right after colouring", async () => {
    const r = reserveLayer();
    mockLoad.mockReset();
    await syncAgriLandLayers(viewOf([r]), "reserve", SCOPE, "", async () => undefined);
    expect(r.visible).toBe(true);
    expect(mockLoad).not.toHaveBeenCalled();
  });
});

describe("holdInactiveLandLayersHidden", () => {
  const watchedView = (layers: FakeLayer[]) => {
    let onChange: (() => void) | null = null;
    const remove = jest.fn();
    const view = {
      map: {
        allLayers: {
          toArray: () => layers,
          on: (_name: string, cb: () => void) => {
            onChange = cb;
            return { remove };
          },
        },
      },
    } as unknown as __esri.MapView;
    return { view, remove, fireChange: () => onChange?.() };
  };

  it("hides WebMap land layers that start switched on, without loading them", () => {
    const r = fakeLayer({ title: "agri reserve land", visible: true });
    const u = fakeLayer({ url: "https://x/Agri_unused_land/FeatureServer/0", visible: true });
    const { view } = watchedView([r, u]);
    holdInactiveLandLayersHidden(view, () => null);
    expect([r.visible, u.visible]).toEqual([false, false]);
    expect(r.load).not.toHaveBeenCalled();
    expect(u.load).not.toHaveBeenCalled();
  });

  it("hides a land layer that arrives later, but not the one switched on", () => {
    const layers: FakeLayer[] = [];
    const { view, fireChange } = watchedView(layers);
    let active: "reserve" | null = null;
    holdInactiveLandLayersHidden(view, () => active);
    const r = fakeLayer({ title: "agri reserve land", visible: true });
    layers.push(r);
    fireChange();
    expect(r.visible).toBe(false);
    active = "reserve";
    r.visible = true;
    fireChange();
    expect(r.visible).toBe(true);
  });

  it("returns the unsubscribe", () => {
    const { view, remove } = watchedView([]);
    holdInactiveLandLayersHidden(view, () => null)();
    expect(remove).toHaveBeenCalledTimes(1);
  });
});

describe("syncAgriLandLayers snapshot", () => {
  const SNAP_PREFIX = "agri-land-snapshot-";
  interface Coll { items: unknown[]; toArray: () => unknown[]; add: jest.Mock; remove: jest.Mock; indexOf: (l: unknown) => number }
  const coll = (items: unknown[]): Coll => {
    const c: Coll = {
      items,
      toArray: () => c.items.slice(),
      add: jest.fn((l: unknown, i?: number) => { c.items.splice(i ?? c.items.length, 0, l); }),
      remove: jest.fn((l: unknown) => { c.items = c.items.filter((x) => x !== l); }),
      indexOf: (l) => c.items.indexOf(l),
    };
    return c;
  };
  const server = (): FakeLayer & { renderer: unknown; queryFeatures: jest.Mock; objectIdField: string } =>
    ({
      ...fakeLayer({ url: "https://x/Agri_reserve_land/FeatureServer/1" }),
      renderer: { toJSON: () => ({ v: 1 }), clone: () => ({ toJSON: () => ({ v: 1 }) }) },
      objectIdField: "OBJECTID",
      fields: textFields.map((f) => ({ ...f, toJSON: () => ({ name: f.name, type: f.type }), clone: () => ({ name: f.name, type: f.type }) })),
      queryFeatures: jest.fn(async () => { throw new Error("map layer must not be queried"); }),
    });
  const setup = (extra: unknown[] = []) => {
    const s = server();
    const q = queryLayer();
    mockReserveQuery.mockResolvedValue({ layer: q });
    const layers = coll([s, ...extra]);
    const map = {
      layers,
      get allLayers() { return { toArray: () => layers.toArray() }; },
      add: layers.add,
    };
    const view = { map, spatialReference: { wkid: 1 } } as unknown as __esri.MapView;
    return { s, q, layers, view };
  };
  const queryLayer = (): { queryFeatures: jest.Mock; sourceJSON: Record<string, unknown> } => ({
    queryFeatures: jest.fn(async () => ({ features: [{}], exceededTransferLimit: false })),
    sourceJSON: {},
  });
  const makeSnap = (id: string): FakeLayer & { id: string } =>
    ({ ...fakeLayer({ title: "agri reserve land" }), id });
  const ctorOf = () => {
    mockLoad.mockImplementation(async () => [
      function (this: Record<string, unknown>, props: Record<string, unknown>) {
        Object.assign(this, props);
      },
    ]);
  };

  beforeEach(() => { mockLoad.mockReset(); ctorOf(); mockShapeCount.mockClear(); });

  it("queries once, keeps the server layer hidden and shows the snapshot above it", async () => {
    const { s, q, layers, view } = setup();
    const out = (await syncAgriLandLayers(view, "reserve", SCOPE)) as unknown as { id: string; visible: boolean };
    expect(q.queryFeatures).toHaveBeenCalledTimes(1);
    expect(s.queryFeatures).not.toHaveBeenCalled();
    expect(s.visible).toBe(false);
    expect(out.id).toBe(`${SNAP_PREFIX}reserve`);
    expect(out.visible).toBe(true);
    expect(layers.items[1]).toBe(out);
  });

  it("sends the facts shape count as expectedCount: 2 pages together", async () => {
    mockShapeCount.mockResolvedValueOnce(7470);
    const { q, view } = setup();
    q.sourceJSON = { standardMaxRecordCount: 4000 };
    await syncAgriLandLayers(view, "reserve", SCOPE);
    const offsets = q.queryFeatures.mock.calls.map((c) => c[0].start);
    expect(offsets).toEqual([0, 4000]);
  });

  it("with a crop filter the count is not used and paging is sequential", async () => {
    mockShapeCount.mockResolvedValue(7470);
    const { q, view } = setup();
    q.sourceJSON = { standardMaxRecordCount: 4000 };
    await syncAgriLandLayers(view, "reserve", SCOPE, "crop_id = 'x'");
    expect(q.queryFeatures).toHaveBeenCalledTimes(1);
    expect(mockShapeCount).not.toHaveBeenCalled();
    mockShapeCount.mockReset();
    mockShapeCount.mockResolvedValue(null);
  });

  it("reuses the snapshot for the same where and renderer", async () => {
    const { q, view } = setup();
    const a = await syncAgriLandLayers(view, "reserve", SCOPE);
    const b = await syncAgriLandLayers(view, "reserve", SCOPE);
    expect(b).toBe(a);
    expect(q.queryFeatures).toHaveBeenCalledTimes(1);
  });

  it("a changed where queries again and removes the old snapshot", async () => {
    const { q, layers, view } = setup();
    const a = await syncAgriLandLayers(view, "reserve", SCOPE);
    const b = await syncAgriLandLayers(view, "reserve", { ...SCOPE, viloyat: "Andijon viloyati" });
    expect(b).not.toBe(a);
    expect(q.queryFeatures).toHaveBeenCalledTimes(2);
    expect(layers.items).not.toContain(a);
    expect(layers.items[1]).toBe(b);
  });

  it("falls back to the tiled server layer when the snapshot is not possible", async () => {
    const { s, q, view } = setup();
    q.sourceJSON = { standardMaxRecordCount: 30000 };
    q.queryFeatures.mockResolvedValue({ features: [], exceededTransferLimit: true });
    const out = await syncAgriLandLayers(view, "reserve", SCOPE);
    expect(out).toBe(s);
    expect(s.visible).toBe(true);
  });

  it("falls back to the tiled server layer when the snapshot layer fails to load", async () => {
    const { s, layers, view } = setup();
    // Live: a bad field list made the client-side layer fail to load and draw nothing.
    mockLoad.mockImplementation(async () => [
      function (this: Record<string, unknown>, props: Record<string, unknown>) {
        Object.assign(this, props);
        this.load = () => Promise.reject(new Error('invalid type for field "cadastral_"'));
      },
    ]);
    const out = await syncAgriLandLayers(view, "reserve", SCOPE);
    expect(out).toBe(s);
    expect(s.visible).toBe(true);
    expect(layers.items).toHaveLength(1);
  });

  it("falls back to the tiled server layer when the snapshot layer cannot be built", async () => {
    const { s, layers, view } = setup();
    mockLoad.mockImplementation(async () => { throw new Error("module load failed"); });
    const out = await syncAgriLandLayers(view, "reserve", SCOPE);
    expect(out).toBe(s);
    expect(s.visible).toBe(true);
    expect(layers.items).toHaveLength(1);
  });

  it("the snapshot path does not wait for a pending selection zoom", async () => {
    const { s, view } = setup();
    const end = beginAgriSelectionZoom();
    const out = await syncAgriLandLayers(view, "reserve", SCOPE);
    end();
    expect(out).not.toBe(s);
    expect(out).not.toBeNull();
  });

  it("findMapLandLayer ignores snapshot layers and they are hidden when off or republic", async () => {
    const snap = { ...makeSnap(`${SNAP_PREFIX}reserve`), visible: true };
    const { q, view } = setup([snap]);
    await syncAgriLandLayers(view, null, SCOPE);
    expect(snap.visible).toBe(false);
    snap.visible = true;
    await syncAgriLandLayers(view, "reserve", { ...SCOPE, viloyat: "" });
    expect(snap.visible).toBe(false);
    expect(q.queryFeatures).not.toHaveBeenCalled();
  });

  it("switching overlay hides the other overlay's snapshot", async () => {
    const snap = { ...makeSnap(`${SNAP_PREFIX}reserve`), visible: true };
    const { view } = setup([snap, unusedLayer()]);
    await syncAgriLandLayers(view, "unused", SCOPE);
    expect(snap.visible).toBe(false);
  });

  it("a stale sync adds nothing", async () => {
    const { layers, view } = setup();
    const first = syncAgriLandLayers(view, "reserve", SCOPE);
    const second = syncAgriLandLayers(view, "reserve", { ...SCOPE, viloyat: "Andijon viloyati" });
    expect(await first).toBeNull();
    await second;
    expect(layers.items.filter((l) => String((l as { id?: string }).id).startsWith(SNAP_PREFIX))).toHaveLength(1);
  });

  it("the snapshot path leaves the map layer's filter alone and hidden", async () => {
    const { s, view } = setup();
    s.definitionExpression = "OLD";
    await syncAgriLandLayers(view, "reserve", SCOPE);
    expect(s.definitionExpression).toBe("OLD");
    expect(s.visible).toBe(false);
  });

  it("on fallback the filter is set only after the snapshot attempt", async () => {
    const { s, q, view } = setup();
    q.sourceJSON = { standardMaxRecordCount: 30000 };
    const order: string[] = [];
    q.queryFeatures.mockImplementation(async () => {
      order.push(`query:${s.definitionExpression}`);
      return { features: [], exceededTransferLimit: true };
    });
    let expression = "";
    Object.defineProperty(s, "definitionExpression", {
      get: () => expression,
      set: (value: string) => { order.push("filter"); expression = value; },
    });
    const out = await syncAgriLandLayers(view, "reserve", SCOPE);
    expect(order).toEqual(["query:", "filter"]);
    expect(out).toBe(s);
    expect(s.definitionExpression).toContain("yil LIKE '2026%'");
    expect(s.visible).toBe(true);
  });

  it("a too-large selection is not queried again for the same overlay and where", async () => {
    const { s, q, view } = setup();
    q.sourceJSON = { standardMaxRecordCount: 30000 };
    q.queryFeatures.mockResolvedValue({ features: [], exceededTransferLimit: true });
    await syncAgriLandLayers(view, "reserve", SCOPE);
    s.visible = false;
    const out = await syncAgriLandLayers(view, "reserve", SCOPE);
    expect(q.queryFeatures).toHaveBeenCalledTimes(1);
    expect(out).toBe(s);
    expect(s.visible).toBe(true);
  });

  it("a transient error is retried next time", async () => {
    const { q, view } = setup();
    q.queryFeatures.mockRejectedValueOnce(new Error("network"));
    await syncAgriLandLayers(view, "reserve", SCOPE);
    const out = await syncAgriLandLayers(view, "reserve", SCOPE);
    expect(q.queryFeatures).toHaveBeenCalledTimes(2);
    expect((out as unknown as { id: string }).id).toBe(`${SNAP_PREFIX}reserve`);
  });

  it("with the cache off a too-large selection is queried again", async () => {
    const { q, view } = setup();
    q.sourceJSON = { standardMaxRecordCount: 30000 };
    q.queryFeatures.mockResolvedValue({ features: [], exceededTransferLimit: true });
    await syncAgriLandLayers(view, "reserve", SCOPE);
    setAgriCacheOn(false);
    await syncAgriLandLayers(view, "reserve", SCOPE);
    setAgriCacheOn(true);
    expect(q.queryFeatures).toHaveBeenCalledTimes(2);
  });

  it("falls back to tiles when the query layer cannot be loaded", async () => {
    const { s, view } = setup();
    mockReserveQuery.mockRejectedValue(new Error("metadata failed"));
    const out = await syncAgriLandLayers(view, "reserve", SCOPE);
    expect(out).toBe(s);
    expect(s.visible).toBe(true);
  });

  function unusedLayer(): FakeLayer {
    return fakeLayer({ title: "Agri unused land" });
  }
});

describe("syncAgriLandLayers server image", () => {
  const reserveServer = (): FakeLayer & { queryFeatures: jest.Mock } => ({
    ...fakeLayer({ url: "https://x/Agri_reserve_land/FeatureServer/1", title: "agri reserve land", visible: true }),
    queryFeatures: jest.fn(),
  });
  const snapshot = (): FakeLayer & { id: string } => ({
    ...fakeLayer({ title: "agri reserve land", visible: true }),
    id: "agri-land-snapshot-reserve",
  });
  const imageLayer = (overlay: string, visible = true): FakeLayer & { id: string } => ({
    ...fakeLayer({ visible }),
    id: `agri-land-image-${overlay}`,
  });
  const viewWith = (layers: unknown[]): __esri.MapView =>
    ({
      map: { allLayers: { toArray: () => layers }, add: jest.fn(), layers: undefined },
      spatialReference: { wkid: 1 },
    }) as unknown as __esri.MapView;

  beforeEach(() => {
    mockCanImage.mockReturnValue(true);
  });

  it("shows the image layer first: tiled layer and snapshot stay hidden, nothing is queried", async () => {
    const server = reserveServer();
    const snap = snapshot();
    const image = imageLayer("reserve");
    mockShowImage.mockResolvedValue(image);
    const out = await syncAgriLandLayers(viewWith([server, snap]), "reserve", SCOPE);
    expect(out).toBe(image);
    expect(server.visible).toBe(false);
    expect(snap.visible).toBe(false);
    expect(server.queryFeatures).not.toHaveBeenCalled();
    expect(mockReserveQuery).not.toHaveBeenCalled();
    expect(mockShowImage).toHaveBeenCalledWith(
      expect.objectContaining({ overlay: "reserve", where: expect.stringContaining("yil LIKE '2026%'"), serverLayer: server }),
    );
  });

  it("passes the crop where and the crop colours to the image layer (reserve only)", async () => {
    const server = reserveServer();
    const renderer = { type: "unique-value", field: "turi" };
    mockImageRenderer.mockResolvedValue(renderer);
    mockShowImage.mockResolvedValue(imageLayer("reserve"));
    const beforeShow = jest.fn(async () => true);
    await syncAgriLandLayers(viewWith([server]), "reserve", SCOPE, "turi = 'Paxta'", beforeShow);
    expect(mockShowImage).toHaveBeenCalledWith(
      expect.objectContaining({ renderer, where: expect.stringContaining("(turi = 'Paxta')") }),
    );
    expect(mockImageRenderer).toHaveBeenCalledWith(server, "reserve", SCOPE, expect.any(Function));
    expect(beforeShow).not.toHaveBeenCalled();
  });

  it("passes the red unused-land colours to the unused image layer", async () => {
    // Live: the unused picture used the service's own faint drawing (no colours asked for).
    const unusedServer = fakeLayer({ url: "https://x/Agri_unused_land/FeatureServer/2", title: "agri unused land", visible: true });
    const renderer = { type: "simple" };
    mockImageRenderer.mockResolvedValue(renderer);
    mockShowImage.mockResolvedValue(imageLayer("unused"));
    await syncAgriLandLayers(viewWith([unusedServer]), "unused", SCOPE, "", jest.fn(async () => true));
    expect(mockImageRenderer).toHaveBeenCalledWith(unusedServer, "unused", SCOPE, expect.any(Function));
    expect(mockShowImage).toHaveBeenCalledWith(expect.objectContaining({ overlay: "unused", renderer }));
  });

  it("keeps the service's own drawing when no colouring is asked for", async () => {
    mockShowImage.mockResolvedValue(imageLayer("reserve"));
    await syncAgriLandLayers(viewWith([reserveServer()]), "reserve", SCOPE);
    expect(mockImageRenderer).not.toHaveBeenCalled();
    expect(mockShowImage).toHaveBeenCalledWith(expect.objectContaining({ renderer: null }));
  });

  it("still shows the image when the crop colours cannot be built", async () => {
    mockImageRenderer.mockRejectedValue(new Error("rows failed"));
    mockShowImage.mockResolvedValue(imageLayer("reserve"));
    const out = await syncAgriLandLayers(viewWith([reserveServer()]), "reserve", SCOPE, "", jest.fn());
    expect(out).not.toBeNull();
    expect(mockShowImage).toHaveBeenCalledWith(expect.objectContaining({ renderer: null }));
  });

  it("falls back to the snapshot path when the image layer is not possible", async () => {
    const server = reserveServer();
    mockShowImage.mockResolvedValue(null);
    const out = await syncAgriLandLayers(viewWith([server]), "reserve", SCOPE);
    expect(mockReserveQuery).toHaveBeenCalled();
    expect(out).toBe(server);
    expect(server.visible).toBe(true);
  });

  it("skips the image path for a layer without a FeatureServer url", async () => {
    mockCanImage.mockReturnValue(false);
    const server = reserveServer();
    await syncAgriLandLayers(viewWith([server]), "reserve", SCOPE);
    expect(mockShowImage).not.toHaveBeenCalled();
    expect(server.visible).toBe(true);
  });

  it("turning the overlay off, switching it or going republic hides the image layers", async () => {
    const server = reserveServer();
    const reserveImage = imageLayer("reserve");
    const unusedImage = imageLayer("unused");
    const unusedServer = fakeLayer({ url: "https://x/Agri_unused_land/FeatureServer/2", title: "agri unused land" });
    const layers = [server, unusedServer, reserveImage, unusedImage];
    await syncAgriLandLayers(viewWith(layers), null, SCOPE);
    expect(reserveImage.visible).toBe(false);
    expect(unusedImage.visible).toBe(false);

    reserveImage.visible = true;
    unusedImage.visible = true;
    mockShowImage.mockResolvedValue(unusedImage);
    await syncAgriLandLayers(viewWith(layers), "unused", SCOPE);
    expect(reserveImage.visible).toBe(false);

    unusedImage.visible = true;
    await syncAgriLandLayers(viewWith(layers), "unused", { ...SCOPE, viloyat: "" });
    expect(unusedImage.visible).toBe(false);
  });

  it("holdInactiveLandLayersHidden hides an image layer that is not switched on", () => {
    const reserveImage = imageLayer("reserve");
    holdInactiveLandLayersHidden(viewWith([reserveImage]), () => "unused");
    expect(reserveImage.visible).toBe(false);
  });

  it("findMapLandLayer does not take an image layer for the land layer", async () => {
    const image = { ...imageLayer("reserve"), type: "map-image", title: "agri reserve land" };
    const out = await syncAgriLandLayers(viewWith([image]), "reserve", SCOPE).catch(() => null);
    expect(out).toBeNull();
    expect(mockShowImage).not.toHaveBeenCalled();
  });

  it("a stale sync shows nothing", async () => {
    const server = reserveServer();
    let release: () => void = () => undefined;
    mockShowImage.mockImplementation(
      async (o) => {
        await new Promise<void>((resolve) => { release = resolve; });
        return (o.isStale as () => boolean)() ? null : imageLayer("reserve");
      },
    );
    const first = syncAgriLandLayers(viewWith([server]), "reserve", SCOPE);
    for (let i = 0; i < 30; i += 1) await Promise.resolve();
    mockShowImage.mockResolvedValue(imageLayer("reserve"));
    await syncAgriLandLayers(viewWith([server]), "reserve", SCOPE);
    release();
    await expect(first).resolves.toBeNull();
  });

  it("waits for the selection zoom before asking for the image", async () => {
    const server = reserveServer();
    mockShowImage.mockResolvedValue(imageLayer("reserve"));
    const view = { ...viewWith([server]), stationary: true } as unknown as __esri.MapView;
    const originalRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback): number => { cb(0); return 0; }) as typeof requestAnimationFrame;
    const done = beginAgriSelectionZoom();
    const pending = syncAgriLandLayers(view, "reserve", SCOPE);
    for (let i = 0; i < 30; i += 1) await Promise.resolve();
    expect(mockShowImage).not.toHaveBeenCalled();
    done();
    await pending;
    expect(mockShowImage).toHaveBeenCalled();
    globalThis.requestAnimationFrame = originalRaf;
  });
});
