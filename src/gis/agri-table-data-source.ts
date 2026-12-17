/**
 * Shared access to the external Agri_table_data Table.
 *
 * This table is NOT an operational layer inside any web map — it is a
 * standalone ArcGIS Server Table (Geometry Type: N/A) — so it cannot be
 * resolved via JimuMapView or a builder-assigned Data Source. Every embedded
 * AgriDashboard widget loads this same singleton layer directly by URL and
 * queries it for its own fields (viloyat, tuman, maydon, turi, yil, f_name,
 * f_inn, f_cad, region, district, yld, crop_id, year1, year2, year3).
 */
import { escapeAgriValue, eqAposSmart } from "../data/agri-sql";
import {
  combineAccessWhere,
  getAccessWhere,
  getLockedViloyat,
  onAccessWhereChange,
} from "../shared/agri-access-config";
import { getAgriServiceUrls } from "../shared/agri-service-urls";
import {
  createSingletonLayerLoader,
  type AgriSingletonLayerHandle,
} from "../shared/agri-singleton-layer-loader";
import { type AgriAttributes, featureAttributeBag } from "./agri-layer-types";
import { asStatisticDefinitions } from "../shared/agri-plain-object";
import { agroV5Log } from "./agri-debug-log";
import { withHeavyQuerySlot } from "../data/agri-query-scheduler";
import {
  AGRI_PERSIST_TTL_MS,
  getAgriPersistentCache,
  setAgriPersistentCache,
} from "../data/agri-persistent-cache";

/** esri Query plus the REST paging props the JS API typings omit. */
type AgriTableQuery = __esri.Query & {
  resultRecordCount?: number;
  resultOffset?: number;
};

export { escapeAgriValue };

/** Logger disabled — keep call sites without console noise. */
export function agriTableLog(
  _phase: string,
  _detail?: Record<string, unknown>,
): void {
  /* no-op */
}

export function getAgriTableDataUrl(): string {
  return getAgriServiceUrls().tableDataUrl;
}

/** Join key linking a clicked polygon feature (spatial layer) to its Agri_table_data record. */
export const AGRI_TABLE_JOIN_FIELD = "uniqueid";

/** Loaded Agri_table_data FeatureLayer + its field names. */
export type AgriTableLayerHandle = AgriSingletonLayerHandle;

const getAgriTableDataLayerCached = createSingletonLayerLoader(
  getAgriTableDataUrl,
  agriTableLog,
);

/**
 * Loads (once) the external Agri_table_data Table by URL. Cached as a
 * singleton promise so every widget shares the same loaded layer instance.
 */
export async function getAgriTableDataLayer(): Promise<AgriTableLayerHandle> {
  return getAgriTableDataLayerCached();
}

const RECORD_CACHE_MAX_ENTRIES = 64;
const RECORD_CACHE_TTL_MS = 10 * 60 * 1000;

interface AgriRecordCacheEntry {
  promise: Promise<AgriAttributes | null>;
  createdAt: number;
}

const agriRecordCache = new Map<string, AgriRecordCacheEntry>();

function recordCacheKey(raw: string): string {
  return raw.replace(/[{}]/g, "").trim().toLowerCase();
}

async function fetchAgriRecordByUniqueId(
  raw: string,
): Promise<AgriAttributes | null> {
  const { layer } = await getAgriTableDataLayer();
  const query = layer.createQuery();
  query.where = `${AGRI_TABLE_JOIN_FIELD}='${escapeAgriValue(raw)}'`;
  query.outFields = ["*"];
  query.returnGeometry = false;
  query.num = 1;

  const result = await layer.queryFeatures(query);
  const feature = result?.features?.[0];
  return feature?.attributes ?? null;
}

/**
 * Looks up a single Agri_table_data record by its uniqueid — the join key
 * used by AgriPopup after resolving the clicked polygon on the spatial layer.
 * Requests are shared and cached (uniqueid is unique in the table).
 */
