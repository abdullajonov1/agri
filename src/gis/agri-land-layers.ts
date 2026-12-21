/**
 * Reserve / unused land polygons on the map. The two services do not share a
 * schema (`yil` or `year`, text or number), so every WHERE is built from the
 * fields of the layer it runs on, the same way the land indicator cards do.
 */
import { loadArcGISJSAPIModules } from "jimu-arcgis";
import { React } from "jimu-core";
import { bindMasterFilter } from "../data/agri-filter-bus";
import { getLandScope, getLandShapeCount } from "../data/agri-land-facts";
import { buildTumanEqualsSql, eqAposSmart, normalizeApos } from "../data/agri-sql";
import { buildYearLikeClause, joinAndClauses } from "../controller/agri-where-builder";
import { panelEventDetail } from "../panels/panel-filter-detail";
import {
  combineAccessWhereIfFieldsExist,
  getAccessWhere,
} from "../shared/agri-access-config";
import { getAgriReserveLandLayer, getAgriReserveLandUrl } from "./agri-reserve-land-data-source";
import { getAgriUnusedLandLayer, getAgriUnusedLandUrl } from "./agri-unused-land-data-source";
import type { AgriLandOverlay } from "../store/agri-land-overlay-store";
import { collectRegionYearLeafLayers } from "./feature-layer/lookup/lookup-region-year";
import type { AgriMapLike } from "./agri-layer-types";
import { whenAgriSelectionZoomSettled } from "./agri-map-zoom-signal";
import { getLandImageRenderer } from "./agri-land-crop-renderer";
import {
  canShowLandImage,
  hideLandImageLayers,
  isLandImageLayer,
  showLandImageLayer,
} from "./agri-land-image-layer";
import { agroV5Log } from "./agri-debug-log";
import { isAgriCacheOn, onCacheOffReset } from "../shared/agri-cache-switch";
import {
  LAND_SNAPSHOT_ID_PREFIX,
  createLandSnapshotLayer,
  queryLandSnapshot,
} from "./agri-land-snapshot";

export interface AgriLandScope {
  yil: string;
  viloyat: string;
  tuman: string;
  lockedViloyat: string;
}

const EMPTY_SCOPE: AgriLandScope = { yil: "", viloyat: "", tuman: "", lockedViloyat: "" };

const NUMERIC_FIELD_TYPES = new Set([
  "small-integer",
  "integer",
  "single",
  "double",
  "long",
  "oid",
]);

type LandLayerFields = Pick<__esri.FeatureLayer, "fields">;

function landField(layer: LandLayerFields, ...names: string[]): __esri.Field | null {
  const fields = Array.isArray(layer.fields) ? layer.fields : [];
  for (const name of names) {
    const hit = fields.find((field) => String(field?.name || "").toLowerCase() === name);
    if (hit) return hit;
  }
  return null;
}

function landYearClause(field: __esri.Field, yil: string): string {
  const digits = yil.match(/\b(18|19|20)\d{2}\b/)?.[0] || "";
  if (digits && NUMERIC_FIELD_TYPES.has(String(field.type || "").toLowerCase())) {
    return `${field.name} = ${Number(digits)}`;
  }
  return buildYearLikeClause(yil, { field: field.name });
}

/**
 * A tuman was chosen but this layer cannot filter by it: show nothing rather
 * than silently widening to the whole viloyat.
 */
const NO_TUMAN_MATCH = "1=0";

function landTumanClause(layer: LandLayerFields, tuman: string): string {
  const normalized = normalizeApos(tuman);
  if (/^\d+$/.test(normalized)) {
    const district = landField(layer, "district");
    if (!district) return NO_TUMAN_MATCH;
    return NUMERIC_FIELD_TYPES.has(String(district.type || "").toLowerCase())
      ? `${district.name} = ${Number(normalized)}`
      : `${district.name} = '${Number(normalized)}'`;
  }
  const field = landField(layer, "tuman");
  return field ? buildTumanEqualsSql(field.name, tuman) || NO_TUMAN_MATCH : NO_TUMAN_MATCH;
}

/** Region / district codes of the selection (names in the data differ by spelling). */
export interface AgriLandCodes {
  region: number | null;
  district: number | null;
}

/** `field = code` for a code column, quoted when the column is text; null without the column. */
function landCodeClause(layer: LandLayerFields, name: string, code: number | null | undefined): string | null {
  if (typeof code !== "number" || !Number.isFinite(code)) return null;
  const field = landField(layer, name);
  if (!field) return null;
  return NUMERIC_FIELD_TYPES.has(String(field.type || "").toLowerCase())
    ? `${field.name} = ${code}`
    : `${field.name} = '${code}'`;
}

