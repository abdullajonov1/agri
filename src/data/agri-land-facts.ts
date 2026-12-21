/**
 * Shared land facts (Agri_reserve_land / Agri_unused_land): ONE grouped query
 * per table and year. Sums and region/crop breakdowns for any region,
 * district or crop selection are taken from these rows in memory.
 */
import { getAgriReserveLandLayer } from "../gis/agri-reserve-land-data-source";
import { getAgriUnusedLandLayer } from "../gis/agri-unused-land-data-source";
import {
  buildYearLikeClause,
  wrapStatsWhereWithAccess,
} from "../controller/agri-where-builder";
import { getTuriCropLookupKey } from "../shared/agri-crop-labels";
import type { DashboardRegionRow } from "../types/dashboard-pack";
import {
  accumulateRegionGroupFeaturesByCode,
  attachRegionPercentages,
  regionAccumulatorToSortedRows,
} from "./agri-region-stats";
import { getGroupedStatsCached } from "./agri-stats-store";
import { resolveTableScope, type TableFactsFilter } from "./agri-table-facts";

export type LandKind = "reserve" | "unused";

export type LandFactRow = {
  region: number;
  district: number;
  tuman: string;
  turi: string;
  cropId: string;
  ha: number;
  /** Number of polygons in this group. */
  n: number;
};

/** ArcGIS returns at most this many rows per query; reaching it means truncation. */
const SERVER_ROW_LIMIT = 2000;
const YEAR_TOKEN_RE = /\b(18|19|20)\d{2}\b/;
const NUMERIC_FIELD_TYPES = new Set([
  "small-integer",
  "integer",
  "single",
  "double",
  "long",
  "oid",
]);
const OUT_STATISTICS = [
  { statisticType: "sum", onStatisticField: "maydon", outStatisticFieldName: "ha" },
  { statisticType: "count", onStatisticField: "objectid", outStatisticFieldName: "n" },
] as const;
const GROUP_BY: Record<LandKind, string[]> = {
  reserve: ["region", "district", "tuman", "turi", "crop_id"],
  unused: ["region", "district", "tuman"],
};

function extractYear(raw: unknown): string {
  const text = String(raw ?? "");
  return text.match(YEAR_TOKEN_RE)?.[0] ?? text.replace(/[^\d]/g, "");
}

function yearFieldOf(layer: __esri.FeatureLayer): { name: string; type: string } | null {
  const fields: __esri.Field[] = Array.isArray(layer.fields) ? layer.fields : [];
  for (const wanted of ["yil", "year"]) {
    const hit = fields.find((f) => String(f?.name || "").toLowerCase() === wanted);
    if (hit) return { name: String(hit.name), type: String(hit.type || "").toLowerCase() };
  }
  return null;
}

function buildYearClause(kind: LandKind, layer: __esri.FeatureLayer, year: string): string {
  if (kind === "reserve") return buildYearLikeClause(year, { field: "yil" });
  const field = yearFieldOf(layer);
  if (field && NUMERIC_FIELD_TYPES.has(field.type)) return `${field.name} = ${Number(year)}`;
  return buildYearLikeClause(year, { field: field?.name ?? "yil" });
}

function readAttr(attrs: Record<string, unknown>, field: string): unknown {
  if (attrs[field] !== undefined) return attrs[field];
  const wanted = field.toLowerCase();
  const key = Object.keys(attrs).find((k) => k.toLowerCase() === wanted);
  return key === undefined ? undefined : attrs[key];
}