export function queryAgriRecordByUniqueId(
  uniqueId: string,
): Promise<AgriAttributes | null> {
  const raw = String(uniqueId ?? "").trim();
  if (!raw) return Promise.resolve(null);

  const key = recordCacheKey(raw);
  const now = Date.now();
  const cached = agriRecordCache.get(key);
  if (cached && now - cached.createdAt <= RECORD_CACHE_TTL_MS) {
    return cached.promise;
  }
  agriRecordCache.delete(key);

  const promise = fetchAgriRecordByUniqueId(raw);
  const evict = (): void => {
    if (agriRecordCache.get(key)?.promise === promise) {
      agriRecordCache.delete(key);
    }
  };
  agriRecordCache.set(key, { promise, createdAt: now });
  while (agriRecordCache.size > RECORD_CACHE_MAX_ENTRIES) {
    const oldest = agriRecordCache.keys().next().value;
    if (oldest === undefined) break;
    agriRecordCache.delete(oldest);
  }
  promise.then((value) => {
    if (value === null) evict();
  }, evict);
  return promise;
}

const AGRI_QUERY_PAGE_SIZE = 2000;
const AGRI_QUERY_MAX_PAGES = 200;

/**
 * Temporary kill switch for uniqueid→spatial mirroring.
 *
 * History: pagination fired large/duplicate bursts (Graff + Localization).
 * Dedup/cache now exists (`agri-query-gateway`), but re-enabling still needs a
 * measured republic-filter network pass — callers turn an empty id list into
 * `uniqueid IN ()` → `1=0` on companion FeatureLayers.
 *
 * While false: returns [] immediately (no network). Do not flip to true without
 * verifying MapImage-owned layers stay owned by Localization DE sync.
 * Kept as a constant, not a builder toggle, so it cannot be enabled from settings
 * before that pass. UNIQUEID_QUERY_LAYER_GUIDE.md is not in this widget.
 */
const AGRI_UNIQUEID_QUERY_ENABLED = false;

/**
 * Queries Agri_table_data for the distinct uniqueid values matching a WHERE
 * clause (paginated — the service's MaxRecordCount is 2000). Used to mirror
 * the dashboard's filters onto the spatial polygon layer(s) rendered on the
 * map, since Agri_table_data itself has no geometry to filter directly.
 */
export async function queryAgriUniqueIdsForWhere(
  where: string,
): Promise<string[]> {
  if (!AGRI_UNIQUEID_QUERY_ENABLED) {
    return [];
  }

  return pageAgriUniqueIdsForWhere(where);
}

/**
 * Always-on uniqueid resolve for an exact STIR (`f_inn`) selection.
 * Header search selects one farmer — typically tens of parcels, safe to page.
 */
export async function queryAgriUniqueIdsForFarmerInn(
  inn: string,
  scopeWhere?: string,
): Promise<string[]> {
  const cleanInn = String(inn || "").trim();
  if (!cleanInn) return [];
  const innClause = `UPPER(f_inn)=UPPER('${escapeAgriValue(cleanInn)}')`;
  const scope = String(scopeWhere || "").trim();
  const where =
    scope && scope !== "1=1" && scope !== "1=0"
      ? `(${scope}) AND (${innClause})`
      : innClause;
  return pageAgriUniqueIdsForWhere(where);
}

async function pageAgriUniqueIdsForWhere(where: string): Promise<string[]> {
  const clean = String(where ?? "").trim();
  if (!clean || clean === "1=0") return [];

  const { layer } = await getAgriTableDataLayer();
  const ids = new Set<string>();
  let offset = 0;

  for (let page = 0; page < AGRI_QUERY_MAX_PAGES; page++) {
    const query: AgriTableQuery = layer.createQuery();
    const oidField = layer.objectIdField || "objectid";
    query.where = clean;
    query.outFields = [AGRI_TABLE_JOIN_FIELD, oidField];
    query.returnGeometry = false;
    // DISTINCT uniqueid + ORDER BY objectid is invalid in PostgreSQL
    // (SQLSTATE 42P10). The Set below already removes duplicate uniqueids.
    query.returnDistinctValues = false;
    // Stable ordering is required for resultOffset paging to not skip/repeat rows.
    query.orderByFields = [`${oidField} ASC`];
    query.resultOffset = offset;
    query.resultRecordCount = AGRI_QUERY_PAGE_SIZE;

    const result = await layer.queryFeatures(query);
    const features = result?.features ?? [];
    for (const f of features) {
      const v = f.attributes?.[AGRI_TABLE_JOIN_FIELD];
      if (v != null && v !== "") ids.add(String(v));
    }
    if (features.length < AGRI_QUERY_PAGE_SIZE) break;
    offset += AGRI_QUERY_PAGE_SIZE;
  }

  return Array.from(ids);
}