function landGeographyClauses(
  layer: LandLayerFields,
  scope: AgriLandScope,
  codes?: AgriLandCodes,
): string[] {
  const clauses: string[] = [];
  const viloyat = scope.lockedViloyat || scope.viloyat;
  const regionClause = landCodeClause(layer, "region", codes?.region);
  const viloyatField = landField(layer, "viloyat");
  if (regionClause) clauses.push(regionClause);
  else if (viloyat && viloyatField) {
    const clause = eqAposSmart(viloyatField.name, viloyat);
    if (clause) clauses.push(clause);
  }
  if (scope.tuman) {
    const clause = landCodeClause(layer, "district", codes?.district) ?? landTumanClause(layer, scope.tuman);
    if (clause) clauses.push(clause);
  }
  return clauses;
}

/** WHERE for one land layer, or "" when the scope has no usable year yet. */
export function buildLandLayerWhere(
  layer: LandLayerFields,
  scope: AgriLandScope,
  codes?: AgriLandCodes,
): string {
  const yearField = landField(layer, "yil", "year");
  const yearClause = yearField && scope.yil ? landYearClause(yearField, scope.yil) : "";
  if (!yearClause) return "";

  const base = joinAndClauses([yearClause, ...landGeographyClauses(layer, scope, codes)], "1=1");
  // Access `region = 1727` must not AND onto reserve/unused layers that only
  // have `viloyat` — UI lock already scopes those users.
  const geographyLocked = Boolean(String(scope.lockedViloyat || "").trim());
  if (geographyLocked) {
    return getAccessWhere() === "1=0" ? "1=0" : base;
  }
  return combineAccessWhereIfFieldsExist(
    base,
    (layer.fields || []).map((field) => String(field?.name || "")),
  );
}

/** No viloyat chosen (nor locked by access): the whole republic. */
export function isRepublicLandScope(scope: AgriLandScope): boolean {
  return !String(scope.viloyat || "").trim() && !String(scope.lockedViloyat || "").trim();
}

/** Year + geography from the master filter. Crop / VH selections do not apply. */
export function useAgriLandScope(): AgriLandScope {
  const [scope, setScope] = React.useState(EMPTY_SCOPE);
  React.useEffect(
    () =>
      bindMasterFilter((event) => {
        const detail = panelEventDetail(event);
        const filters = detail.filters;
        if (!filters) return;
        const next: AgriLandScope = {
          yil: String(filters.yil || ""),
          viloyat: String(filters.viloyat || ""),
          tuman: String(filters.tuman || ""),
          lockedViloyat: String(detail.scope?.lockedViloyat || ""),
        };
        setScope((current) =>
          JSON.stringify(current) === JSON.stringify(next) ? current : next,
        );
      }),
    [],
  );
  return scope;
}

const LAND_LAYERS: Record<AgriLandOverlay, { service: string; title: string; getUrl: () => string }> = {
  reserve: {
    service: "agri_reserve_land",
    title: "agri reserve land",
    getUrl: getAgriReserveLandUrl,
  },
  unused: {
    service: "agri_unused_land",
    title: "agri unused land",
    getUrl: getAgriUnusedLandUrl,
  },
};

const LAND_OVERLAYS = Object.keys(LAND_LAYERS) as AgriLandOverlay[];

function isSnapshotLayer(layer: unknown): boolean {
  return String((layer as { id?: unknown } | null)?.id ?? "").startsWith(LAND_SNAPSHOT_ID_PREFIX);
}

function findSnapshotLayer(map: __esri.Map, overlay: AgriLandOverlay): __esri.FeatureLayer | null {
  const id = `${LAND_SNAPSHOT_ID_PREFIX}${overlay}`;
  const layers = (map.allLayers?.toArray?.() || []) as __esri.FeatureLayer[];
  return layers.find((layer) => layer?.id === id) || null;
}

function hideSnapshotLayers(map: __esri.Map, except: AgriLandOverlay | null): void {
  for (const overlay of LAND_OVERLAYS) {
    if (overlay === except) continue;
    const snap = findSnapshotLayer(map, overlay);
    if (snap && snap.visible) snap.visible = false;
  }
}

