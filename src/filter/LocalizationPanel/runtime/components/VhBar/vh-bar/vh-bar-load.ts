import type { LocalizationConfig, LocalizationHost } from "../../host";
import { featureAttributes } from "../../../../../localization/agri-map-layer";
import { VH_TO_NDVI_STATUS } from "../../../../../localization/vh-constants";
import { escapeArcGIS } from "../../../../../../data/agri-sql";

/** Query with the REST paging params this loader sets (not in the Query typings). */
type PagedQuery = __esri.Query & {
  resultOffset?: number;
  resultRecordCount?: number;
};

export const loadNdviBucketIds = async (host: LocalizationHost, vhCategory: string): Promise<void> => {
  const ndviDate = (host.state.ndviDate || "").trim();
  if (!ndviDate) return;

  const cfg = (host.props.config || {}) as LocalizationConfig;
  const polygonJoinField =
    (cfg.polygonJoinField || "uniqueid").toString().trim() || "uniqueid";

  const primaryLayer =
    host.state.featureLayer ?? host.state.featureLayers?.[0];
  if (!primaryLayer) return;

  const statusTableValue = VH_TO_NDVI_STATUS[vhCategory];
  if (!statusTableValue) return;

  const ids = new Set<string>();

  const prefix =
    (cfg.polygonStatusPrefix || "status_").toString().trim() || "status_";

  let statusField = host._ndviDateFieldMap[ndviDate];
  if (!statusField) {
    const suffix = ndviDate.replace(/-/g, "_");
    statusField = `${prefix}${suffix}`;
  }

  const fields: __esri.Field[] = primaryLayer.fields || [];
  const hasStatusField = fields.some(
    (f) =>
      (f?.name || "").toString().toLowerCase() === statusField.toLowerCase(),
  );
  if (!hasStatusField) {
    return;
  }

  // Same rule as VH bar: spatial filters only, no yil restriction.
  const baseWhere = host.buildNdviSpatialWhere();
  const whereParts: string[] = [];
  if (baseWhere && baseWhere !== "1=0") whereParts.push(`(${baseWhere})`);
  whereParts.push(
    `${statusField} = '${escapeArcGIS(statusTableValue)}'`,
  );
  const where = whereParts.join(" AND ");

  // Page through polygons to collect join IDs (hard page cap — same as area query).
  const pageSize = 2000;
  let offset = 0;
  let lastSize = 0;

  for (let page = 0; page < 250 && host._isMounted; page++) {
    const q: PagedQuery = primaryLayer.createQuery();
    q.where = where;
    q.outFields = [polygonJoinField];
    q.returnGeometry = false;
    q.resultOffset = offset;
    q.resultRecordCount = pageSize;

    const res = await primaryLayer.queryFeatures(q);
    const features = res?.features ?? [];
    for (const f of features) {
      const v = featureAttributes(f)[polygonJoinField];
      if (v != null && v !== "") ids.add(String(v));
    }

    const newSize = ids.size;
    if (features.length < pageSize) break;

    if (newSize === lastSize) {
      break;
    }
    lastSize = newSize;
    offset += pageSize;
  }

  host._ndviBucketToIds[vhCategory] = Array.from(ids);
};
