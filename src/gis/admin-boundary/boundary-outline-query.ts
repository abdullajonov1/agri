/**
 * One-shot JSON query of an admin boundary layer, drawn onto an outline
 * GraphicsLayer (and, for districts, the client label FeatureLayer +
 * view.graphics). Also the extent-only lookup used before zooming.
 */
import type FeatureLayer from "esri/layers/FeatureLayer";
import type GraphicsLayer from "esri/layers/GraphicsLayer";
import type Graphic from "esri/Graphic";
import type Geometry from "esri/geometry/Geometry";
import type Extent from "esri/geometry/Extent";
import { isValidMapExtent } from "../feature-layer-data";
import { agroV5Log } from "../agri-debug-log";
import { onCacheOffReset } from "../../shared/agri-cache-switch";
import { DISTRICT_LABEL_FIELD_PREF, pickField } from "./boundary-fields";
import type { ViloyatDistrictFilter } from "./boundary-where";
import { filterDistrictFeaturesToViloyat, pickDistrictFeatures } from "./boundary-where";
import type { AdminBoundaryView } from "./boundary-modules";
import { boundaryErrorText } from "./boundary-error";
import { getPersistedOutline, putPersistedOutline } from "./boundary-persist";
import {
  addGraphicSafely,
  buildDistrictOutlineSymbol,
  buildFeatureLabelGraphicProps,
  buildOutlineSymbol,
  clearDistrictViewGraphics,
  hideLayer,
  paintDistrictsOnViewGraphics,
  pickFeatureLabel,
  publishDistrictLabelFeatureLayer,
} from "./boundary-graphics";

export type SpatialRelationship = __esri.Query["spatialRelationship"];

/** `resultOffset` is honoured by the REST API but missing from Query typings. */
type PagedQuery = __esri.Query & { resultOffset?: number };

const PAGE_SIZE = 200;
const MAX_PAGES = 50;

export interface OutlineQueryOptions {
  queryLayer: FeatureLayer | null;
  outlineLayer: GraphicsLayer;
  Graphic: typeof Graphic;
  FeatureLayer?: typeof FeatureLayer | null;
  where: string;
  view: AdminBoundaryView | null | undefined;
  outlineWidth: number;
  bordersVisible: boolean;
  /** Draw district names at polygon centroids (viloyat overview). */
  withLabels?: boolean;
  /** Use high-contrast district stroke (yellow) instead of white. */
  districtStyle?: boolean;
  /** Optional spatial filter (e.g. districts contained by viloyat polygon). */
  geometry?: Geometry | null;
  spatialRelationship?: SpatialRelationship;
  /** When set, drop features that do not belong to this viloyat. */
  viloyatFilter?: ViloyatDistrictFilter | null;
  /** Generalize geometries (map units) — smaller payload for overviews. */
  maxAllowableOffset?: number;
  /** District overview: draw only the client label FeatureLayer (stroke + labels). */
  labelLayerOnly?: boolean;
  /** Checked after the query: a superseded run computes its extent but draws nothing. */
  isStale?: () => boolean;
}

export interface OutlineQueryResult {
  extent: Extent | null;
  featureCount: number;
  /** First polygon geometry — used as spatial filter for child districts. */
  firstGeometry: Geometry | null;
  features: Graphic[];
  labelFields: string[];
}

interface PagedQueryOptions {
  queryLayer: FeatureLayer;
  where: string;
  outFields: string[];
  geometry: Geometry | null;
  spatialRelationship: SpatialRelationship;
  maxAllowableOffset?: number;
  /** Needed to rebuild saved outlines; without it nothing is persisted. */
  Graphic?: typeof Graphic;
}

async function queryAllPages(
  opts: PagedQueryOptions,
  offsetOverride?: number,
): Promise<Graphic[]> {
  const { queryLayer, where, outFields, geometry, spatialRelationship } = opts;
  const maxAllowableOffset = offsetOverride ?? opts.maxAllowableOffset;
  const allFeatures: Graphic[] = [];
  let offset = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const query: PagedQuery = queryLayer.createQuery();
    query.where = where && where !== "1=0" ? where : "1=1";
    query.returnGeometry = true;
    query.outFields = outFields;
    query.num = PAGE_SIZE;
    if (geometry) {
      query.geometry = geometry;
      query.spatialRelationship = spatialRelationship;
    }
    if (maxAllowableOffset != null && maxAllowableOffset > 0) {
      query.maxAllowableOffset = maxAllowableOffset;
    }
    query.resultOffset = offset;
    const result = await queryLayer.queryFeatures(query);
    const batch = result?.features || [];
    allFeatures.push(...batch);
    const exceeded = Boolean(result?.exceededTransferLimit);
    if (batch.length < PAGE_SIZE && !exceeded) break;
    if (!batch.length) break;
    offset += batch.length;
    if (!exceeded && batch.length < PAGE_SIZE) break;
  }
  return allFeatures;
}

