/**
 * Shared Agri_table_data facts: ONE grouped query per year + region.
 * Stats, crop pie and region bars are selected from these rows in memory
 * (see agri-table-facts-select.ts) instead of each issuing its own query.
 */
import {
  getAgriTableDataLayer,
  queryAgriRepublicRows,
} from "../gis/agri-table-data-source";
import { getAccessWhere } from "../shared/agri-access-config";
import { agroV5Log } from "../gis/agri-debug-log";
import { wrapStatsWhereWithAccess } from "../controller/agri-where-builder";
import { makeRegionDistrictKey } from "../filter/localization/geo-keys";
import { getAgriDashboardBootstrap } from "./agri-bootstrap";
import { addDistrictRows } from "./agri-geo-directory";
import { extractGraffYearToken } from "./agri-graff-date";
import {
  buildTuriToCropIdMap,
  buildViloyatToRegionMap,
  resolveGraffCropIds,
  resolveGraffDistrictNumber,
} from "./agri-graff-stats";
import { getGroupedStatsCached } from "./agri-stats-store";
import {
  selectTableStats,
  type TableFactRow,
  type TableStats,
} from "./agri-table-facts-select";

export type TableFactsFilter = {
  yil: string;
  viloyat?: string;
  tuman?: string;
  turi?: string;
  turlar?: string[];
  lockedViloyat?: string;
};

export type TableScope = {
  year: string;
  region: number | null;
  district: number | null;
  cropIds: string[];
};

const YEAR_RE = /^\d{4}$/;
const NUMERIC_RE = /^\d+$/;

const OUT_STATISTICS = [
  { statisticType: "sum", onStatisticField: "maydon", outStatisticFieldName: "ha" },
  { statisticType: "sum", onStatisticField: "yld", outStatisticFieldName: "yld_sum" },
  { statisticType: "count", onStatisticField: "yld", outStatisticFieldName: "yld_cnt" },
  { statisticType: "count", onStatisticField: "objectid", outStatisticFieldName: "n" },
] as const;

type Bootstrap = Awaited<ReturnType<typeof getAgriDashboardBootstrap>>;

function resolveRegion(
  viloyat: string,
  viloyatToRegion: Record<string, number>,
): number | null {
  if (NUMERIC_RE.test(viloyat)) return Number(viloyat);
  const key = makeRegionDistrictKey(viloyat);
  const region = key ? viloyatToRegion[key] : undefined;
  return region !== undefined && Number.isFinite(region) ? region : null;
}

/** Code of a tuman among the rows of its own region (names repeat between viloyats). */
function lookupDistrict(
  viloyat: string,
  tuman: string,
  region: number | null,
  bootstrap: Bootstrap,
): number | null {
  const all = bootstrap.regionDistrictRows || [];
  const rows = region === null ? all : all.filter((r) => r.region === region);
  const district = resolveGraffDistrictNumber(
    viloyat,
    tuman,
    rows,
    buildViloyatToRegionMap(rows),
  );
  return district !== undefined && Number.isFinite(district) ? district : null;
}

/**
 * District code of a tuman. Tumans of a viloyat come with its facts query, so
 * when the code is unknown the region's facts are loaded once (shared) and the
 * lookup runs again.
 */
export async function resolveDistrictCode(
  year: string,
  viloyat: string,
  tuman: string,
  opts: { lockedViloyat?: string } = {},
): Promise<number | null> {
  if (NUMERIC_RE.test(tuman)) return Number(tuman);
  const first = await getAgriDashboardBootstrap();
  const region = resolveRegion(
    viloyat,
    buildViloyatToRegionMap(first.regionDistrictRows || []),
  );
  const found = lookupDistrict(viloyat, tuman, region, first);
  if (found !== null || region === null) return found;
  await ensureDistrictRows(year, region, opts);
  return lookupDistrict(viloyat, tuman, region, await getAgriDashboardBootstrap());
}