let agriTableUniqueIdSamplesPromise: Promise<string[]> | null = null;

/**
 * Sample WHERE for id-style detection. Includes the access clause so a
 * restricted session does not read uniqueids from outside its rows.
 */
/**
 * Agri_table access WHERE. Prefer the UI viloyat lock (same as Pie/Region
 * stats) so we never AND unquoted `region = 1727` onto text-typed region
 * columns — that breaks Ekin turi crop maps with "Unable to complete".
 * Falls back to quoting numeric codes from the access SQL.
 */
export function withAgriTableAccessWhere(mainWhere = "1=1"): string {
  const access = getAccessWhere();
  const base = String(mainWhere ?? "").trim() || "1=1";
  // Deny / open: keep combineAccessWhere semantics (incl. fail-closed 1=0).
  if (access === "1=0" || access === "1=1") {
    return combineAccessWhere(base);
  }

  const locked = String(getLockedViloyat() || "").trim();
  if (locked) {
    const vilClause = eqAposSmart("viloyat", locked);
    if (vilClause) {
      return base === "1=1" ? vilClause : `(${vilClause}) AND (${base})`;
    }
  }

  return quoteAgriTableAccessNumericCodes(combineAccessWhere(base));
}

/** Quote unquoted region/district codes so text or numeric columns both work. */
export function quoteAgriTableAccessNumericCodes(where: string): string {
  const field = "region|district|crop_id|soato|region_id|district_id";
  return String(where ?? "")
    .replace(
      new RegExp(`\\b(${field})\\s*=\\s*(-?\\d+(?:\\.\\d+)?)\\b`, "gi"),
      (_m, name: string, num: string) => `${name} = '${num}'`,
    )
    .replace(
      new RegExp(
        `\\b(${field})\\s+IN\\s*\\((\\s*-?\\d+(?:\\.\\d+)?(?:\\s*,\\s*-?\\d+(?:\\.\\d+)?)*)\\s*\\)`,
        "gi",
      ),
      (_m, name: string, list: string) => {
        const quoted = list
          .split(",")
          .map((part) => `'${part.trim()}'`)
          .join(", ");
        return `${name} IN (${quoted})`;
      },
    );
}

export function agriTableUniqueIdSampleWhere(): string {
  return withAgriTableAccessWhere(`${AGRI_TABLE_JOIN_FIELD} IS NOT NULL`);
}

/**
 * A few live uniqueid values from Agri_table_data (cached for the session) —
 * used to detect the id style (braces / letter case) of this deployment.
 */
export async function getAgriTableUniqueIdSamples(): Promise<string[]> {
  if (!agriTableUniqueIdSamplesPromise) {
    agriTableUniqueIdSamplesPromise = (async () => {
      const { layer } = await getAgriTableDataLayer();
      const query: AgriTableQuery = layer.createQuery();
      query.where = agriTableUniqueIdSampleWhere();
      query.outFields = [AGRI_TABLE_JOIN_FIELD];
      query.returnGeometry = false;
      query.num = 5;
      query.resultRecordCount = 5;
      const result = await layer.queryFeatures(query);
      return (result?.features ?? [])
        .map((feature) =>
          String(
            feature?.attributes?.[AGRI_TABLE_JOIN_FIELD] ??
              feature?.attributes?.[AGRI_TABLE_JOIN_FIELD.toUpperCase()] ??
              "",
          ).trim(),
        )
        .filter(Boolean);
    })().catch((err) => {
      agriTableUniqueIdSamplesPromise = null;
      throw err;
    });
  }
  return agriTableUniqueIdSamplesPromise;
}

