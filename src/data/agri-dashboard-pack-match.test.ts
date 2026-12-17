import {
  matchGraffDashboardPack,
  matchGraffPolygonDashboardPack,
} from "./agri-dashboard-pack-match";
import { emptyDashboardPack, type DashboardPack } from "../types/dashboard-pack";

function readyPack(partial: Partial<DashboardPack> = {}): DashboardPack {
  return emptyDashboardPack({
    phase: "ready",
    graff: {
      scopeKey: "k1",
      region: 1,
      district: null,
      cropIds: [],
      startDate: "",
      endDate: "",
      rows: [],
    },
    graffPolygon: { scopeKey: "p1", uniqueid: "{ABC}", regionId: 1, year: 2024, rows: [] },
    ...partial,
  });
}

describe("matchGraffDashboardPack", () => {
  test("matches by scopeKey even with VH", () => {
    expect(matchGraffDashboardPack(readyPack(), { scopeKey: "k1", hasVh: true })).not.toBeNull();
  });

  test("rejects augment, non-ready, missing, key mismatch", () => {
    const ok = { scopeKey: "k1", hasVh: false };
    expect(matchGraffDashboardPack(readyPack(), { ...ok, canAugmentExisting: true })).toBeNull();
    expect(matchGraffDashboardPack(readyPack({ phase: "idle" }), ok)).toBeNull();
    expect(matchGraffDashboardPack(readyPack({ graff: null }), ok)).toBeNull();
    expect(matchGraffDashboardPack(readyPack(), { ...ok, scopeKey: "k2" })).toBeNull();
  });
});

describe("matchGraffPolygonDashboardPack", () => {
  const ok = { scopeKey: "p1", uniqueid: "abc" };

  test("matches normalized uniqueid in ready or loading-stats phase", () => {
    expect(matchGraffPolygonDashboardPack(readyPack(), ok)).not.toBeNull();
    expect(
      matchGraffPolygonDashboardPack(readyPack({ phase: "loading-stats" }), {
        scopeKey: "p1",
        uniqueid: " {abc} ",
      }),
    ).not.toBeNull();
  });

  test("rejects other phases, missing pack, empty/mismatched id, scope mismatch", () => {
    expect(matchGraffPolygonDashboardPack(readyPack({ phase: "warming" }), ok)).toBeNull();
    expect(matchGraffPolygonDashboardPack(readyPack({ graffPolygon: null }), ok)).toBeNull();
    expect(matchGraffPolygonDashboardPack(readyPack(), { ...ok, uniqueid: "" })).toBeNull();
    expect(matchGraffPolygonDashboardPack(readyPack(), { ...ok, uniqueid: "abd" })).toBeNull();
    expect(matchGraffPolygonDashboardPack(readyPack(), { ...ok, scopeKey: "p2" })).toBeNull();
  });
});