const MAX_CACHE_ENTRIES_PER_LAYER = 50;

/** Outlines never change in a session: share resolved / in-flight results. */
let outlineCache = new WeakMap<FeatureLayer, Map<string, Promise<unknown>>>();
/** Cache off: saved results are dropped at the start of each user action. */
onCacheOffReset(() => {
  outlineCache = new WeakMap();
});

/** Cache `load()` per layer + key; rejected or empty results are dropped. */
function cachedPerLayer<T>(
  layer: FeatureLayer,
  key: string,
  load: () => Promise<T>,
  isEmpty: (value: T) => boolean,
): Promise<T> {
  const perLayer = outlineCache.get(layer) ?? new Map<string, Promise<unknown>>();
  outlineCache.set(layer, perLayer);
  const hit = perLayer.get(key);
  if (hit) return hit as Promise<T>;
  if (perLayer.size >= MAX_CACHE_ENTRIES_PER_LAYER) {
    const oldest = perLayer.keys().next().value;
    if (oldest !== undefined) perLayer.delete(oldest);
  }
  const pending = load().then(
    (value) => {
      if (isEmpty(value) && perLayer.get(key) === pending) perLayer.delete(key);
      return value;
    },
    (err: unknown) => {
      if (perLayer.get(key) === pending) perLayer.delete(key);
      throw err;
    },
  );
  perLayer.set(key, pending);
  return pending;
}

/** Full rings first; on failure / no rows retry once with a generalized offset. */
async function queryOutlineFeaturesUncached(
  opts: PagedQueryOptions,
  view: AdminBoundaryView | null | undefined,
): Promise<Graphic[]> {
  let features: Graphic[] = [];
  let queryError: string | null = null;
  try {
    // Full rings — same visual as the previous FeatureLayer outline.
    // Do not generalize here: a 50–150 m offset made Farg'ona look jagged.
    features = await queryAllPages(opts);
  } catch (err) {
    queryError = boundaryErrorText(err);
    features = [];
  }
  if (!features.length) {
    try {
      const resolution = Number(view?.resolution);
      const fallbackOffset =
        Number.isFinite(resolution) && resolution > 0 ? resolution * 0.25 : 5;
      features = await queryAllPages(opts, fallbackOffset);
    } catch (err) {
      queryError = queryError || boundaryErrorText(err);
      features = [];
    }
  }

  if (queryError) {
    agroV5Log(
      "admin-boundary:query-failed",
      {
        where: String(opts.where).slice(0, 180),
        hasGeometry: !!opts.geometry,
        error: queryError,
        layerFields: (opts.queryLayer?.fields || [])
          .slice(0, 24)
          .map((f) => f?.name),
      },
      "tuman",
    );
  }
  return features;
}

/** Saved outline JSON -> Graphics; null when absent, malformed or not rebuildable. */
function rebuildPersisted(
  saved: unknown,
  GraphicClass: typeof Graphic | undefined,
): Graphic[] | null {
  if (!GraphicClass || !Array.isArray(saved) || !saved.length) return null;
  try {
    return saved.map((json) => GraphicClass.fromJSON(json));
  } catch (err) {
    agroV5Log("admin-boundary:persist-rebuild-failed", { error: boundaryErrorText(err) }, "tuman");
    return null;
  }
}

/** Fire-and-forget save of a successful, non-empty result. */
function persistOutline(storeKey: string, features: Graphic[]): void {
  if (!features.length) return;
  try {
    const json = features.map((f) => f.toJSON());
    void putPersistedOutline(storeKey, json);
  } catch (err) {
    agroV5Log("admin-boundary:persist-failed", { error: boundaryErrorText(err) }, "tuman");
  }
}

