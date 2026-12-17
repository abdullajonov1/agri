/**
 * End-to-end flow of the admin borders with the real sync / outline-query /
 * graphics code and fake services: how many queries each user action sends.
 */
import type FeatureLayer from "esri/layers/FeatureLayer";
import type EsriMap from "esri/Map";
import type { AdminBoundaryView } from "./boundary-modules";

type Props = Record<string, unknown>;

const REGION_URL = "https://s/regions/5";
const TUMAN_URL = "https://s/Tuman_chegara/FeatureServer/0";
const DISTRICT_URL = "https://s/district/3";

interface FakeService {
  layer: FeatureLayer;
  queryFeatures: jest.Mock<Promise<{ features: Props[] }>, [Props]>;
  queryFeatureCount: jest.Mock;
  /** Resolves queries on viloyat 1708 only after the gate opens. */
  gate: Promise<void> | null;
  fail: boolean;
}

const services = new Map<string, FakeService>();

function extentOf(i: number): Props {
  return {
    xmin: i,
    ymin: 0,
    xmax: i + 1,
    ymax: 1,
    union(this: Props, other: Props) {
      return extentOf(Math.min(Number(this.xmin), Number(other.xmin)));
    },
    clone() {
      return extentOf(i);
    },
  };
}

const districtFeature = (soato: number): Props => ({
  attributes: { soato, tuman_nomi: `T${soato}` },
  geometry: { type: "polygon", extent: extentOf(soato % 1000), centroid: { type: "point" } },
});

/** Eight districts per viloyat: soato = parent * 1000 + 201..208. */
function featuresForWhere(where: string): Props[] {
  const eq = /soato\s*=\s*'?(\d+)/.exec(where);
  if (eq) return [districtFeature(Number(eq[1]))];
  const range = /soato\s*>=\s*(\d+)/.exec(where);
  if (!range) return [];
  const lo = Number(range[1]);
  return Array.from({ length: 8 }, (_, i) => districtFeature(lo + 201 + i));
}

function makeService(fields: Array<[string, string]>, regionLayer = false): FakeService {
  const service = {
    gate: null,
    fail: false,
    queryFeatureCount: jest.fn(),
  } as unknown as FakeService;
  service.queryFeatures = jest.fn(async (query: Props) => {
    if (service.fail) throw new Error("service down");
    const where = String(query.where);
    if (service.gate && where.includes('1708')) await service.gate;
    if (regionLayer) return { features: [districtFeature(1708000)] };
    return { features: featuresForWhere(where) };
  });
  service.layer = {
    objectIdField: "OBJECTID",
    fields: fields.map(([name, type]) => ({ name, type })),
    createQuery: () => ({}) as Props,
    queryFeatures: service.queryFeatures,
    queryFeatureCount: service.queryFeatureCount,
    queryExtent: jest.fn(() => Promise.resolve({ extent: null })),
  } as unknown as FeatureLayer;
  return service;
}

class FakeCtor {
  constructor(props: Props) {
    Object.assign(this, props);
  }
}
class FakeGraphicsLayer extends FakeCtor {
  type = "graphics";
  added: Props[] = [];
  add(g: Props): void {
    this.added.push(g);
  }
  removeAll(): void {
    this.added = [];
  }
}

jest.mock("./boundary-modules", () => ({
  getAgriRegionBoundaryUrl: () => "https://s/regions/5",
  getAgriDistrictBoundaryUrl: () => "https://s/district/3",
  getDistrictLayerUrlCandidates: () => [
    "https://s/Tuman_chegara/FeatureServer/0",
    "https://s/district/3",
  ],
  getDetachedQueryLayer: (_cls: unknown, url: string) => {
    const service = services.get(url);
    return service ? Promise.resolve(service.layer) : Promise.reject(new Error(`no service ${url}`));
  },
  loadBoundaryModules: () =>
    Promise.resolve({
      FeatureLayer: FakeCtor,
      GraphicsLayer: FakeGraphicsLayer,
      Graphic: FakeCtor,
      IdentityManager: {},
    }),
  registerServerToken: jest.fn(),
}));

import {
  clearAgriAdminBoundaries,
  queryAgriAdminBoundaryExtentOnly,
  setAgriAdminBordersVisible,
  syncAgriAdminBoundaries,
} from "./boundary-sync";

const FIELDS: Array<[string, string]> = [
  ["soato", "esriFieldTypeInteger"],
  ["tuman_nomi", "esriFieldTypeString"],
];

function fakeView(): { view: AdminBoundaryView; layers: Props[] } {
  const layers: Props[] = [];
  const map = {
    layers: {
      find: (p: (l: Props) => boolean) => layers.find(p),
      toArray: () => layers.slice(),
      get length() {
        return layers.length;
      },
    },
    add: (l: Props) => layers.push(l),
    remove: (l: Props) => {
      const i = layers.indexOf(l);
      if (i >= 0) layers.splice(i, 1);
    },
    reorder: jest.fn(),
  } as unknown as EsriMap;
  const view = {
    map,
    resolution: 100,
    graphics: { toArray: (): never[] => [], remove: jest.fn(), add: jest.fn() },
  } as unknown as AdminBoundaryView;
  return { view, layers };
}

const labelLayer = (layers: Props[]): Props | undefined => layers.find((l) => l.id === "agri-district-label-fl");
const labelsOf = (layers: Props[]): string[] =>
  ((labelLayer(layers)?.source as Props[]) || []).map((g) => String((g.attributes as Props).label));

const REGION_A = { viloyat: "Andijon", regionCode: 1708 };
const REGION_B = { viloyat: "Farg'ona", regionCode: 1703 };
const district = (code: number) => ({ ...REGION_A, tuman: `T${code}`, districtCode: String(code) });

