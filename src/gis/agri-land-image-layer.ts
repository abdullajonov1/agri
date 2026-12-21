/**
 * Land polygons drawn by the server as one picture (MapImageLayer), like the
 * field map: one export request per view, no polygon download and no record
 * cap. The sublayer carries the same filter and colours the tiled layer would.
 */
import { loadArcGISJSAPIModules } from "jimu-arcgis";
import type { AgriLandOverlay } from "../store/agri-land-overlay-store";
import { agroV5Log } from "./agri-debug-log";

export const LAND_IMAGE_ID_PREFIX = "agri-land-image-";

const FEATURE_SERVER_RE = /^(.*)\/FeatureServer\/(\d+)(?:[?#].*)?$/i;
/** WebMap land layers: url ends at the service, the layer number is `layerId` (seen live). */
const FEATURE_SERVICE_RE = /^(.*)\/FeatureServer\/?(?:[?#].*)?$/i;
const OVERLAYS: AgriLandOverlay[] = ["reserve", "unused"];

export interface LandImageSource {
  url: string;
  sublayerId: number;
}

/**
 * `.../FeatureServer/<n>` (or `.../FeatureServer` plus `layerId`) ->
 * `.../MapServer` and sublayer `<n>`; null otherwise.
 */
export function landImageUrl(featureUrl: string, layerId?: number | null): LandImageSource | null {
  const url = String(featureUrl || "").trim();
  const match = FEATURE_SERVER_RE.exec(url);
  if (match) return { url: `${match[1]}/MapServer`, sublayerId: Number(match[2]) };
  const service = FEATURE_SERVICE_RE.exec(url);
  if (!service || typeof layerId !== "number" || !Number.isInteger(layerId) || layerId < 0) return null;
  return { url: `${service[1]}/MapServer`, sublayerId: layerId };
}

export function canShowLandImage(featureUrl: string, layerId?: number | null): boolean {
  return landImageUrl(featureUrl, layerId) !== null;
}

export function isLandImageLayer(layer: unknown): boolean {
  return String((layer as { id?: unknown } | null)?.id ?? "").startsWith(LAND_IMAGE_ID_PREFIX);
}

export function findLandImageLayer(map: __esri.Map, overlay: AgriLandOverlay): __esri.MapImageLayer | null {
  const id = `${LAND_IMAGE_ID_PREFIX}${overlay}`;
  const layers = (map.allLayers?.toArray?.() || []) as __esri.Layer[];
  return (layers.find((layer) => layer?.id === id) as __esri.MapImageLayer | undefined) ?? null;
}

/** Hide the image layers of every overlay except `except`. */
export function hideLandImageLayers(map: __esri.Map, except: AgriLandOverlay | null): void {
  for (const overlay of OVERLAYS) {
    if (overlay === except) continue;
    const layer = findLandImageLayer(map, overlay);
    if (layer && layer.visible) layer.visible = false;
  }
}

interface ImageCollection {
  add: (layer: unknown, index?: number) => void;
  indexOf: (layer: unknown) => number;
}

export interface ShowLandImageOptions {
  view: __esri.MapView;
  overlay: AgriLandOverlay;
  /** The land FeatureLayer: gives the service url, the title and the stacking spot. */
  serverLayer: __esri.FeatureLayer;
  collection: ImageCollection | null;
  where: string;
  /** Renderer JSON, or null to keep the service's own drawing. */
  renderer: unknown;
  isStale?: () => boolean;
}

const appliedKeys = new WeakMap<object, string>();
const keyOf = (where: string, renderer: unknown): string => JSON.stringify([where, renderer ?? null]);

function applyToSublayer(layer: __esri.MapImageLayer, id: number, where: string, renderer: unknown): boolean {
  const sublayer = layer.findSublayerById?.(id) as __esri.Sublayer | undefined;
  if (!sublayer) return false;
  const key = keyOf(where, renderer);
  if (appliedKeys.get(layer) === key) return true;
  sublayer.definitionExpression = where;
  if (renderer) sublayer.renderer = renderer as __esri.Renderer;
  sublayer.visible = true;
  appliedKeys.set(layer, key);
  return true;
}

async function createImageLayer(options: ShowLandImageOptions, source: LandImageSource): Promise<__esri.MapImageLayer | null> {
  const { overlay, serverLayer, where, renderer } = options;
  try {
    const [MapImageLayer] = (await loadArcGISJSAPIModules(["esri/layers/MapImageLayer"])) as [
      new (props: object) => __esri.MapImageLayer,
    ];
    const layer = new MapImageLayer({
      id: `${LAND_IMAGE_ID_PREFIX}${overlay}`,
      url: source.url,
      listMode: "hide",
      visible: false,
      sublayers: [
        {
          id: source.sublayerId,
          title: String(serverLayer.title || ""),
          definitionExpression: where,
          ...(renderer ? { renderer } : {}),
          visible: true,
        },
      ],
    });
    await layer.load();
    appliedKeys.set(layer, keyOf(where, renderer));
    return layer;
  } catch (error: unknown) {
    agroV5Log("land-image:fallback", { overlay, reason: error instanceof Error ? error.message : "image layer failed" }, "map");
    return null;
  }
}

/**
 * Draw the selection as a server image above the land FeatureLayer. Updates the
 * existing layer in place (nothing is requested when where and renderer are the
 * same). Null: not possible (caller falls back) or superseded.
 */
export async function showLandImageLayer(options: ShowLandImageOptions): Promise<__esri.MapImageLayer | null> {
  const { view, overlay, serverLayer, collection, where, renderer } = options;
  const isStale = options.isStale ?? ((): boolean => false);
  const map = view.map as __esri.Map;
  const source = landImageUrl(serverLayer.url, serverLayer.layerId);
  if (!source || !collection) return null;

  if (isStale()) return null;
  const existing = findLandImageLayer(map, overlay);
  if (existing && applyToSublayer(existing, source.sublayerId, where, renderer)) {
    existing.visible = true;
    return existing;
  }
  const layer = await createImageLayer(options, source);
  if (!layer || isStale()) return null;
  // Another sync created it while this one loaded: use that one.
  const raced = findLandImageLayer(map, overlay);
  if (raced && applyToSublayer(raced, source.sublayerId, where, renderer)) {
    raced.visible = true;
    return raced;
  }
  collection.add(layer, collection.indexOf(serverLayer) + 1);
  layer.visible = true;
  return layer;
}
