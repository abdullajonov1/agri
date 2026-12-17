import type { LocalizationHost } from "../../host";
import { dedupedQueryFeatureCount } from "../../../../../../data/agri-query-gateway";
import { getTableStats } from "../../../../../../data/agri-table-facts";
import { debugCatch, agriLog } from "../../localization-log";

const countAcrossLayers = async (
  host: LocalizationHost,
  layers: __esri.FeatureLayer[],
  includeVh: boolean,
): Promise<number> => {
  const perLayerCounts = await Promise.all(
    layers.map(async (featureLayer) => {
      const whereClause = host.buildWhereForLayer(featureLayer, includeVh);
      if (!whereClause || whereClause === "1=0") return 0;
      try {
        return await dedupedQueryFeatureCount(featureLayer, whereClause);
      } catch (err) {
        debugCatch("fetchData:count-failed", err);
        return 0;
      }
    }),
  );
  return perLayerCounts.reduce((sum, value) => sum + value, 0);
};

/**
 * Field count of the selected farmer (crop filter applied) from the fields
 * the search already loaded; null → ask the service as before.
 */
const countFarmerFields = (host: LocalizationHost): number | null => {
  const fields = host._farmerFields;
  if (!fields || !Array.isArray(host._farmerMapUniqueIds)) return null;
  const turlar = host.getSelectedTurlar();
  if (turlar.length === 0) return fields.length;
  const cropIds = turlar.map((turi) => host.resolveCropIdForTuri(turi));
  if (cropIds.some((id) => !id)) return null;
  return fields.filter((field) => cropIds.includes(field.cropId)).length;
};

export const fetchDataWithCurrentState = async (host: LocalizationHost) => {
  if (!host._isMounted || host.state.connectionStatus !== "connected") return;
  const requestId = ++host._filterDataRequestId;
  const isCurrent = () => host._isMounted && requestId === host._filterDataRequestId;
  try {
    host.setState({ loading: true, error: null });

    const { featureLayers } = host.state;
    const layers = featureLayers?.length
      ? featureLayers
      : host.state.featureLayer
        ? [host.state.featureLayer]
        : [];
    if (!layers.length) {
      host.setState({ loading: false, error: "No feature layer available" });
      return;
    }

    const vhSelected = !!String(host.state.vh || "").trim();
    if (vhSelected && !Array.isArray(host._vhMapUniqueIds)) {
      if (isCurrent()) {
        host.setState({ loading: false });
      }
      return;
    }

    // VH ids already answer the count: no query.
    if (vhSelected && Array.isArray(host._vhMapUniqueIds)) {
      const ids = host._vhMapUniqueIds;
      host.setMapNoData(ids.length === 0, "vegetation");
      host.setState({
        records: [],
        totalRecordCount: ids.length,
        loading: false,
        error: null,
      });
      return;
    }

    // Shared table facts answer the count for one layer without farmer filter.
    let factsCount: number | null = null;
    const hasFarmer = !!String(host.state.selectedFarmerInn || "").trim();
    if (layers.length === 1 && !hasFarmer) {
      const stats = await getTableStats({
        yil: host.state.yil,
        viloyat: host.getEffectiveViloyat(),
        tuman: host.state.tuman,
        turi: host.state.turi,
        turlar: host.getSelectedTurlar(),
      });
      if (!isCurrent()) return;
      factsCount = stats ? stats.count : null;
    }

    const farmerCount = hasFarmer ? countFarmerFields(host) : null;
    const totalCountFromService =
      farmerCount ?? factsCount ?? (await countAcrossLayers(host, layers, false));

    if (!isCurrent()) return;

    // DEBUG: log polygon counts for current yil / viloyat / tuman / turi selection
    const { yil, viloyat, tuman, turi } = host.state;
    const activeLayers = layers
      .filter((fl) => (fl.definitionExpression || "1=0") !== "1=0")
      .map((fl) =>
        (fl?.title || fl?.id || "layer").toString(),
      );

    agriLog("fetchDataWithCurrentState:count-complete", {
      requestId,
      totalCount: totalCountFromService,
      yil,
      viloyat,
      tuman,
      activeLayers,
    });
    const hasScopedFilter =
      !!String(host.getEffectiveViloyat() || "").trim() ||
      !!String(tuman || "").trim() ||
      !!String(turi || "").trim() ||
      host.getSelectedTurlar().length > 0 ||
      !!String(host.state.vh || "").trim();
    // Region-year MapImage can paint while configured FeatureLayer counts
    // fail (schema / access mismatch). Prefer the painted layer over a
    // false "Ma'lumot topilmadi" toast.
    const mapImageShown =
      Array.isArray(host._lastShownRegionYearLayers) &&
      host._lastShownRegionYearLayers.length > 0;
    if (vhSelected) {
      const vhMapEmpty =
        Array.isArray(host._vhMapUniqueIds) &&
        host._vhMapUniqueIds.length === 0;
      host.setMapNoData(vhMapEmpty, "vegetation");
    } else {
      host.setMapNoData(
        hasScopedFilter && totalCountFromService === 0 && !mapImageShown,
        "data",
      );
    }
    host.setState({
      records: [],
      totalRecordCount: totalCountFromService,
      loading: false,
      error: null,
    });
  } catch (e) {
    if (!isCurrent()) return;
    host.setState({
      error: (e instanceof Error && e.message) || "Unexpected error",
      loading: false,
    });
  }
};
