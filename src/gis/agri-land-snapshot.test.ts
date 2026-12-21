const mockLoad = jest.fn<Promise<unknown[]>, [string[]]>();
jest.mock("jimu-arcgis", () => ({
  loadArcGISJSAPIModules: (mods: string[]) => mockLoad(mods),
}));
jest.mock("./agri-debug-log", () => ({ agroV5Log: jest.fn() }));

import { createLandSnapshotLayer, queryLandSnapshot } from "./agri-land-snapshot";

const SR = { wkid: 102100 } as __esri.SpatialReference;

const serverLayer = (
  result: unknown,
  sourceJSON: Record<string, unknown> = {},
): { layer: __esri.FeatureLayer; query: jest.Mock } => {
  const query = jest.fn(async () => result);
  return {
    layer: { queryFeatures: query, sourceJSON } as unknown as __esri.FeatureLayer,
    query,
  };
};

describe("queryLandSnapshot", () => {
  it("sends exactly one standard query for every field with geometry", async () => {
    const features = [{ attributes: {} }];
    const { layer, query } = serverLayer({ features, exceededTransferLimit: false }, { maxRecordCount: 1000 });
    const out = await queryLandSnapshot(layer, "yil = 2026", SR);
    expect(out).toEqual({ kind: "ok", features });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith({
      where: "yil = 2026",
      outFields: ["*"],
      returnGeometry: true,
      outSpatialReference: SR,
      maxAllowableOffset: 1,
      resultType: "standard",
      num: 1000,
    });
  });

  it("caps the count at 20000 and prefers standardMaxRecordCount", async () => {
    const big = serverLayer({ features: [] }, { standardMaxRecordCount: 50000 });
    await queryLandSnapshot(big.layer, "a=1", SR);
    expect(big.query.mock.calls[0][0].num).toBe(20000);
    const std = serverLayer({ features: [] }, { standardMaxRecordCount: 5000, maxRecordCount: 100 });
    await queryLandSnapshot(std.layer, "a=1", SR);
    expect(std.query.mock.calls[0][0].num).toBe(5000);
    const none = serverLayer({ features: [] });
    await queryLandSnapshot(none.layer, "a=1", SR);
    expect(none.query.mock.calls[0][0].num).toBe(2000);
  });

  it("reports too-large when the transfer limit was exceeded", async () => {
    const { layer, query } = serverLayer({ features: [{}], exceededTransferLimit: true });
    expect(await queryLandSnapshot(layer, "a=1", SR)).toEqual({ kind: "too-large" });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("reports failed when the query throws", async () => {
    const query = jest.fn(async () => { throw new Error("boom"); });
    const layer = { queryFeatures: query, sourceJSON: {} } as unknown as __esri.FeatureLayer;
    expect(await queryLandSnapshot(layer, "a=1", SR)).toEqual({ kind: "failed" });
  });

  it("does not query for an empty or no-match where", async () => {
    const { layer, query } = serverLayer({ features: [] });
    expect(await queryLandSnapshot(layer, "", SR)).toEqual({ kind: "failed" });
    expect(await queryLandSnapshot(layer, "1=0", SR)).toEqual({ kind: "failed" });
    expect(query).not.toHaveBeenCalled();
  });
});

describe("createLandSnapshotLayer", () => {
  it("builds a client layer that mirrors the server layer", async () => {
    const ctor = jest.fn(function (this: Record<string, unknown>, props: Record<string, unknown>) {
      Object.assign(this, props);
    });
    mockLoad.mockResolvedValue([ctor]);
    const clonedRenderer = { type: "cloned" };
    // Live: toJSON() gives type "esriFieldTypeString", which a client-side
    // FeatureLayer rejects ("invalid type for field") — copy with clone().
    const copy = { name: "turi", type: "string" };
    const field = { name: "turi", type: "string", clone: () => copy, toJSON: () => ({ name: "turi", type: "esriFieldTypeString" }) };
    const server = {
      objectIdField: "OBJECTID",
      title: "agri reserve land",
      fields: [field],
      renderer: { clone: () => clonedRenderer },
    } as unknown as __esri.FeatureLayer;
    const features = [{ geometry: { spatialReference: SR } }] as unknown as __esri.Graphic[];
    const layer = (await createLandSnapshotLayer(server, "reserve", features)) as unknown as Record<string, unknown>;
    expect(layer.id).toBe("agri-land-snapshot-reserve");
    expect(layer.objectIdField).toBe("OBJECTID");
    expect(layer.title).toBe("agri reserve land");
    expect(layer.renderer).toBe(clonedRenderer);
    expect(layer.source).toBe(features);
    expect(layer.geometryType).toBe("polygon");
    expect(layer.visible).toBe(false);
    expect(layer.listMode).toBe("hide");
    expect(layer.spatialReference).toBe(SR);
    expect(layer.fields).toEqual([copy]);
    expect((layer.fields as unknown[])[0]).toBe(copy);
    expect(layer.fields).not.toBe(server.fields);
  });
});
