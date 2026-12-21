const mockLoad = jest.fn<Promise<unknown[]>, [string[]]>();
jest.mock("jimu-arcgis", () => ({
  loadArcGISJSAPIModules: (mods: string[]) => mockLoad(mods),
}));

import {
  canShowLandImage,
  findLandImageLayer,
  hideLandImageLayers,
  landImageUrl,
  showLandImageLayer,
} from "./agri-land-image-layer";

const RESERVE_URL = "https://x/Agriculture/Agri_reserve_land/FeatureServer/1";
const UNUSED_URL = "https://x/Agriculture/Agri_unused_land/FeatureServer/2";

interface FakeSublayer {
  id: number;
  title: string;
  definitionExpression: string;
  renderer: unknown;
  visible: boolean;
}

class FakeImageLayer {
  id: string;
  url: string;
  visible: boolean;
  listMode: string;
  sublayers: FakeSublayer[];
  load = jest.fn((): Promise<void> => Promise.resolve());
  constructor(props: Record<string, unknown>) {
    Object.assign(this, props);
    this.id = String(props.id);
    this.url = String(props.url);
    this.visible = Boolean(props.visible);
    this.listMode = String(props.listMode);
    this.sublayers = props.sublayers as FakeSublayer[];
  }
  findSublayerById(id: number): FakeSublayer | undefined {
    return this.sublayers.find((s) => s.id === id);
  }
}

interface Setup {
  server: { url: string; title: string };
  items: unknown[];
  view: __esri.MapView;
  collection: { add: jest.Mock; remove: jest.Mock; indexOf: (l: unknown) => number };
  created: FakeImageLayer[];
}

const setup = (url = RESERVE_URL): Setup => {
  const server = { url, title: "agri reserve land" };
  const items: unknown[] = [server];
  const created: FakeImageLayer[] = [];
  mockLoad.mockReset().mockResolvedValue([
    function make(props: Record<string, unknown>): FakeImageLayer {
      const layer = new FakeImageLayer(props);
      created.push(layer);
      return layer;
    },
  ]);
  const collection = {
    add: jest.fn((layer: unknown, index?: number) => { items.splice(index ?? items.length, 0, layer); }),
    remove: jest.fn((layer: unknown) => { items.splice(items.indexOf(layer), 1); }),
    indexOf: (layer: unknown) => items.indexOf(layer),
  };
  const view = { map: { allLayers: { toArray: () => items.slice() } } } as unknown as __esri.MapView;
  return { server, items, view, collection, created };
};

const show = (s: Setup, where: string, renderer: unknown = null, overlay: "reserve" | "unused" = "reserve", isStale = () => false) =>
  showLandImageLayer({
    view: s.view,
    overlay,
    serverLayer: s.server as unknown as __esri.FeatureLayer,
    collection: s.collection,
    where,
    renderer,
    isStale,
  });

describe("landImageUrl with a separate layer id (WebMap layers)", () => {
  // Live: the WebMap land layers have url '.../Agri_reserve_land/FeatureServer'
  // and layerId 1, so the image path was never taken.
  it("uses the layer id when the url ends at the service", () => {
    expect(landImageUrl("https://x/Agriculture/Agri_reserve_land/FeatureServer", 1)).toEqual({
      url: "https://x/Agriculture/Agri_reserve_land/MapServer",
      sublayerId: 1,
    });
    expect(canShowLandImage("https://x/y/FeatureServer/", 2)).toBe(true);
  });

  it("needs a layer id when the url has none", () => {
    expect(landImageUrl("https://x/y/FeatureServer")).toBeNull();
    expect(landImageUrl("https://x/y/FeatureServer", Number.NaN)).toBeNull();
  });

  it("prefers the id in the url", () => {
    expect(landImageUrl("https://x/y/FeatureServer/3", 1)?.sublayerId).toBe(3);
  });
});

describe("landImageUrl", () => {
  it("derives the MapServer url and the sublayer id from the FeatureServer url", () => {
    expect(landImageUrl(RESERVE_URL)).toEqual({ url: "https://x/Agriculture/Agri_reserve_land/MapServer", sublayerId: 1 });
    expect(landImageUrl(UNUSED_URL)?.sublayerId).toBe(2);
    expect(landImageUrl("https://x/y/FeatureServer/3?token=1")?.url).toBe("https://x/y/MapServer");
  });

  it("is null for a url that is not a FeatureServer layer", () => {
    expect(landImageUrl("")).toBeNull();
    expect(landImageUrl("https://x/y/MapServer/1")).toBeNull();
    expect(canShowLandImage(RESERVE_URL)).toBe(true);
    expect(canShowLandImage("https://x/y")).toBe(false);
  });
});

