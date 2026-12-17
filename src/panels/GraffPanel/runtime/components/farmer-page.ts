/** Table page of a picked farmer, built from the rows the header search already loaded. */
import type { GraffWidgetHost } from "../graff-host";
import { FARMER_FIELD_OUT_FIELDS, getFarmerFields } from "../../../../data/agri-farmer-fields";
import { resolveTableScope } from "../../../../data/agri-table-facts";
import { getLockedViloyat } from "../../../../shared/agri-access-config";
import { isFarmerOnlyFilter } from "./table-handlers";

export interface TablePage {
  totalCount: number;
  safePage: number;
  features: Array<{ attributes?: Record<string, unknown> | null }>;
}

const ORDER_RE = /^(\S+)(?: (ASC|DESC))?$/i;
const LOADED_FARMER_FIELDS = new Set(FARMER_FIELD_OUT_FIELDS.map((f) => f.toLowerCase()));

type FarmerOrder = "objectid" | "maydonAsc" | "maydonDesc";

/** The table's two orders: object id only (default) or area, then object id; null for any other. */
function parseFarmerOrder(order: string[], oidField: string): FarmerOrder | null {
  const parts = order.map((text) => ORDER_RE.exec(text.trim()));
  const tie = parts[parts.length - 1];
  const tieField = tie?.[1].toLowerCase();
  const isOidAsc =
    (tieField === "objectid" || tieField === oidField.toLowerCase()) &&
    tie?.[2]?.toUpperCase() !== "DESC";
  if (!isOidAsc) return null;
  if (parts.length === 1) return "objectid";
  const first = parts[0];
  if (parts.length !== 2 || first?.[1].toLowerCase() !== "maydon") return null;
  return first[2]?.toUpperCase() === "DESC" ? "maydonDesc" : "maydonAsc";
}

type LoadedRow = { attributes: Readonly<Record<string, unknown>> };

function compareRows(order: FarmerOrder): (a: LoadedRow, b: LoadedRow) => number {
  const byOid = (a: LoadedRow, b: LoadedRow): number =>
    Number(a.attributes.objectid) - Number(b.attributes.objectid);
  if (order === "objectid") return byOid;
  const sign = order === "maydonDesc" ? -1 : 1;
  return (a, b) =>
    sign * (Number(a.attributes.maydon) - Number(b.attributes.maydon)) || byOid(a, b);
}

/** The picked farmer's rows in the table's order; null = not a farmer view or the server must sort. */
async function loadSortedFarmerRows(
  host: GraffWidgetHost,
  oidField: string,
): Promise<LoadedRow[] | null> {
  if (!isFarmerOnlyFilter(host)) return null;
  const order = parseFarmerOrder(host.getTableOrderByFields(), oidField);
  if (order === null) return null;
  try {
    const { yil, viloyat, tuman } = host.state.regionalFilters;
    const scope = await resolveTableScope({ yil, viloyat, tuman, lockedViloyat: getLockedViloyat() });
    if (!scope) return null;
    const inn = String(host.state.farmerInn || "").trim();
    const fields = await getFarmerFields({ yil: scope.year, region: scope.region, district: scope.district, inn });
    // Empty areas are left to the database.
    if (order !== "objectid" && fields.some((f) => f.attributes.maydon == null)) return null;
    return [...fields].sort(compareRows(order));
  } catch {
    return null;
  }
}

/** Page of one field among the picked farmer's rows; null = ask the server. */
export async function findFarmerRowPage(
  host: GraffWidgetHost,
  uniqueid: string,
  oidField: string,
): Promise<number | null> {
  const sorted = await loadSortedFarmerRows(host, oidField);
  if (!sorted) return null;
  const wanted = host.normalizeUniqueidKey(uniqueid);
  const index = sorted.findIndex(
    (row) => host.normalizeUniqueidKey(String(row.attributes.uniqueid ?? "")) === wanted,
  );
  return index < 0 ? null : Math.floor(index / host.RECORDS_PER_PAGE) + 1;
}

/**
 * The farmer's rows are already loaded for the header search: count, sort and
 * page them in memory. Null means the server query must run instead.
 */
export async function loadFarmerPage(
  host: GraffWidgetHost,
  outFields: string[],
  oidField: string,
  wantedPage: number,
): Promise<TablePage | null> {
  const wanted = outFields.filter((f) => f.toLowerCase() !== oidField.toLowerCase());
  if (wanted.some((f) => !LOADED_FARMER_FIELDS.has(f.toLowerCase()))) return null;
  const sorted = await loadSortedFarmerRows(host, oidField);
  if (!sorted) return null;
  const totalPages = Math.max(1, Math.ceil(sorted.length / host.RECORDS_PER_PAGE));
  const safePage = Math.min(wantedPage, totalPages);
  const start = (safePage - 1) * host.RECORDS_PER_PAGE;
  const features = sorted.slice(start, start + host.RECORDS_PER_PAGE).map((f) => ({ attributes: f.attributes }));
  return { totalCount: sorted.length, safePage, features };
}