interface LayerCollection {
  add: (layer: unknown, index?: number) => void;
  remove: (layer: unknown) => void;
  indexOf: (layer: unknown) => number;
}

/** Collection holding the server layer: its group's layers, else the map's. */
function landLayerCollection(map: __esri.Map, serverLayer: __esri.FeatureLayer): LayerCollection | null {
  const parent = (serverLayer as unknown as { parent?: { layers?: LayerCollection } }).parent;
  const own = parent?.layers;
  if (own && own.indexOf(serverLayer) >= 0) return own;
  return (map.layers as unknown as LayerCollection | undefined) ?? null;
}

function removeSnapshotLayer(map: __esri.Map, snap: __esri.FeatureLayer | null): void {
  if (!snap) return;
  const parent = (snap as unknown as { parent?: { layers?: LayerCollection } }).parent;
  const owner = parent?.layers?.indexOf(snap) !== undefined && parent.layers.indexOf(snap) >= 0
    ? parent.layers
    : (map.layers as unknown as LayerCollection | undefined);
  owner?.remove(snap);
}

function findMapLandLayer(map: __esri.Map, overlay: AgriLandOverlay): __esri.FeatureLayer | null {
  const { service, title } = LAND_LAYERS[overlay];
  const layers = (map.allLayers?.toArray?.() || []) as __esri.FeatureLayer[];
  const hit = layers.find((layer) => {
    if (isSnapshotLayer(layer) || isLandImageLayer(layer)) return false;
    if (String(layer?.type || "").toLowerCase() !== "feature") return false;
    return (
      String(layer.url || "").toLowerCase().includes(service) ||
      String(layer.title || "").trim().toLowerCase() === title
    );
  });
  return hit || null;
}

const addedLayers = new WeakMap<__esri.Map, Map<AgriLandOverlay, Promise<__esri.FeatureLayer>>>();

/** Map without the WebMap layer: draw the same service from its known URL. */
function addLandLayer(map: __esri.Map, overlay: AgriLandOverlay): Promise<__esri.FeatureLayer> {
  let added = addedLayers.get(map);
  if (!added) {
    added = new Map();
    addedLayers.set(map, added);
  }
  let pending = added.get(overlay);
  if (!pending) {
    pending = loadArcGISJSAPIModules(["esri/layers/FeatureLayer"]).then(([FeatureLayer]) => {
      const layer = new FeatureLayer({
        url: LAND_LAYERS[overlay].getUrl(),
        visible: false,
      }) as __esri.FeatureLayer;
      map.add(layer);
      return layer;
    });
    added.set(overlay, pending);
    // A failed module load must not be cached: the next switch-on retries.
    const current = pending;
    current.catch(() => {
      if (added?.get(overlay) === current) added.delete(overlay);
    });
  }
  return pending;
}

/**
 * A FeatureLayer whose load() failed (expired token, network) never loads
 * again. Drop the copy this module added so the next sync builds a fresh one.
 */
async function forgetAddedLandLayer(
  map: __esri.Map,
  overlay: AgriLandOverlay,
  layer: __esri.FeatureLayer,
): Promise<void> {
  const added = addedLayers.get(map);
  const pending = added?.get(overlay);
  if (!pending) return;
  const ours = await pending.then((l) => l === layer, () => false);
  if (!ours) return;
  added.delete(overlay);
  try {
    map.remove(layer);
  } catch {
    /* map already destroyed */
  }
}

function hideInactiveLandLayers(map: __esri.Map, active: AgriLandOverlay | null): void {
  for (const overlay of LAND_OVERLAYS) {
    if (overlay === active) continue;
    const layer = findMapLandLayer(map, overlay);
    if (layer && layer.visible) layer.visible = false;
  }
  hideSnapshotLayers(map, active);
  hideLandImageLayers(map, active);
}

/**
 * A WebMap may carry the land layers switched on, and its layers arrive after
 * the view is handed over. Hide every land layer that is not switched on the
 * moment it shows up, so nothing is fetched for it (republic-wide polygons)
 * until the user turns it on. Returns the unsubscribe.
 */
export function holdInactiveLandLayersHidden(
  view: __esri.MapView,
  getActive: () => AgriLandOverlay | null,
): () => void {
  const map = view.map;
  if (!map) return () => undefined;
  const hide = (): void => { hideInactiveLandLayers(map, getActive()); };
  hide();
  const handle = (map.allLayers as unknown as {
    on?: (name: "change", cb: () => void) => { remove: () => void };
  })?.on?.("change", hide);
  return () => { handle?.remove(); };
}

