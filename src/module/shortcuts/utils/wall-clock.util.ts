import { toElSalvadorWallClock } from 'src/lib/dates/local-date';

/** An ISO string that names its own offset ("Z", "+02:00", "-0600"). */
const HAS_OFFSET_REGEX = /(?:[zZ]|[+-]\d{2}:?\d{2})$/;
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Resolves the `occurredAt` Shortcuts sent (or now) to a UTC-literal El
 * Salvador date. An ISO string with an offset is a real instant and gets
 * converted; one without an offset ("2026-11-10T21:30", "2026-11-10") is
 * already a local wall-clock time and is stored literally. Returns `null`
 * for an unparseable string.
 */
export function resolveOccurredAt(
  occurredAt: string | undefined,
  now: Date = new Date(),
): Date | null {
  if (!occurredAt) return toElSalvadorWallClock(now);

  const value = occurredAt.trim();
  if (HAS_OFFSET_REGEX.test(value)) {
    const instant = new Date(value);
    return Number.isNaN(instant.getTime())
      ? null
      : toElSalvadorWallClock(instant);
  }

  const literal = new Date(
    DATE_ONLY_REGEX.test(value) ? `${value}T00:00:00Z` : `${value}Z`,
  );
  return Number.isNaN(literal.getTime()) ? null : literal;
}
