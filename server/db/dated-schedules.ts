import { and, desc, eq, isNull, lte, or } from 'drizzle-orm';
import { groupSchedules } from '../../drizzle/schema';
import { RIYADH_TIME_ZONE } from '../../shared/attendance-time';
import type { DatabaseReadExecutor } from './connection';

export function scheduleToday() {
  return new Date().toLocaleDateString('en-CA', { timeZone: RIYADH_TIME_ZONE });
}

export function scheduleEffectiveBy(date: string) {
  return or(isNull(groupSchedules.effectiveDate), lte(groupSchedules.effectiveDate, date));
}

export async function readActiveShift(db: DatabaseReadExecutor, groupId: number, date: string) {
  const weekday = new Date(date + 'T00:00:00Z').getUTCDay();
  const [row] = await db.select().from(groupSchedules)
    .where(and(eq(groupSchedules.groupId, groupId), eq(groupSchedules.dayOfWeek, weekday), scheduleEffectiveBy(date)))
    .orderBy(desc(groupSchedules.effectiveDate), desc(groupSchedules.id)).limit(1);
  // An inactive revision supersedes a previously active shift too.
  return row?.isActive ? row : undefined;
}

type Version = { effectiveDate: string | null; dayOfWeek: number };
type Period = { batchCode: string; periodStart: string; periodEnd: string; status: string | null };

function weekdayDate(from: string, weekday: number, strictlyAfter = false) {
  const date = new Date(from + 'T00:00:00Z');
  const offset = (weekday - date.getUTCDay() + 7) % 7;
  date.setUTCDate(date.getUTCDate() + (strictlyAfter && !offset ? 7 : offset));
  return date.getUTCFullYear() > 9999 ? undefined : date.toISOString().slice(0, 10);
}

/** A change to one weekday applies until (but not including) its next revision. */
export function findWeekdayLocks(effectiveDate: string, versions: Version[], periods: Period[]) {
  const locks: Array<Period & { dayOfWeek: number; lockedDate: string }> = [];
  for (let dayOfWeek = 0; dayOfWeek < 7; dayOfWeek++) {
    const next = versions.filter(row => row.dayOfWeek === dayOfWeek && row.effectiveDate && row.effectiveDate > effectiveDate)
      .map(row => row.effectiveDate!).sort()[0];
    for (const period of periods) {
      const first = effectiveDate > period.periodStart ? effectiveDate : period.periodStart;
      if (first > period.periodEnd || (next && first >= next)) continue;
      const lockedDate = weekdayDate(first, dayOfWeek);
      if (lockedDate && lockedDate <= period.periodEnd && (!next || lockedDate < next)) {
        locks.push({ ...period, dayOfWeek, lockedDate });
        break;
      }
    }
  }
  return locks;
}

type RateVersion = Version & { id?: number; dailyRate: string | null; isActive?: number | null };
type PayrollCoverage = Pick<Period, 'periodStart' | 'periodEnd'>;
export const WEEKLY_RATE_START = '2026-12-03';

function versionsByDate<T extends RateVersion>(rows: T[], weekday: number, start: string) {
  const versions = new Map<string, T>();
  for (const row of rows) {
    if (row.dayOfWeek !== weekday) continue;
    // Carry the latest eligible baseline into the start date. Undated rows sort last.
    const date = row.effectiveDate && row.effectiveDate > start ? row.effectiveDate : start;
    const current = versions.get(date);
    if (!current || (row.effectiveDate ?? '') > (current.effectiveDate ?? '') ||
        (row.effectiveDate === current.effectiveDate && (row.id ?? 0) > (current.id ?? 0))) {
      versions.set(date, row);
    }
  }
  return versions;
}

/** Merge coverage in weekday occurrences. A gap matters only if it contains that weekday. */
function weekdayCoverage(weekday: number, periods: PayrollCoverage[], start: string) {
  const windows: Array<{ first: string; after: string | undefined }> = [];
  for (const period of [...periods].sort((a, b) => a.periodStart.localeCompare(b.periodStart))) {
    const first = weekdayDate(period.periodStart > start ? period.periodStart : start, weekday);
    if (!first || first > period.periodEnd) continue;
    const after = weekdayDate(period.periodEnd, weekday, true);
    const previous = windows[windows.length - 1];
    if (previous && (!previous.after || previous.after >= first)) {
      if (previous.after && (!after || after > previous.after)) previous.after = after;
    } else {
      windows.push({ first, after });
    }
  }
  return windows;
}

/** Plan open-day rate changes against the original shift and rate timelines. */
export function planWeekdayRates<S extends RateVersion, R extends RateVersion>(
  dayOfWeek: number, desiredRate: string | null, shifts: S[], rates: R[],
  periods: PayrollCoverage[], startDate = WEEKLY_RATE_START,
) {
  const shiftVersions = versionsByDate(shifts, dayOfWeek, startDate);
  const rateVersions = versionsByDate(rates, dayOfWeek, startDate);
  const windows = weekdayCoverage(dayOfWeek, periods, startDate);
  const dates = new Set([startDate, ...Array.from(shiftVersions.keys()), ...Array.from(rateVersions.keys())]);
  for (const window of windows) {
    dates.add(window.first);
    if (window.after) dates.add(window.after);
  }

  let shift: S | undefined;
  let rate: R | undefined;
  let index = 0;
  const plan = [];
  for (const effectiveDate of Array.from(dates).sort()) {
    const occurrence = weekdayDate(effectiveDate, dayOfWeek);
    if (!occurrence) break;
    while (windows[index]?.after && windows[index].after! <= occurrence) index++;
    const locked = Boolean(windows[index] && windows[index].first <= occurrence);
    shift = shiftVersions.get(effectiveDate) ?? shift;
    rate = rateVersions.get(effectiveDate) ?? rate;
    // A recorded null means "default". A -1 marker means the old amount is unknown.
    const priorRate = rate?.isActive === -1 ? undefined : (rate ?? shift)?.dailyRate;
    plan.push({
      effectiveDate, locked, shift, rate,
      shiftDailyRate: locked ? shift?.dailyRate : desiredRate,
      dailyRate: locked ? priorRate : desiredRate,
    });
  }
  return plan;
}
