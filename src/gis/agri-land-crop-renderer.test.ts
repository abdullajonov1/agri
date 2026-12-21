jest.mock("../panels/ReserveCropPanel/runtime/reserve-crop-data", () => ({
  queryLandCropRows: jest.fn(),
  queryReserveCropRows: jest.fn(),
}));
jest.mock("./agri-reserve-land-data-source", () => ({ getAgriReserveLandLayer: jest.fn() }));
jest.mock("./agri-unused-land-data-source", () => ({ getAgriUnusedLandLayer: jest.fn() }));
jest.mock("../shared/agri-crop-color-registry", () => ({
  resolveCropColors: (crops: string[]) =>
    crops.map((crop) => ({ Paxta: "#ffffff", "Bug'doy": "#ffcc00" })[crop] || "#123456"),
}));

import {
  queryLandCropRows,
  queryReserveCropRows,
} from "../panels/ReserveCropPanel/runtime/reserve-crop-data";
import type { ReserveCropRow } from "../panels/ReserveCropPanel/runtime/reserve-crop-data";
import { getAgriReserveLandLayer } from "./agri-reserve-land-data-source";
import { getAgriUnusedLandLayer } from "./agri-unused-land-data-source";
import {
  applyLandCropRenderer,
  buildLandCropRenderer,
  buildLandCropFieldRenderer,
  buildLandCropValueExpression,
  getLandImageRenderer,
} from "./agri-land-crop-renderer";

const fields = [
  { name: "Turi", type: "string" },
  { name: "crop_id", type: "string" },
  { name: "yil", type: "string" },
] as __esri.Field[];

const ROWS: ReserveCropRow[] = [
  { crop: "Paxta", maydon: 50, match: { turi: ["Paxta", "paxta "], cropIds: [], blank: false } },
  { crop: "Bug'doy", maydon: 30, match: { turi: ["Bug'doy"], cropIds: ["6"], blank: false } },
  { crop: "Boshqa", maydon: 5, match: { turi: [], cropIds: [], blank: true } },
];

const SCOPE = { yil: "2026", viloyat: "Sirdaryo viloyati", tuman: "", lockedViloyat: "" };

describe("buildLandCropValueExpression", () => {
  it("maps text turi, then crop_id, then blank to the row keys", () => {
    const expr = buildLandCropValueExpression({ fields }, ROWS);
    expect(expr).toContain('$feature["Turi"]');
    expect(expr).toContain('$feature["crop_id"]');
    expect(expr).toContain('"Paxta", "r0", "paxta ", "r0", "Bug\'doy", "r1"');
    expect(expr).toContain('Decode(c, "6", "r1", "")');
    expect(expr.trim().endsWith('return "r2";')).toBe(true);
  });

  it("is empty without a turi column", () => {
    expect(buildLandCropValueExpression({ fields: [] }, ROWS)).toBe("");
  });
});

describe("buildLandCropRenderer", () => {
  it("paints each crop row in its chart colour", () => {
    const renderer = buildLandCropRenderer({ fields }, ROWS);
    expect(renderer?.type).toBe("unique-value");
    expect(renderer?.uniqueValueInfos.map((info) => [info.value, info.label])).toEqual([
      ["r0", "Paxta"],
      ["r1", "Bug'doy"],
      ["r2", "Boshqa"],
    ]);
    expect(renderer?.uniqueValueInfos[1].symbol.outline.color).toEqual([255, 204, 0, 1]);
  });

  it("draws crop borders solid in the crop colour and leaves uncropped land almost clear", () => {
    const renderer = buildLandCropRenderer({ fields }, ROWS);
    const paxta = renderer?.uniqueValueInfos[0].symbol;
    expect(paxta?.outline).toEqual({ color: [255, 255, 255, 1], width: 2 });
    expect(paxta?.color).toEqual([255, 255, 255, 0.45]);
    expect(renderer?.defaultSymbol.color[3]).toBeLessThanOrEqual(0.1);
    expect(renderer?.defaultLabel).toBe("Ekinsiz");
  });

  it("is null with no rows or no turi column", () => {
    expect(buildLandCropRenderer({ fields }, [])).toBeNull();
    expect(buildLandCropRenderer({ fields: [] }, ROWS)).toBeNull();
  });
});

describe("applyLandCropRenderer", () => {
  const rowsMock = queryLandCropRows as jest.Mock;
  const reserveRowsMock = queryReserveCropRows as jest.Mock;

  beforeEach(() => {
    rowsMock.mockReset().mockResolvedValue(ROWS);
    reserveRowsMock.mockReset().mockResolvedValue(ROWS);
    (getAgriReserveLandLayer as jest.Mock).mockResolvedValue({ layer: { fields, id: "reserve" } });
    (getAgriUnusedLandLayer as jest.Mock).mockResolvedValue({
      layer: { fields: [...fields, { name: "Maydon", type: "double" }], id: "unused" },
    });
  });

  it("sets the renderer on the reserve layer from the shared reserve rows", async () => {
    const layer = { fields, renderer: null } as unknown as __esri.FeatureLayer;
    await expect(applyLandCropRenderer(layer, "reserve", SCOPE)).resolves.toBe(true);
    expect(reserveRowsMock).toHaveBeenCalledWith(SCOPE);
    expect(rowsMock).not.toHaveBeenCalled();
    expect((layer.renderer as unknown as { type: string }).type).toBe("unique-value");
  });

  it("keeps the layer renderer when superseded or without rows", async () => {
    const own = { type: "simple" };
    const layer = { fields, renderer: own } as unknown as __esri.FeatureLayer;
    await expect(applyLandCropRenderer(layer, "reserve", SCOPE, () => true)).resolves.toBe(false);
    reserveRowsMock.mockResolvedValueOnce([]);
    await expect(applyLandCropRenderer(layer, "reserve", SCOPE)).resolves.toBe(false);
    expect(layer.renderer).toBe(own);
  });
});

