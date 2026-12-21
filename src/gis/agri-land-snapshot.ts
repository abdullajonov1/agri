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
export const LAND_SNAPSHOT_MAX = 30000;
const DEFAULT_SERVER_MAX = 2000;
const DEFAULT_OBJECT_ID_FIELD = "objectid";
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

interface SnapshotPage {
  features: __esri.Graphic[];
  exceeded: boolean;
}

function fetchPage(
  layer: __esri.FeatureLayer,
  where: string,
  outSpatialReference: __esri.SpatialReference,
  cap: number,
  index: number,
): Promise<SnapshotPage> {
  const idField = layer.objectIdField || DEFAULT_OBJECT_ID_FIELD;
  return layer
    .queryFeatures({
      where,
      outFields: ["*"],
      returnGeometry: true,
      outSpatialReference,
      maxAllowableOffset: LAND_SNAPSHOT_OFFSET,
      resultType: "standard",
      orderByFields: [`${idField} ASC`],
      // JS API Query names the page offset `start` (sent as resultOffset); an
      // unknown `resultOffset` key is dropped silently (seen live: every page = page 1).
      start: index * cap,
      num: cap,
    } as unknown as __esri.Query)
    .then((result) => ({
      features: result.features,
      exceeded: Boolean(result.exceededTransferLimit),
    }));
}

function dropDuplicates(features: __esri.Graphic[], idField: string): __esri.Graphic[] {
  const seen = new Set<unknown>();
  return features.filter((feature) => {
    const id = feature?.attributes?.[idField];
    if (id === undefined || id === null) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/**
 * Pages of `cap` shapes. With a known count all pages go out together; without
 * one (or when the data grew) the next page is asked for only while the last
 * one reported more. Returns null when the selection exceeds LAND_SNAPSHOT_MAX.
 */
async function fetchAllPages(
  layer: __esri.FeatureLayer,
  where: string,
  sr: __esri.SpatialReference,
  expectedCount: number | undefined,
): Promise<SnapshotPage[] | null> {
  const cap = recordCap(layer);
  const known = expectedCount !== undefined && expectedCount > 0;
  if (known && expectedCount > LAND_SNAPSHOT_MAX) return null;
  const firstCount = known ? Math.ceil(expectedCount / cap) : 1;
  const pages = await Promise.all(
    Array.from({ length: firstCount }, (_, i) => fetchPage(layer, where, sr, cap, i)),
  );
  assertPagesAdvance(pages, layer.objectIdField || DEFAULT_OBJECT_ID_FIELD);
  while (pages[pages.length - 1].exceeded) {
    if (pages.length * cap >= LAND_SNAPSHOT_MAX) return null;
    pages.push(await fetchPage(layer, where, sr, cap, pages.length));
    assertPagesAdvance(pages, layer.objectIdField || DEFAULT_OBJECT_ID_FIELD);
  }
  return pages;
}

/** A later page repeating page 1 means the offset was ignored: stop, do not loop. */
function assertPagesAdvance(pages: readonly SnapshotPage[], idField: string): void {
  const firstId = pages[0]?.features[0]?.attributes?.[idField];
  if (firstId === undefined || firstId === null) return;
  for (let i = 1; i < pages.length; i += 1) {
    if (pages[i].features[0]?.attributes?.[idField] === firstId) {
      throw new Error("paging offset ignored by the server");
    }
  }
}

/**
 * Pages of the selection; anything but "ok" keeps the tiled server layer. A
 * failing page fails the whole snapshot (no partial drawing).
 */
export async function queryLandSnapshot(
  serverLayer: __esri.FeatureLayer,
  where: string,
  outSpatialReference: __esri.SpatialReference,
  expectedCount?: number,
): Promise<LandSnapshotResult> {
  if (!where || where === NO_MATCH_WHERE) return { kind: "failed" };
  const started = Date.now();
  try {
    const pages = await fetchAllPages(serverLayer, where, outSpatialReference, expectedCount);
    const all = pages ? pages.flatMap((page) => page.features) : [];
    if (!pages || all.length > LAND_SNAPSHOT_MAX) {
      agroV5Log("land-layers:snapshot-fallback", { reason: "too-large" });
      return { kind: "too-large" };
    }
    const features = dropDuplicates(all, serverLayer.objectIdField || DEFAULT_OBJECT_ID_FIELD);
    agroV5Log("land-layers:snapshot", {
      count: features.length,
      pages: pages.length,
      ms: Date.now() - started,
    });
    return { kind: "ok", features };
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