export interface AgriTableUniqueIdStyle {
  braced: boolean;
  letterCase: "upper" | "lower" | "mixed";
}

export async function getAgriTableUniqueIdStyle(): Promise<AgriTableUniqueIdStyle | null> {
  try {
    const samples = await getAgriTableUniqueIdSamples();
    if (!samples.length) return null;
    const braced = samples.every(
      (sample) => sample.startsWith("{") && sample.endsWith("}"),
    );
    const letters = samples.join("").replace(/[^a-zA-Z]/g, "");
    const letterCase: AgriTableUniqueIdStyle["letterCase"] = !letters
      ? "mixed"
      : letters === letters.toUpperCase()
        ? "upper"
        : letters === letters.toLowerCase()
          ? "lower"
          : "mixed";
    return { braced, letterCase };
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn("[AgroV5] uniqueid style sample failed", err);
    return null;
  }
}

/**
 * The backing database (PostgreSQL) compares strings case-sensitively, and
 * uniqueid styles differ between services: agri_vegetation_indices stores
 * lower-case unbraced GUIDs while Agri_table_data deployments may store
 * braced and/or upper-case ones. Expand every id to the variant(s) the table
 * actually stores so `uniqueid IN (...)` joins do not silently miss rows.
 * When the styles already match this returns the input ids unchanged.
 */
export async function expandUniqueIdsForAgriTable(
  ids: string[],
): Promise<string[]> {
  const style = await getAgriTableUniqueIdStyle().catch(
    (): null => null,
  );
  const out = new Set<string>();
  for (const raw of ids) {
    const trimmed = String(raw || "").trim();
    if (!trimmed) continue;
    out.add(trimmed);
    const core = trimmed.replace(/[{}]/g, "");
    if (!style) {
      // Style unknown — cover the common GUID spellings.
      out.add(core);
      out.add(core.toUpperCase());
      out.add(`{${core.toUpperCase()}}`);
      continue;
    }
    let adapted = core;
    if (style.letterCase === "upper") adapted = adapted.toUpperCase();
    else if (style.letterCase === "lower") adapted = adapted.toLowerCase();
    if (style.braced) adapted = `{${adapted}}`;
    out.add(adapted);
  }
  return Array.from(out);
}

/**
 * Builds a `uniqueid IN (...)` clause for the spatial companion layer from a
 * set of Agri_table_data uniqueids. Returns "1=0" (match nothing) when empty.
 * Expands brace / bare variants so vegetation (often unbraced) still matches
 * Agri_table `{GUID}` rows.
 */
export function buildSpatialJoinWhere(uniqueIds: string[]): string {
  if (!uniqueIds.length) return "1=0";
  const expanded = new Set<string>();
  for (const raw of uniqueIds) {
    const id = String(raw || "").trim();
    if (!id) continue;
    const core = id.replace(/[{}]/g, "");
    if (!core) continue;
    expanded.add(id);
    expanded.add(core);
    expanded.add(`{${core}}`);
  }
  if (!expanded.size) return "1=0";
  const values = Array.from(expanded)
    .map((id) => `'${escapeAgriValue(id)}'`)
    .join(",");
  return `${AGRI_TABLE_JOIN_FIELD} IN (${values})`;
}

export interface AgriRegionDistrictMappingRow {
  viloyat: string;
  region: number;
  tuman: string;
  district: number;
  /** Row count for this combination — used for majority-vote when codes conflict. */
  count: number;
}

export interface AgriTuriCropMappingRow {
  turi: string;
  cropId: string;
}

let agriRegionDistrictMappingsPromise: Promise<
  AgriRegionDistrictMappingRow[]
