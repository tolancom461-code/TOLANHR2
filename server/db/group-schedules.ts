import { desc, eq } from 'drizzle-orm';
import { groups, groupSchedules, groupScheduleRateHistory } from '../../drizzle/schema';
import { getDb, type DatabaseReadExecutor } from './connection';
import { findWeekdayLocks, planWeekdayRates, scheduleToday, WEEKLY_RATE_START } from './dated-schedules';
import { recalculateGroupFinanceForOpenPeriods } from './recalculation';
import { payrollPeriodsForSchedule as payrollPeriods } from './payroll-batch-groups';

type ExpectedShift = { startTime: string; endTime: string; requiredHours: number; isActive: boolean; dailyRate: string | null };
export type WeeklyShift = {
  dayOfWeek: number; startTime: string; endTime: string; requiredHours: number; isActive: boolean; dailyRate?: string;
  expected?: ExpectedShift | null;
  expectedDailyRate?: string | null;
};
type ShiftVersion = typeof groupSchedules.$inferSelect;
type RateVersion = typeof groupScheduleRateHistory.$inferSelect;
type ScheduleWriter = Pick<NonNullable<Awaited<ReturnType<typeof getDb>>>, 'select' | 'insert' | 'update'>;
type Change = { effectiveDate: string; schedules: WeeklyShift[] };

export class ScheduleWriteError extends Error {
  constructor(readonly code: 'CONFLICT' | 'NOT_FOUND' | 'BAD_REQUEST', message: string) {
    super(message);
  }
}

async function scheduleDb() {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  return db;
}

function groupVersions(db: DatabaseReadExecutor, groupId?: number) {
  return db.select().from(groupSchedules)
    .where(groupId === undefined ? undefined : eq(groupSchedules.groupId, groupId))
    .orderBy(desc(groupSchedules.effectiveDate), desc(groupSchedules.id));
}

export async function getGroupSchedules(groupId?: number) {
  return groupVersions(await scheduleDb(), groupId);
}

function groupRates(db: DatabaseReadExecutor, groupId: number) {
  return db.select().from(groupScheduleRateHistory).where(eq(groupScheduleRateHistory.groupId, groupId))
    .orderBy(desc(groupScheduleRateHistory.effectiveDate));
}

export async function getScheduleEditorState(groupId: number, date: string) {
  const db = await scheduleDb();
  const [versions, history, periods] = await Promise.all([
    groupVersions(db, groupId), groupRates(db, groupId), payrollPeriods(db, groupId, date),
  ]);
  const rates = new Map<number, RateVersion>();
  for (const row of history) {
    if (row.isActive !== -1 && !rates.has(row.dayOfWeek)) rates.set(row.dayOfWeek, row);
  }
  const displayedRates = Array.from({ length: 7 }, (_, dayOfWeek) => {
    const recorded = rates.get(dayOfWeek);
    const configured = versions.find(row => row.dayOfWeek === dayOfWeek && (!row.effectiveDate || row.effectiveDate <= date))
      ?? versions.find(row => row.dayOfWeek === dayOfWeek);
    return { dayOfWeek, dailyRate: recorded ? recorded.dailyRate : configured?.dailyRate ?? null };
  });
  return {
    startDate: WEEKLY_RATE_START,
    rateHistoryDays: Array.from(new Set(history.filter(row => row.effectiveDate >= WEEKLY_RATE_START).map(row => row.dayOfWeek))),
    rates: displayedRates,
    locks: findWeekdayLocks(date, versions, periods),
  };
}

export async function getScheduleWeekdayLocks(groupId: number, date: string) {
  const db = await scheduleDb();
  const [versions, periods] = await Promise.all([groupVersions(db, groupId), payrollPeriods(db, groupId, date)]);
  return findWeekdayLocks(date, versions, periods);
}

export async function checkScheduleDateConflict(groupId: number, date: string) {
  const periods = await payrollPeriods(await scheduleDb(), groupId, date);
  return periods.find(period => period.periodStart <= date) ?? null;
}

export async function getEarliestSafeEffectiveDate(groupId: number) {
  const periods = await payrollPeriods(await scheduleDb(), groupId, scheduleToday());
  if (!periods.length) return scheduleToday();
  const latest = periods.reduce((end, period) => period.periodEnd > end ? period.periodEnd : end, '');
  const nextDate = new Date(latest + 'T00:00:00Z');
  nextDate.setUTCDate(nextDate.getUTCDate() + 1);
  return nextDate.toISOString().slice(0, 10);
}

function sameRate(a: string | null, b: string | null) {
  return a === null || b === null ? a === b : Number(a) === Number(b);
}

function matchesShift(row: ShiftVersion | undefined, value: ExpectedShift | null) {
  if (!row || !value) return !row && !value;
  return row.startTime === value.startTime && row.endTime === value.endTime &&
    Number(row.requiredHours) === value.requiredHours && Boolean(row.isActive) === value.isActive &&
    sameRate(row.dailyRate, value.dailyRate);
}

