/**
 * Shared promise cache for "sublayer feature by uniqueid" (geometry + all
 * attributes). Row selection (Graff), popup open and the object-id re-query
 * all need the same feature — they share one request.
 */
import { AGRI_TABLE_JOIN_FIELD } from "./agri-table-data-source";
import { onCacheOffReset } from "../shared/agri-cache-switch";
import { escapeArcGIS } from "../data/agri-sql";
import {
  buildUniqueidUpperEqualsWhere,
  normalizeUniqueidKey,
  stripUniqueidBraces,
} from "../data/agri-uniqueid-sql";

const FIELD_FEATURE_CACHE_MAX = 30;
const FIELD_FEATURE_CACHE_TTL_MS = 10 * 60 * 1000;

interface CacheEntry {
  promise: Promise<__esri.Graphic | null>;
  createdAt: number;
}

const cache = new Map<string, CacheEntry>();
onCacheOffReset(() => {
  cache.clear();
});

export const clearFieldFeatureCache = (): void => {
  cache.clear();
};

const queryFirst = async (
  layer: __esri.FeatureLayer,
  where: string,
): Promise<__esri.Graphic | null> => {
  const q = layer.createQuery();
  q.outFields = ["*"];
  q.returnGeometry = true;
  q.num = 1;
  q.where = where;
  const res = await layer.queryFeatures(q);
  return res.features?.[0] ?? null;
};

/** Plain equality first; the UPPER / braced form only when that finds nothing. */
const loadFieldFeature = async (
  layer: __esri.FeatureLayer,
  uniqueid: string,
): Promise<__esri.Graphic | null> => {
  const plain = stripUniqueidBraces(uniqueid).trim();
  const exact = await queryFirst(
    layer,
    `${AGRI_TABLE_JOIN_FIELD}='${escapeArcGIS(plain)}'`,
  );
  if (exact) return exact;
  return queryFirst(
    layer,
    buildUniqueidUpperEqualsWhere(plain, AGRI_TABLE_JOIN_FIELD),
  );
};

const trimCache = (): void => {
  while (cache.size > FIELD_FEATURE_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
};

/**
 * One key per map layer, however the url is spelled: no query string, no
 * trailing slash, lower case, and a trailing "/<id>" folded into the layer id.
 */
const buildLayerKey = (url: string, layerId: number | null | undefined): string => {
  const base = url.trim().split(/[?#]/)[0].replace(/\/+$/, "").toLowerCase();
  const match = /^(.*)\/(\d+)$/.exec(base);
  const hasLayerId = layerId !== undefined && layerId !== null;
  if (!match) return `${base}|${hasLayerId ? layerId : ""}`;
  const [, root, trailing] = match;
  if (!hasLayerId) return `${root}|${trailing}`;
  return `${trailing === String(layerId) ? root : base}|${layerId}`;
};

/**
 * Feature (with geometry, all attributes) for a uniqueid on one sublayer.
 * Rejects on query errors; empty results resolve null. Neither is cached.
 */
export const getFieldFeatureByUniqueid = (
  layer: __esri.FeatureLayer,
  uniqueid: string,
  url: string = String(layer.url || ""),
): Promise<__esri.Graphic | null> => {
  const id = normalizeUniqueidKey(uniqueid);
  if (!id) return Promise.resolve(null);
  const key = `${buildLayerKey(url, layer.layerId)}|${id}`;
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.createdAt <= FIELD_FEATURE_CACHE_TTL_MS) return hit.promise;
  cache.delete(key);

  const promise = loadFieldFeature(layer, uniqueid);
  const evict = (): void => {
    if (cache.get(key)?.promise === promise) cache.delete(key);
  };
  cache.set(key, { promise, createdAt: now });
  trimCache();
  promise.then((value) => {
    if (!value) evict();
  }, evict);
  return promise;
};

/** Keep a fully loaded field (a map click result), so a later lookup by id sends nothing. */
export const rememberFieldFeature = (
  layer: __esri.FeatureLayer,
  feature: __esri.Graphic,
): void => {
  const id = normalizeUniqueidKey(String(feature.attributes?.[AGRI_TABLE_JOIN_FIELD] ?? ""));
  if (!id || !feature.geometry) return;
  const key = `${buildLayerKey(String(layer.url || ""), layer.layerId)}|${id}`;
  cache.set(key, { promise: Promise.resolve(feature), createdAt: Date.now() });
  trimCache();
};

/** True when the feature already has geometry and every requested attribute. */
export const hasFullFieldFeature = (
  feature: __esri.Graphic | null | undefined,
  outFields: string[],
): boolean => {
  if (!feature?.geometry) return false;
  if (outFields.includes("*")) return true;
  const attrs = feature.attributes || {};
  return outFields.every((name) => name in attrs);
};