export async function resolveTableScope(
  filter: TableFactsFilter,
): Promise<TableScope | null> {
  const year = extractGraffYearToken(filter.yil);
  if (!YEAR_RE.test(year)) return null;

  const bootstrap = await getAgriDashboardBootstrap();
  const viloyatToRegion = buildViloyatToRegionMap(bootstrap.regionDistrictRows || []);
  const viloyat = String(filter.lockedViloyat || filter.viloyat || "").trim();
  const tuman = String(filter.tuman || "").trim();
  if (tuman && !viloyat) return null;

  const region = viloyat ? resolveRegion(viloyat, viloyatToRegion) : null;
  if (viloyat && region === null) return null;

  const district = tuman
    ? await resolveDistrictCode(year, viloyat, tuman, {
        lockedViloyat: filter.lockedViloyat,
      })
    : null;
  if (tuman && district === null) return null;

  const { cropIds, unresolved } = resolveGraffCropIds(
    filter.turlar || [],
    filter.turi || "",
    buildTuriToCropIdMap(bootstrap.turiCropRows || []),
  );
  if (unresolved.length) return null;

  return { year, region, district, cropIds };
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

function readCode(attrs: Record<string, unknown>, field: string): number | null {
  const raw = readAttr(attrs, field);
  if (raw == null || String(raw).trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function toFactRow(
  attrs: Record<string, unknown>,
  region: number | null,
): TableFactRow {
  return {
    region: region ?? readCode(attrs, "region"),
    viloyat: String(readAttr(attrs, "viloyat") ?? ""),
    district: readCode(attrs, "district"),
    tuman: String(readAttr(attrs, "tuman") ?? ""),
    cropId: String(readAttr(attrs, "crop_id") ?? ""),
    ha: readNum(attrs, "ha"),
    yieldSum: readNum(attrs, "yld_sum"),
    yieldCount: readNum(attrs, "yld_cnt"),
    count: readNum(attrs, "n"),
  };
}

/** National rows of one year from the first-load catalog (turi variants merged); empty = not available. */
async function getRepublicFacts(year: string): Promise<TableFactRow[]> {
  if (getAccessWhere() !== "1=1") return [];
  // A failed catalog must not fail the totals: the caller then runs one facts query.
  const rows =
    (await queryAgriRepublicRows().catch((e: unknown): null => {
      agroV5Log("table-facts:catalog-failed", {
        message: e instanceof Error ? e.message : String(e),
      });
      return null;
    })) ?? [];
  const merged = new Map<string, TableFactRow>();
  for (const r of rows) {
    if (r.year !== year) continue;
    const key = `${r.region}|${r.viloyat}|${r.cropId}`;
    const prev = merged.get(key);
    merged.set(key, {
      region: r.region,
      viloyat: r.viloyat,
      district: null,
      tuman: "",
      cropId: r.cropId,
      ha: (prev?.ha ?? 0) + r.ha,
      yieldSum: (prev?.yieldSum ?? 0) + r.yieldSum,
      yieldCount: (prev?.yieldCount ?? 0) + r.yieldCount,
      count: (prev?.count ?? 0) + r.count,
    });
  }
  return Array.from(merged.values());
}

export async function getTableFacts(
  year: string,
  region: number | null,
  opts: { lockedViloyat?: string } = {},
): Promise<TableFactRow[]> {
  const rows = await loadTableFacts(year, region, opts);
  // Tumans of this viloyat become known before anyone reads the rows.
  if (region !== null) {
    await addDistrictRows(region, rows).catch((e: unknown) => {
      agroV5Log("table-facts:tumans-failed", {
        message: e instanceof Error ? e.message : String(e),
      });
    });
  }
  return rows;
}

/** Loads the region's facts (shared with the totals) so its tumans are known. */
export async function ensureDistrictRows(
  year: string,
  region: number,
  opts: { lockedViloyat?: string } = {},
): Promise<void> {
  await getTableFacts(year, region, opts);
}

async function loadTableFacts(
  year: string,
  region: number | null,
  opts: { lockedViloyat?: string },
): Promise<TableFactRow[]> {
  if (region === null) {
    const fromCatalog = await getRepublicFacts(year);
    if (fromCatalog.length) return fromCatalog;
  }
  const base =
    `yil = '${year}'` + (region === null ? "" : ` AND region = '${region}'`);
  const where = wrapStatsWhereWithAccess(base, Boolean(opts.lockedViloyat));
  if (where === "1=0") return [];

  const { layer } = await getAgriTableDataLayer();
  const feats = await getGroupedStatsCached({
    layer,
    where,
    groupBy:
      region === null
        ? ["region", "viloyat", "crop_id"]
        : ["district", "tuman", "crop_id"],
    outStatistics: OUT_STATISTICS.map((s) => ({ ...s })),
  });
  return feats.map((f) => toFactRow(f.attributes ?? {}, region));
}

export async function getTableStats(
  filter: TableFactsFilter,
): Promise<(TableStats & { scope: TableScope; rows: TableFactRow[] }) | null> {
  try {
    const scope = await resolveTableScope(filter);
    if (!scope) return null;
    const rows = await getTableFacts(scope.year, scope.region, {
      lockedViloyat: filter.lockedViloyat,
    });
    const stats = selectTableStats(rows, {
      district: scope.district,
      cropIds: scope.cropIds,
    });
    return { ...stats, scope, rows };
  } catch (e: unknown) {
    agroV5Log("table-facts:error", {
      message: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}
