import {
  differenceInUTCDays,
  resolveLocalDate,
  toElSalvadorWallClock,
} from './local-date';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

describe('resolveLocalDate', () => {
  it('returns the date in the time zone, as UTC midnight', () => {
    // 20:00 on Nov 29 in El Salvador (UTC-6) is already Nov 30 in UTC.
    expect(
      resolveLocalDate(
        new Date('2026-11-30T02:00:00.000Z'),
        'America/El_Salvador',
      ),
    ).toEqual(d('2026-11-29'));
  });
});

describe('differenceInUTCDays', () => {
  it('counts whole days between UTC-midnight dates, across months', () => {
    expect(differenceInUTCDays(d('2026-11-15'), d('2026-10-31'))).toBe(15);
    expect(differenceInUTCDays(d('2026-10-31'), d('2026-10-31'))).toBe(0);
    expect(differenceInUTCDays(d('2026-10-30'), d('2026-10-31'))).toBe(-1);
  });
});

describe('toElSalvadorWallClock', () => {
  it('writes the San Salvador wall clock (UTC-6) into the UTC fields', () => {
    expect(
      toElSalvadorWallClock(new Date('2026-11-11T03:30:00.000Z')).toISOString(),
    ).toBe('2026-11-10T21:30:00.000Z');
  });

  it('keeps the same calendar day for an afternoon purchase', () => {
    expect(
      toElSalvadorWallClock(new Date('2026-11-10T20:15:42.123Z')).toISOString(),
    ).toBe('2026-11-10T14:15:42.123Z');
  });

  it('handles midnight in San Salvador as hour 00', () => {
    expect(
      toElSalvadorWallClock(new Date('2026-11-11T06:00:00.000Z')).toISOString(),
    ).toBe('2026-11-11T00:00:00.000Z');
  });
});
