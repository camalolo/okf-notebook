/**
 * The "every N days" gate of the digest scheduler (pure helpers only — no
 * node-cron timers, no bundle store, no LLM).
 */

import { describe, it, expect } from 'vitest';
import { daysBetween, isDigestDue, nextDigestDay } from './scheduler.js';

const daily = { intervalDays: 1 };
const every7 = { intervalDays: 7 };

describe('daysBetween', () => {
  it('counts whole calendar days between YYYY-MM-DD stamps', () => {
    expect(daysBetween('2026-12-30', '2026-12-30')).toBe(0);
    expect(daysBetween('2026-12-22', '2026-12-30')).toBe(8);
    expect(daysBetween('2026-12-30', '2027-01-01')).toBe(2);
    expect(daysBetween('2026-02-26', '2026-03-02')).toBe(4); // non-leap year
    expect(daysBetween('2028-02-26', '2028-03-02')).toBe(5); // leap year
  });

  it('is negative when run backwards and NaN on an unparsable from-stamp', () => {
    expect(daysBetween('2026-12-31', '2026-12-30')).toBe(-1);
    expect(daysBetween('2026-12-30', '2026-12-31')).toBe(1);
    expect(daysBetween('garbage', '2026-12-30')).toBeNaN();
    expect(daysBetween('', '2026-12-30')).toBeNaN();
  });
});

describe('isDigestDue', () => {
  const today = '2026-12-30';

  it('is due when never run', () => {
    expect(isDigestDue(undefined, every7, today)).toBe(true);
    expect(isDigestDue(undefined, daily, today)).toBe(true);
  });

  it('daily (default) keeps the historical same-day skip, and runs the next day', () => {
    expect(isDigestDue('2026-12-30', daily, today)).toBe(false);
    expect(isDigestDue('2026-12-30', {}, today)).toBe(false);
    expect(isDigestDue('2026-12-29', daily, today)).toBe(true);
  });

  it('every N days (no anchor): due once N days elapsed since the last run, not before', () => {
    expect(isDigestDue('2026-12-29', every7, today)).toBe(false);
    expect(isDigestDue('2026-12-24', every7, today)).toBe(false);
    expect(isDigestDue('2026-12-23', every7, today)).toBe(true);
    expect(isDigestDue('2026-12-01', every7, today)).toBe(true); // missed days are caught up
    expect(isDigestDue('2026-11-30', { intervalDays: 30 }, today)).toBe(true);
    expect(isDigestDue('2026-12-01', { intervalDays: 30 }, today)).toBe(false);
  });

  it('treats an unreadable stamp as never run and a future stamp as not due', () => {
    expect(isDigestDue('garbage', every7, today)).toBe(true);
    expect(isDigestDue('2027-01-05', every7, today)).toBe(false);
    expect(isDigestDue('2027-01-05', daily, today)).toBe(false);
  });

  it('falls back to daily on a bad interval value (hand-edited bundles.json)', () => {
    expect(isDigestDue('2026-12-30', { intervalDays: 0 }, today)).toBe(false);
    expect(isDigestDue('2026-12-29', { intervalDays: 0 }, today)).toBe(true);
    expect(isDigestDue('2026-12-30', { intervalDays: NaN }, today)).toBe(false);
    expect(isDigestDue('2026-12-29', { intervalDays: 2.5 }, today)).toBe(true);
  });

  describe('startFrom anchor', () => {
    // 2027-01-04 is a Monday.
    const weeklyFromMonday = { intervalDays: 7, startFrom: '2027-01-04' };

    it('runs on the anchor day and every N days after it, never before', () => {
      expect(isDigestDue(undefined, weeklyFromMonday, '2027-01-03')).toBe(false);
      expect(isDigestDue('2027-01-03', weeklyFromMonday, '2027-01-03')).toBe(false);
      expect(isDigestDue(undefined, weeklyFromMonday, '2027-01-04')).toBe(true);
      expect(isDigestDue('2027-01-04', weeklyFromMonday, '2027-01-04')).toBe(false); // already ran
      expect(isDigestDue('2027-01-04', weeklyFromMonday, '2027-01-10')).toBe(false); // +6 days: Sunday
      expect(isDigestDue('2027-01-04', weeklyFromMonday, '2027-01-11')).toBe(true); // +7 days: Monday
    });

    it('keeps the phase fixed: a missed day is caught up without shifting the weekdays', () => {
      // Missed Mon Jan 11 (server down) → caught up Tue Jan 12…
      expect(isDigestDue('2027-01-04', weeklyFromMonday, '2027-01-12')).toBe(true);
      // …then the schedule is still Mondays: not due Jan 13–17, due Mon Jan 18.
      expect(isDigestDue('2027-01-12', weeklyFromMonday, '2027-01-17')).toBe(false);
      expect(isDigestDue('2027-01-12', weeklyFromMonday, '2027-01-18')).toBe(true);
      // And after the Jan 18 run, Tue Jan 19 is not due (no double-run after catch-up).
      expect(isDigestDue('2027-01-18', weeklyFromMonday, '2027-01-19')).toBe(false);
    });

    it('a never-run bundle with a past anchor is due at the next tick (catch-up)', () => {
      const monthlyFromNov1 = { intervalDays: 30, startFrom: '2026-11-01' };
      expect(isDigestDue(undefined, monthlyFromNov1, '2026-12-30')).toBe(true);
      // Ran on Dec 30 (catch-up): the next scheduled day in the fixed cycle is Dec 31 (Nov 1 + 60).
      expect(isDigestDue('2026-12-30', monthlyFromNov1, '2026-12-30')).toBe(false);
      expect(isDigestDue('2026-12-30', monthlyFromNov1, '2026-12-31')).toBe(true);
    });

    it('ignores an unparsable anchor and falls back to the lastrun rule', () => {
      const bad = { intervalDays: 7, startFrom: 'garbage' };
      expect(isDigestDue('2026-12-29', bad, today)).toBe(false);
      expect(isDigestDue('2026-12-23', bad, today)).toBe(true);
    });
  });
});

describe('nextDigestDay', () => {
  it('without an anchor: today when due, else last run + interval', () => {
    expect(nextDigestDay(every7, undefined, '2026-12-30')).toBe('2026-12-30');
    expect(nextDigestDay(every7, '2026-12-20', '2026-12-30')).toBe('2026-12-30'); // overdue → due now
    expect(nextDigestDay(every7, '2026-12-29', '2026-12-30')).toBe('2027-01-05');
    expect(nextDigestDay(daily, '2026-12-30', '2026-12-30')).toBe('2026-12-31');
  });

  it('with an anchor: the next fixed scheduled day', () => {
    const weeklyFromMonday = { intervalDays: 7, startFrom: '2027-01-04' };
    expect(nextDigestDay(weeklyFromMonday, undefined, '2026-12-30')).toBe('2027-01-04'); // not started
    expect(nextDigestDay(weeklyFromMonday, undefined, '2027-01-04')).toBe('2027-01-04'); // due now
    expect(nextDigestDay(weeklyFromMonday, '2027-01-04', '2027-01-04')).toBe('2027-01-11');
    expect(nextDigestDay(weeklyFromMonday, '2027-01-04', '2027-01-10')).toBe('2027-01-11');
    expect(nextDigestDay(weeklyFromMonday, '2027-01-11', '2027-01-12')).toBe('2027-01-18'); // after catch-up
  });
});