async function loadWithPersist(
  opts: PagedQueryOptions,
  view: AdminBoundaryView | null | undefined,
  key: string,
): Promise<Graphic[]> {
  const storeKey = `${opts.queryLayer.url}|${key}`;
  let saved: unknown = null;
  try {
    saved = await getPersistedOutline(storeKey);
  } catch {
    saved = null; // store trouble must never block the query
  }
  const rebuilt = rebuildPersisted(saved, opts.Graphic);
  if (rebuilt) return rebuilt;
  const features = await queryOutlineFeaturesUncached(opts, view);
  if (opts.Graphic) persistOutline(storeKey, features);
  return features;
}

async function queryOutlineFeatures(
  opts: PagedQueryOptions,
  view: AdminBoundaryView | null | undefined,
): Promise<Graphic[]> {
  if (opts.geometry) return queryOutlineFeaturesUncached(opts, view);
  const key = `${opts.where}|${opts.outFields.join(",")}|off=${opts.maxAllowableOffset ?? 0}`;
  const features = await cachedPerLayer(
    opts.queryLayer,
    key,
    () => loadWithPersist(opts, view, key),
    (list) => list.length === 0,
  );
  return features.slice();
}

function collectLabelFields(queryLayer: FeatureLayer, wanted: boolean): string[] {
  const labelFields: string[] = [];
  if (!wanted) return labelFields;
  for (const candidate of DISTRICT_LABEL_FIELD_PREF) {
    const hit = pickField(queryLayer, [candidate]);
    if (hit && !labelFields.includes(hit)) labelFields.push(hit);
  }
  return labelFields;
}

function drawOutlineGraphics(
  opts: OutlineQueryOptions,
  features: Graphic[],
  labelFields: string[],
): void {
  const { outlineLayer, Graphic: GraphicClass, outlineWidth } = opts;
  if (opts.labelLayerOnly) {
    hideLayer(outlineLayer);
    return;
  }
  const withLabels = opts.withLabels ?? false;
  const districtStyle = opts.districtStyle ?? false;
  const symbol = districtStyle
    ? buildDistrictOutlineSymbol(outlineWidth)
    : buildOutlineSymbol(outlineWidth);
  for (const feature of features) {
    if (!feature?.geometry) continue;
    addGraphicSafely(outlineLayer, GraphicClass, {
      geometry: feature.geometry,
      symbol,
    });
    // districtStyle labels come from ONE of: client FeatureLayer or
    // view.graphics — never also from this GraphicsLayer (double text).
    if (districtStyle || !withLabels || !labelFields.length) continue;
    const labelProps = buildFeatureLabelGraphicProps(feature, labelFields);
    if (labelProps) addGraphicSafely(outlineLayer, GraphicClass, labelProps);
  }

  try {
    outlineLayer.visible = opts.bordersVisible && features.length > 0;
  } catch {
    /* layer destroyed mid-sync — nothing left to show or hide */
  }
}

/** Client label FeatureLayer first; view.graphics labels only as fallback. */
function publishDistrictOverlays(
  opts: OutlineQueryOptions,
  features: Graphic[],
  labelFields: string[],
): void {
  const { view, Graphic: GraphicClass, bordersVisible } = opts;
  let clientFl = 0;
  const map = view?.map;
  if (map && opts.FeatureLayer) {
    clientFl = publishDistrictLabelFeatureLayer({
      map,
      FeatureLayer: opts.FeatureLayer,
      Graphic: GraphicClass,
      features,
      labelFields,
      bordersVisible,
    });
  }
  // Prefer FeatureLayer labelingInfo. Only fall back to TextSymbol on
  // view.graphics when the client layer did not publish — never both.
  let painted = 0;
  if (opts.labelLayerOnly && clientFl > 0) {
    clearDistrictViewGraphics(view);
  } else {
    painted = paintDistrictsOnViewGraphics({
      view,
      Graphic: GraphicClass,
      features,
      labelFields,
      bordersVisible,
      withLabels: clientFl <= 0,
    });
  }
  agroV5Log(
    "admin-boundary:view-graphics",
    {
      featureCount: features.length,
      painted,
      clientFl,
      labelFieldCount: labelFields.length,
      sampleLabel: features[0]
        ? pickFeatureLabel(features[0].attributes, labelFields)
        : null,
      sampleAttrKeys: features[0]
        ? Object.keys(features[0].attributes || {}).slice(0, 12)
        : [],
    },
    "tuman",
  );
}

