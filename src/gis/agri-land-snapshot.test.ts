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
      orderByFields: ["objectid ASC"],
      start: 0,
      num: 1000,
    });
  });

  it("caps the count at 30000 and prefers standardMaxRecordCount", async () => {
    const big = serverLayer({ features: [] }, { standardMaxRecordCount: 50000 });
    await queryLandSnapshot(big.layer, "a=1", SR);
    expect(big.query.mock.calls[0][0].num).toBe(30000);
    const std = serverLayer({ features: [] }, { standardMaxRecordCount: 5000, maxRecordCount: 100 });
    await queryLandSnapshot(std.layer, "a=1", SR);
    expect(std.query.mock.calls[0][0].num).toBe(5000);
    const none = serverLayer({ features: [] });
    await queryLandSnapshot(none.layer, "a=1", SR);
    expect(none.query.mock.calls[0][0].num).toBe(2000);
  });

  it("reports too-large when the transfer limit is still exceeded at the maximum", async () => {
    const { layer, query } = serverLayer(
      { features: [{}], exceededTransferLimit: true },
      { standardMaxRecordCount: 30000 },
    );
    expect(await queryLandSnapshot(layer, "a=1", SR)).toEqual({ kind: "too-large" });
    expect(query).toHaveBeenCalledTimes(1);
  });

  const paged = (sourceJSON: Record<string, unknown>, pages: Array<{ n: number; more: boolean }>) => {
    let call = 0;
    const query = jest.fn(async (q: { start: number }) => {
      const page = pages[Math.min(call++, pages.length - 1)];
      return {
        features: Array.from({ length: page.n }, (_, i) => ({ attributes: { objectid: q.start + i } })),
        exceededTransferLimit: page.more,
      };
    });
    return { layer: { queryFeatures: query, sourceJSON, objectIdField: "objectid" } as unknown as __esri.FeatureLayer, query };
  };

  it("fires ceil(expectedCount / cap) pages together", async () => {
    const { layer, query } = paged({ standardMaxRecordCount: 4000 }, [{ n: 4000, more: false }, { n: 3470, more: false }]);
    const out = await queryLandSnapshot(layer, "a=1", SR, 7470);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls.map((c) => c[0].start)).toEqual([0, 4000]);
    expect(out.kind).toBe("ok");
  });

  it("pages sequentially without expectedCount until a page has no more", async () => {
    const { layer, query } = paged({ standardMaxRecordCount: 100 }, [
      { n: 100, more: true }, { n: 100, more: true }, { n: 10, more: false },
    ]);
    const out = await queryLandSnapshot(layer, "a=1", SR);
    expect(query).toHaveBeenCalledTimes(3);
    expect(out.kind === "ok" && out.features.length).toBe(210);
  });

  it("asks for one more page when the last page still reports more", async () => {
    const { layer, query } = paged({ standardMaxRecordCount: 100 }, [
      { n: 100, more: false }, { n: 100, more: true }, { n: 5, more: false },
    ]);
    await queryLandSnapshot(layer, "a=1", SR, 200);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it("is too-large without any query when expectedCount exceeds the maximum", async () => {
    const { layer, query } = paged({}, [{ n: 1, more: false }]);
    expect(await queryLandSnapshot(layer, "a=1", SR, 30001)).toEqual({ kind: "too-large" });
    expect(query).not.toHaveBeenCalled();
  });

  it("fails as a whole when one page fails", async () => {
    const query = jest.fn(async (q: { start: number }) => {
      if (q.start > 0) throw new Error("boom");
      return { features: [], exceededTransferLimit: false };
    });
    const layer = { queryFeatures: query, sourceJSON: { standardMaxRecordCount: 100 } } as unknown as __esri.FeatureLayer;
    expect(await queryLandSnapshot(layer, "a=1", SR, 200)).toEqual({ kind: "failed" });
  });

  it("drops duplicate objectids", async () => {
    const query = jest.fn(async () => ({
      features: [{ attributes: { objectid: 1 } }, { attributes: { objectid: 1 } }, { attributes: { objectid: 2 } }],
      exceededTransferLimit: false,
    }));
    const layer = { queryFeatures: query, sourceJSON: {}, objectIdField: "objectid" } as unknown as __esri.FeatureLayer;
    const out = await queryLandSnapshot(layer, "a=1", SR);
    expect(out.kind === "ok" && out.features).toHaveLength(2);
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

describe("queryLandSnapshot paging guard", () => {
  it("stops after page 2 when the server ignores the page offset (seen live)", async () => {
    const SR_ = { wkid: 102100 } as unknown as __esri.SpatialReference;
    const query = jest.fn(async () => ({
      features: Array.from({ length: 3 }, (_, i) => ({ attributes: { objectid: i } })),
      exceededTransferLimit: true,
    }));
    const layer = {
      objectIdField: "objectid",
      sourceJSON: { standardMaxRecordCount: 3 },
      queryFeatures: query,
    } as unknown as __esri.FeatureLayer;
    const result = await queryLandSnapshot(layer, "1=1", SR_);
    expect(result.kind).toBe("failed");
    expect(query).toHaveBeenCalledTimes(2);
  });
});
