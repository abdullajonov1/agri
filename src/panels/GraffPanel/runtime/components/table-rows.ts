/**
 * The whole table filter loaded in one query, then ordered, counted and paged in memory.
 * Used when the filter is small enough (a tuman, or a status with a short id list).
 */
import type { GraffWidgetHost } from "../graff-host";
import { dedupedQueryFeatures } from "../../../../data/agri-query-gateway";
import { getTableStats } from "../../../../data/agri-table-facts";
import { getLockedViloyat } from "../../../../shared/agri-access-config";
import type { TablePage } from "./farmer-page";

export type LoadedRow = { attributes: Readonly<Record<string, unknown>> };
export type RowOrder = "objectid" | "areaAsc" | "areaDesc";

/** Bigger filters are paged by the server (measured live: 7,000 rows 0.5-1.6 s, 27,000 rows up to 7 s). */
export const WHOLE_FILTER_MAX_ROWS = 10000;
const ROWS_TTL_MS = 10 * 60 * 1000;
const ORDER_RE = /^(\S+)(?: (ASC|DESC))?$/i;

interface RowsEntry {
  layer: object;
  where: string;
  fieldsKey: string;
  promise: Promise<LoadedRow[] | null>;
  at: number;
}

// The content of the table on screen, one entry per host. Displayed state, not
// a cache (same as displayedTotals in table-total.ts): it is NOT tied to the
// cache switch, is replaced when layer, WHERE or fields differ, and expires.
const loadedRows = new WeakMap<object, RowsEntry>();

/** Fields the table asks for: filter fields, display fields, object id and status field. */
export function getTableOutFields(host: GraffWidgetHost): string[] {
  const oidField = host.state.featureLayer?.objectIdField || "objectid";
  const statusField = host.getStatusFieldNameForCurrentDate();
  return Array.from(
    new Set([
      ...host.getConfiguredFilterFields(),
      ...host.getDisplayFields(),
      oidField,
      ...(statusField ? [statusField] : []),
    ]),
  );
}

/** The table's orders: object id only, or area then object id; null for any other. */
export function parseRowOrder(order: string[], oidField: string, areaField: string | null): RowOrder | null {
  const parts = order.map((text) => ORDER_RE.exec(text.trim()));
  const tie = parts[parts.length - 1];
  const tieField = tie?.[1].toLowerCase();
  const isOidAsc =
    (tieField === "objectid" || tieField === oidField.toLowerCase()) &&
    tie?.[2]?.toUpperCase() !== "DESC";
  if (!isOidAsc) return null;
  if (parts.length === 1) return "objectid";
  const first = parts[0];
  if (parts.length !== 2 || !areaField || first?.[1].toLowerCase() !== areaField.toLowerCase()) return null;
  return first[2]?.toUpperCase() === "DESC" ? "areaDesc" : "areaAsc";
}

const isEmptyArea = (value: unknown): boolean => value === null || value === undefined || value === "";

/** Like PostgreSQL: empty areas first when descending, last when ascending. */
export function compareRows(
  order: RowOrder,
  oidField: string,
  areaField: string | null,
): (a: LoadedRow, b: LoadedRow) => number {
  const oidOf = (row: LoadedRow): number => Number(row.attributes[oidField] ?? row.attributes.objectid);
  const byOid = (a: LoadedRow, b: LoadedRow): number => oidOf(a) - oidOf(b);
  if (order === "objectid" || !areaField) return byOid;
  const isDesc = order === "areaDesc";
  return (a, b) => {
    const left = a.attributes[areaField];
    const right = b.attributes[areaField];
    const isLeftEmpty = isEmptyArea(left);
    const isRightEmpty = isEmptyArea(right);
    if (isLeftEmpty !== isRightEmpty) return isLeftEmpty === isDesc ? -1 : 1;
    if (isLeftEmpty) return byOid(a, b);
    const diff = Number(left) - Number(right);
    return (isDesc ? -diff : diff) || byOid(a, b);
  };
}

const isStatusActive = (host: GraffWidgetHost): boolean =>
  String(host.state.regionalFilters.vh || "").trim() !== "";

function isEligible(host: GraffWidgetHost, where: string): boolean {
  const { yil, tuman } = host.state.regionalFilters;
  if (!yil || where === "1=0") return false;
  if (isStatusActive(host)) return Array.isArray(host.state.vhUniqueids);
  return String(tuman || "").trim() !== "";
}