> | null = null;
/** Crop names/ids and years of the table, from one grouped query. */
interface AgriTableCatalog {
  crops: AgriTuriCropMappingRow[];
  years: string[];
}
let agriTableCatalogPromise: Promise<AgriTableCatalog> | null = null;
const CATALOG_CACHE_NS = "table-catalog";

/** Drop cached mapping promises (they bake in the access WHERE). */
export function resetAgriTableMappingCaches(): void {
  agriRegionDistrictMappingsPromise = null;
  agriTableCatalogPromise = null;
  agriRecordCache.clear();
}

// Guarded: tests may mock the access module without the listener registry.
if (typeof onAccessWhereChange === "function") {
  onAccessWhereChange(resetAgriTableMappingCaches);
}

/**
 * Distinct viloyat/region/tuman/district combinations from the full
 * Agri_table_data table — one grouped query instead of sampling the first
 * 50k rows from a widget-local layer (which may only cover a few viloyats).
 * Cached so Localization + Graff share one network round-trip.
 */
export async function queryAgriRegionDistrictMappings(): Promise<
  AgriRegionDistrictMappingRow[]
> {
  if (!agriRegionDistrictMappingsPromise) {
    agriRegionDistrictMappingsPromise = (async () => {
      const { layer } = await getAgriTableDataLayer();
      const query = layer.createQuery();
      // Prefer viloyat lock / quoted region — see withAgriTableAccessWhere.
      query.where = withAgriTableAccessWhere("1=1");
      query.groupByFieldsForStatistics = [
        "viloyat",
        "region",
        "tuman",
        "district",
      ];
      query.outStatistics = asStatisticDefinitions([
        {
          statisticType: "count",
          onStatisticField: layer.objectIdField || "objectid",
          outStatisticFieldName: "cnt",
        },
      ]);
      query.returnGeometry = false;

      const result = await layer.queryFeatures(query);
      const rows: AgriRegionDistrictMappingRow[] = [];
      for (const feature of result?.features ?? []) {
        const attrs = featureAttributeBag(feature);
        const viloyat = String(attrs.viloyat ?? "").trim();
        const tuman = String(attrs.tuman ?? "").trim();
        const region = Number(attrs.region);
        const district = Number(attrs.district);
        const count = Number(attrs.cnt);
        if (
          !viloyat ||
          !tuman ||
          !Number.isFinite(region) ||
          !Number.isFinite(district)
        ) {
          continue;
        }
        rows.push({
          viloyat,
          region,
          tuman,
          district,
          count: Number.isFinite(count) && count > 0 ? count : 1,
        });
      }
      agriTableLog("regionDistrictMappings:success", { rowCount: rows.length });
      return rows;
    })().catch((err) => {
      agriRegionDistrictMappingsPromise = null;
      throw err;
    });
  }
  return agriRegionDistrictMappingsPromise;
}

/** One `yil,turi,crop_id` group query → distinct crop pairs and distinct years. */
async function fetchAgriTableCatalog(where: string): Promise<AgriTableCatalog> {
  const { layer } = await getAgriTableDataLayer();
  const query = layer.createQuery();
  query.where = where;
  query.groupByFieldsForStatistics = ["yil", "turi", "crop_id"];
  query.outStatistics = asStatisticDefinitions([
    {
      statisticType: "count",
      onStatisticField: layer.objectIdField || "objectid",
      outStatisticFieldName: "cnt",
    },
  ]);
  query.returnGeometry = false;

  const result = await layer.queryFeatures(query);
  const crops = new Map<string, AgriTuriCropMappingRow>();
  const years = new Set<string>();
  for (const feature of result?.features ?? []) {
    const attrs = featureAttributeBag(feature);
    const yil = String(attrs.yil ?? "").trim();
    const turi = String(attrs.turi ?? "").trim();
    const cropId = String(attrs.crop_id ?? "").trim();
    if (yil) years.add(yil);
    if (turi && cropId) crops.set(`${turi}|${cropId}`, { turi, cropId });
  }
  agriTableLog("tableCatalog:success", { crops: crops.size, years: years.size });
  return { crops: Array.from(crops.values()), years: Array.from(years).sort() };
}

