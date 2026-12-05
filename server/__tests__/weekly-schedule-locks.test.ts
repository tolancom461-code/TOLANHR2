import { describe, expect, it } from 'vitest';
import { findWeekdayLocks, planWeekdayRates } from '../db/dated-schedules';

const november = {
  batchCode: 'NOV', periodStart: '2026-11-29', periodEnd: '2026-11-29', status: 'draft',
};
const sunday = { dayOfWeek: 0, effectiveDate: '2026-11-02' };

describe('weekly schedule payroll coverage', () => {
  it('locks only Sunday for a one-day Sunday payment, including retroactive weekly changes', () => {
    const locks = findWeekdayLocks('2026-11-20', [sunday], [november]);
    expect(locks).toEqual([{ ...november, dayOfWeek: 0, lockedDate: '2026-11-29' }]);
    expect(findWeekdayLocks('2026-12-05', [sunday], [november])).toEqual([]);
  });

  it('stops the impact of a change at the next revision of the same weekday', () => {
    const versions = [sunday, { dayOfWeek: 0, effectiveDate: '2026-11-29' }];
    expect(findWeekdayLocks('2026-11-20', versions, [november])).toEqual([]);
    expect(findWeekdayLocks('2026-11-29', versions, [november])[0]?.lockedDate).toBe('2026-11-29');
    expect(findWeekdayLocks('2026-11-20', [sunday, { dayOfWeek: 6, effectiveDate: '2026-11-28' }], [november]))
      .toHaveLength(1);
  });

  it('uses both ends of a payroll period and preserves protection when another batch remains', () => {
    const period = { ...november, batchCode: 'WEEK', periodEnd: '2026-12-05' };
    expect(findWeekdayLocks('2026-11-29', [sunday], [period])).toHaveLength(7);
    expect(findWeekdayLocks('2026-12-05', [], [period])).toEqual([
      { ...period, dayOfWeek: 6, lockedDate: '2026-12-05' },
    ]);
    expect(findWeekdayLocks('2026-11-29', [], [period, november])).toHaveLength(7);
    expect(findWeekdayLocks('2026-11-29', [], [november])).toHaveLength(1);
    expect(findWeekdayLocks('2026-11-29', [], [])).toEqual([]);
  });
});

describe('rate changes for open occurrences of one weekday', () => {
  const rate = (effectiveDate: string | null, dailyRate: string | null, dayOfWeek = 0) =>
    ({ effectiveDate, dailyRate, dayOfWeek });
  const period = (periodStart: string, periodEnd = periodStart) => ({ periodStart, periodEnd });

  it('preserves changes inside closed periods and resumes the edited rate even across future versions', () => {
    const history = [rate('2026-11-02', '100'), rate('2026-12-17', '90'), rate('2026-12-28', '110')];
    const plan = planWeekdayRates(0, '120', history, history, [period('2026-12-12', '2026-12-20')]);
    expect(plan.map(row => [row.effectiveDate, row.locked, row.dailyRate])).toEqual([
      ['2026-12-03', false, '120'], ['2026-12-13', true, '100'], ['2026-12-17', true, '90'],
      ['2026-12-27', false, '120'], ['2026-12-28', false, '120'],
    ]);
    expect(plan[0].shift).toBe(history[0]);
    expect(history[0].dailyRate).toBe('100');
  });

  it('merges overlapping locks, skips periods with no Sunday and leaves intervening Sundays open', () => {
    const periods = [
      period('2026-12-13', '2026-12-22'), period('2026-11-28', '2026-12-14'),
      period('2026-12-24', '2026-12-26'), period('2027-01-03'), period('2027-01-10'),
    ];
    const plan = planWeekdayRates(0, '120', [rate(null, '100')], [], periods);
    expect(plan.map(row => [row.effectiveDate, row.dailyRate])).toEqual([
      ['2026-12-03', '100'], ['2026-12-06', '100'], ['2026-12-27', '120'],
      ['2027-01-03', '100'], ['2027-01-17', '120'],
    ]);
  });

  it('selects the latest dated shift and highest tied id, keeping the separately recorded rate', () => {
    const shifts = [
      { ...rate(null, '15'), id: 9 }, { ...rate('2026-11-01', '50'), id: 4 },
      { ...rate('2026-11-01', '60'), id: 3 }, { ...rate('2026-12-05', '80', 6), id: 10 },
    ];
    const plan = planWeekdayRates(0, '120', shifts, [rate('2026-11-01', null)], [period('2026-12-06')]);
    expect(plan[0]).toMatchObject({ locked: true, dailyRate: null, shiftDailyRate: '50', shift: { id: 4 } });
    expect(plan.some(row => row.effectiveDate === '2026-12-05')).toBe(false);
  });

  it('preserves unknown historical amounts instead of copying a future value or treating them as default', () => {
    const shifts = [rate('2026-12-19', '99')];
    const history = [{ ...rate('2026-12-20', null), isActive: -1 }];
    const plan = planWeekdayRates(0, '120', shifts, history, [period('2026-12-13', '2026-12-20')]);
    expect(plan.find(row => row.effectiveDate === '2026-12-13')).toMatchObject({
      locked: true, dailyRate: undefined, shiftDailyRate: undefined,
    });
    expect(plan.find(row => row.effectiveDate === '2026-12-20')).toMatchObject({
      locked: true, dailyRate: undefined, shiftDailyRate: '99',
    });
  });

  it('stops at the last representable calendar date without inventing an open boundary', () => {
    const lastFriday = '9999-12-31';
    const periods = [period(lastFriday)];
    expect(planWeekdayRates(5, '120', [], [], periods, lastFriday)).toMatchObject([
      { effectiveDate: lastFriday, locked: true, dailyRate: undefined },
    ]);
    expect(planWeekdayRates(6, '120', [], [], periods, lastFriday)).toEqual([]);
  });
});
