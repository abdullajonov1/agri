import type { GraffWidgetHost } from "../graff-host";
import { getTableStats } from "../../../../data/agri-table-facts";
import { onCacheOffReset } from "../../../../shared/agri-cache-switch";
import { getLockedViloyat } from "../../../../shared/agri-access-config";
import type { TablePage } from "./farmer-page";
import { isGeographyOnlyFilter } from "./table-handlers";

const COUNT_CACHE_MAX = 30;
const COUNT_CACHE_TTL_MS = 10 * 60 * 1000;

interface CountEntry {
  promise: Promise<number>;
  at: number;
}

export interface TableTotalResult {
  totalCount: number;
  safePage: number;
  features: TablePage["features"];
  /** False when the COUNT failed: rows are shown but the total is not trusted. */
  isTotalKnown: boolean;
}

export interface TableTotalRequest {
  host: GraffWidgetHost;
  layer: __esri.FeatureLayer;
  where: string;
  wantedPage: number;
  fetchPage: (page: number) => Promise<__esri.FeatureSet>;
}

// Shared in-flight COUNT requests per layer; reset when the cache switch is off.
let countCaches = new WeakMap<object, Map<string, CountEntry>>();
onCacheOffReset(() => {
  countCaches = new WeakMap();
});

// Total of the rows on screen, per host. Displayed state, not a cache: it
// survives the cache switch and is dropped when the WHERE changes.
const displayedTotals = new WeakMap<object, { where: string; total: number }>();

function rememberedTotal(host: GraffWidgetHost, where: string): number | null {
  const entry = displayedTotals.get(host);
  if (!entry) return null;
  if (entry.where === where) return entry.total;
  displayedTotals.delete(host);
  return null;
}

/** Call once the rows for `where` are on screen. */
export function rememberDisplayedTotal(host: GraffWidgetHost, where: string, total: number): void {
  displayedTotals.set(host, { where, total });
}

async function countFromFacts(host: GraffWidgetHost): Promise<number | null> {
  if (!isGeographyOnlyFilter(host)) return null;
  const { yil, viloyat, tuman } = host.state.regionalFilters;
  try {
    const stats = await getTableStats({ yil, viloyat, tuman, lockedViloyat: getLockedViloyat() });
    return stats ? stats.count : null;
  } catch {
    return null;
  }
}

function queryCountShared(layer: __esri.FeatureLayer, where: string): Promise<number> {
  const cache = countCaches.get(layer) ?? new Map<string, CountEntry>();
  countCaches.set(layer, cache);
  const hit = cache.get(where);
  if (hit && Date.now() - hit.at < COUNT_CACHE_TTL_MS) return hit.promise;
  const query = layer.createQuery();
  query.where = where;
  const promise = layer.queryFeatureCount(query).then((n) => Number(n) || 0);
  if (cache.size >= COUNT_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(where, { promise, at: Date.now() });
  promise.catch(() => {
    if (cache.get(where)?.promise === promise) cache.delete(where);
  });
  return promise;
}

/** COUNT for a WHERE; a failure gives null so the rows can still be shown. */
async function countOrNull(layer: __esri.FeatureLayer, where: string): Promise<number | null> {
  try {
    return await queryCountShared(layer, where);
  } catch {
    return null;
  }
}

function pageOf(total: number, wantedPage: number, size: number): number {
  const totalPages = Math.max(1, Math.ceil(total / size) || 1);
  return Math.min(wantedPage, totalPages);
}

async function withKnownTotal(req: TableTotalRequest, total: number): Promise<TableTotalResult> {
  const safePage = pageOf(total, req.wantedPage, req.host.RECORDS_PER_PAGE);
  const result = await req.fetchPage(safePage);
  return { totalCount: total, safePage, features: result?.features ?? [], isTotalKnown: true };
}

async function withCountFirst(req: TableTotalRequest): Promise<TableTotalResult> {
  const counted = await countOrNull(req.layer, req.where);
  const total = counted ?? 0;
  const safePage = pageOf(total, req.wantedPage, req.host.RECORDS_PER_PAGE);
  const result = await req.fetchPage(safePage);
  return { totalCount: total, safePage, features: result?.features ?? [], isTotalKnown: counted !== null };
}

async function withPageFirst(req: TableTotalRequest): Promise<TableTotalResult> {
  const result = await req.fetchPage(1);
  const features = result?.features ?? [];
  if (features.length < req.host.RECORDS_PER_PAGE) {
    return { totalCount: features.length, safePage: 1, features, isTotalKnown: true };
  }
  const counted = await countOrNull(req.layer, req.where);
  return { totalCount: counted ?? 0, safePage: 1, features, isTotalKnown: counted !== null };
}

/**
 * Loads one table page together with its total.
 * - same WHERE as the rows on screen: reuse the total (no count);
 * - year + region + district only: total from the shared facts;
 * - anything else: page 1 first, COUNT only when the page is full.
 */
export async function loadTotalAndPage(req: TableTotalRequest): Promise<TableTotalResult> {
  const known = rememberedTotal(req.host, req.where);
  if (known !== null) return withKnownTotal(req, known);
  const fromFacts = await countFromFacts(req.host);
  if (fromFacts !== null) return withKnownTotal(req, fromFacts);
  if (req.wantedPage <= 1) return withPageFirst(req);
  return withCountFirst(req);
}
