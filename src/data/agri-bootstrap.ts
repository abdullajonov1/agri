/**
 * One-shot dashboard bootstrap: reference mappings shared by Localization,
 * Graff, Pie, and map filter resolution. Does not replace per-filter stats.
 * Resolved mappings persist for 1 hour across refresh.
 */
import {
  queryAgriTuriCropMappings,
  type AgriRegionDistrictMappingRow,
  type AgriTuriCropMappingRow,
} from "../gis/agri-table-data-source";
import {
  getAccessWhereHash,
  onAccessWhereChange,
} from "../shared/agri-access-config";
import { getKnownGeoRows, resetGeoDirectory } from "./agri-geo-directory";
import {
  AGRI_PERSIST_TTL_MS,
  getAgriPersistentCache,
  removeAgriPersistentCache,
  setAgriPersistentCache,
} from "./agri-persistent-cache";

export interface AgriDashboardBootstrap {
  regionDistrictRows: AgriRegionDistrictMappingRow[];
  turiCropRows: AgriTuriCropMappingRow[];
}

const BOOTSTRAP_NS = "bootstrap";
/** Bump when the saved shape changes (v4: viloyat rows + crops only, no full tuman list). */
const BOOTSTRAP_KEY_PREFIX = "mappings-v4";

/** Persisted key includes the access WHERE hash (mappings bake access in). */
export function getAgriBootstrapKey(): string {
  return `${BOOTSTRAP_KEY_PREFIX}-${getAccessWhereHash()}`;
}

/** Saved part: viloyat rows and crops. Tumans come from the geo directory. */
type SavedBootstrap = AgriDashboardBootstrap;

let cropsPromise: Promise<AgriTuriCropMappingRow[]> | null = null;

function isSaved(value: SavedBootstrap | null): value is SavedBootstrap {
  return Boolean(
    value &&
      Array.isArray(value.regionDistrictRows) &&
      Array.isArray(value.turiCropRows),
  );
}

function loadCrops(): Promise<AgriTuriCropMappingRow[]> {
  const bootstrapKey = getAgriBootstrapKey();
  const persisted = getAgriPersistentCache<SavedBootstrap>(BOOTSTRAP_NS, bootstrapKey);
  if (isSaved(persisted)) return Promise.resolve(persisted.turiCropRows);
  return Promise.all([getKnownGeoRows(), queryAgriTuriCropMappings()]).then(
    ([geoRows, turiCropRows]) => {
      const saved: SavedBootstrap = {
        regionDistrictRows: geoRows.filter((r) => !r.tuman),
        turiCropRows,
      };
      setAgriPersistentCache(BOOTSTRAP_NS, bootstrapKey, saved, AGRI_PERSIST_TTL_MS);
      return turiCropRows;
    },
  );
}

/** Crops are loaded once; geo rows are read at each call (tumans are added later). */
export async function getAgriDashboardBootstrap(): Promise<AgriDashboardBootstrap> {
  if (!cropsPromise) {
    cropsPromise = loadCrops().catch((err: unknown) => {
      cropsPromise = null;
      throw err;
    });
  }
  const turiCropRows = await cropsPromise;
  const regionDistrictRows = await getKnownGeoRows();
  return { regionDistrictRows, turiCropRows };
}

export function clearAgriDashboardBootstrapCache(): void {
  cropsPromise = null;
  resetGeoDirectory();
  removeAgriPersistentCache(BOOTSTRAP_NS, getAgriBootstrapKey());
}

// Guarded: tests may mock the access module without the listener registry.
if (typeof onAccessWhereChange === "function") {
  onAccessWhereChange(() => {
    cropsPromise = null;
  });
}
