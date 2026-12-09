import { describe, expect, it } from 'vitest';
import { nextRun, parseCron } from '../src/cron.ts';

const at = (s: string) => new Date(s); // local time
const fmt = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const next = (expr: string, after: string) => fmt(nextRun(parseCron(expr)!, at(after)));

describe('cron', () => {
  it('rejects bad expressions', () => {
    for (const bad of ['', '* * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '* * * * 8', 'a * * * *', '*/0 * * * *', '5-1 * * * *']) {
      expect(parseCron(bad), bad).toBeNull();
    }
  });

  it('every weekday at 8 AM', () => {
    expect(next('0 8 * * 1-5', '2026-12-11T09:00:00')).toBe('2026-12-14 08:00'); // Fri 9:00 → Mon
    expect(next('0 8 * * 1-5', '2026-12-14T07:59:00')).toBe('2026-12-14 08:00');
    expect(next('0 8 * * 1-5', '2026-12-14T08:00:00')).toBe('2026-12-15 08:00'); // strictly after
  });

  it('steps, lists and ranges', () => {
    expect(next('*/15 * * * *', '2026-12-09T10:07:30')).toBe('2026-12-09 10:15');
    expect(next('0 9,17 * * *', '2026-12-09T10:00:00')).toBe('2026-12-09 17:00');
    expect(next('30 8-18/2 * * *', '2026-12-09T09:00:00')).toBe('2026-12-09 10:30');
  });

  it('Sunday can be 0 or 7', () => {
    expect(next('0 10 * * 7', '2026-12-09T00:00:00')).toBe('2026-12-13 10:00');
    expect(next('0 10 * * 0', '2026-12-09T00:00:00')).toBe('2026-12-13 10:00');
  });

  it('finds rare dates', () => {
    expect(next('0 0 29 2 *', '2026-03-01T00:00:00')).toBe('2028-02-29 00:00');
    expect(next('0 12 31 * *', '2026-11-01T00:00:00')).toBe('2026-12-31 12:00');
  });

  it('day-of-month and weekday both set means either (standard cron)', () => {
    expect(next('0 9 1 * 1', '2026-12-09T00:00:00')).toBe('2026-12-14 09:00'); // Monday before the 1st
  });

  it('always moves forward, even in the repeated hour when clocks fall back', () => {
    const c = parseCron('*/15 * * * *')!;
    // Scan every minute of the fall-back night in this machine's zone: each next run is after its start.
    for (let t = new Date(2026, 10, 1, 0, 0).getTime(); t < new Date(2026, 10, 1, 4, 0).getTime(); t += 60_000) {
      expect(nextRun(c, new Date(t)).getTime()).toBeGreaterThan(t);
    }
    const every = parseCron('* * * * *')!;
    for (let t = new Date(2026, 10, 1, 0, 30).getTime(); t < new Date(2026, 10, 1, 3, 0).getTime(); t += 60_000) {
      expect(nextRun(every, new Date(t + 7000)).getTime()).toBeGreaterThan(t + 7000);
    }
  });

  it('a stepped day field like */2 is not a day restriction', () => {
    expect(parseCron('0 9 */2 * 1')!.dayRestricted).toBe(false);
  });
});

