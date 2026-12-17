import { queryVegFeatures, readVegAttr, formatEpochToTashkentYmd, agriNotifyLog, formatArcgisDateToYmd, shiftYmd } from "../veg-base";
import type { AgriQueryableLayer } from "../../../types/agri-layer";
import { asStatisticDefinitions } from "../../../shared/agri-plain-object";

/**
 * Exactly `dayCount` consecutive Tashkent calendar days ending at MAX(processed_at).
 * Does NOT skip empty days — that was pulling in Sep 7 / Sep 6 instead of Sep 13–11.
 */
export async function fetchLastProcessedAtCalendarWindow(
  layer: AgriQueryableLayer,
  dateField: string,
  dayCount: number,
): Promise<string[]> {
  const maxQuery = layer.createQuery();
  maxQuery.where = `${dateField} IS NOT NULL`;
  maxQuery.returnGeometry = false;
  maxQuery.outStatistics = asStatisticDefinitions([
    {
      statisticType: "max",
      onStatisticField: dateField,
      outStatisticFieldName: "max_processed_at",
    },
  ]);

  const maxResult = await queryVegFeatures(layer, maxQuery);
  const maxRaw = readVegAttr(
    maxResult?.features?.[0]?.attributes || {},
    "max_processed_at",
    dateField,
  );
  const maxYmd = formatEpochToTashkentYmd(maxRaw);
  agriNotifyLog("dates:window", {
    dateField,
    maxRaw,
    maxYmdUtc: formatArcgisDateToYmd(maxRaw),
    maxYmdTashkent: maxYmd,
    dayCount,
  });
  if (!maxYmd) return [];

  const days: string[] = [];
  for (let i = 0; i < dayCount; i++) {
    const ymd = shiftYmd(maxYmd, -i);
    if (ymd) days.push(ymd);
  }
  return days;
}

const LOOKBACK_DAYS = 14;
const TASHKENT_UTC_OFFSET_HOURS = 5;
const MS_PER_DAY = 86_400_000;
const YMD_PATTERN = /^\d{4}-\d{2}-\d{2}/;

export interface RecentRegionDayCounts {
  /** Exactly `dayCount` consecutive Tashkent days, newest first. */
  days: string[];
  /** Day -> region codes (days without data are absent). */
  regionsByDay: Map<string, Set<string>>;
}

function readGroupedDay(
  attrs: Record<string, unknown>,
  regionField: string,
): string | null {
  const skip = new Set([regionField.toLowerCase(), "cnt"]);
  const key = Object.keys(attrs).find((k) => !skip.has(k.toLowerCase()));
  if (!key) return null;
  const value = attrs[key];
  if (typeof value === "string" && YMD_PATTERN.test(value)) {
    return value.slice(0, 10);
  }
  return formatArcgisDateToYmd(value);
}

/**
 * ONE grouped query (region x Tashkent day, last 14 days) that yields both the
 * day window and the regions per day. Returns null on request error or when
 * the lookback has no rows, so callers fall back to the max(processed_at) flow.
 */
export async function fetchRecentRegionDayWindow(
  layer: AgriQueryableLayer,
  dateField: string,
  regionField: string,
  dayCount: number,
  nowMs: number = Date.now(),
): Promise<RecentRegionDayCounts | null> {
  const startSql = new Date(nowMs - LOOKBACK_DAYS * MS_PER_DAY)
    .toISOString()
    .slice(0, 19)
    .replace("T", " ");
  const dayExpr = `CAST(${dateField} + INTERVAL '${TASHKENT_UTC_OFFSET_HOURS}' HOUR AS DATE)`;
  const query = layer.createQuery();
  query.where = `${dateField} >= TIMESTAMP '${startSql}'`;
  query.groupByFieldsForStatistics = [regionField, dayExpr];
  query.outStatistics = asStatisticDefinitions([
    {
      statisticType: "count",
      onStatisticField: String(layer.objectIdField || "objectid"),
      outStatisticFieldName: "cnt",
    },
  ]);
  query.returnGeometry = false;

  let features: __esri.Graphic[];
  try {
    features = (await queryVegFeatures(layer, query))?.features ?? [];
  } catch (error: unknown) {
    agriNotifyLog("dates:grouped-failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }

  const regionsByDay = new Map<string, Set<string>>();
  for (const feature of features) {
    const attrs = (feature?.attributes || {}) as Record<string, unknown>;
    const region = String(readVegAttr(attrs, regionField) ?? "").trim();
    const day = readGroupedDay(attrs, regionField);
    if (!region || !day) continue;
    const set = regionsByDay.get(day) ?? new Set<string>();
    set.add(region);
    regionsByDay.set(day, set);
  }
  const latest = Array.from(regionsByDay.keys()).sort().pop();
  if (!latest) return null;

  const days: string[] = [];
  for (let i = 0; i < dayCount; i++) {
    const ymd = shiftYmd(latest, -i);
    if (ymd) days.push(ymd);
  }
  return { days, regionsByDay };
}
