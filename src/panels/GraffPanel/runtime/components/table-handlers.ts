import type { GraffWidgetHost } from "../graff-host";
import { buildUniqueidPlainOrBracedWhere } from "../../../../data/agri-uniqueid-sql";
import { resolveTableScope } from "../../../../data/agri-table-facts";
import { extractGraffYearToken } from "../../../../data/agri-graff-date";
import { queryAgriRecordByUniqueId } from "../../../../gis/agri-table-data-source";
import { getLockedViloyat } from "../../../../shared/agri-access-config";
import { findFarmerRowPage } from "./farmer-page";
import { findLoadedRowPage } from "./table-rows";

export const scrollSelectedRowIntoCenter = (host: GraffWidgetHost): void => {
  const container = host.tableContainerRef.current;
  if (!container) return;
  const selectedId = host.normalizeUniqueidKey(
    host._pendingScrollUniqueid || host.state.selecteduniqueid || "",
  );
  let row = container.querySelector(
    "tr.kadastr-table-row.selected-row",
  ) as HTMLElement | null;
  if (!row && selectedId) {
    const rows = Array.from(
      container.querySelectorAll("tr.kadastr-table-row[data-uniqueid]"),
    ) as HTMLElement[];
    row =
      rows.find(
        (el) =>
          host.normalizeUniqueidKey(el.getAttribute("data-uniqueid") || "") ===
          selectedId,
      ) || null;
  }
  if (!row) return;
  // Scroll ONLY the table container. row.scrollIntoView() also scrolls every
  // overflow:hidden ancestor (card, Graff/Zaxira swap slot, ExB page) when the
  // row cannot be centred (last rows of a page) — the whole card then slides
  // up and the "JADVAL" title / header get cut off on the portal.
  const rowRect = row.getBoundingClientRect();
  const boxRect = container.getBoundingClientRect();
  const rowTopInContainer = rowRect.top - boxRect.top + container.scrollTop;
  const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
  const nextTop = Math.min(
    maxTop,
    Math.max(0, rowTopInContainer + rowRect.height / 2 - container.clientHeight / 2),
  );
  if (typeof container.scrollTo === "function") {
    container.scrollTo({ top: nextTop, behavior: "smooth" });
  } else {
    container.scrollTop = nextTop;
  }
};

export const scheduleScrollSelectedRowIntoCenter = (host: GraffWidgetHost): void => {
  if (typeof window === "undefined") return;
  const run = () => {
    if (!host._isMounted) return;
    host.scrollSelectedRowIntoCenter();
  };
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(run);
  });
  // Table may still be painting after page swap / loader hide.
  window.setTimeout(run, 80);
  window.setTimeout(run, 220);
};

export const buildUniqueidWhere = (host: GraffWidgetHost, uniqueid: string): string =>
  buildUniqueidPlainOrBracedWhere(uniqueid);

/** True when the table WHERE is only year + region + district (no farmer, search, VH or crop). */
export function isGeographyOnlyFilter(host: GraffWidgetHost): boolean {
  const regional = host.state.regionalFilters;
  if (!regional?.yil) return false;
  if (regional.vh || regional.uzspace) return false;
  if (String(host.state.farmerInn || "").trim()) return false;
  return !(host.state.isSearchActive && String(host.state.searchText || "").trim());
}

/** True when the table WHERE is year + region + district + one committed farmer (nothing else). */
export function isFarmerOnlyFilter(host: GraffWidgetHost): boolean {
  const regional = host.state.regionalFilters;
  if (!regional?.yil || regional.vh || regional.uzspace) return false;
  const inn = String(host.state.farmerInn || "").trim();
  return inn !== "" && String(host.state.searchText || "").trim() === inn;
}

