/**
 * Tells map overlays that a selection zoom is under way, so they can wait and
 * fetch their tiles once at the final zoom instead of at every level passed.
 */

/** How long to wait for a zoom to begin when none is pending yet. */
export const ZOOM_START_GRACE_MS = 300;
/** Longest wait for a pending zoom to end. */
export const ZOOM_SETTLE_CAP_MS = 6000;

const POLL_MS = 50;

let pendingZooms = 0;

/** Mark a selection zoom as pending; the returned function ends it (once). */
export function beginAgriSelectionZoom(): () => void {
  pendingZooms += 1;
  let ended = false;
  return (): void => {
    if (ended) return;
    ended = true;
    pendingZooms = Math.max(0, pendingZooms - 1);
  };
}

function hasPendingZoom(): boolean {
  return pendingZooms > 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => { setTimeout(resolve, ms); });
}

/** Resolves when no selection zoom is pending (or at the cap). Never rejects. */
export async function whenAgriSelectionZoomSettled(
  opts: { graceMs?: number; capMs?: number } = {},
): Promise<void> {
  const graceMs = opts.graceMs ?? ZOOM_START_GRACE_MS;
  const capMs = opts.capMs ?? ZOOM_SETTLE_CAP_MS;
  let elapsed = 0;
  if (pendingZooms === 0) {
    await sleep(graceMs);
    elapsed = graceMs;
  }
  while (elapsed < capMs && hasPendingZoom()) {
    const step = Math.min(POLL_MS, capMs - elapsed);
    await sleep(step);
    elapsed += step;
  }
}
