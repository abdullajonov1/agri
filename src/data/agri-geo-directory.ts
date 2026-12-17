/**
 * In-memory geo reference: viloyat names + codes from the first-load catalog,
 * plus the tumans of every viloyat whose facts were loaded so far. Replaces the
 * country-wide viloyat/tuman mapping query on first load.
 * Must not import agri-table-facts (facts feed this directory).
 */
import {
  queryAgriRegionDistrictMappings,
  queryAgriRepublicRows,
  type AgriRegionDistrictMappingRow,
} from "../gis/agri-table-data-source";
import { onAccessWhereChange } from "../shared/agri-access-config";
import { makeRegionDistrictKey } from "../filter/localization/geo-keys";

export type GeoDistrictFact = {
  district: number | null;
  tuman: string;
  count: number;
};

type GeoListener = (rows: AgriRegionDistrictMappingRow[]) => void;

let baseRowsPromise: Promise<AgriRegionDistrictMappingRow[]> | null = null;
let districtRows: AgriRegionDistrictMappingRow[] = [];
const districtKeys = new Set<string>();
const listeners = new Set<GeoListener>();

function viloyatRowsFromCatalog(
  republic: NonNullable<Awaited<ReturnType<typeof queryAgriRepublicRows>>>,
): AgriRegionDistrictMappingRow[] {
  const rows = new Map<string, AgriRegionDistrictMappingRow>();
  for (const r of republic) {
    const viloyat = String(r.viloyat ?? "").trim();
    if (!viloyat || r.region === null || !Number.isFinite(r.region)) continue;
    const key = `${r.region}|${viloyat}`;
    const prev = rows.get(key);
    rows.set(key, {
      viloyat,
      region: r.region,
      tuman: "",
      district: Number.NaN,
      count: (prev?.count ?? 0) + (Number.isFinite(r.count) ? r.count : 0),
    });
  }
  return Array.from(rows.values());
}

async function buildBaseRows(): Promise<AgriRegionDistrictMappingRow[]> {
  const republic = await queryAgriRepublicRows().catch((): null => null);
  const fromCatalog = republic ? viloyatRowsFromCatalog(republic) : [];
  if (fromCatalog.length) return fromCatalog;
  return queryAgriRegionDistrictMappings();
}

function getBaseRows(): Promise<AgriRegionDistrictMappingRow[]> {
  if (!baseRowsPromise) {
    baseRowsPromise = buildBaseRows().catch((err: unknown) => {
      baseRowsPromise = null;
      throw err;
    });
  }
  return baseRowsPromise;
}

/** Viloyat rows plus every district row added so far. */
export async function getKnownGeoRows(): Promise<AgriRegionDistrictMappingRow[]> {
  const base = await getBaseRows();
  return [...base, ...districtRows];
}

function rowKey(viloyat: string, region: number, tuman: string, district: number): string {
  return `${makeRegionDistrictKey(viloyat)}|${region}|${makeRegionDistrictKey(tuman)}|${district}`;
}

function sumFacts(facts: GeoDistrictFact[]): Map<string, GeoDistrictFact> {
  const sums = new Map<string, GeoDistrictFact>();
  for (const f of facts) {
    const tuman = String(f.tuman ?? "").trim();
    if (!tuman || f.district === null || !Number.isFinite(f.district)) continue;
    const key = `${f.district}|${tuman}`;
    const count = Number.isFinite(f.count) ? f.count : 0;
    sums.set(key, {
      district: f.district,
      tuman,
      count: (sums.get(key)?.count ?? 0) + count,
    });
  }
  return sums;
}

/** Adds the tumans of one region (one row per known viloyat spelling) and notifies. */
export async function addDistrictRows(
  region: number,
  facts: GeoDistrictFact[],
): Promise<void> {
  const base = await getBaseRows();
  const spellings = Array.from(
    new Set(base.filter((r) => r.region === region).map((r) => r.viloyat)),
  );
  if (!spellings.length) return;
  const added: AgriRegionDistrictMappingRow[] = [];
  for (const fact of sumFacts(facts).values()) {
    for (const viloyat of spellings) {
      const district = Number(fact.district);
      const key = rowKey(viloyat, region, fact.tuman, district);
      if (districtKeys.has(key)) continue;
      districtKeys.add(key);
      added.push({ viloyat, region, tuman: fact.tuman, district, count: fact.count });
    }
  }
  if (!added.length) return;
  districtRows = [...districtRows, ...added];
  for (const listener of listeners) listener(added);
}

/** Listener gets only the NEW rows, synchronously when they are added. */
export function onDistrictRows(listener: GeoListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetGeoDirectory(): void {
  baseRowsPromise = null;
  districtRows = [];
  districtKeys.clear();
}

// Guarded: tests may mock the access module without the listener registry.
if (typeof onAccessWhereChange === "function") {
  onAccessWhereChange(resetGeoDirectory);
}