/** Number or null for a stored code that may be a string. */
function codeOf(value: unknown): number | null {
  if (value == null || String(value).trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** True when the table is only a status list of ids (plus geography): nothing else narrows it. */
function isStatusIdsFilter(host: GraffWidgetHost): boolean {
  const regional = host.state.regionalFilters;
  if (!regional?.yil || !String(regional.vh || "").trim() || regional.uzspace) return false;
  if (!Array.isArray(host.state.vhUniqueids)) return false;
  if (String(host.state.farmerInn || "").trim()) return false;
  return !(host.state.isSearchActive && String(host.state.searchText || "").trim());
}

function statusIdsHave(host: GraffWidgetHost, uniqueid: string): boolean {
  const wanted = host.normalizeUniqueidKey(uniqueid);
  return (host.state.vhUniqueids ?? []).some((id) => host.normalizeUniqueidKey(id) === wanted);
}

/** The status list is the whole filter and the id is not in it: it has no page. */
function statusIdsExclude(host: GraffWidgetHost, uniqueid: string): boolean {
  return isStatusIdsFilter(host) && !statusIdsHave(host, uniqueid);
}

/**
 * The selected field's record is already loaded and cached; reuse it for the
 * row lookup when it lies inside the current year/region/district filter.
 */
async function findLoadedRecord(
  host: GraffWidgetHost,
  uniqueid: string,
): Promise<Record<string, unknown> | null> {
  const isInStatusIds = isStatusIdsFilter(host) && statusIdsHave(host, uniqueid);
  if (!isGeographyOnlyFilter(host) && !isInStatusIds) return null;
  const { yil, viloyat, tuman } = host.state.regionalFilters;
  const record = await queryAgriRecordByUniqueId(uniqueid);
  if (!record) return null;
  const scope = await resolveTableScope({
    yil,
    viloyat,
    tuman,
    lockedViloyat: getLockedViloyat(),
  });
  if (!scope) return null;
  if (extractGraffYearToken(String(record.yil ?? "")) !== scope.year) return null;
  if (scope.region !== null && codeOf(record.region) !== scope.region) return null;
  if (scope.district !== null && codeOf(record.district) !== scope.district) return null;
  return record;
}

/** Count rows that sort before the selected feature (same order as the table). */
export async function resolveTablePageForUniqueid(host: GraffWidgetHost, uniqueid: string): Promise<number | null> {
  const layer = host.state.featureLayer;
  if (!layer || !uniqueid) return null;

  const oidField = layer.objectIdField || "objectid";
  const farmerRowPage = await findFarmerRowPage(host, uniqueid, oidField);
  if (farmerRowPage !== null) return farmerRowPage;
  const loadedRowPage = await findLoadedRowPage(host, uniqueid);
  if (loadedRowPage) return loadedRowPage.page;
  if (statusIdsExclude(host, uniqueid)) return null;

  const whereClause = host.buildWhereClause();
  const idWhere = host.buildUniqueidWhere(uniqueid);

  try {
    if (typeof layer.load === "function") {
      try {
        await layer.load();
      } catch {
        /* continue */
      }
    }

    const findQ = layer.createQuery();
    findQ.where = `(${whereClause}) AND (${idWhere})`;
    findQ.outFields = [oidField, "uniqueid"];
    const maydonField = host.getMaydonSortFieldName();
    if (maydonField && host.state.tableSort?.column === "maydon") {
      findQ.outFields = [...(findQ.outFields as string[]), maydonField];
    }
    findQ.returnGeometry = false;
    findQ.num = 1;
    const loaded = await findLoadedRecord(host, uniqueid);
    let found: { attributes?: Record<string, unknown> | null } | undefined = loaded
      ? { attributes: loaded }
      : (await layer.queryFeatures(findQ))?.features?.[0];

    // Fallback: id exists but outside current filters — still try unfiltered
    // lookup only to confirm the id; page resolve needs filtered set.
    if (!found) {
      findQ.where = idWhere;
      found = (await layer.queryFeatures(findQ))?.features?.[0];
      if (!found) return null;
      // Re-check inside filtered where by objectid.
      const oidProbe = Number(
        found.attributes?.[oidField] ?? found.attributes?.objectid,
      );
      if (!Number.isFinite(oidProbe)) return null;
      const inFilterQ = layer.createQuery();
      inFilterQ.where = `(${whereClause}) AND (${oidField} = ${oidProbe})`;
      // Same fields as findQ: the maydon sort needs the row's area.
      inFilterQ.outFields = findQ.outFields;
      inFilterQ.returnGeometry = false;
      inFilterQ.num = 1;
      const inFilter = (await layer.queryFeatures(inFilterQ))?.features?.[0];
      if (!inFilter) return null;
      found = inFilter;
    }

    const attrs = found.attributes || {};
    const oid = Number(attrs[oidField] ?? attrs.objectid);
    if (!Number.isFinite(oid)) return null;

    let beforeWhere = `(${whereClause}) AND (${oidField} < ${oid})`;
    if (host.state.tableSort?.column === "maydon" && maydonField) {
      const desc = host.state.tableSort.order === "desc";
      // PostgreSQL (verified live): empty values come first descending, last ascending.
      const nullsFirst = desc;
      const raw = attrs[maydonField];
      const maydonNum = raw === null || raw === undefined || raw === "" ? NaN : Number(raw);
      let before: string;
      if (Number.isFinite(maydonNum)) {
        const cmp = desc ? ">" : "<";
        before =
          `${maydonField} ${cmp} ${maydonNum} OR (` +
          `${maydonField} = ${maydonNum} AND ${oidField} < ${oid})`;
        if (nullsFirst) before = `${maydonField} IS NULL OR ${before}`;
      } else {
        // The selected row has no area: it sits in the NULL block.
        const inNullBlock = `${maydonField} IS NULL AND ${oidField} < ${oid}`;
        before = nullsFirst ? inNullBlock : `${maydonField} IS NOT NULL OR (${inNullBlock})`;
      }
      beforeWhere = `(${whereClause}) AND (${before})`;
    }

    const beforeCount = await layer.queryFeatureCount({
      where: beforeWhere,
    });
    if (beforeCount == null || !Number.isFinite(Number(beforeCount))) {
      return null;
    }
    return Math.floor(Number(beforeCount) / host.RECORDS_PER_PAGE) + 1;
  } catch {
    return null;
  }
}

/**
 * Ensure the selected polygon's row is on the current page and scrolled
 * into the middle of the table viewport (map pick or table pick).
 */
export const ensureSelectedRowVisible = async (host: GraffWidgetHost, uniqueid?: string | null): Promise<void> => {
  const id = String(uniqueid || host.state.selecteduniqueid || "").trim();
  if (!id) return;
  host._pendingScrollUniqueid = id;

  if (host.state.viewMode !== "table") {
    return;
  }

  const token = ++host._selectionPageResolveToken;

  const onCurrentPage = host.state.records.some((record) =>
    host.recordMatchesUniqueid(record, id),
  );
  if (onCurrentPage) {
    host.scheduleScrollSelectedRowIntoCenter();
    host._pendingScrollUniqueid = null;
    return;
  }

  // Wait out an in-flight table fetch before resolving the page.
  if (host.state.loading) return;

  const targetPage = await host.resolveTablePageForUniqueid(id);
  if (!host._isMounted || token !== host._selectionPageResolveToken) return;
  if (targetPage == null) {
    // Still try to scroll if the row somehow rendered.
    host.scheduleScrollSelectedRowIntoCenter();
    return;
  }

  if (targetPage === host.state.currentPage) {
    host.scheduleScrollSelectedRowIntoCenter();
    host._pendingScrollUniqueid = null;
    return;
  }

  host.setState({ currentPage: targetPage, loading: true }, () => {
    void host.fetchData({ preservePage: true });
  });
};

export const goToTablePage = (host: GraffWidgetHost, page: number): void => {
  const totalPages = Math.max(
    1,
    Math.ceil(host.state.totalRecordCount / host.RECORDS_PER_PAGE),
  );
  const next = Math.min(Math.max(1, page), totalPages);
  if (next === host.state.currentPage && host.state.records.length) return;
  /* User-driven paging: cancel any "snap to selected row" in flight. */
  host._pendingScrollUniqueid = null;
  host._selectionPageResolveToken += 1;
  host.setState({ currentPage: next, loading: true }, () => {
    void host.fetchData({ preservePage: true });
  });
};