function matchesTiming(row: ShiftVersion | undefined, shift: WeeklyShift) {
  return row && row.startTime === shift.startTime && row.endTime === shift.endTime &&
    Number(row.requiredHours) === shift.requiredHours && Boolean(row.isActive) === shift.isActive;
}

async function putShift(db: ScheduleWriter, rows: ShiftVersion[], groupId: number, dayOfWeek: number,
  effectiveDate: string, fields: Pick<ShiftVersion, 'startTime' | 'endTime' | 'requiredHours' | 'dailyRate' | 'isActive'>) {
  const index = rows.findIndex(row => row.dayOfWeek === dayOfWeek && row.effectiveDate === effectiveDate);
  const previous = rows[index];
  if (previous && previous.startTime === fields.startTime && previous.endTime === fields.endTime &&
      Number(previous.requiredHours) === Number(fields.requiredHours) && previous.isActive === fields.isActive &&
      sameRate(previous.dailyRate, fields.dailyRate)) return false;
  if (previous) {
    await db.update(groupSchedules).set(fields).where(eq(groupSchedules.id, previous.id));
    rows[index] = { ...previous, ...fields };
  } else {
    const [result] = await db.insert(groupSchedules).values({ groupId, dayOfWeek, effectiveDate, ...fields });
    rows.unshift({ id: result.insertId, groupId, dayOfWeek, effectiveDate, createdAt: '', updatedAt: '', ...fields });
  }
  return true;
}

async function putRate(db: ScheduleWriter, rows: RateVersion[], fields: RateVersion) {
  const index = rows.findIndex(row => row.dayOfWeek === fields.dayOfWeek && row.effectiveDate === fields.effectiveDate);
  if (index >= 0 && rows[index].isActive === fields.isActive && sameRate(rows[index].dailyRate, fields.dailyRate)) return false;
  await db.insert(groupScheduleRateHistory).values(fields)
    .onDuplicateKeyUpdate({ set: { dailyRate: fields.dailyRate, isActive: fields.isActive } });
  if (index >= 0) rows[index] = fields;
  else rows.unshift(fields);
  return true;
}