/** `$feature["name"]` or `$feature.name` inside an Arcade expression. */
const ARCADE_FIELD_RE = /\$feature\[\s*"([^"]+)"\s*\]|\$feature\.([A-Za-z_]\w*)/g;

interface RendererFieldsLike {
  field?: unknown;
  field2?: unknown;
  field3?: unknown;
  valueExpression?: unknown;
}

/** Field names the renderer reads (plain fields and Arcade `$feature` references). */
export function rendererFieldNames(renderer: unknown): string[] {
  const r = (renderer ?? {}) as RendererFieldsLike;
  const names = [r.field, r.field2, r.field3].filter(
    (name): name is string => typeof name === "string" && name !== "",
  );
  const expression = typeof r.valueExpression === "string" ? r.valueExpression : "";
  for (const match of expression.matchAll(ARCADE_FIELD_RE)) names.push(match[1] || match[2]);
  return Array.from(new Set(names));
}

/** Add fields to what the layer's tiles ask for (a layer asking for every field is left alone). */
function addOutFields(layer: __esri.FeatureLayer, names: string[]): void {
  const current = Array.isArray(layer.outFields) ? layer.outFields : [];
  if (current.includes("*")) return;
  const merged = Array.from(new Set([...current, ...names]));
  if (merged.length !== current.length) layer.outFields = merged;
}

/** Columns the crop colours read on both land layers (agri-land-crop-renderer). */
const LAND_COLOUR_FIELDS = ["turi", "crop_id"];

/**
 * Set the colour columns BEFORE the renderer changes: a field list set just
 * before the layer appears is applied too late, and the first tiles are then
 * fetched without it and patched with extra attribute queries (seen live).
 */
function requestLandColourFields(layer: __esri.FeatureLayer): void {
  const names = (layer.fields || [])
    .map((f) => String(f?.name || ""))
    .filter((name) => LAND_COLOUR_FIELDS.includes(name.toLowerCase()));
  if (!names.length) return;
  addOutFields(layer, names);
}

/**
 * Ask for the colour fields together with the shapes. Without this the map
 * draws the shapes first and then sends one more query per tile for the
 * renderer's fields (seen live: 2-3 extra queries per switch-on).
 */
function requestRendererFields(layer: __esri.FeatureLayer): void {
  const needed = rendererFieldNames(layer.renderer);
  if (!needed.length) return;
  addOutFields(layer, needed);
}

let latestSync = 0;

/** The polygons always appear, even if the view never reports it stopped. */
const LAND_SHOW_MAX_WAIT_MS = 3000;

/**
 * Wait for a zoom started by the same selection to finish, so tiles are
 * fetched once at the final zoom. Views without `stationary` do not wait.
 */
async function waitUntilViewStops(view: __esri.MapView): Promise<void> {
  if (!("stationary" in view)) return;
  await whenAgriSelectionZoomSettled();
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => { resolve(); });
  });
  if (view.stationary) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, LAND_SHOW_MAX_WAIT_MS);
  });
  try {
    const [reactiveUtils] = (await loadArcGISJSAPIModules(["esri/core/reactiveUtils"])) as [
      typeof __esri.reactiveUtils,
    ];
    await Promise.race([reactiveUtils.whenOnce(() => view.stationary), cap]);
  } catch {
    /* waiting is an optimisation — show the polygons anyway */
  } finally {
    clearTimeout(timer);
  }
}

/** Codes from the shared, cached facts (same lookup as the panels); null = use names. */
async function resolveLandCodes(scope: AgriLandScope): Promise<AgriLandCodes | undefined> {
  try {
    const land = await getLandScope({
      yil: scope.yil,
      viloyat: scope.viloyat,
      tuman: scope.tuman,
      lockedViloyat: scope.lockedViloyat,
    });
    return land ? { region: land.region, district: land.district } : undefined;
  } catch (error: unknown) {
    agroV5Log("land-layers:codes-unknown", { reason: error instanceof Error ? error.message : "codes failed" }, "map");
    return undefined;
  }
}

/**
 * Show only `active`, filtered to `scope`; the other land layer is hidden.
 * Resolves to the layer now on the map, or null (nothing shown / superseded).
 */
