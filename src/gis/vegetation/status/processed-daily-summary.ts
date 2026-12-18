import { loadArcGISJSAPIModules } from "jimu-arcgis";
import { getAccessWhere } from "../../../shared/agri-access-config";
import { AGRI_ESRI_REQUEST_TIMEOUT_MS } from "../../../shared/agri-http";
import { getAgriServiceUrls } from "../../../shared/agri-service-urls";
import type { AgriAttributes } from "../../agri-layer-types";
import {
  agriNotifyLog,
  type VegetationRecentDayGroup,
  type VegetationRecentRegionRow,
} from "../veg-base";

const TASHKENT_OFFSET_MS = 5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LOOKBACK_DAYS = 14;
const MAX_ROWS = 2000;
const ACCESS_NONE = "1=0";
const ACCESS_ALL = "1=1";
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}/;

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function parseDay(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return isoDay(value);
  if (typeof value === "string" && DAY_PATTERN.test(value)) return value.slice(0, 10);
  return null;
}

function buildWhere(nowMs: number): string {
  const tashkentToday = nowMs + TASHKENT_OFFSET_MS;
  const from = isoDay(tashkentToday - LOOKBACK_DAYS * DAY_MS);
  return `day >= TIMESTAMP '${from} 00:00:00'`;
}

function groupRows(rows: AgriAttributes[]): Map<string, Map<string, number>> {
  const byDay = new Map<string, Map<string, number>>();
  for (const row of rows) {
    const date = parseDay(row.day);
    const count = Number(row.field_count);
    if (!date || !(count > 0)) continue;
    const code = String(row.region ?? "").trim();
    const regions = byDay.get(date) ?? new Map<string, number>();
    regions.set(code, (regions.get(code) ?? 0) + count);
    byDay.set(date, regions);
  }
  return byDay;
}

function buildGroup(date: string, regionMap: Map<string, number> | undefined): VegetationRecentDayGroup {
  const regions: VegetationRecentRegionRow[] = Array.from(regionMap?.entries() ?? [])
    .map(([regionCode, fieldCount]) => ({ regionCode, fieldCount }))
    .sort((a, b) => b.fieldCount - a.fieldCount || a.regionCode.localeCompare(b.regionCode));
  return { date, regions, totalFields: regions.reduce((sum, r) => sum + r.fieldCount, 0) };
}

function buildWindow(
  byDay: Map<string, Map<string, number>>,
  dayCount: number,
): VegetationRecentDayGroup[] | null {
  const latest = Array.from(byDay.keys()).sort().pop();
  if (!latest) return null;
  const latestMs = Date.parse(`${latest}T00:00:00Z`);
  return Array.from({ length: dayCount }, (_, i) => {
    const date = isoDay(latestMs - i * DAY_MS);
    return buildGroup(date, byDay.get(date));
  });
}

async function fetchRows(
  nowMs: number,
): Promise<{ rows: AgriAttributes[]; exceeded: boolean }> {
  const [esriRequest] = await loadArcGISJSAPIModules(["esri/request"]);
  const res = await esriRequest(`${getAgriServiceUrls().processedDailyUrl}/query`, {
    query: {
      f: "json",
      where: buildWhere(nowMs),
      outFields: "day,region,field_count",
      orderByFields: "day DESC",
      returnGeometry: false,
      resultRecordCount: MAX_ROWS,
    },
    responseType: "json",
    timeout: AGRI_ESRI_REQUEST_TIMEOUT_MS,
  });
  if (res?.data?.error) {
    throw new Error(String(res.data.error.message || "query error"));
  }
  const features: Array<{ attributes?: AgriAttributes }> = res?.data?.features ?? [];
  return {
    rows: features.map((f) => f.attributes ?? {}),
    exceeded: res?.data?.exceededTransferLimit === true,
  };
}

function fallback(reason: string): null {
  agriNotifyLog("summary:fallback", { reason });
  return null;
}

/** Notification bell feed from the daily summary table; null means "use the old path". */
export async function queryProcessedDailySummary(
  dayCount: number,
  nowMs = Date.now(),
): Promise<VegetationRecentDayGroup[] | null> {
  const access = String(getAccessWhere() ?? "").trim();
  if (access === ACCESS_NONE) return [];
  if (access && access !== ACCESS_ALL) return fallback("access-filter");
  try {
    const { rows, exceeded } = await fetchRows(nowMs);
    if (exceeded) return fallback("transfer-limit");
    const result = buildWindow(groupRows(rows), dayCount);
    if (!result) return fallback("no-rows");
    agriNotifyLog("summary:used", { days: result.length, rows: rows.length });
    return result;
  } catch (err) {
    return fallback(err instanceof Error ? err.message : String(err));
  }
}
