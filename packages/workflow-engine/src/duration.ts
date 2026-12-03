/** A length of time: milliseconds, or a number with a unit ("500ms", "30s", "10m", "4h", "7d"). */
export type Duration = number | `${number}${'ms' | 's' | 'm' | 'h' | 'd'}`;

const UNITS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** The duration in milliseconds; throws on anything else than a non-negative duration. */
export function toMilliseconds(duration: Duration): number {
  if (typeof duration === 'number') {
    if (!Number.isFinite(duration) || duration < 0)
      throw new RangeError(`Bad duration ${duration}`);
    return Math.round(duration);
  }
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(duration);
  if (!match) throw new RangeError(`Bad duration "${duration}"`);
  return Math.round(Number(match[1]) * UNITS[match[2]!]!);
}
