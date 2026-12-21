import { beginAgriSelectionZoom, whenAgriSelectionZoomSettled } from "./agri-map-zoom-signal";

describe("agri-map-zoom-signal", () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  const track = (promise: Promise<void>): { done: () => boolean } => {
    let done = false;
    void promise.then(() => { done = true; });
    return { done: () => done };
  };

  it("waits the grace period when nothing is pending", async () => {
    const t = track(whenAgriSelectionZoomSettled({ graceMs: 300 }));
    await jest.advanceTimersByTimeAsync(299);
    expect(t.done()).toBe(false);
    await jest.advanceTimersByTimeAsync(2);
    expect(t.done()).toBe(true);
  });

  it("resolves once every pending zoom has ended", async () => {
    const endA = beginAgriSelectionZoom();
    const endB = beginAgriSelectionZoom();
    const t = track(whenAgriSelectionZoomSettled());
    await jest.advanceTimersByTimeAsync(1000);
    expect(t.done()).toBe(false);
    endA();
    await jest.advanceTimersByTimeAsync(1000);
    expect(t.done()).toBe(false);
    endB();
    await jest.advanceTimersByTimeAsync(100);
    expect(t.done()).toBe(true);
  });

  it("end is idempotent and cannot cancel another zoom", async () => {
    const endA = beginAgriSelectionZoom();
    const endB = beginAgriSelectionZoom();
    endA();
    endA();
    const t = track(whenAgriSelectionZoomSettled());
    await jest.advanceTimersByTimeAsync(1000);
    expect(t.done()).toBe(false);
    endB();
    await jest.advanceTimersByTimeAsync(100);
    expect(t.done()).toBe(true);
  });

  it("a zoom that begins during the grace is awaited", async () => {
    const t = track(whenAgriSelectionZoomSettled({ graceMs: 300 }));
    await jest.advanceTimersByTimeAsync(100);
    const end = beginAgriSelectionZoom();
    await jest.advanceTimersByTimeAsync(1000);
    expect(t.done()).toBe(false);
    end();
    await jest.advanceTimersByTimeAsync(100);
    expect(t.done()).toBe(true);
  });

  it("gives up at the cap when a zoom never ends", async () => {
    const end = beginAgriSelectionZoom();
    const t = track(whenAgriSelectionZoomSettled({ capMs: 6000 }));
    await jest.advanceTimersByTimeAsync(5900);
    expect(t.done()).toBe(false);
    await jest.advanceTimersByTimeAsync(200);
    expect(t.done()).toBe(true);
    end();
  });
});
