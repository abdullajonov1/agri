type Attrs = Record<string, unknown>;
type Row = { attributes: Attrs };

const FERGANA_A = "Farg'ona viloyati";
const FERGANA_B = "Farg\u2018ona viloyati";

const state = { bigMode: false, directoryFails: false, ensureCalls: [] as unknown[][] };

function makeLayer(
  fields: Array<[string, string]>,
  respond: (q: any) => Row[],
) {
  const queries: any[] = [];
  return {
    queries,
    layer: {
      objectIdField: "objectid",
      fields: fields.map(([name, type]) => ({ name, type })),
      createQuery: () => ({}),
      queryFeatures: async (q: any) => {
        queries.push(q);
        return { features: respond(q) };
      },
    },
  };
}

const CROP_WORDS: Record<string, string> = {
  paxta: "paxta",
  bugdoy: "bugdoy",
  ozuqa: "ozuqa",
};

function cropsInWhere(where: string): string[] {
  const w = String(where).toLowerCase();
  return Object.values(CROP_WORDS).filter((k) => w.includes(k));
}

const tableRows: Attrs[] = [
  { viloyat: "Jizzax viloyati", region: 8, tuman: "Zomin tumani", district: 801, turi: "Paxta", land_type: "Asosiy", sum_m: 10 },
  { viloyat: "Jizzax viloyati", region: 8, tuman: "Zomin tumani", district: 801, turi: "Paxta", land_type: "Lalmi", sum_m: 2 },
  { viloyat: FERGANA_A, region: 12, tuman: "Quva tumani", district: 1201, turi: "Paxta", land_type: "Asosiy", sum_m: 5 },
  { viloyat: FERGANA_B, region: 12, tuman: "Quva tumani", district: 1201, turi: "Paxta", land_type: "Asosiy", sum_m: 5 },
  { viloyat: "Jizzax viloyati", region: 8, tuman: "Zomin tumani", district: 801, turi: "Bug'doy", land_type: "Asosiy", sum_m: 7 },
  { viloyat: "Jizzax viloyati", region: 8, tuman: "Zomin tumani", district: 801, turi: "Ozuqa", land_type: "Asosiy", sum_m: 3 },
];

const mockTable = makeLayer(
  [
    ["viloyat", "string"], ["region", "integer"], ["tuman", "string"], ["district", "integer"],
    ["turi", "string"], ["maydon", "double"], ["yil", "string"], ["land_type", "string"],
  ],
  (q) => {
    const crops = cropsInWhere(q.where);
    const withTuri = (q.groupByFieldsForStatistics || []).includes("turi");
    if (withTuri && state.bigMode) {
      return Array.from({ length: 2000 }, (_, i) => ({
        attributes: { viloyat: `V${i}`, region: i, turi: "Paxta", land_type: "Asosiy", sum_m: 1 },
      }));
    }
    return tableRows
      .filter((r) => crops.includes(String(CROP_WORDS[String(r.turi).toLowerCase().replace(/[^a-z]/g, "")])))
      .map((r) => ({ attributes: withTuri ? r : { ...r, turi: undefined } }));
  },
);

const planRows: Attrs[] = [
  { region: "Jizzax viloyati", region_id: 8, district: "Zomin tumani", distrct_id: 801, plant_name: "Paxta", sum_m: 120 },
  { region: "Jizzax viloyati", region_id: 8, district: "Zomin tumani", distrct_id: 801, plant_name: "Bug'doy", sum_m: 80 },
  { region: FERGANA_A, region_id: 12, district: "Quva tumani", distrct_id: 1201, plant_name: "Paxta", sum_m: 9 },
  { region: FERGANA_B, region_id: 12, district: "Quva tumani", distrct_id: 1201, plant_name: "Paxta", sum_m: 1 },
];

const mockPlan = makeLayer(
  [
    ["region", "string"], ["district", "string"], ["region_id", "double"], ["distrct_id", "double"],
    ["plant_name", "string"], ["areaha", "double"], ["year", "double"],
  ],
  (q) => {
    const crops = cropsInWhere(q.where);
    const withPlant = (q.groupByFieldsForStatistics || []).includes("plant_name");
    if (withPlant && state.bigMode) {
      return Array.from({ length: 2000 }, (_, i) => ({
        attributes: { region: `V${i}`, region_id: i, plant_name: "Paxta", sum_m: 1 },
      }));
    }
    return planRows
      .filter((r) => crops.includes(String(CROP_WORDS[String(r.plant_name).toLowerCase().replace(/[^a-z]/g, "")])))
      .map((r) => ({ attributes: withPlant ? r : { ...r, plant_name: undefined } }));
  },
);