/** Catalog shared by all panels: in memory, then saved in the browser for 1 hour. */
function getAgriTableCatalog(): Promise<AgriTableCatalog> {
  if (!agriTableCatalogPromise) {
    const where = withAgriTableAccessWhere("1=1");
    const saved = getAgriPersistentCache<AgriTableCatalog>(CATALOG_CACHE_NS, where);
    if (Array.isArray(saved?.crops) && Array.isArray(saved?.years)) {
      agriTableCatalogPromise = Promise.resolve(saved);
      return agriTableCatalogPromise;
    }
    agriTableCatalogPromise = fetchAgriTableCatalog(where)
      .then((catalog) => {
        if (catalog.crops.length && catalog.years.length) {
          setAgriPersistentCache(CATALOG_CACHE_NS, where, catalog, AGRI_PERSIST_TTL_MS);
        }
        return catalog;
      })
      .catch((err: unknown) => {
        agriTableCatalogPromise = null;
        throw err;
      });
  }
  return agriTableCatalogPromise;
}

/** Distinct turi → crop_id pairs from Agri_table_data. */
export async function queryAgriTuriCropMappings(): Promise<
  AgriTuriCropMappingRow[]
> {
  return (await getAgriTableCatalog()).crops;
}

/** Distinct `yil` values of Agri_table_data, ascending. */
export async function queryAgriTableYears(): Promise<string[]> {
  return (await getAgriTableCatalog()).years;
}

/** One Agri_table row behind a uniqueid: its crop and registered hectares. */
export interface AgriTableAreaRow {
  /** uniqueid as stored in Agri_table (braces / case kept). */
  uniqueId: string;
  region: string;
  cropId: string;
  maydon: number;
}

export interface AgriTableAreaScope {
  region?: number;
  district?: number;
  /** "YYYY" — matched as `yil LIKE 'YYYY%'`, like the indicator. */
  year: string;
}

/** uniqueid slices — contiguous, so every id lands in exactly one under any collation. */
const AREA_UNIQUEID_BOUNDS = [
  "1", "2", "3", "4", "5", "6", "7", "8", "9", "a", "b", "c", "d", "e", "f",
];

const agriTableAreaCache = new Map<string, Promise<Map<string, AgriTableAreaRow[]>>>();
const AGRI_TABLE_AREA_CACHE_MAX = 16;

/**
 * Normalized uniqueid → Agri_table rows (crop_id + maydon) for one scope. The
 * VH bar uses it to report hectares from the same `maydon` the indicator
 * sums. Sliced by uniqueid in parallel; keyset paging (`objectid > last`)
 * inside each slice — this server ignores resultOffset, which made offset
 * pages repeat the first page and multiply every hectare.
 */