export async function syncAgriLandLayers(
  view: __esri.MapView,
  active: AgriLandOverlay | null,
  scope: AgriLandScope,
  /** Reserve only: the crop clicked on the reserve chart. */
  reserveCropWhere = "",
  /**
   * Runs on the filtered layer before it is shown (crop colours). A failure
   * keeps the layer's own renderer; `isStale` is true once a newer sync began.
   */
  beforeShow?: (layer: __esri.FeatureLayer, isStale: () => boolean) => Promise<unknown>,
): Promise<__esri.FeatureLayer | __esri.MapImageLayer | null> {
  const sync = ++latestSync;
  const map = view.map;
  if (!map) return null;

  hideInactiveLandLayers(map, active);
  // Switched off: no layer is created, loaded or queried.
  if (!active) return null;

  // Only the land polygons stay on the map. Localization brings the field
  // layers back (repaint on overlay change) once the overlay is switched off.
  for (const leaf of collectRegionYearLeafLayers(map as unknown as AgriMapLike)) {
    try {
      leaf.visible = false;
    } catch {
      /* some layer types reject direct visibility writes */
    }
  }

  // Republic: land polygons are too many to draw — the map stays empty (the
  // reserve widgets still show their numbers). Nothing is created or queried.
  if (isRepublicLandScope(scope)) {
    const layer = findMapLandLayer(map, active);
    if (layer) layer.visible = false;
    const snap = findSnapshotLayer(map, active);
    if (snap) snap.visible = false;
    hideLandImageLayers(map, null);
    return null;
  }

  const layer = findMapLandLayer(map, active) || (await addLandLayer(map, active));
  try {
    await layer.load();
  } catch (error) {
    await forgetAddedLandLayer(map, active, layer);
    throw error;
  }
  const codes = await resolveLandCodes(scope);
  if (sync !== latestSync) return null;
  // A hidden layer fetches no tiles while the filter and colours change.
  layer.visible = false;
  requestLandColourFields(layer);
  const where = buildLandLayerWhere(layer, scope, codes);
  const crop = active === "reserve" ? reserveCropWhere.trim() : "";
  // Not assigned yet: a tiled layer must not refetch for a filter it may never show.
  const effectiveWhere = !where ? "1=0" : crop ? `(${where}) AND (${crop})` : where;
  if (where) {
    const image = await showImagePath(
      view, active, layer, effectiveWhere, Boolean(beforeShow), scope, () => sync !== latestSync,
    );
    if (image) return image;
    if (sync !== latestSync) return null;
  }
  if (where && beforeShow) {
    const isStale = (): boolean => sync !== latestSync;
    try {
      await beforeShow(layer, isStale);
    } catch {
      /* colours only — show the polygons anyway */
    }
    if (isStale()) return null;
  }
  requestRendererFields(layer);
  if (where) {
    const snapshot = await showSnapshot(
      view, active, layer, effectiveWhere, () => sync !== latestSync,
      crop ? null : scope,
    );
    if (snapshot) return snapshot;
    if (sync !== latestSync) return null;
  }
  layer.definitionExpression = effectiveWhere;
  const stale = findSnapshotLayer(map, active);
  if (stale) stale.visible = false;
  hideLandImageLayers(map, null);
  await waitUntilViewStops(view);
  if (sync !== latestSync) return null;
  layer.visible = true;
  return where ? layer : null;
}

/** Crop colours for the picture: a failure keeps the service's own drawing. */
async function landImageRenderer(
  layer: __esri.FeatureLayer,
  overlay: AgriLandOverlay,
  scope: AgriLandScope,
  isStale: () => boolean,
): Promise<unknown> {
  try {
    return await getLandImageRenderer(layer, overlay, scope, isStale);
  } catch (error: unknown) {
    agroV5Log("land-layers:image-colours-failed", { overlay, reason: error instanceof Error ? error.message : "colours failed" }, "map");
    return null;
  }
}

/**
 * Draw the selection as a server picture (one request, no polygon download).
 * Null: not possible or superseded — the caller runs the snapshot / tiled path.
 */
async function showImagePath(
  view: __esri.MapView,
  overlay: AgriLandOverlay,
  serverLayer: __esri.FeatureLayer,
  where: string,
  colourByCrop: boolean,
  scope: AgriLandScope,
  isStale: () => boolean,
): Promise<__esri.MapImageLayer | null> {
  if (!canShowLandImage(String(serverLayer.url || ""), serverLayer.layerId)) return null;
  const map = view.map as __esri.Map;
  // The tiled layer is only kept for its fields; the picture replaces it.
  serverLayer.visible = false;
  const snap = findSnapshotLayer(map, overlay);
  if (snap) snap.visible = false;
  await waitUntilViewStops(view);
  if (isStale()) return null;
  // Both overlays: crop colours for reserve, the red symbol for unused land.
  const renderer = colourByCrop
    ? await landImageRenderer(serverLayer, overlay, scope, isStale)
    : null;
  if (isStale()) return null;
  return showLandImageLayer({
    view,
    overlay,
    serverLayer,
    collection: landLayerCollection(map, serverLayer),
    where,
    renderer,
    isStale,
  });
}

