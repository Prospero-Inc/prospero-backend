import { resolveOccurredAt } from './wall-clock.util';

describe('resolveOccurredAt', () => {
  const now = new Date('2026-11-11T03:30:00.000Z');

  it('uses now when occurredAt is missing', () => {
    expect(resolveOccurredAt(undefined, now)?.toISOString()).toBe(
      '2026-11-10T21:30:00.000Z',
    );
  });

  it('converts an ISO instant with offset', () => {
    expect(resolveOccurredAt('2026-11-10T21:30:00-06:00')?.toISOString()).toBe(
      '2026-11-10T21:30:00.000Z',
    );
    expect(resolveOccurredAt('2026-11-11T03:30:00Z')?.toISOString()).toBe(
      '2026-11-10T21:30:00.000Z',
    );
  });

  it('stores a local time without offset literally', () => {
    expect(resolveOccurredAt('2026-11-10T21:30:00')?.toISOString()).toBe(
      '2026-11-10T21:30:00.000Z',
    );
    expect(resolveOccurredAt('2026-11-10')?.toISOString()).toBe(
      '2026-11-10T00:00:00.000Z',
    );
  });

  it('returns null for garbage', () => {
    expect(resolveOccurredAt('ayer')).toBeNull();
  });
});
