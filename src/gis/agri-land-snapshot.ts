/**
 * One-shot snapshot of the land polygons. A server FeatureLayer draws in tiles
 * (10-80 requests per selection, more on every zoom/pan). One query for the
 * selection, drawn from a client-side FeatureLayer, sends nothing afterwards.
 */
import { loadArcGISJSAPIModules } from "jimu-arcgis";
import { agroV5Log } from "./agri-debug-log";

/** Geometry generalisation in map units (about 1 m). */
export const LAND_SNAPSHOT_OFFSET = 1;
/** Largest selection drawn from a snapshot; bigger ones keep the tiled layer. */
export const LAND_SNAPSHOT_MAX = 20000;
const DEFAULT_SERVER_MAX = 2000;
const NO_MATCH_WHERE = "1=0";

export const LAND_SNAPSHOT_ID_PREFIX = "agri-land-snapshot-";

export type LandSnapshotResult =
  | { kind: "ok"; features: __esri.Graphic[] }
  | { kind: "too-large" }
  | { kind: "failed" };

function recordCap(layer: __esri.FeatureLayer): number {
  const json = ((layer as unknown as { sourceJSON?: Record<string, unknown> }).sourceJSON ?? {});
  const server =
    Number(json.standardMaxRecordCount) || Number(json.maxRecordCount) || DEFAULT_SERVER_MAX;
  return Math.min(LAND_SNAPSHOT_MAX, server);
}

/** Exactly one query; anything but "ok" keeps the tiled server layer. */
export async function queryLandSnapshot(
  serverLayer: __esri.FeatureLayer,
  where: string,
  outSpatialReference: __esri.SpatialReference,
): Promise<LandSnapshotResult> {
  if (!where || where === NO_MATCH_WHERE) return { kind: "failed" };
  const started = Date.now();
  try {
    const result = await serverLayer.queryFeatures({
      where,
      outFields: ["*"],
      returnGeometry: true,
      outSpatialReference,
      maxAllowableOffset: LAND_SNAPSHOT_OFFSET,
      resultType: "standard",
      num: recordCap(serverLayer),
    } as unknown as __esri.Query);
    if (result.exceededTransferLimit) {
      agroV5Log("land-layers:snapshot-fallback", { reason: "exceededTransferLimit" });
      return { kind: "too-large" };
    }
    agroV5Log("land-layers:snapshot", {
      count: result.features.length,
      ms: Date.now() - started,
    });
    return { kind: "ok", features: result.features };
  } catch (error: unknown) {
    agroV5Log("land-layers:snapshot-fallback", {
      reason: error instanceof Error ? error.message : "query failed",
    });
    return { kind: "failed" };
  }
}

/** Client-side copy of the server layer: same fields, colours and title. */
export async function createLandSnapshotLayer(
  serverLayer: __esri.FeatureLayer,
  overlay: string,
  features: __esri.Graphic[],
): Promise<__esri.FeatureLayer> {
  const [FeatureLayer] = (await loadArcGISJSAPIModules(["esri/layers/FeatureLayer"])) as [
    new (props: Record<string, unknown>) => __esri.FeatureLayer,
  ];
  // clone(), not toJSON(): JSON types ("esriFieldTypeString") are rejected by a
  // client-side FeatureLayer ("invalid type for field"), seen live.
  const fields = (serverLayer.fields || []).map(
    (field) => (field as unknown as { clone: () => __esri.Field }).clone(),
  );
  return new FeatureLayer({
    id: `${LAND_SNAPSHOT_ID_PREFIX}${overlay}`,
    title: serverLayer.title,
    source: features,
    objectIdField: serverLayer.objectIdField,
    fields,
    geometryType: "polygon",
    spatialReference: features[0]?.geometry?.spatialReference,
    renderer: serverLayer.renderer?.clone(),
    visible: false,
    listMode: "hide",
  });
}