let tuman: FakeService;
let fallback: FakeService;

beforeEach(() => {
  window.localStorage.clear();
  services.clear();
  tuman = makeService(FIELDS);
  fallback = makeService(FIELDS);
  services.set(REGION_URL, makeService([["parent_cod", "esriFieldTypeInteger"]], true));
  services.set(TUMAN_URL, tuman);
  services.set(DISTRICT_URL, fallback);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(async () => {
  await clearAgriAdminBoundaries(fakeView().view);
});

describe("district borders query budget", () => {
  test("a viloyat sends exactly one query, no count and no url-based map layer", async () => {
    const { view, layers } = fakeView();
    const res = await syncAgriAdminBoundaries(view, REGION_A);
    expect(res.level).toBe("region");
    expect(tuman.queryFeatures).toHaveBeenCalledTimes(1);
    expect(tuman.queryFeatures.mock.calls[0][0]).toMatchObject({ maxAllowableOffset: 5, outFields: ["*"] });
    expect(tuman.queryFeatureCount).not.toHaveBeenCalled();
    expect(layers.filter((l) => "url" in l)).toHaveLength(0);
    expect(labelsOf(layers)).toHaveLength(8);
  });

  test("the overview is drawn by the label layer only", async () => {
    const { view, layers } = fakeView();
    await syncAgriAdminBoundaries(view, REGION_A);
    const districtOutline = layers.find((l) => l.id === "agri-district-boundary") as unknown as FakeGraphicsLayer;
    expect(districtOutline.added).toHaveLength(0);
  });

  test("the same viloyat twice still sends one query", async () => {
    const { view } = fakeView();
    await syncAgriAdminBoundaries(view, REGION_A);
    await syncAgriAdminBoundaries(view, REGION_A);
    expect(tuman.queryFeatures).toHaveBeenCalledTimes(1);
  });

  test("viloyat then a district then another district: one query in total", async () => {
    const { view, layers } = fakeView();
    await syncAgriAdminBoundaries(view, REGION_A);
    const first = await syncAgriAdminBoundaries(view, district(1708203));
    expect(first.level).toBe("district");
    expect(first.extent).not.toBeNull();
    expect(labelsOf(layers)).toEqual(["T1708203"]);
    await syncAgriAdminBoundaries(view, district(1708205));
    expect(labelsOf(layers)).toEqual(["T1708205"]);
    expect((await queryAgriAdminBoundaryExtentOnly(district(1708207))).extent).not.toBeNull();
    expect(tuman.queryFeatures).toHaveBeenCalledTimes(1);
  });

  test("a district opened directly sends one query", async () => {
    const { view, layers } = fakeView();
    await syncAgriAdminBoundaries(view, district(1708203));
    expect(tuman.queryFeatures).toHaveBeenCalledTimes(1);
    expect(labelsOf(layers)).toEqual(["T1708203"]);
  });

  test("a failing service falls back to the next candidate service", async () => {
    tuman.fail = true;
    const { view, layers } = fakeView();
    await syncAgriAdminBoundaries(view, REGION_A);
    expect(fallback.queryFeatures).toHaveBeenCalled();
    expect(labelsOf(layers)).toHaveLength(8);
  });
});

describe("overlapping syncs", () => {
  test("a slow viloyat does not overwrite a newer viloyat", async () => {
    let open: () => void = () => undefined;
    tuman.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { view, layers } = fakeView();
    const slowA = syncAgriAdminBoundaries(view, REGION_A);
    await syncAgriAdminBoundaries(view, REGION_B);
    open();
    await slowA;
    expect(labelsOf(layers)).toHaveLength(8);
    expect(labelsOf(layers).every((l) => l.startsWith("T1703"))).toBe(true);
  });

  test("a late viloyat result is not drawn over a single-district view", async () => {
    let open: () => void = () => undefined;
    tuman.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { view, layers } = fakeView();
    const region = syncAgriAdminBoundaries(view, REGION_A);
    const single = syncAgriAdminBoundaries(view, district(1708203));
    open();
    await Promise.all([region, single]);
    expect(labelsOf(layers)).toEqual(["T1708203"]);
    expect(tuman.queryFeatures).toHaveBeenCalledTimes(1);
  });

  test("viloyat A, B, A ends with the borders of A", async () => {
    const { view, layers } = fakeView();
    await Promise.all([
      syncAgriAdminBoundaries(view, REGION_A),
      syncAgriAdminBoundaries(view, REGION_B),
      syncAgriAdminBoundaries(view, REGION_A),
    ]);
    expect(labelsOf(layers).every((l) => l.startsWith("T1708"))).toBe(true);
    expect(labelsOf(layers)).toHaveLength(8);
  });
});

describe("toggle and clear", () => {
  test("toggle off clears the borders, toggle on redraws without a query", async () => {
    const { view, layers } = fakeView();
    await syncAgriAdminBoundaries(view, REGION_A);
    await setAgriAdminBordersVisible(view, false);
    expect(labelLayer(layers)).toBeUndefined();
    await setAgriAdminBordersVisible(view, true);
    expect(labelsOf(layers)).toHaveLength(8);
    expect(tuman.queryFeatures).toHaveBeenCalledTimes(1);
  });

  test("returning to the republic clears everything", async () => {
    const { view, layers } = fakeView();
    await syncAgriAdminBoundaries(view, REGION_A);
    await clearAgriAdminBoundaries(view);
    expect(labelLayer(layers)).toBeUndefined();
    await syncAgriAdminBoundaries(view, {});
    expect(labelLayer(layers)).toBeUndefined();
  });
});