describe("buildLandCropFieldRenderer", () => {
  it("is a plain field renderer on turi, without Arcade", () => {
    const renderer = buildLandCropFieldRenderer({ fields }, ROWS);
    expect(renderer?.type).toBe("unique-value");
    expect(renderer?.field).toBe("Turi");
    expect(renderer).not.toHaveProperty("valueExpression");
  });

  it("maps every turi and crop id value to its row colour", () => {
    const renderer = buildLandCropFieldRenderer({ fields }, ROWS);
    const colourOf = (value: string): unknown =>
      renderer?.uniqueValueInfos.find((info) => info.value === value)?.symbol.outline.color;
    expect(colourOf("Paxta")).toEqual([255, 255, 255, 1]);
    expect(colourOf("paxta ")).toEqual([255, 255, 255, 1]);
    expect(colourOf("Bug'doy")).toEqual([255, 204, 0, 1]);
    expect(colourOf("6")).toEqual([255, 204, 0, 1]);
    expect(renderer?.uniqueValueInfos.find((info) => info.value === "6")?.label).toBe("Bug'doy");
  });

  it("keeps the uncropped default symbol and label", () => {
    const renderer = buildLandCropFieldRenderer({ fields }, ROWS);
    expect(renderer?.defaultLabel).toBe("Ekinsiz");
    expect(renderer?.defaultSymbol.color[3]).toBeLessThanOrEqual(0.1);
  });

  it("is null with no rows or no turi column", () => {
    expect(buildLandCropFieldRenderer({ fields }, [])).toBeNull();
    expect(buildLandCropFieldRenderer({ fields: [] }, ROWS)).toBeNull();
  });
});

describe("getLandImageRenderer", () => {
  beforeEach(() => {
    (queryReserveCropRows as jest.Mock).mockReset().mockResolvedValue(ROWS);
  });

  it("builds the field renderer from the shared reserve rows", async () => {
    const renderer = await getLandImageRenderer({ fields } as __esri.FeatureLayer, "reserve", SCOPE);
    expect(renderer?.field).toBe("Turi");
    expect(queryReserveCropRows).toHaveBeenCalledWith(SCOPE);
  });

  it("is null when a newer sync superseded it", async () => {
    const layer = { fields } as __esri.FeatureLayer;
    await expect(getLandImageRenderer(layer, "reserve", SCOPE, () => true)).resolves.toBeNull();
  });

  it("returns the red simple renderer for unused land without any crop-row query", async () => {
    const layer = { fields } as __esri.FeatureLayer;
    const renderer = await getLandImageRenderer(layer, "unused", SCOPE);
    expect(renderer).toEqual({
      type: "simple",
      symbol: {
        type: "simple-fill",
        color: [229, 57, 53, 0.35],
        outline: { color: [229, 57, 53, 1], width: 1.5 },
      },
      label: "Foydalanilmagan yer",
    });
    expect(queryLandCropRows).not.toHaveBeenCalled();
    expect(queryReserveCropRows).not.toHaveBeenCalled();
  });
});

describe("unused land renderer", () => {
  const rowsMock = queryLandCropRows as jest.Mock;
  const reserveRowsMock = queryReserveCropRows as jest.Mock;

  beforeEach(() => {
    rowsMock.mockReset().mockResolvedValue(ROWS);
    reserveRowsMock.mockReset().mockResolvedValue(ROWS);
  });

  it("applyLandCropRenderer sets the red simple renderer on unused land without a query", async () => {
    const layer = { fields, renderer: null } as unknown as __esri.FeatureLayer;
    await expect(applyLandCropRenderer(layer, "unused", SCOPE)).resolves.toBe(true);
    expect(layer.renderer).toMatchObject({
      type: "simple",
      symbol: { type: "simple-fill", color: [229, 57, 53, 0.35] },
    });
    expect(rowsMock).not.toHaveBeenCalled();
    expect(reserveRowsMock).not.toHaveBeenCalled();
  });

  it("keeps reserve colouring on the shared reserve rows", async () => {
    const layer = { fields } as __esri.FeatureLayer;
    const renderer = await getLandImageRenderer(layer, "reserve", SCOPE);
    expect(renderer?.field).toBe("Turi");
    expect(reserveRowsMock).toHaveBeenCalledWith(SCOPE);
    expect(rowsMock).not.toHaveBeenCalled();
  });
});
