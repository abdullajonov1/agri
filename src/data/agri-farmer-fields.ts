/**
 * One Agri_table_data query per farmer (STIR): the farmer's fields with crop
 * and area. The header search, the VH bar and the map count read this one
 * list instead of each querying again.
 */
import { getAgriTableDataLayer } from "../gis/agri-table-data-source";
import { wrapStatsWhereWithAccess } from "../controller/agri-where-builder";
import { onAccessWhereChange } from "../shared/agri-access-config";
import { trackResultCache } from "../shared/agri-cache-switch";
import { escapeArcGIS } from "./agri-sql";
import { resolveTableScope, type TableFactsFilter } from "./agri-table-facts";
import { dedupedQueryFeatures } from "./agri-query-gateway";

export interface FarmerField {
  uniqueid: string;
  cropId: string;
  maydon: number;
}

export interface FarmerFieldRow extends FarmerField {
  /** Raw row attributes as loaded (table columns included). */
  readonly attributes: Readonly<Record<string, unknown>>;
}

export interface FarmerFieldsParams {
  /** Four-digit year, e.g. "2026". */
  yil: string;
  region?: number | null;
  district?: number | null;
  inn: string;
}

const MAX_PAGES = 50;
const CACHE_MAX = 20;
export const FARMER_FIELD_OUT_FIELDS: readonly string[] = [
  "uniqueid", "crop_id", "maydon", "objectid", "tuman", "f_name", "f_inn",
  "turi", "vh", "viloyat", "region", "district", "yil",
];

const cache = trackResultCache(new Map<string, Promise<FarmerFieldRow[]>>());

export function resetFarmerFieldsCache(): void {
  cache.clear();
}

onAccessWhereChange(resetFarmerFieldsCache);

function buildWhere(params: FarmerFieldsParams): string | null {
  const inn = String(params.inn ?? "").trim();
  if (!inn) return null;
  const clauses = [`yil = '${escapeArcGIS(params.yil)}'`];
  if (params.region != null) clauses.push(`region = '${escapeArcGIS(params.region)}'`);
  if (params.district != null) clauses.push(`district = '${escapeArcGIS(params.district)}'`);
  clauses.push(`UPPER(f_inn)=UPPER('${escapeArcGIS(inn)}')`);
  const where = wrapStatsWhereWithAccess(clauses.join(" AND "), false);
  return where === "1=0" ? null : where;
}

function toField(attributes: Record<string, unknown>): FarmerFieldRow | null {
  const uniqueid = String(attributes.uniqueid ?? "").trim();
  if (!uniqueid) return null;
  return {
    uniqueid,
    cropId: String(attributes.crop_id ?? "").trim(),
    maydon: Number(attributes.maydon) || 0,
    attributes,
  };
}

async function fetchFields(where: string): Promise<FarmerFieldRow[]> {
  const { layer } = await getAgriTableDataLayer();
  const fields: FarmerFieldRow[] = [];
  let lastObjectId = -1;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await dedupedQueryFeatures(layer, {
      where: `(${where}) AND objectid > ${lastObjectId}`,
      outFields: [...FARMER_FIELD_OUT_FIELDS],
      orderByFields: ["objectid ASC"],
      returnGeometry: false,
      resultType: "standard",
    });
    const features = result?.features ?? [];
    const previousObjectId = lastObjectId;
    for (const feature of features) {
      const attributes = (feature.attributes ?? {}) as Record<string, unknown>;
      const field = toField(attributes);
      if (field) fields.push(field);
      const objectId = Number(attributes.objectid);
      if (Number.isFinite(objectId) && objectId > lastObjectId) lastObjectId = objectId;
    }
    const hasMore = result?.exceededTransferLimit === true;
    if (!hasMore || features.length === 0 || lastObjectId === previousObjectId) break;
  }
  return fields;
}

export function getFarmerFields(params: FarmerFieldsParams): Promise<FarmerFieldRow[]> {
  const where = buildWhere(params);
  if (where === null) return Promise.resolve([]);
  const existing = cache.get(where);
  if (existing) return existing;
  const request = fetchFields(where).catch((error: unknown) => {
    if (cache.get(where) === request) cache.delete(where);
    throw error;
  });
  cache.set(where, request);
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return request;
}

/** The farmer's rows for a dashboard filter (names resolved to codes); null when they do not resolve. */
export async function getFarmerFieldsForFilter(
  filter: TableFactsFilter,
  inn: string,
): Promise<FarmerFieldRow[] | null> {
  const scope = await resolveTableScope(filter);
  if (!scope) return null;
  return getFarmerFields({
    yil: scope.year,
    region: scope.region,
    district: scope.district,
    inn,
  });
}