export function extentFromFeatures(
  features: Array<Pick<Graphic, "geometry">>,
): Extent | null {
  let merged: Extent | null = null;
  for (const feature of features) {
    const featureExtent = feature?.geometry?.extent;
    if (!featureExtent || !isValidMapExtent(featureExtent)) continue;
    merged = merged
      ? merged.union(featureExtent)
      : featureExtent.clone?.() || featureExtent;
  }
  return isValidMapExtent(merged) ? merged : null;
}

/** queryExtent fallback when no feature carried a usable extent. */
async function queryFallbackExtent(
  queryLayer: FeatureLayer,
  where: string,
  geometry: Geometry | null,
  spatialRelationship: SpatialRelationship,
): Promise<Extent | null> {
  try {
    const effectiveWhere = where && where !== "1=0" ? where : "1=1";
    const run = async (): Promise<Extent | null> => {
      const query = queryLayer.createQuery();
      query.where = effectiveWhere;
      if (geometry) {
        query.geometry = geometry;
        query.spatialRelationship = spatialRelationship;
      }
      query.returnGeometry = true;
      const extent = (await queryLayer.queryExtent(query))?.extent;
      return isValidMapExtent(extent) ? extent : null;
    };
    if (geometry) return await run();
    return await cachedPerLayer(queryLayer, `extent|${effectiveWhere}`, run, (e) => !e);
  } catch {
    /* extent is optional — callers fall back to the feature extent / null */
  }
  return null;
}

const EMPTY_RESULT: OutlineQueryResult = {
  extent: null,
  featureCount: 0,
  firstGeometry: null,
  features: [],
  labelFields: [],
};

/** Viloyat district sets (client-filtered), loaded or in flight, per layer. */
let loadedDistricts = new WeakMap<FeatureLayer, Map<string, Promise<Graphic[]>>>();
onCacheOffReset(() => {
  loadedDistricts = new WeakMap();
});

function trackViloyatDistricts(
  layer: FeatureLayer,
  parentCod: number,
  pending: Promise<Graphic[]>,
): void {
  const perLayer = loadedDistricts.get(layer) ?? new Map<string, Promise<Graphic[]>>();
  loadedDistricts.set(layer, perLayer);
  const key = String(parentCod);
  perLayer.set(key, pending);
  const drop = (): void => {
    if (perLayer.get(key) === pending) perLayer.delete(key);
  };
  pending.then((list) => {
    if (!list.length) drop();
  }, drop);
}

/**
 * Polygons of one district out of its viloyat's already loaded (or in-flight)
 * overview features. Null when nothing is loaded, the load failed or the
 * district is not among them — the caller then queries it itself.
 */
export async function findLoadedDistrictFeatures(
  queryLayer: FeatureLayer,
  target: { parentCod: number | null; districtCode: string | null; tuman: string },
): Promise<Graphic[] | null> {
  if (target.parentCod == null) return null;
  const pending = loadedDistricts.get(queryLayer)?.get(String(target.parentCod));
  if (!pending) return null;
  try {
    const matched = pickDistrictFeatures(await pending, target);
    return matched.length ? matched : null;
  } catch {
    /* load failed — the caller falls back to its own query */
    return null;
  }
}

function loadDistrictFeatures(
  opts: OutlineQueryOptions,
  paged: PagedQueryOptions,
): Promise<Graphic[]> {
  const loading = queryOutlineFeatures(paged, opts.view);
  const filter = opts.viloyatFilter;
  if (!opts.districtStyle || !filter) return loading;
  const filtered = loading.then((list) => {
    const kept = filterDistrictFeaturesToViloyat(list, filter);
    if (kept.length !== list.length) {
      agroV5Log(
        "admin-boundary:client-filter",
        { before: list.length, after: kept.length, parentCod: filter.parentCod },
        "tuman",
      );
    }
    return kept;
  });
  if (filter.parentCod != null && !paged.geometry) {
    trackViloyatDistricts(paged.queryLayer, filter.parentCod, filtered);
  }
  return filtered;
}

function clearOutlineLayer(outlineLayer: GraphicsLayer): void {
  try {
    outlineLayer.removeAll?.();
  } catch {
    /* layer destroyed — the hide / redraw below handles it */
  }
}

