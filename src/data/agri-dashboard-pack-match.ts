/**
 * DashboardPack match helpers — panels consume pack when keys align.
 * Fallback queries stay in panels when VH / mismatch / not ready.
 */
import type {
  DashboardPack,
  DashboardGraffPack,
  DashboardGraffPolygonPack,
} from "../types/dashboard-pack";

export function matchGraffDashboardPack(
  pack: DashboardPack,
  opts: {
    scopeKey: string;
    hasVh: boolean;
    /** Republic incremental merge must not consume a full pack. */
    canAugmentExisting?: boolean;
  },
): DashboardGraffPack | null {
  if (opts.canAugmentExisting) return null;
  if (pack.phase !== "ready") return null;
  if (!pack.graff) return null;
  // VH regional is allowed: scopeKey embeds vh/ndviStatus. Region/Pie still
  // honor statsDeferredToPanels separately.
  if (pack.graff.scopeKey !== opts.scopeKey) return null;
  return pack.graff;
}

/**
 * Polygon pack match — panel may publish graffPolygon after series fetch.
 * Controller never prefetches TIFF / polygon series.
 */
export function matchGraffPolygonDashboardPack(
  pack: DashboardPack,
  opts: { scopeKey: string; uniqueid: string },
): DashboardGraffPolygonPack | null {
  if (pack.phase !== "ready" && pack.phase !== "loading-stats") return null;
  if (!pack.graffPolygon) return null;
  const wantId = String(opts.uniqueid || "")
    .replace(/[{}]/g, "")
    .trim()
    .toLowerCase();
  const gotId = String(pack.graffPolygon.uniqueid || "")
    .replace(/[{}]/g, "")
    .trim()
    .toLowerCase();
  if (!wantId || wantId !== gotId) return null;
  if (pack.graffPolygon.scopeKey !== opts.scopeKey) return null;
  return pack.graffPolygon;
}