const mockReserve = makeLayer(
  [
    ["region", "integer"], ["district", "integer"], ["turi", "string"], ["crop_id", "string"],
    ["maydon", "double"], ["yil", "integer"],
  ],
  () => [
    { attributes: { region: 24, turi: "Makkajo'xori", crop_id: "3", cnt: 2, sum_m: 3 } },
    { attributes: { region: 24, turi: "", crop_id: "6", cnt: 5, sum_m: 10 } },
    { attributes: { region: 24, turi: "6", crop_id: "", cnt: 1, sum_m: 4 } },
  ],
);

const mockUnused = makeLayer(
  [["region", "integer"], ["district", "integer"], ["maydon", "double"], ["yil", "integer"]],
  () => [{ attributes: { region: 8, cnt: 4, sum_m: 6 } }],
);

const viloyatRows = [
  { viloyat: "Jizzax viloyati", region: 8, tuman: "", district: Number.NaN, count: 1 },
  { viloyat: FERGANA_A, region: 12, tuman: "", district: Number.NaN, count: 1 },
  { viloyat: FERGANA_B, region: 12, tuman: "", district: Number.NaN, count: 1 },
  { viloyat: "Sirdaryo viloyati", region: 24, tuman: "", district: Number.NaN, count: 1 },
];
const zominRow = { viloyat: "Jizzax viloyati", region: 8, tuman: "Zomin tumani", district: 801, count: 1 };
const fallbackMappings = [
  ...viloyatRows.map((r) => ({ ...r })),
  zominRow,
];
const mockFallbackMappings = jest.fn(async () => fallbackMappings);
let mockDistrictsLoaded = false;

jest.mock("../../../../../../gis/agri-table-data-source", () => ({
  getAgriTableDataLayer: async () => ({ layer: mockTable.layer }),
  queryAgriRegionDistrictMappings: () => mockFallbackMappings(),
  queryAgriTuriCropMappings: async () => [
    { turi: "Bug'doy", cropId: "6" },
    { turi: "Makkajo'xori", cropId: "3" },
  ],
}));
jest.mock("../../../../../../gis/agri-crop-plan-data-source", () => ({
  getAgriCropPlanLayer: async () => ({ layer: mockPlan.layer }),
}));
jest.mock("../../../../../../gis/agri-reserve-land-data-source", () => ({
  getAgriReserveLandLayer: async () => ({ layer: mockReserve.layer }),
}));
jest.mock("../../../../../../gis/agri-unused-land-data-source", () => ({
  getAgriUnusedLandLayer: async () => ({ layer: mockUnused.layer }),
}));
jest.mock("../../../../../../shared/agri-access-config", () => ({
  combineAccessWhereIfFieldsExist: (where: string) => where,
}));
jest.mock("../../../../../../data/agri-geo-directory", () => ({
  getKnownGeoRows: async () => {
    if (state.directoryFails) throw new Error("directory down");
    return mockDistrictsLoaded ? [...viloyatRows, zominRow] : viloyatRows;
  },
}));
jest.mock("../../../../../../data/agri-table-facts", () => ({
  ensureDistrictRows: async (...args: unknown[]) => {
    state.ensureCalls.push(args);
    mockDistrictsLoaded = true;
  },
}));

import { buildReportDataBundle } from "./build-bundle";
import { reportPlaceKey } from "./place-key";

const JIZZAX = reportPlaceKey("Jizzax");
const FERGANA = reportPlaceKey("Farg'ona");

function resetAll(): void {
  for (const l of [mockTable, mockPlan, mockReserve, mockUnused]) l.queries.length = 0;
  state.bigMode = false;
  state.directoryFails = false;
  state.ensureCalls = [];
  mockDistrictsLoaded = false;
  mockFallbackMappings.mockClear();
}

