/**
 * At speed r (audio seconds / wall second), generating the remaining R seconds
 * takes R/r seconds. The buffer must cover R/r - R while synthesis catches up.
 * Missing estimates keep slow synthesis buffered until stream end.
 */
export function shouldStartAdaptivePlayback(
  bufferedDurationSec: number,
  generatedDurationSec: number,
  estimatedTotalDurationSec: number,
  synthesisSpeed: number,
): boolean {
  if (!Number.isFinite(synthesisSpeed) || synthesisSpeed <= 0) return false;
  if (synthesisSpeed >= 1) return true;
  if (
    !Number.isFinite(estimatedTotalDurationSec) ||
    estimatedTotalDurationSec <= 0
  )
    return false;

  const remaining = Math.max(
    0,
    estimatedTotalDurationSec - generatedDurationSec,
  );
  return bufferedDurationSec >= remaining * (1 / synthesisSpeed - 1);
}
