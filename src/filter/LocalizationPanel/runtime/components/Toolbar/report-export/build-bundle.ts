import {
  mergeEhtimoliyIntoCrops,
  mergePlanIntoCrops,
  queryMonitoringAreas,
  queryPlanAreas,
  queryReserveAreas,
  queryUnusedAreas,
  resolveReportGeos,
} from "./query-stats";
import type { ReportDataBundle, ReportScope } from "./types";

/** Fetch every sheet's numbers for the current filter scope. */
export async function buildReportDataBundle(
  scope: ReportScope,
): Promise<ReportDataBundle> {
  const yil = String(scope.yil || "").trim();
  if (!yil) {
    throw new Error("Yil tanlanmagan");
  }
  const normalized: ReportScope = {
    yil,
    viloyat: String(scope.viloyat || "").trim(),
  };

  const [geos, monitoring, plan, reserve, unused] = await Promise.all([
    resolveReportGeos(normalized),
    queryMonitoringAreas(normalized),
    queryPlanAreas(normalized),
    queryReserveAreas(normalized),
    queryUnusedAreas(normalized),
  ]);

  return {
    scope: normalized,
    geos,
    paxta: mergePlanIntoCrops(monitoring.paxta, plan.paxta),
    galla: mergeEhtimoliyIntoCrops(
      mergePlanIntoCrops(monitoring.galla, plan.galla),
      monitoring.ozuqa,
    ),
    reserve,
    unused,
  };
}