export async function queryAgriTableAreaByUniqueId(
  scope: AgriTableAreaScope,
): Promise<Map<string, AgriTableAreaRow[]>> {
  const year = String(scope.year || "").match(/^(18|19|20)\d{2}$/)?.[0];
  if (!year) return new Map();
  const clauses = [`yil LIKE '${year}%'`, `${AGRI_TABLE_JOIN_FIELD} IS NOT NULL`];
  if (scope.region != null) clauses.push(`region='${escapeAgriValue(String(scope.region))}'`);
  if (scope.district != null) clauses.push(`district='${escapeAgriValue(String(scope.district))}'`);
  const where = withAgriTableAccessWhere(clauses.join(" AND "));

  const cached = agriTableAreaCache.get(where);
  if (cached) return cached;

  const request = (async (): Promise<Map<string, AgriTableAreaRow[]>> => {
    const startedAt = Date.now();
    let pages = 0;
    const { layer, fields } = await getAgriTableDataLayer();
    const names = new Map(fields.map((f) => [String(f).toLowerCase(), String(f)]));
    const areaField = names.get("maydon") || names.get("area_ha") || names.get("area");
    if (!areaField) throw new Error("Agri_table has no maydon field.");
    const cropField = names.get("crop_id") || "crop_id";
    const regionField = names.get("region") || "region";
    const oidField = layer.objectIdField || "objectid";
    const laneKey = String((layer as { url?: unknown }).url ?? "agri-table");
    let failed = false;
    const out = new Map<string, AgriTableAreaRow[]>();
    const seenOids = new Set<number>();

    const slices = [`${AGRI_TABLE_JOIN_FIELD} < '${AREA_UNIQUEID_BOUNDS[0]}'`];
    for (let i = 1; i < AREA_UNIQUEID_BOUNDS.length; i += 1) {
      slices.push(
        `${AGRI_TABLE_JOIN_FIELD} >= '${AREA_UNIQUEID_BOUNDS[i - 1]}' AND ${AGRI_TABLE_JOIN_FIELD} < '${AREA_UNIQUEID_BOUNDS[i]}'`,
      );
    }
    slices.push(`${AGRI_TABLE_JOIN_FIELD} >= '${AREA_UNIQUEID_BOUNDS[AREA_UNIQUEID_BOUNDS.length - 1]}'`);

    const readSlice = async (slice: string): Promise<void> => {
      let lastOid = -1;
      for (let page = 0; page < AGRI_QUERY_MAX_PAGES; page++) {
        const query: AgriTableQuery = layer.createQuery();
        query.where = `(${where}) AND ${slice} AND ${oidField} > ${lastOid}`;
        query.outFields = [AGRI_TABLE_JOIN_FIELD, regionField, cropField, areaField, oidField];
        query.returnGeometry = false;
        query.orderByFields = [`${oidField} ASC`];
        query.resultRecordCount = AGRI_QUERY_PAGE_SIZE;
        // 16 slices, but at most a few requests at a time on this service.
        const result = await withHeavyQuerySlot(laneKey, async () => {
          // A queued page of a read that already failed is not sent.
          if (failed) throw new Error("Agri_table read cancelled");
          try {
            return await layer.queryFeatures(query);
          } catch (error) {
            // Mark the read before the slot passes to the next queued page.
            failed = true;
            throw error;
          }
        });
        const features = result?.features ?? [];
        pages += 1;
        let pageMaxOid = lastOid;
        for (const feature of features) {
          const attrs = featureAttributeBag(feature);
          const oid = Number(attrs[oidField]);
          if (Number.isFinite(oid)) {
            if (oid > pageMaxOid) pageMaxOid = oid;
            // A row is counted once even if a page repeats.
            if (seenOids.has(oid)) continue;
            seenOids.add(oid);
          }
          const rawId = String(attrs[AGRI_TABLE_JOIN_FIELD] ?? "").trim();
          const key = rawId.replace(/[{}]/g, "").trim().toLowerCase();
          if (!key) continue;
          const rows = out.get(key) || [];
          rows.push({
            uniqueId: rawId,
            region: String(attrs[regionField] ?? "").trim(),
            cropId: String(attrs[cropField] ?? "").trim(),
            maydon: Number(attrs[areaField]) || 0,
          });
          out.set(key, rows);
        }
        // Short page = slice done; no OID progress = stop instead of looping.
        if (features.length < AGRI_QUERY_PAGE_SIZE || !(pageMaxOid > lastOid)) return;
        lastOid = pageMaxOid;
      }
    };

    await Promise.all(
      slices.map(async (slice) => {
        try {
          await readSlice(slice);
        } catch (error) {
          failed = true;
          throw error;
        }
      }),
    );
    agroV5Log(
      "table-area:done",
      { where, ms: Date.now() - startedAt, pages, rows: seenOids.size, uniqueIds: out.size },
      "agriVh",
    );
    return out;
  })();

  agriTableAreaCache.set(where, request);
  while (agriTableAreaCache.size > AGRI_TABLE_AREA_CACHE_MAX) {
    const oldestKey = agriTableAreaCache.keys().next().value;
    if (!oldestKey) break;
    agriTableAreaCache.delete(oldestKey);
  }
  try {
    return await request;
  } catch (error) {
    agriTableAreaCache.delete(where);
    throw error;
  }
}
