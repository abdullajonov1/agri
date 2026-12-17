import type { IndicatorWidgetHost } from "../../indicator-host";
import { FILTER_FIELDS } from "../../indicator-constants";
import { canConsumeIndicatorDashboardPack } from "../../../../../data/agri-dashboard-pack-apply";
import { getTableStats, resolveTableScope } from "../../../../../data/agri-table-facts";
import { VH_TO_NDVI_STATUS } from "../../../../../filter/localization/vh-constants";
import { queryStatusCountsSummary } from "../../../../../gis/vegetation/status/status-counts-summary";
import { queryAgriRecordByUniqueId } from "../../../../../gis/agri-table-data-source";
import { agriVhIndicatorLog } from "../../../../../gis/agri-debug-log";
import { getTuriCropLookupKey } from "../../../../../shared/agri-crop-labels";
import { normalizeUniqueidKey } from "../../../../../data/agri-uniqueid-sql";
import { errorMessage } from "../../../../../shared/agri-plain-object";

const NO_FILTER_EXPRESSIONS = new Set(["", "1=1"]);

const finiteOrNull = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/** Default sum(maydon) with only the standard filters (no grouping, custom WHERE, crop or custom turi field). */
const isSharedEligible = (host: IndicatorWidgetHost): boolean => {
  const config = host.props.config;
  const eligibleOp = canConsumeIndicatorDashboardPack({
    op: config?.statOperation || "count",
    field: config?.attributeField || "",
    selectedVegetationStatus: "",
    selectedUniqueid: "",
  });
  if (!eligibleOp || config?.groupByField) return false;
  if (!NO_FILTER_EXPRESSIONS.has(String(config?.filterExpression || "").replace(/\s+/g, ""))) return false;
  const turiField = String(config?.yerToifasField || FILTER_FIELDS.TURI).trim().toLowerCase();
  if (turiField !== FILTER_FIELDS.TURI) return false;
  return !String(host.state.selectedCropType || "").trim() && !!String(host.state.selectedYil || "").trim();
};

const isRowCropSelected = (host: IndicatorWidgetHost, rowTuri: unknown): boolean => {
  const { selectedYerToifas, selectedYerToifalari } = host.state;
  const selected = [selectedYerToifas, ...(selectedYerToifalari || [])]
    .map((crop) => getTuriCropLookupKey(crop))
    .filter(Boolean);
  if (selected.length === 0) return true;
  return selected.includes(getTuriCropLookupKey(rowTuri));
};

const resolvePolygonValue = async (host: IndicatorWidgetHost): Promise<number | null> => {
  const row = await queryAgriRecordByUniqueId(host.state.selectedUniqueid);
  if (!row) return null;
  if (!String(row.yil ?? "").startsWith(String(host.state.selectedYil).trim())) return null;
  // Selected crops: a field of another crop matches no rows in the filtered
  // query — return its empty total without querying.
  if (!isRowCropSelected(host, row.turi)) return 0;
  return finiteOrNull(row.maydon);
};

const resolveTableValue = async (host: IndicatorWidgetHost): Promise<number | null> => {
  const { selectedYil, selectedViloyat, selectedTuman, selectedYerToifas, selectedYerToifalari } = host.state;
  const stats = await getTableStats({
    yil: selectedYil,
    viloyat: selectedViloyat,
    tuman: selectedTuman,
    turi: selectedYerToifas,
    turlar: selectedYerToifalari,
  });
  return finiteOrNull(stats?.sumHa);
};

/**
 * Status + crop when the bar is not crop-scoped (status picked first): the
 * yearly status summary the bar itself uses, summed for the selected crops.
 */
const resolveStatusValue = async (host: IndicatorWidgetHost): Promise<number | null> => {
  const fromBar = finiteOrNull(host._vhStatusAreaHa);
  if (fromBar !== null) return fromBar;
  const status = VH_TO_NDVI_STATUS[host.state.selectedVegetationStatus];
  if (!host._vhIsYearSummary || !status) return null;
  const { selectedYil, selectedViloyat, selectedTuman, selectedYerToifas, selectedYerToifalari } = host.state;
  const scope = await resolveTableScope({
    yil: selectedYil,
    viloyat: selectedViloyat,
    tuman: selectedTuman,
    turi: selectedYerToifas,
    turlar: selectedYerToifalari,
  });
  if (!scope) return null;
  const summary = await queryStatusCountsSummary({
    year: Number(scope.year),
    region: scope.region ?? undefined,
    district: scope.district ?? undefined,
    cropIds: scope.cropIds,
  });
  if (!summary) return null;
  return summary.rows.find((row) => row.ndvi_status === status)?.areaHa ?? 0;
};

/**
 * Status + clicked field: the status id list decides membership (not in the
 * list is an empty total, no query); otherwise the loaded record answers.
 * Null while the id list is still pending.
 */
const resolveStatusPolygonValue = async (host: IndicatorWidgetHost): Promise<number | null> => {
  const ids = host.state.vhUniqueids;
  if (!Array.isArray(ids)) return null;
  const clicked = normalizeUniqueidKey(host.state.selectedUniqueid);
  if (!ids.some((id) => normalizeUniqueidKey(id) === clicked)) return 0;
  return resolvePolygonValue(host);
};

/**
 * Total area from a shared source instead of a layer query: the selected
 * polygon row, the status bar total for an active VH, or the table facts.
 * Returns null when no shared source applies (caller runs its own query).
 */
export const resolveSharedIndicatorValue = async (host: IndicatorWidgetHost): Promise<number | null> => {
  if (!isSharedEligible(host)) return null;
  const hasVh = !!String(host.state.selectedVegetationStatus || "").trim();
  const hasUniqueid = !!String(host.state.selectedUniqueid || "").trim();
  try {
    if (hasVh) return hasUniqueid ? await resolveStatusPolygonValue(host) : await resolveStatusValue(host);
    return hasUniqueid ? await resolvePolygonValue(host) : await resolveTableValue(host);
  } catch (error: unknown) {
    agriVhIndicatorLog("shared-value-failed", { error: errorMessage(error) });
    return null;
  }
};
