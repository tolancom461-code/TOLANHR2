import { riyadhCalendarBounds } from '../attendance-source-review/validation';
import { getAdministrativeDayRange } from '../attendance-logic';
import { LiveAttendanceError, type LiveAttendanceReport, type LiveAttendanceSnapshot, type LiveWorker } from './types';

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

/** Presence is source evidence, independent of movement type and processing outcome. */
export function buildLiveAttendanceReport(date: string, snapshot: LiveAttendanceSnapshot): LiveAttendanceReport {
  liveAttendanceDate(date);
  const bounds = getAdministrativeDayRange(date);
  const lower = bounds.start.getTime();
  const upper = bounds.endExclusive.getTime();
  const groups = new Map<number | null, LiveAttendanceReport['groups'][number]>();
  for (const group of snapshot.groups) groups.set(group.id, { ...group, presentCount: 0, workers: [] });
  const workers = new Map<number, LiveWorker>();
  for (const worker of snapshot.workers) {
    const groupId = worker.groupId !== null && groups.has(worker.groupId) ? worker.groupId : null;
    if (!groups.has(groupId)) groups.set(null, { id: null, name: 'بدون مجموعة', shiftRate: null, presentCount: 0, workers: [] });
    const item: LiveWorker = { id: worker.id, code: worker.code, name: worker.name, status: worker.status, present: false, movements: [] };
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
    group.workers.sort((a, b) => Number(b.present) - Number(a.present) || compareNames(a, b));
    for (const worker of group.workers) worker.movements.sort((a, b) => a.eventTimeUtc.localeCompare(b.eventTimeUtc) || a.id.localeCompare(b.id));
  }
  return {
    date, generatedAtUtc: new Date().toISOString(), directoryAvailable: snapshot.directoryAvailable,
    summary: { groups: items.length, workers: workers.size, present: Array.from(workers.values()).filter(worker => worker.present).length,
      movements: seen.size, unmatchedMovements },
    groups: items,
  };
}