async function writeRevisions(groupId: number, buildChange: (rows: ShiftVersion[]) => Change, openDayRates = false) {
  const db = await scheduleDb();
  return db.transaction(async tx => {
    // Payroll creation locks this same group before snapshotting its covered period.
    const [group] = await tx.select({ id: groups.id }).from(groups).where(eq(groups.id, groupId)).for('update');
    if (!group) throw new ScheduleWriteError('NOT_FOUND', 'المجموعة غير موجودة');
    const versions = await groupVersions(tx, groupId).for('update');
    const { effectiveDate, schedules } = buildChange(versions);
    const rates = await groupRates(tx, groupId).for('update');
    const fromDate = openDayRates && effectiveDate > WEEKLY_RATE_START ? WEEKLY_RATE_START : effectiveDate;
    const periods = await payrollPeriods(tx, groupId, fromDate);
    const locks = findWeekdayLocks(effectiveDate, versions, periods);
    let count = 0;
    for (const shift of schedules) {
      const { dayOfWeek, startTime, endTime } = shift;
      const dailyRate = shift.dailyRate ?? null;
      const isActive = Number(shift.isActive);
      const previous = versions.find(row => row.dayOfWeek === dayOfWeek &&
        (row.effectiveDate === null || row.effectiveDate <= effectiveDate));
      const rate = rates.find(row => row.dayOfWeek === dayOfWeek && row.effectiveDate <= effectiveDate);
      const timingChanged = !matchesTiming(previous, shift);
      const configured = rates.find(row => row.dayOfWeek === dayOfWeek && row.isActive !== -1);
      const legacy = previous ?? versions.find(row => row.dayOfWeek === dayOfWeek);
      const configuredRate = configured ? configured.dailyRate : legacy?.dailyRate ?? null;
      const rateChanged = !sameRate(configuredRate, dailyRate);
      const lock = locks.find(row => row.dayOfWeek === dayOfWeek);
      if (lock && ((timingChanged && (!openDayRates || previous)) ||
          (!openDayRates && !matchesShift(previous, { ...shift, dailyRate })))) throw new ScheduleWriteError('CONFLICT',
        `تعديل الوردية يؤثر على يوم ${lock.lockedDate} المشمول بدفعة الرواتب ${lock.batchCode}.`);
      if (lock && !openDayRates) continue;
      if ((timingChanged || rateChanged) && shift.expected !== undefined && !matchesShift(previous, shift.expected)) {
        throw new ScheduleWriteError('CONFLICT', 'عُدّلت بيانات الوردية منذ فتح الصفحة. راجع القيم الحالية ثم أعد الحفظ.');
      }
      if (openDayRates && rateChanged && shift.expectedDailyRate !== undefined && !sameRate(configuredRate, shift.expectedDailyRate)) {
        throw new ScheduleWriteError('CONFLICT', 'عُدّل مبلغ الوردية منذ فتح الصفحة. راجع المبلغ الحالي ثم أعد الحفظ.');
      }
      if (!openDayRates && matchesShift(previous, { ...shift, dailyRate }) && rate &&
          rate.isActive === isActive && sameRate(rate.dailyRate, dailyRate)) continue;
      let changed = false;
      if ((timingChanged && (!openDayRates || !lock)) || !openDayRates) {
        changed = await putShift(tx, versions, groupId, dayOfWeek, effectiveDate, {
          startTime, endTime, requiredHours: shift.requiredHours.toFixed(2),
          dailyRate: openDayRates && previous ? previous.dailyRate : dailyRate, isActive,
        });
      }
      if (openDayRates) {
        const plan = planWeekdayRates(dayOfWeek, dailyRate, versions, rates, periods);
        const initialShift = !previous && timingChanged ? {
          startTime, endTime, requiredHours: shift.requiredHours.toFixed(2), isActive,
        } : undefined;
        const lastUnknownShift = plan.filter(point => point.locked && !point.shift).pop()?.effectiveDate;
        for (const point of plan) {
          // Retain absence of an undocumented shift on covered days. New times
          // start after those days so a later lookup cannot fall back through them.
          const canInitialize = point.effectiveDate >= effectiveDate &&
            (!lastUnknownShift || point.effectiveDate > lastUnknownShift);
          const source = point.shift ?? (canInitialize ? initialShift : undefined);
          if (source) {
            changed = await putShift(tx, versions, groupId, dayOfWeek, point.effectiveDate, {
              startTime: source.startTime, endTime: source.endTime, requiredHours: source.requiredHours,
              dailyRate: point.shiftDailyRate ?? null,
              isActive: source.isActive,
            }) || changed;
          }
          const active = point.dailyRate === undefined ? -1 : Number(Boolean(point.locked && point.rate
            ? point.rate.isActive : point.shift ? point.shift.isActive : point.rate ? point.rate.isActive : shift.isActive));
          changed = await putRate(tx, rates, { groupId, dayOfWeek, effectiveDate: point.effectiveDate,
            dailyRate: point.dailyRate ?? null, isActive: active }) || changed;
        }
      } else {
        changed = await putRate(tx, rates, { groupId, dayOfWeek, effectiveDate, dailyRate, isActive }) || changed;
      }
      if (changed) count++;
    }
    return { success: true, count };
  }, { isolationLevel: 'read committed' });
}

export function saveWeeklySchedules(groupId: number, schedules: WeeklyShift[], effectiveDate = WEEKLY_RATE_START) {
  if (effectiveDate < WEEKLY_RATE_START) throw new ScheduleWriteError('BAD_REQUEST', 'بداية مبالغ الورديات هي 3 ديسمبر 2026.');
  return writeRevisions(groupId, () => ({ effectiveDate, schedules }), true);
}

export async function updateGroupSchedule(id: number, startTime?: string, endTime?: string, requiredHours?: number, effectiveDate?: string) {
  const db = await scheduleDb();
  const [owner] = await db.select({ groupId: groupSchedules.groupId }).from(groupSchedules).where(eq(groupSchedules.id, id));
  if (!owner) throw new ScheduleWriteError('NOT_FOUND', 'الوردية غير موجودة');
  if (startTime === undefined && endTime === undefined && requiredHours === undefined && effectiveDate === undefined) {
    throw new ScheduleWriteError('BAD_REQUEST', 'لم يتم تحديد بيانات للتعديل');
  }
  const result = await writeRevisions(owner.groupId, versions => {
    const row = versions.find(version => version.id === id);
    if (!row) throw new ScheduleWriteError('NOT_FOUND', 'الوردية غير موجودة');
    const date = effectiveDate ?? row.effectiveDate ?? scheduleToday();
    // Use values already in force at the target date for fields the caller omitted.
    const current = versions.find(version => version.dayOfWeek === row.dayOfWeek &&
      (version.effectiveDate === null || version.effectiveDate <= date)) ?? row;
    return { effectiveDate: date, schedules: [{
      dayOfWeek: row.dayOfWeek, startTime: startTime ?? current.startTime, endTime: endTime ?? current.endTime,
      requiredHours: requiredHours ?? Number(current.requiredHours), isActive: Boolean(current.isActive),
      dailyRate: current.dailyRate ?? undefined,
    }] };
  });
  if (result.count) {
    try { await recalculateGroupFinanceForOpenPeriods(owner.groupId); }
    catch (error) { console.error('[Schedule Updated] Recalculation failed', error); }
  }
  return result;
}