describe("showLandImageLayer", () => {
  it("creates one hidden-in-legend image layer above the land layer with the filtered sublayer", async () => {
    const s = setup();
    const renderer = { type: "unique-value", field: "turi" };
    const layer = (await show(s, "yil = 2026", renderer)) as unknown as FakeImageLayer;
    expect(layer.id).toBe("agri-land-image-reserve");
    expect(layer.url).toBe("https://x/Agriculture/Agri_reserve_land/MapServer");
    expect(layer.listMode).toBe("hide");
    expect(layer.sublayers).toEqual([
      { id: 1, title: "agri reserve land", definitionExpression: "yil = 2026", renderer, visible: true },
    ]);
    expect(layer.visible).toBe(true);
    expect(s.items[1]).toBe(layer);
    expect(findLandImageLayer(s.view.map as __esri.Map, "reserve")).toBe(layer);
  });

  it("uses the unused titles and sublayer id", async () => {
    const s = setup(UNUSED_URL);
    s.server.title = "agri unused land";
    const layer = (await show(s, "1=1", null, "unused")) as unknown as FakeImageLayer;
    expect(layer.sublayers[0]).toMatchObject({ id: 2, title: "agri unused land" });
  });

  it("updates the existing sublayer instead of creating again", async () => {
    const s = setup();
    const first = (await show(s, "a", null)) as unknown as FakeImageLayer;
    const second = (await show(s, "b", { type: "unique-value" })) as unknown as FakeImageLayer;
    expect(second).toBe(first);
    expect(s.created).toHaveLength(1);
    expect(first.sublayers[0].definitionExpression).toBe("b");
    expect(first.sublayers[0].renderer).toEqual({ type: "unique-value" });
  });

  it("changes nothing when where and renderer are unchanged", async () => {
    const s = setup();
    const layer = (await show(s, "a", { type: "unique-value" })) as unknown as FakeImageLayer;
    const sub = layer.sublayers[0];
    const writes = jest.fn();
    layer.sublayers[0] = new Proxy(sub, {
      set(target, key, value): boolean {
        writes(key);
        return Reflect.set(target, key, value);
      },
    });
    await show(s, "a", { type: "unique-value" });
    expect(writes).not.toHaveBeenCalled();
  });

  it("shows a hidden layer again for the same where", async () => {
    const s = setup();
    const layer = (await show(s, "a")) as unknown as FakeImageLayer;
    layer.visible = false;
    await show(s, "a");
    expect(layer.visible).toBe(true);
  });

  it("returns null when the image layer cannot load", async () => {
    const s = setup();
    mockLoad.mockResolvedValue([
      function make(): FakeImageLayer {
        const layer = new FakeImageLayer({ id: "x", url: "u", visible: false, listMode: "hide", sublayers: [] });
        layer.load.mockRejectedValue(new Error("boom"));
        return layer;
      },
    ]);
    await expect(show(s, "a")).resolves.toBeNull();
    expect(s.collection.add).not.toHaveBeenCalled();
  });

  it("returns null when the module cannot be loaded", async () => {
    const s = setup();
    mockLoad.mockRejectedValue(new Error("no module"));
    await expect(show(s, "a")).resolves.toBeNull();
  });

  it("adds nothing when a newer sync started", async () => {
    const s = setup();
    await expect(show(s, "a", null, "reserve", () => true)).resolves.toBeNull();
    expect(s.collection.add).not.toHaveBeenCalled();
  });

  it("returns null without a MapServer url", async () => {
    const s = setup("https://x/y");
    await expect(show(s, "a")).resolves.toBeNull();
  });
});

describe("hideLandImageLayers", () => {
  it("hides every image layer except the one kept", async () => {
    const s = setup();
    const reserve = (await show(s, "a")) as unknown as FakeImageLayer;
    s.server.url = UNUSED_URL;
    const unused = (await show(s, "a", null, "unused")) as unknown as FakeImageLayer;
    hideLandImageLayers(s.view.map as __esri.Map, "unused");
    expect(reserve.visible).toBe(false);
    expect(unused.visible).toBe(true);
    hideLandImageLayers(s.view.map as __esri.Map, null);
    expect(unused.visible).toBe(false);
  });
});