function drawFeatures(
  opts: OutlineQueryOptions,
  features: Graphic[],
  labelFields: string[],
): void {
  drawOutlineGraphics(opts, features, labelFields);
  if (opts.districtStyle) publishDistrictOverlays(opts, features, labelFields);
}

/** Draw features that are already in memory (no request at all). */
export function drawLoadedOutline(
  opts: OutlineQueryOptions,
  features: Graphic[],
): OutlineQueryResult {
  clearOutlineLayer(opts.outlineLayer);
  const labelFields = opts.queryLayer
    ? collectLabelFields(opts.queryLayer, true)
    : [];
  drawFeatures(opts, features, labelFields);
  return {
    extent: extentFromFeatures(features),
    featureCount: features.length,
    firstGeometry: features.find((f) => f?.geometry)?.geometry || null,
    features,
    labelFields,
  };
}

export async function queryAndDrawOutline(
  opts: OutlineQueryOptions,
): Promise<OutlineQueryResult> {
  const { queryLayer, outlineLayer, where, view } = opts;
  const withLabels = opts.withLabels ?? false;
  const districtStyle = opts.districtStyle ?? false;
  const geometry = opts.geometry ?? null;
  const spatialRelationship: SpatialRelationship =
    opts.spatialRelationship ?? "intersects";

  clearOutlineLayer(outlineLayer);

  if (!queryLayer || ((!where || where === "1=0") && !geometry)) {
    hideLayer(outlineLayer);
    if (districtStyle) clearDistrictViewGraphics(view);
    return EMPTY_RESULT;
  }

  const oidField = queryLayer.objectIdField || "OBJECTID";
  const labelFields = collectLabelFields(queryLayer, withLabels || districtStyle);
  // Request all fields for districts so unknown name schemas still label.
  const outFields =
    withLabels || districtStyle
      ? ["*"]
      : Array.from(new Set([oidField, ...labelFields]));

  const features = await loadDistrictFeatures(opts, {
    queryLayer,
    where,
    outFields,
    geometry,
    spatialRelationship,
    maxAllowableOffset: opts.maxAllowableOffset,
    Graphic: opts.Graphic,
  });

  if (opts.isStale?.()) {
    return {
      extent: extentFromFeatures(features),
      featureCount: features.length,
      firstGeometry: null,
      features,
      labelFields,
    };
  }
  drawFeatures(opts, features, labelFields);

  const firstGeometry = features.find((f) => f?.geometry)?.geometry || null;
  const extent =
    extentFromFeatures(features) ||
    (await queryFallbackExtent(queryLayer, where, geometry, spatialRelationship));
  return {
    extent,
    featureCount: features.length,
    firstGeometry,
    features,
    labelFields,
  };
}

/**
 * Union of the outline features already loaded (or in flight) for this layer
 * and WHERE — saves a queryExtent round trip. Null when none carries an extent.
 */
async function extentFromCachedOutline(
  queryLayer: FeatureLayer,
  where: string,
): Promise<Extent | null> {
  const perLayer = outlineCache.get(queryLayer);
  if (!perLayer) return null;
  const prefix = `${where}|`;
  for (const [key, pending] of Array.from(perLayer.entries())) {
    if (!key.startsWith(prefix)) continue;
    try {
      const value = await pending;
      if (!Array.isArray(value)) continue;
      const extent = extentFromFeatures(value as Graphic[]);
      if (extent) return extent;
    } catch {
      /* failed outline load — fall back to the extent query */
    }
  }
  return null;
}

/** Extent-only admin boundary lookup — no map draw (use before zoom). */
export async function queryLayerExtentOnly(
  queryLayer: FeatureLayer | null,
  where: string,
): Promise<Extent | null> {
  if (!queryLayer || !where || where === "1=0") return null;
  const fromOutline = await extentFromCachedOutline(queryLayer, where);
  if (fromOutline) return fromOutline;
  try {
    return await cachedPerLayer(
      queryLayer,
      `extent|${where}`,
      async () => {
        const query = queryLayer.createQuery();
        query.where = where;
        query.returnGeometry = true;
        const extent = (await queryLayer.queryExtent(query))?.extent;
        return isValidMapExtent(extent) ? extent : null;
      },
      (e) => !e,
    );
  } catch {
    /* unreachable / bad WHERE — caller tries the next attempt or gives up */
  }
  return null;
}