/** At most this many rows can match: the status ids, or the tuman's total (shared facts, no own query). */
async function isSmallEnough(host: GraffWidgetHost): Promise<boolean> {
  const ids = host.state.vhUniqueids;
  if (isStatusActive(host)) return Array.isArray(ids) && ids.length <= WHOLE_FILTER_MAX_ROWS;
  const { yil, viloyat, tuman } = host.state.regionalFilters;
  const stats = await getTableStats({ yil, viloyat, tuman, lockedViloyat: getLockedViloyat() });
  return stats !== null && stats.count <= WHOLE_FILTER_MAX_ROWS;
}

async function queryAllRows(
  layer: __esri.FeatureLayer,
  where: string,
  outFields: string[],
  oidField: string,
): Promise<LoadedRow[] | null> {
  const result = await dedupedQueryFeatures(layer, {
    where,
    outFields,
    returnGeometry: false,
    orderByFields: [oidField],
    resultType: "standard",
  });
  // More rows than one answer holds: the server pages them.
  if (result?.exceededTransferLimit === true) return null;
  return (result?.features ?? []).map((f) => ({ attributes: f.attributes ?? {} }));
}

/** All rows of the current filter, or null when the server must page them. */
export function loadTableRows(host: GraffWidgetHost): Promise<LoadedRow[] | null> {
  const layer = host.state.featureLayer;
  const where = host.buildWhereClause();
  if (!layer || !isEligible(host, where)) return Promise.resolve(null);
  const outFields = getTableOutFields(host);
  const fieldsKey = outFields.join("|");
  const hit = loadedRows.get(host);
  const isHit =
    hit && hit.layer === layer && hit.where === where && hit.fieldsKey === fieldsKey &&
    Date.now() - hit.at < ROWS_TTL_MS;
  if (hit && isHit) return hit.promise;
  const oidField = layer.objectIdField || "objectid";
  const promise: Promise<LoadedRow[] | null> = isSmallEnough(host)
    .then((isSmall) => (isSmall ? queryAllRows(layer, where, outFields, oidField) : null))
    .catch(() => {
      // The server path runs next and shows its own error.
      if (loadedRows.get(host)?.promise === promise) loadedRows.delete(host);
      return null;
    });
  loadedRows.set(host, { layer, where, fieldsKey, promise, at: Date.now() });
  return promise;
}

/** The loaded rows in the table's current order; null = ask the server. */
async function loadSortedRows(host: GraffWidgetHost): Promise<LoadedRow[] | null> {
  const layer = host.state.featureLayer;
  if (!layer) return null;
  const oidField = layer.objectIdField || "objectid";
  const areaField = host.getMaydonSortFieldName();
  const order = parseRowOrder(host.getTableOrderByFields(), oidField, areaField);
  if (order === null) return null;
  const rows = await loadTableRows(host);
  if (!rows) return null;
  return [...rows].sort(compareRows(order, oidField, areaField));
}

/** One page of the loaded rows; null = ask the server. */
export async function loadRowsPage(host: GraffWidgetHost, wantedPage: number): Promise<TablePage | null> {
  const sorted = await loadSortedRows(host);
  if (!sorted) return null;
  const size = host.RECORDS_PER_PAGE;
  const safePage = Math.min(wantedPage, Math.max(1, Math.ceil(sorted.length / size)));
  const start = (safePage - 1) * size;
  const features = sorted.slice(start, start + size).map((row) => ({ attributes: row.attributes }));
  return { totalCount: sorted.length, safePage, features };
}

/** Page of one field in the loaded rows: null = ask the server, page null = not in the filter. */
export async function findLoadedRowPage(
  host: GraffWidgetHost,
  uniqueid: string,
): Promise<{ page: number | null } | null> {
  const sorted = await loadSortedRows(host);
  if (!sorted) return null;
  // Rows that carry no uniqueid cannot tell whether a field is in the filter.
  if (sorted.length > 0 && !("uniqueid" in sorted[0].attributes)) return null;
  const wanted = host.normalizeUniqueidKey(uniqueid);
  const index = sorted.findIndex(
    (row) => host.normalizeUniqueidKey(String(row.attributes.uniqueid ?? "")) === wanted,
  );
  return { page: index < 0 ? null : Math.floor(index / host.RECORDS_PER_PAGE) + 1 };
}
