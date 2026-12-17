/**
 * Catalog of Agri_table_data from ONE grouped query: crops, years and the
 * national totals per year (so the first load needs no further query).
 */
import {
  AGRI_PERSIST_TTL_MS,
  getAgriPersistentCache,
  setAgriPersistentCache,
} from "../data/agri-persistent-cache";
import { asStatisticDefinitions } from "../shared/agri-plain-object";
import { featureAttributeBag } from "./agri-layer-types";
import {
  getAgriTableDataLayer,
  withAgriTableAccessWhere,
} from "./agri-table-data-source";

export interface AgriTuriCropMappingRow {
  turi: string;
  cropId: string;
}

/** National totals of one year / viloyat / crop (turi variants already summed). */
export interface AgriRepublicRow {
  year: string;
  region: number | null;
  viloyat: string;
  cropId: string;
  ha: number;
  yieldSum: number;
  yieldCount: number;
  count: number;
}

interface AgriTableCatalog {
  crops: AgriTuriCropMappingRow[];
  years: string[];
  /** null = too many rows to keep; callers query the totals themselves. */
  republic: AgriRepublicRow[] | null;
  /** Raw (untrimmed) turi spellings per year; null = result may be cut. */
  turiByYear: Record<string, string[]> | null;
}

/** Bumped when the saved shape changes; older saved catalogs are never read. */
const CATALOG_CACHE_NS = "table-catalog-v3";
/** The service caps a query at 2000 rows; that many means the result may be cut. */
const REPUBLIC_MAX_ROWS = 2000;

let agriTableCatalogPromise: Promise<AgriTableCatalog> | null = null;

export function resetAgriTableCatalog(): void {
  agriTableCatalogPromise = null;
}

function num(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function regionCode(value: unknown): number | null {
  if (value == null || String(value).trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function isSavedCatalog(saved: AgriTableCatalog | null): saved is AgriTableCatalog {
  return (
    Array.isArray(saved?.crops) &&
    Array.isArray(saved?.years) &&
    (saved?.republic === null || Array.isArray(saved?.republic)) &&
    (saved?.turiByYear === null ||
      (typeof saved?.turiByYear === "object" && !Array.isArray(saved?.turiByYear)))
  );
}

/** One `yil,region,viloyat,turi,crop_id` group query with the four fact sums. */
async function fetchAgriTableCatalog(where: string): Promise<AgriTableCatalog> {
  const { layer } = await getAgriTableDataLayer();
  const query = layer.createQuery();
  query.where = where;
  query.groupByFieldsForStatistics = ["yil", "region", "viloyat", "turi", "crop_id"];
  query.outStatistics = asStatisticDefinitions([
    { statisticType: "sum", onStatisticField: "maydon", outStatisticFieldName: "ha" },
    { statisticType: "sum", onStatisticField: "yld", outStatisticFieldName: "yld_sum" },
    { statisticType: "count", onStatisticField: "yld", outStatisticFieldName: "yld_cnt" },
    {
      statisticType: "count",
      onStatisticField: layer.objectIdField || "objectid",
      outStatisticFieldName: "n",
    },
  ]);
  query.returnGeometry = false;

  const result = await layer.queryFeatures(query);
  const features = result?.features ?? [];
  const crops = new Map<string, AgriTuriCropMappingRow>();
  const years = new Set<string>();
  const republic = new Map<string, AgriRepublicRow>();
  const turiSets = new Map<string, Set<string>>();
  for (const feature of features) {
    const attrs = featureAttributeBag(feature);
    const year = String(attrs.yil ?? "").trim();
    const turi = String(attrs.turi ?? "").trim();
    if (year && attrs.turi != null) {
      const set = turiSets.get(year) ?? new Set<string>();
      set.add(String(attrs.turi));
      turiSets.set(year, set);
    }
    const cropId = String(attrs.crop_id ?? "").trim();
    if (year) years.add(year);
    if (turi && cropId) crops.set(`${turi}|${cropId}`, { turi, cropId });
    const region = regionCode(attrs.region);
    const viloyat = String(attrs.viloyat ?? "");
    const key = `${year}|${region}|${viloyat}|${cropId}`;
    const prev = republic.get(key);
    republic.set(key, {
      year,
      region,
      viloyat,
      cropId,
      ha: num(prev?.ha) + num(attrs.ha),
      yieldSum: num(prev?.yieldSum) + num(attrs.yld_sum),
      yieldCount: num(prev?.yieldCount) + num(attrs.yld_cnt),
      count: num(prev?.count) + num(attrs.n),
    });
  }
  const isCut = features.length >= REPUBLIC_MAX_ROWS;
  return {
    crops: Array.from(crops.values()),
    years: Array.from(years).sort(),
    republic: isCut ? null : Array.from(republic.values()),
    turiByYear: isCut
      ? null
      : Object.fromEntries(
          Array.from(turiSets, ([year, set]) => [year, Array.from(set)]),
        ),
  };
}

/** Catalog shared by all panels: in memory, then saved in the browser for 1 hour. */
function getAgriTableCatalog(): Promise<AgriTableCatalog> {
  if (!agriTableCatalogPromise) {
    const where = withAgriTableAccessWhere("1=1");
    const saved = getAgriPersistentCache<AgriTableCatalog>(CATALOG_CACHE_NS, where);
    if (isSavedCatalog(saved)) {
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
export async function queryAgriTuriCropMappings(): Promise<AgriTuriCropMappingRow[]> {
  return (await getAgriTableCatalog()).crops;
}

/** Distinct `yil` values of Agri_table_data, ascending. */
export async function queryAgriTableYears(): Promise<string[]> {
  return (await getAgriTableCatalog()).years;
}

/**
 * Raw turi spellings of one year (all regions) from the catalog; null when the
 * catalog failed, was cut, or has none for the year.
 */
export async function queryAgriTuriValues(year: string): Promise<string[] | null> {
  try {
    const values = (await getAgriTableCatalog()).turiByYear?.[String(year).trim()];
    return values?.length ? values : null;
  } catch {
    return null;
  }
}

/** National totals per year / viloyat / crop; null when too large to keep. */
export async function queryAgriRepublicRows(): Promise<AgriRepublicRow[] | null> {
  return (await getAgriTableCatalog()).republic;
}