const tooLargeSelections = new Set<string>();

/** Forget which selections were too large for one answer. */
export function forgetTooLargeLandSelections(): void {
  tooLargeSelections.clear();
}

onCacheOffReset(forgetTooLargeLandSelections);

/** The panels' off-map layer: shared, already loaded, no definitionExpression. */
async function getLandQueryLayer(overlay: AgriLandOverlay): Promise<__esri.FeatureLayer> {
  const handle = overlay === "reserve" ? await getAgriReserveLandLayer() : await getAgriUnusedLandLayer();
  return handle.layer as __esri.FeatureLayer;
}

const snapshotKeys = new WeakMap<__esri.FeatureLayer, string>();

function snapshotKey(serverLayer: __esri.FeatureLayer, where: string): string {
  const renderer = serverLayer.renderer as unknown as { toJSON?: () => unknown } | null;
  return JSON.stringify([where, renderer?.toJSON?.() ?? null]);
}

/** Shapes in the selection from the cached facts; undefined when unknown. */
async function expectedShapeCount(
  overlay: AgriLandOverlay,
  scope: AgriLandScope,
): Promise<number | undefined> {
  try {
    const count = await getLandShapeCount(overlay, {
      yil: scope.yil,
      viloyat: scope.viloyat,
      tuman: scope.tuman,
      lockedViloyat: scope.lockedViloyat,
    });
    return count ?? undefined;
  } catch (error: unknown) {
    agroV5Log("land-layers:count-unknown", { overlay, reason: error instanceof Error ? error.message : "count failed" }, "map");
    return undefined;
  }
}

/** Draw the selection from paged queries; null keeps the tiled server layer. */
async function showSnapshot(
  view: __esri.MapView,
  overlay: AgriLandOverlay,
  serverLayer: __esri.FeatureLayer,
  where: string,
  isStale: () => boolean,
  /** Scope for the shape count; null when a crop filter narrows the selection. */
  countScope: AgriLandScope | null,
): Promise<__esri.FeatureLayer | null> {
  const map = view.map as __esri.Map;
  const key = snapshotKey(serverLayer, where);
  const existing = findSnapshotLayer(map, overlay);
  if (existing && isAgriCacheOn() && snapshotKeys.get(existing) === key) {
    existing.visible = true;
    return existing;
  }
  const tooLargeKey = `${overlay}|${where}`;
  if (!isAgriCacheOn()) tooLargeSelections.clear();
  if (tooLargeSelections.has(tooLargeKey)) return null;
  let queryLayer: __esri.FeatureLayer;
  try {
    queryLayer = await getLandQueryLayer(overlay);
  } catch (error: unknown) {
    agroV5Log("land-layers:snapshot-fallback", { overlay, reason: error instanceof Error ? error.message : "query layer failed" }, "map");
    return null;
  }
  const expected = countScope ? await expectedShapeCount(overlay, countScope) : undefined;
  const result = await queryLandSnapshot(queryLayer, where, view.spatialReference, expected);
  if (result.kind === "too-large" && isAgriCacheOn()) tooLargeSelections.add(tooLargeKey);
  if (isStale() || result.kind !== "ok") return null;
  let snap: __esri.FeatureLayer;
  try {
    snap = await createLandSnapshotLayer(serverLayer, overlay, result.features);
    // Load before it goes on the map: a copy that cannot load draws nothing (seen live).
    await snap.load?.();
  } catch (error: unknown) {
    // No client-side copy: keep the tiled server layer instead of failing the sync.
    agroV5Log("land-layers:snapshot-fallback", { overlay, reason: error instanceof Error ? error.message : "layer build failed" }, "map");
    return null;
  }
  if (isStale()) return null;
  const collection = landLayerCollection(map, serverLayer);
  if (!collection) return null;
  removeSnapshotLayer(map, findSnapshotLayer(map, overlay));
  snapshotKeys.set(snap, key);
  collection.add(snap, collection.indexOf(serverLayer) + 1);
  snap.visible = true;
  return snap;
}
