/** Small shared helpers for audio state normalization. */

export const MIN_VOLUME = 0;
export const MAX_VOLUME = 100;
export const MAX_RESTORE_SECONDS = 60;

/** Round and clamp a volume value to an integer between 0 and 100. */
export function clampVolume(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return MIN_VOLUME;
  return Math.max(MIN_VOLUME, Math.min(MAX_VOLUME, Math.round(numeric)));
}

/** Normalize whatever a backend returned into the shared state shape. */
export function normalizeState(raw, fallbackBackend = 'unknown') {
  return {
    volume: clampVolume(raw?.volume),
    muted: Boolean(raw?.muted),
    device: String(raw?.device || '默认输出设备'),
    backend: String(raw?.backend || fallbackBackend),
  };
}

/** Compare the meaningful parts of two audio states. */
export function statesEqual(a, b) {
  if (!a || !b) return false;
  return (
    a.volume === b.volume &&
    a.muted === b.muted &&
    a.device === b.device &&
    a.backend === b.backend
  );
}
