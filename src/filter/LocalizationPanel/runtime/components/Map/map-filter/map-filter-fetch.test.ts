jest.mock("../../../../../../data/agri-query-gateway", () => ({
  dedupedQueryFeatureCount: jest.fn(),
}));

jest.mock("../../../../../../data/agri-table-facts", () => ({
  getTableStats: jest.fn(),
}));

import { dedupedQueryFeatureCount } from "../../../../../../data/agri-query-gateway";
import { getTableStats } from "../../../../../../data/agri-table-facts";
import { makeFakeHost } from "../../__test-utils__/fake-host";
import { fetchDataWithCurrentState } from "./map-filter-fetch";

const countMock = dedupedQueryFeatureCount as jest.Mock;
const layer = (def = "x=1", title = "L"): __esri.FeatureLayer =>
  ({ definitionExpression: def, title }) as unknown as __esri.FeatureLayer;

const statsMock = getTableStats as jest.Mock;

describe("fetchDataWithCurrentState", () => {
  beforeEach(() => {
    countMock.mockReset();
    statsMock.mockReset();
    statsMock.mockResolvedValue(null);
  });

  it("uses VH ids length without any count query", async () => {
    const h = makeFakeHost({
      _vhMapUniqueIds: ["a", "b", "c"],
      setMapNoData: jest.fn(),
      state: { connectionStatus: "connected", featureLayers: [layer()], vh: "good" },
    });
    await fetchDataWithCurrentState(h);
    expect(countMock).not.toHaveBeenCalled();
    expect(statsMock).not.toHaveBeenCalled();
    expect(h.state.totalRecordCount).toBe(3);
    expect(h.state.loading).toBe(false);
    expect(h.setMapNoData).toHaveBeenCalledWith(false, "vegetation");
  });

  it("uses shared facts count for one layer without farmer filter", async () => {
    statsMock.mockResolvedValue({ count: 42 });
    const h = makeFakeHost({
      buildWhereForLayer: jest.fn(() => "a=1"),
      setMapNoData: jest.fn(),
      getSelectedTurlar: jest.fn(() => ["7"]),
      state: { connectionStatus: "connected", featureLayer: layer(), yil: "2025", tuman: "5", turi: "t" },
    });
    await fetchDataWithCurrentState(h);
    expect(countMock).not.toHaveBeenCalled();
    expect(statsMock).toHaveBeenCalledWith(
      expect.objectContaining({ yil: "2025", tuman: "5", turi: "t", turlar: ["7"] }),
    );
    expect(h.state.totalRecordCount).toBe(42);
  });

  it("falls back to count query when facts are null", async () => {
    countMock.mockResolvedValue(8);
    const h = makeFakeHost({
      buildWhereForLayer: jest.fn(() => "a=1"),
      setMapNoData: jest.fn(),
      state: { connectionStatus: "connected", featureLayer: layer() },
    });
    await fetchDataWithCurrentState(h);
    expect(countMock).toHaveBeenCalledTimes(1);
    expect(h.state.totalRecordCount).toBe(8);
  });

  it("skips facts when a farmer is selected", async () => {
    countMock.mockResolvedValue(1);
    const h = makeFakeHost({
      buildWhereForLayer: jest.fn(() => "a=1"),
      setMapNoData: jest.fn(),
      state: { connectionStatus: "connected", featureLayer: layer(), selectedFarmerInn: "123" },
    });
    await fetchDataWithCurrentState(h);
    expect(statsMock).not.toHaveBeenCalled();
    expect(countMock).toHaveBeenCalledTimes(1);
  });

  describe("selected farmer with loaded fields", () => {
    const fields = [
      { uniqueid: "a", cropId: "3", maydon: 1 },
      { uniqueid: "b", cropId: "3", maydon: 2 },
      { uniqueid: "c", cropId: "7", maydon: 3 },
    ];
    const farmerHost = (extra: Record<string, unknown> = {}) =>
      makeFakeHost({
        buildWhereForLayer: jest.fn(() => "a=1"),
        setMapNoData: jest.fn(),
        _farmerMapUniqueIds: ["a", "b", "c"],
        _farmerFields: fields,
        getSelectedTurlar: jest.fn(() => []),
        resolveCropIdForTuri: jest.fn(() => undefined),
        state: { connectionStatus: "connected", featureLayer: layer(), selectedFarmerInn: "123" },
        ...extra,
      });

    it("counts the farmer's fields without any query", async () => {
      const h = farmerHost();
      await fetchDataWithCurrentState(h);
      expect(countMock).not.toHaveBeenCalled();
      expect(statsMock).not.toHaveBeenCalled();
      expect(h.state.totalRecordCount).toBe(3);
    });

    it("applies the crop filter to the field count", async () => {
      const h = farmerHost({
        getSelectedTurlar: jest.fn(() => ["Paxta"]),
        resolveCropIdForTuri: jest.fn(() => "3"),
      });
      await fetchDataWithCurrentState(h);
      expect(countMock).not.toHaveBeenCalled();
      expect(h.state.totalRecordCount).toBe(2);
    });

    it("asks the service when a selected crop has no id", async () => {
      countMock.mockResolvedValue(5);
      const h = farmerHost({ getSelectedTurlar: jest.fn(() => ["Noma'lum"]) });
      await fetchDataWithCurrentState(h);
      expect(countMock).toHaveBeenCalledTimes(1);
      expect(h.state.totalRecordCount).toBe(5);
    });
  });

  it("ignores a stale run while facts are pending", async () => {
    let resolve: (v: { count: number }) => void = () => undefined;
    statsMock.mockReturnValue(new Promise((r) => { resolve = r; }));
    const h = makeFakeHost({
      buildWhereForLayer: jest.fn(() => "a=1"),
      setMapNoData: jest.fn(),
      state: { connectionStatus: "connected", featureLayer: layer() },
    });
    const p = fetchDataWithCurrentState(h);
    h._filterDataRequestId += 1;
    resolve({ count: 9 });
    await p;
    expect(h.setMapNoData).not.toHaveBeenCalled();
    expect(h.state.totalRecordCount).not.toBe(9);
  });

  it("does nothing when unmounted or not connected", async () => {
    const h = makeFakeHost({ _isMounted: false, state: { connectionStatus: "connected" } });
    await fetchDataWithCurrentState(h);
    expect(h.setState).not.toHaveBeenCalled();
    const h2 = makeFakeHost({ state: { connectionStatus: "connecting" } });
    await fetchDataWithCurrentState(h2);
    expect(h2.setState).not.toHaveBeenCalled();
  });

  it("reports an error when there are no layers", async () => {
    const h = makeFakeHost({ state: { connectionStatus: "connected", featureLayers: [], featureLayer: null } });
    await fetchDataWithCurrentState(h);
    expect(h.state.error).toBe("No feature layer available");
    expect(h.state.loading).toBe(false);
  });

  it("stops loading when VH is selected but ids are not resolved", async () => {
    const h = makeFakeHost({
      _vhMapUniqueIds: null,
      state: { connectionStatus: "connected", featureLayers: [layer()], vh: "good" },
    });
    await fetchDataWithCurrentState(h);
    expect(h.state.loading).toBe(false);
    expect(countMock).not.toHaveBeenCalled();
  });

  it("sums counts across layers, skipping empty and 1=0 WHEREs, and stores total", async () => {
    countMock.mockResolvedValue(5);
    const where = ["a=1", "", "1=0"];
    const h = makeFakeHost({
      buildWhereForLayer: jest.fn(() => where.shift() ?? ""),
      setMapNoData: jest.fn(),
      state: { connectionStatus: "connected", featureLayers: [layer(), layer(), layer("1=0")] },
    });
    await fetchDataWithCurrentState(h);
    expect(countMock).toHaveBeenCalledTimes(1);
    expect(h.state.totalRecordCount).toBe(5);
    expect(h.state.records).toEqual([]);
    expect(h.setMapNoData).toHaveBeenCalledWith(false, "data");
  });

  it("flags no-data when scoped filter has zero rows; tolerates count failure", async () => {
    countMock.mockRejectedValue(new Error("boom"));
    const h = makeFakeHost({
      buildWhereForLayer: jest.fn(() => "a=1"),
      setMapNoData: jest.fn(),
      getEffectiveViloyat: jest.fn(() => "Andijon"),
      _lastShownRegionYearLayers: [],
      state: { connectionStatus: "connected", featureLayer: layer() },
    });
    await fetchDataWithCurrentState(h);
    expect(h.state.totalRecordCount).toBe(0);
    expect(h.setMapNoData).toHaveBeenCalledWith(true, "data");
  });

  it("does not flag no-data when a region-year MapImage is already shown", async () => {
    countMock.mockResolvedValue(0);
    const h = makeFakeHost({
      buildWhereForLayer: jest.fn(() => "a=1"),
      setMapNoData: jest.fn(),
      getEffectiveViloyat: jest.fn(() => "Toshkent viloyati"),
      _lastShownRegionYearLayers: [{ layer: {} }],
      state: { connectionStatus: "connected", featureLayer: layer() },
    });
    await fetchDataWithCurrentState(h);
    expect(h.setMapNoData).toHaveBeenCalledWith(false, "data");
  });

  it("uses vegetation no-data when VH ids are empty", async () => {
    countMock.mockResolvedValue(3);
    const h = makeFakeHost({
      _vhMapUniqueIds: [],
      buildWhereForLayer: jest.fn(() => "a=1"),
      setMapNoData: jest.fn(),
      state: { connectionStatus: "connected", featureLayers: [layer()], vh: "bad" },
    });
    await fetchDataWithCurrentState(h);
    expect(h.setMapNoData).toHaveBeenCalledWith(true, "vegetation");
  });

  it("discards results when a newer request supersedes", async () => {
    let resolve: (n: number) => void = () => undefined;
    countMock.mockReturnValue(new Promise<number>((r) => { resolve = r; }));
    const h = makeFakeHost({
      buildWhereForLayer: jest.fn(() => "a=1"),
      setMapNoData: jest.fn(),
      state: { connectionStatus: "connected", featureLayers: [layer()] },
    });
    const p = fetchDataWithCurrentState(h);
    h._filterDataRequestId += 1;
    resolve(9);
    await p;
    expect(h.setMapNoData).not.toHaveBeenCalled();
    expect(h.state.totalRecordCount).not.toBe(9);
  });

  it("sets error message when something throws", async () => {
    const h = makeFakeHost({
      buildWhereForLayer: jest.fn(() => { throw new Error("bad where"); }),
      state: { connectionStatus: "connected", featureLayers: [layer()] },
    });
    await fetchDataWithCurrentState(h);
    expect(h.state.error).toBe("bad where");
    expect(h.state.loading).toBe(false);
  });
});
