import { riyadhCalendarBounds } from '../attendance-source-review/validation';
import { getAdministrativeDayRange } from '../attendance-logic';
import { LiveAttendanceError, type LiveAttendanceReport, type LiveAttendanceSnapshot, type LiveWorker, type ShiftDailyRate } from './types';

/** Validate the selected work date without changing the program's day boundary. */
export function liveAttendanceDate(value: string): string {
  try {
    if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) throw new Error();
    riyadhCalendarBounds(value, value);
    return value;
  } catch {
    throw new LiveAttendanceError('LIVE_ATTENDANCE_INVALID_DATE');
  }
}

/** Display-only worker amounts use the same two-decimal range as the stored rate. */
export function liveWorkerAmount(value: string): string {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,7})(?:\.\d{1,2})?$/.test(value)) {
    throw new LiveAttendanceError('LIVE_ATTENDANCE_INVALID_AMOUNT');
  }
  const [whole, fraction = ''] = value.split('.');
  return `${whole}.${fraction.padEnd(2, '0')}`;
}

function attendanceTotal(group: LiveAttendanceReport['groups'][number]): ShiftDailyRate | null {
  const present = group.workers.filter(worker => worker.present);
  if (!present.length) return group.shiftRate?.status === 'amount' ? { status: 'amount', amount: '0.00' } : group.shiftRate;
  let cents = 0;
  for (const worker of present) {
    if (worker.dailyRate?.status !== 'amount') return worker.dailyRate;
    cents += Math.round(Number(worker.dailyRate.amount) * 100);
  }
  return { status: 'amount', amount: (cents / 100).toFixed(2) };
}

/** Presence is source evidence, independent of movement type and processing outcome. */
export function buildLiveAttendanceReport(date: string, snapshot: LiveAttendanceSnapshot): LiveAttendanceReport {
  liveAttendanceDate(date);
  const bounds = getAdministrativeDayRange(date);
  const lower = bounds.start.getTime();
  const upper = bounds.endExclusive.getTime();
  const groups = new Map<number | null, LiveAttendanceReport['groups'][number]>();
  for (const group of snapshot.groups) groups.set(group.id, { ...group, attendanceTotal: null, presentCount: 0, workers: [] });
  const overrides = new Map((snapshot.workerRateOverrides ?? []).filter(row => row.workDate === date)
    .map(row => [row.workerId, liveWorkerAmount(row.amount)]));
  const workers = new Map<number, LiveWorker>();
  for (const worker of snapshot.workers) {
    const groupId = worker.groupId !== null && groups.has(worker.groupId) ? worker.groupId : null;
    if (!groups.has(groupId)) groups.set(null, { id: null, name: 'بدون مجموعة', shiftRate: null, attendanceTotal: null, presentCount: 0, workers: [] });
    const rateOverride = overrides.get(worker.id) ?? null;
    const item: LiveWorker = { id: worker.id, code: worker.code, name: worker.name, status: worker.status, present: false, movements: [],
      rateOverride, dailyRate: rateOverride === null ? groups.get(groupId)!.shiftRate : { status: 'amount', amount: rateOverride } };
    workers.set(item.id, item);
    groups.get(groupId)!.workers.push(item);
  }
  let unmatchedMovements = 0;
  const seen = new Set<string>();
  for (const movement of snapshot.movements) {
    const instant = Date.parse(movement.eventTimeUtc);
    if (!Number.isFinite(instant) || instant < lower || instant >= upper || seen.has(movement.id)) continue;
    seen.add(movement.id);
    const worker = movement.workerId === null ? undefined : workers.get(movement.workerId);
    if (!worker) { unmatchedMovements++; continue; }
    worker.present = true;
    worker.movements.push({ id: movement.id, source: movement.source, eventType: movement.eventType, eventTimeUtc: movement.eventTimeUtc });
  }
  const compareNames = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, 'ar', { numeric: true });
  const items = Array.from(groups.values()).sort((a, b) => a.id === null ? 1 : b.id === null ? -1 : compareNames(a, b));
  for (const group of items) {
    group.presentCount = group.workers.filter(worker => worker.present).length;
    group.attendanceTotal = attendanceTotal(group);
    group.workers.sort((a, b) => Number(b.present) - Number(a.present) || compareNames(a, b));
    for (const worker of group.workers) worker.movements.sort((a, b) => a.eventTimeUtc.localeCompare(b.eventTimeUtc) || a.id.localeCompare(b.id));
  }
  return {
    date, generatedAtUtc: new Date().toISOString(), directoryAvailable: snapshot.directoryAvailable,
    workerRatesAvailable: snapshot.workerRatesAvailable ?? false,
    summary: { groups: items.length, workers: workers.size, present: Array.from(workers.values()).filter(worker => worker.present).length,
      movements: seen.size, unmatchedMovements },
    groups: items,
  };
}