function readNum(attrs: Record<string, unknown>, field: string): number {
  const n = Number(readAttr(attrs, field) ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function toLandRow(attrs: Record<string, unknown>): LandFactRow {
  return {
    region: readNum(attrs, "region"),
    district: readNum(attrs, "district"),
    tuman: String(readAttr(attrs, "tuman") ?? ""),
    turi: String(readAttr(attrs, "turi") ?? ""),
    cropId: String(readAttr(attrs, "crop_id") ?? ""),
    ha: readNum(attrs, "ha"),
    n: readNum(attrs, "n"),
  };
}

export async function getLandFacts(
  kind: LandKind,
  yil: string,
): Promise<LandFactRow[] | null> {
  const year = extractYear(yil);
  if (!year) return [];
  const { layer } = kind === "reserve"
    ? await getAgriReserveLandLayer()
    : await getAgriUnusedLandLayer();
  const featureLayer = layer as __esri.FeatureLayer;
  const where = wrapStatsWhereWithAccess(buildYearClause(kind, featureLayer, year), false);
  if (where === "1=0") return [];

  const feats = await getGroupedStatsCached({
    layer: featureLayer,
    where,
    groupBy: GROUP_BY[kind],
    outStatistics: OUT_STATISTICS.map((s) => ({ ...s })),
  });
  if (feats.length >= SERVER_ROW_LIMIT) return null;
  return feats.map((f) => toLandRow(f.attributes ?? {}));
}

export type LandScope = {
  year: string;
  region: number | null;
  district: number | null;
  turlar: string[];
};

/** Region/district codes for the filter; crop names are kept as-is (never fail on crops). */
export async function getLandScope(filter: TableFactsFilter): Promise<LandScope | null> {
  const scope = await resolveTableScope({ ...filter, turlar: [], turi: "" });
  if (!scope) return null;
  const picked = filter.turlar?.length ? filter.turlar : filter.turi ? [filter.turi] : [];
  return { year: scope.year, region: scope.region, district: scope.district, turlar: picked };
}

type LandSelection = { region?: number | null; district?: number | null };

function inScope(r: LandFactRow, sel: LandSelection): boolean {
  if (sel.region != null && r.region !== sel.region) return false;
  return sel.district == null || r.district === sel.district;
}

function matchesCrops(r: LandFactRow, keys: ReadonlySet<string> | null): boolean {
  if (!keys) return true;
  return keys.has(getTuriCropLookupKey(r.cropId)) || keys.has(getTuriCropLookupKey(r.turi));
}

export function selectLandSum(
  rows: readonly LandFactRow[],
  opts: LandSelection & { turlar?: string[] },
): number | null {
  const keys = opts.turlar?.length
    ? new Set(opts.turlar.map((t) => getTuriCropLookupKey(t)))
    : null;
  let sum = 0;
  let matched = false;
  for (const r of rows) {
    if (!inScope(r, opts) || !matchesCrops(r, keys)) continue;
    sum += r.ha;
    matched = true;
  }
  return matched ? sum : null;
}

export function selectLandRegionRows(
  rows: readonly LandFactRow[],
  opts: { region?: number | null; regionNames?: Record<number, string> },
): { rows: DashboardRegionRow[]; totalArea: number } {
  const byRegion = opts.region == null;
  const names = opts.regionNames ?? {};
  const feats = rows
    .filter((r) => byRegion || r.region === opts.region)
    .map((r) => ({
      attributes: {
        name: byRegion ? names[r.region] ?? String(r.region) : r.tuman,
        code: byRegion ? r.region : r.district,
        sum_m: r.ha,
      },
    }));
  const acc = accumulateRegionGroupFeaturesByCode(feats, {
    groupField: "name",
    codeField: "code",
    outName: "sum_m",
  });
  return attachRegionPercentages(regionAccumulatorToSortedRows(acc));
}

export function selectLandCropRows(
  rows: readonly LandFactRow[],
  opts: LandSelection,
): { cropId: string; turi: string; ha: number }[] {
  const totals = new Map<string, { cropId: string; turi: string; ha: number }>();
  for (const r of rows) {
    if (!inScope(r, opts)) continue;
    const key = `${r.cropId}\u0000${r.turi}`;
    const prev = totals.get(key);
    totals.set(key, { cropId: r.cropId, turi: r.turi, ha: (prev?.ha ?? 0) + r.ha });
  }
  return Array.from(totals.values())
    .filter((r) => r.ha > 0)
    .sort((a, b) => b.ha - a.ha);
}

/** Polygon count in scope (codes), from the facts; null when nothing matches. */
export function selectLandShapeCount(
  rows: readonly LandFactRow[],
  opts: LandSelection,
): number | null {
  let count = 0;
  let matched = false;
  for (const r of rows) {
    if (!inScope(r, opts)) continue;
    count += r.n;
    matched = true;
  }
  return matched ? count : null;
}

/**
 * Number of land polygons for a viloyat (name or code) and optional tuman,
 * taken from the cached facts. Null when unknown; never adds a request when
 * the facts for the year are loaded or loading.
 */
export async function getLandShapeCount(
  kind: LandKind,
  filter: TableFactsFilter,
): Promise<number | null> {
  const scope = await getLandScope(filter);
  if (!scope) return null;
  const rows = await getLandFacts(kind, scope.year);
  if (!rows) return null;
  return selectLandShapeCount(rows, { region: scope.region, district: scope.district });
}
