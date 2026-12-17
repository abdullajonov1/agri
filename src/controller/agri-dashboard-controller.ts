/**
 * Dashboard controller — central brain for Agro_widgetV5 shared stats.
 *
 * Flow:
 *   master filter → query plan → warmup layers → (if planned) prefetch table facts + Graff
 *   → publish DashboardPack for panels to consume.
 *
 * VH: Pie/Indicator stay deferred (statsDeferredToPanels); Graff regional
 * may still be packed with vh/ndviStatus in scopeKey.
 * Polygon series/TIFF stay panel-owned (controller leaves graffPolygon null).
 */
import { getAgriDashboardBootstrap } from "../data/agri-bootstrap";
import type { MasterFilterSnapshot } from "../data/agri-filter-store";
import { getTableFacts, resolveTableScope } from "../data/agri-table-facts";
import {
  buildGraffRegionalScopeKey,
  buildTuriToCropIdMap,
  buildViloyatToRegionMap,
  queryGraffRegionalTimeseriesMerged,
  resolveGraffCropIds,
  resolveGraffDistrictNumber,
} from "../data/agri-graff-stats";
import { extractGraffYearToken } from "../data/agri-graff-date";
import { makeRegionDistrictKey } from "../filter/localization/geo-keys";
import { emptyDashboardPack, type DashboardFilterSlice, type DashboardGraffPack } from "../types/dashboard-pack";
import { patchDashboardPack, setDashboardPack, getDashboardPack, getPersistedDashboardPack } from "../store/agri-dashboard-store";
import { buildDashboardQueryPlan } from "./agri-query-plan";
import { getAgriTableDataLayer } from "../gis/agri-table-data-source";
import { getAgriVegetationIndicesLayer } from "../gis/agri-vegetation-data-source";
import { ensureLayerLoaded } from "../types/agri-layer";
import { isPlainRecord } from "../shared/agri-plain-object";

const readErrorMessageField = (e: unknown): unknown =>
  e instanceof Error ? e.message : isPlainRecord(e) ? e.message : undefined;

const CONTROLLER_DEBOUNCE_MS = 60;

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let inFlight: Promise<void> | null = null;
let lastKey = "";
let generation = 0;

function asString(v: unknown): string {
  return String(v ?? "").trim();
}

function normalizeTurlar(filters: Record<string, unknown>): string[] {
  const raw = Array.isArray(filters.turlar)
    ? filters.turlar
    : filters.turi
      ? [filters.turi]
      : [];
  return Array.from(
    new Set(
      raw
        .map((v) => asString(v))
        .filter(Boolean),
    ),
  );
}

export function extractDashboardFilterSlice(
  detail: MasterFilterSnapshot,
): DashboardFilterSlice {
  const filters = (detail.filters || {}) as Record<string, unknown>;
  const scope = (detail.scope || {}) as Record<string, unknown>;
  return {
    yil: asString(filters.yil),
    viloyat: asString(filters.viloyat),
    tuman: asString(filters.tuman),
    turi: asString(filters.turi),
    turlar: normalizeTurlar(filters),
    vh: asString(filters.vh),
    lockedViloyat: asString(scope.lockedViloyat),
    filterPieByVh: filters.filterPieByVh === true,
  };
}

export function buildDashboardPackKey(filter: DashboardFilterSlice): string {
  return JSON.stringify({
    yil: filter.yil,
    viloyat: filter.viloyat,
    tuman: filter.tuman,
    turi: filter.turi,
    turlar: filter.turlar,
    vh: filter.vh,
    lockedViloyat: filter.lockedViloyat,
    filterPieByVh: filter.filterPieByVh,
  });
}

/** One shared Agri_table_data statistics query; Region/Pie/Indicator read it. */
async function prefetchTableFacts(filter: DashboardFilterSlice): Promise<void> {
  const scope = await resolveTableScope(filter);
  if (!scope) return;
  await getTableFacts(scope.year, scope.region, {
    lockedViloyat: filter.lockedViloyat,
  });
}

/**
 * Graff regional timeseries — does not send ndviStatus (series is VH-independent).
 * Polygon uniqueid remains panel-owned (not in DashboardFilterSlice).
 */
async function prefetchGraffPack(
  filter: DashboardFilterSlice,
): Promise<DashboardGraffPack | null> {
  const yearToken = extractGraffYearToken(filter.yil);
  if (!yearToken) return null;

  const bootstrap = await getAgriDashboardBootstrap();
  const viloyatToRegion = buildViloyatToRegionMap(
    bootstrap.regionDistrictRows || [],
  );
  const turiToCropId = buildTuriToCropIdMap(bootstrap.turiCropRows || []);

  const effectiveViloyat = String(
    filter.lockedViloyat || filter.viloyat || "",
  ).trim();
  const effectiveTuman = effectiveViloyat
    ? String(filter.tuman || "").trim()
    : "";

  let regionNum: number | undefined;
  if (effectiveViloyat) {
    if (/^\d+$/.test(effectiveViloyat)) {
      regionNum = Number(effectiveViloyat);
    } else {
      const key = makeRegionDistrictKey(effectiveViloyat);
      regionNum = key ? viloyatToRegion[key] : undefined;
    }
    if (regionNum === undefined || !Number.isFinite(regionNum)) {
      return null;
    }
  }

  let districtNum: number | undefined;
  if (effectiveTuman) {
    if (/^\d+$/.test(effectiveTuman)) {
      districtNum = Number(effectiveTuman);
    } else {
      districtNum = resolveGraffDistrictNumber(
        effectiveViloyat,
        effectiveTuman,
        bootstrap.regionDistrictRows || [],
        viloyatToRegion,
      );
    }
    if (districtNum === undefined || !Number.isFinite(districtNum)) {
      return null;
    }
  }

  const { cropIds, unresolved } = resolveGraffCropIds(
    filter.turlar || [],
    filter.turi || "",
    turiToCropId,
  );
  if (unresolved.length) return null;

  const startDate = `${yearToken}-01-01`;
  const endDate = `${yearToken}-12-31`;
  const region =
    regionNum !== undefined && Number.isFinite(regionNum) ? regionNum : null;
  const district =
    districtNum !== undefined && Number.isFinite(districtNum)
      ? districtNum
      : null;
  const scopeKey = buildGraffRegionalScopeKey({
    region,
    district,
    cropIds,
    startDate,
    endDate,
  });

  // No viloyat: default chart is NDVI-only — do not AVG SAVI/EVI/… yet.
  // Viloyat/tuman: full index set (min/max bands) so legend toggles are instant.
  const avgFields = region == null ? (["ndvi"] as string[]) : undefined;

  const rows = await queryGraffRegionalTimeseriesMerged({
    region: region ?? undefined,
    district: district ?? undefined,
    cropIds,
    startDate,
    endDate,
    avgFields,
  });

  return {
    scopeKey,
    region,
    district,
    cropIds,
    startDate,
    endDate,
    rows,
  };
}

