import { buildDashboardQueryPlan } from "./agri-query-plan";
import type { DashboardFilterSlice } from "../types/dashboard-pack";

const slice = (overrides: Partial<DashboardFilterSlice> = {}): DashboardFilterSlice => ({
  yil: "2025",
  viloyat: "",
  tuman: "",
  turi: "",
  turlar: [],
  vh: "",
  lockedViloyat: "",
  filterPieByVh: false,
  ...overrides,
});

describe("buildDashboardQueryPlan", () => {
  test("does nothing without a year", () => {
    expect(buildDashboardQueryPlan(slice({ yil: "  " }))).toEqual({
      warmupLayers: false,
      prefetchTableFacts: false,
      prefetchGraff: false,
      deferStatsToPanels: false,
    });
  });

  test("prefetches every slice for a plain year filter", () => {
    expect(buildDashboardQueryPlan(slice())).toEqual({
      warmupLayers: true,
      prefetchTableFacts: true,
      prefetchGraff: true,
      deferStatsToPanels: false,
    });
  });

  test.each([
    ["an active VH status", { vh: "yaxshi" }],
    ["filterPieByVh", { filterPieByVh: true }],
  ])("defers VH-scoped stats to panels but keeps table facts under %s", (_label, overrides) => {
    const plan = buildDashboardQueryPlan(slice(overrides));
    expect(plan.prefetchTableFacts).toBe(true);
    expect(plan.prefetchGraff).toBe(true);
    expect(plan.deferStatsToPanels).toBe(true);
  });
});