describe("report bundle sends one query per layer", () => {
  beforeEach(() => {
    resetAll();
    jest.spyOn(console, "info").mockImplementation(() => undefined);
  });

  test("republic: one query on each layer and the same numbers as per-crop queries", async () => {
    const bundle = await buildReportDataBundle({ yil: "2025", viloyat: "" });

    expect(mockTable.queries).toHaveLength(1);
    expect(mockPlan.queries).toHaveLength(1);
    expect(mockReserve.queries).toHaveLength(1);
    expect(mockUnused.queries).toHaveLength(1);
    expect(mockFallbackMappings).not.toHaveBeenCalled();
    expect(mockTable.queries[0].groupByFieldsForStatistics).toEqual(
      expect.arrayContaining(["viloyat", "region", "land_type", "turi"]),
    );
    expect(mockPlan.queries[0].groupByFieldsForStatistics).toEqual(
      expect.arrayContaining(["region", "region_id", "plant_name"]),
    );

    const byKey = (rows: Array<{ key: string }>, key: string) => rows.find((r) => r.key === key);
    expect(byKey(bundle.paxta, JIZZAX)).toEqual({ key: JIZZAX, area: 12, asosiy: 10, lalmi: 2, reja: 120, ehtimoliy: 0 });
    expect(byKey(bundle.paxta, FERGANA)).toEqual({ key: FERGANA, area: 10, asosiy: 10, lalmi: 0, reja: 10, ehtimoliy: 0 });
    expect(byKey(bundle.galla, JIZZAX)).toEqual({ key: JIZZAX, area: 7, asosiy: 7, lalmi: 0, reja: 80, ehtimoliy: 3 });
    expect(bundle.geos.map((g) => g.key).sort()).toEqual(
      [JIZZAX, FERGANA, reportPlaceKey("Sirdaryo")].sort(),
    );
    expect(bundle.reserve[0].byCrop).toEqual({ makka: 3, bugdoy: 14 });
    expect(bundle.unused).toEqual([{ key: JIZZAX, kontur: 4, maydon: 6 }]);
  });

  test("viloyat scope: loads the region's tumans once and still one query per layer", async () => {
    const bundle = await buildReportDataBundle({ yil: "2025", viloyat: "Jizzax viloyati" });

    expect(state.ensureCalls[0]?.slice(0, 2)).toEqual(["2025", 8]);
    expect(mockTable.queries).toHaveLength(1);
    expect(mockPlan.queries).toHaveLength(1);
    expect(mockReserve.queries).toHaveLength(1);
    expect(mockUnused.queries).toHaveLength(1);
    expect(mockFallbackMappings).not.toHaveBeenCalled();
    expect(bundle.geos).toEqual([{ name: "Zomin tumani", key: reportPlaceKey("Zomin tumani") }]);
    const zomin = bundle.paxta.find((r) => r.key === reportPlaceKey("Zomin tumani"));
    expect(zomin).toMatchObject({ area: 12, asosiy: 10, lalmi: 2, reja: 120 });
  });

  test("falls back to one query per crop when a merged query hits the 2000-row limit", async () => {
    state.bigMode = true;
    await buildReportDataBundle({ yil: "2025", viloyat: "" });
    // 1 merged (truncated) + 3 per-crop
    expect(mockTable.queries).toHaveLength(4);
    // 1 merged (truncated) + 2 per-crop
    expect(mockPlan.queries).toHaveLength(3);
  });

  test("fallback result equals the merged result", async () => {
    const merged = await buildReportDataBundle({ yil: "2025", viloyat: "" });
    resetAll();
    state.bigMode = true;
    const fallback = await buildReportDataBundle({ yil: "2025", viloyat: "" });
    const only = (rows: Array<{ key: string }>) => rows.filter((r) => r.key === JIZZAX || r.key === FERGANA);
    expect(only(fallback.paxta)).toEqual(only(merged.paxta));
    expect(only(fallback.galla)).toEqual(only(merged.galla));
  });

  test("uses the old region/district query when the directory cannot answer", async () => {
    state.directoryFails = true;
    const bundle = await buildReportDataBundle({ yil: "2025", viloyat: "" });
    expect(mockFallbackMappings).toHaveBeenCalled();
    expect(bundle.geos.map((g) => g.key)).toContain(JIZZAX);
    expect(mockTable.queries).toHaveLength(1);
  });
});