async function runController(
  detail: MasterFilterSnapshot,
  key: string,
  gen: number,
): Promise<void> {
  const filter = extractDashboardFilterSlice(detail);
  const plan = buildDashboardQueryPlan(filter);

  setDashboardPack(
    emptyDashboardPack({
      phase: plan.warmupLayers ? "warming" : "ready",
      key,
      filter,
      graff: null,
      graffPolygon: null,
      statsDeferredToPanels: plan.deferStatsToPanels,
      error: null,
    }),
  );

  if (plan.warmupLayers) {
    await Promise.all([
      getAgriDashboardBootstrap().catch((): undefined => undefined),
      getAgriTableDataLayer().catch((): undefined => undefined),
      getAgriVegetationIndicesLayer().catch((): undefined => undefined),
    ]);
    if (gen !== generation) return;
  }

  const anyPrefetch =
    plan.prefetchTableFacts || plan.prefetchGraff;

  if (!anyPrefetch) {
    patchDashboardPack({
      phase: "ready",
      key,
      filter,
      graff: null,
      graffPolygon: null,
      statsDeferredToPanels: plan.deferStatsToPanels,
      error: null,
    });
    return;
  }

  patchDashboardPack({ phase: "loading-stats", key, filter });

  try {
    const { layer } = await getAgriTableDataLayer();
    if (gen !== generation) return;
    try {
      await ensureLayerLoaded(layer);
    } catch {
      /* load failure is non-fatal: the stats queries below may still succeed */
    }
    if (gen !== generation) return;

    const [, graff] = await Promise.all([
      plan.prefetchTableFacts
        ? prefetchTableFacts(filter).catch((): null => null)
        : Promise.resolve(null),
      plan.prefetchGraff
        ? prefetchGraffPack(filter).catch((): null => null)
        : Promise.resolve(null),
    ]);
    if (gen !== generation) return;

    patchDashboardPack({
      phase: "ready",
      key,
      filter,
      graff,
      graffPolygon: null,
      statsDeferredToPanels: plan.deferStatsToPanels,
      error: null,
    });
  } catch (e: unknown) {
    if (gen !== generation) return;
    patchDashboardPack({
      phase: "error",
      key,
      filter,
      graff: null,
      graffPolygon: null,
      statsDeferredToPanels: true,
      error: String(readErrorMessageField(e) || e || "dashboard controller failed"),
    });
  }
}

/** Invalidate older in-flight runs and cancel any pending debounced run. */
function supersedePendingWork(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;
  inFlight = null;
  generation += 1;
}

/**
 * Schedule controller work after a master filter snapshot.
 * Replaces bare warmup — warmup is included inside the controller.
 */
export function scheduleDashboardController(
  detail: MasterFilterSnapshot | null | undefined,
): void {
  if (!detail || typeof detail !== "object") return;
  if (detail.vhBarDataPending === true) return;

  const filter = extractDashboardFilterSlice(detail);
  const key = buildDashboardPackKey(filter);

  if (!filter.yil) {
    setDashboardPack(
      emptyDashboardPack({
        phase: "ready",
        key,
        filter,
        statsDeferredToPanels: false,
      }),
    );
    return;
  }

  // Same filter already packed in memory (or multi-key localStorage hydrate).
  const existing = getDashboardPack();
  if (existing.phase === "ready" && existing.key === key) {
    supersedePendingWork();
    lastKey = key;
    return;
  }

  const fromDisk = getPersistedDashboardPack(key);
  if (fromDisk) {
    supersedePendingWork();
    lastKey = key;
    setDashboardPack(fromDisk);
    return;
  }

  if (key !== lastKey) {
    setDashboardPack(
      emptyDashboardPack({
        phase: "warming",
        key,
        filter,
        graff: null,
        graffPolygon: null,
        statsDeferredToPanels: false,
        error: null,
      }),
    );
  }

  // The newest scheduled key is authoritative: drop any pending timer for an older key.
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;

  if (key === lastKey && inFlight) return;

  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    if (key === lastKey && inFlight) return;
    lastKey = key;
    const gen = ++generation;
    inFlight = runController(detail, key, gen).finally(() => {
      if (gen === generation) inFlight = null;
    });
  }, CONTROLLER_DEBOUNCE_MS);
}

/** Test / hot-reload helper */
export function resetDashboardController(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;
  inFlight = null;
  lastKey = "";
  generation += 1;
}
