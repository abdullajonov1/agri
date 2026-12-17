/**
 * Pure selectors over the grouped Agri_table_data facts (no I/O).
 * One grouped query feeds stats, crop pie and region bars.
 */
import type {
  DashboardPieRow,
  DashboardRegionRow,
} from "../types/dashboard-pack";
import {
  accumulateRegionGroupFeaturesByCode,
  attachRegionPercentages,
  regionAccumulatorToSortedRows,
} from "./agri-region-stats";

export type TableFactRow = {
  region: number | null;
  viloyat: string;
  district: number | null;
  tuman: string;
  cropId: string;
  ha: number;
  yieldSum: number;
  yieldCount: number;
  count: number;
};

export type TableStats = {
  sumHa: number;
  avgYield: number | null;
  count: number;
};

function matchesDistrict(
  r: TableFactRow,
  district: number | null | undefined,
): boolean {
  return district == null || r.district === district;
}

export function selectTableStats(
  rows: readonly TableFactRow[],
  opts: { district?: number | null; cropIds?: string[] },
): TableStats {
  const crops = opts.cropIds?.length ? new Set(opts.cropIds) : null;
  let sumHa = 0;
  let yieldSum = 0;
  let yieldCount = 0;
  let count = 0;
  for (const r of rows) {
    if (!matchesDistrict(r, opts.district)) continue;
    if (crops && !crops.has(r.cropId)) continue;
    sumHa += r.ha;
    yieldSum += r.yieldSum;
    yieldCount += r.yieldCount;
    count += r.count;
  }
  return {
    sumHa,
    avgYield: yieldCount > 0 ? yieldSum / yieldCount : null,
    count,
  };
}

export function selectCropRows(
  rows: readonly TableFactRow[],
  opts: { district?: number | null },
): DashboardPieRow[] {
  const totals = new Map<string, number>();
  for (const r of rows) {
    if (!matchesDistrict(r, opts.district)) continue;
    totals.set(r.cropId, (totals.get(r.cropId) ?? 0) + r.ha);
  }
  return Array.from(totals, ([key, value]) => ({ key, value }))
    .filter((r) => r.value > 0)
    .sort((a, b) => b.value - a.value);
}

export function selectRegionRows(
  rows: readonly TableFactRow[],
  view: "viloyat" | "tuman",
): { rows: DashboardRegionRow[]; totalArea: number } {
  const isViloyat = view === "viloyat";
  const groupField = isViloyat ? "viloyat" : "tuman";
  const codeField = isViloyat ? "region" : "district";
  const feats = rows.map((r) => ({
    attributes: {
      [groupField]: isViloyat ? r.viloyat : r.tuman,
      [codeField]: isViloyat ? r.region : r.district,
      sum_m: r.ha,
    },
  }));
  const acc = accumulateRegionGroupFeaturesByCode(feats, {
    groupField,
    codeField,
    outName: "sum_m",
  });
  return attachRegionPercentages(regionAccumulatorToSortedRows(acc));
}
