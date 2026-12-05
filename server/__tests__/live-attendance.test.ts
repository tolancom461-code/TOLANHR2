import { describe, expect, it, vi } from 'vitest';
import { router } from '../_core/trpc';
import { createLiveAttendanceProcedures } from '../live-attendance/router';
import { buildLiveAttendanceReport, liveAttendanceDate } from '../live-attendance/service';
import { LiveAttendanceError, type LiveAttendanceSnapshot } from '../live-attendance/types';

vi.mock('../db', () => ({ getDb: vi.fn() }));

const date = '2026-12-01';
function snapshot(): LiveAttendanceSnapshot {
  return {
    groups: [{ id: 4, name: 'الزراعة', shiftRate: { status: 'amount', amount: '120.00' } },
      { id: 5, name: 'النظافة', shiftRate: { status: 'default' } },
      { id: 6, name: 'مجموعة فارغة', shiftRate: { status: 'unrecorded' } }],
    workers: [
      { id: 1, code: 'W1', name: 'عامل دخول', groupId: 4, status: 'active' },
      { id: 2, code: 'W2', name: 'عامل انصراف', groupId: 4, status: 'active' },
      { id: 3, code: 'W3', name: 'عامل استراحة', groupId: 5, status: 'active' },
      { id: 4, code: 'W4', name: 'عامل بلا حركة', groupId: 5, status: 'active' },
      { id: 5, code: 'W5', name: 'عامل بلا مجموعة', groupId: null, status: 'archived' },
    ],
    movements: [], directoryAvailable: true,
  };
}
function movement(id: string, workerId: number | null, eventType: LiveAttendanceSnapshot['movements'][number]['eventType'] = 'check_in',
  source: 'qr' | 'biometric' = 'biometric', eventTimeUtc = '2026-12-01T05:00:00.123456Z') {
  return { id, workerId, eventType, source, eventTimeUtc };
}

describe('daily source-evidence attendance', () => {
  it('counts a worker once across QR, biometric and repeated movements, including checkout-only and break-only workers', () => {
    const state = snapshot();
    state.movements = [movement('a', 1), movement('b', 1, 'check_out', 'qr'), movement('c', 2, 'check_out'),
      movement('d', 3, 'break_out'), movement('e', 3, 'break_in'), movement('f', 3, 'overtime_in'), movement('g', 3, 'overtime_out')];
    const result = buildLiveAttendanceReport(date, state);
    expect(result.summary).toMatchObject({ present: 3, workers: 5, movements: 7, unmatchedMovements: 0 });
    expect(result.groups.find(group => group.id === 4)).toMatchObject({ presentCount: 2, shiftRate: { status: 'amount', amount: '120.00' } });
    expect(result.groups.find(group => group.id === 5)?.presentCount).toBe(1);
    expect(result.groups.find(group => group.id === 5)?.workers.find(worker => worker.id === 4)).toMatchObject({ present: false, movements: [] });
  });

  it('uses the 04:40 Riyadh workday boundary and original event time, including microseconds', () => {
    const state = snapshot();
    state.movements = [movement('before', 1, 'check_in', 'qr', '2026-12-01T01:39:59.999999Z'),
      movement('start', 2, 'check_out', 'qr', '2026-12-01T01:40:00.000000Z'),
      movement('last', 3, 'break_in', 'biometric', '2026-12-02T01:39:59.999999Z'),
      movement('next', 4, 'check_in', 'qr', '2026-12-02T01:40:00.000000Z')];
    const result = buildLiveAttendanceReport(date, state);
    expect(result.summary.present).toBe(2);
    expect(result.summary.movements).toBe(2);
    expect(result.groups.flatMap(group => group.workers).filter(worker => worker.present).map(worker => worker.id).sort()).toEqual([2, 3]);
  });

  it('keeps both overnight workers on December 3 without counting their checkouts on December 4', () => {
    const state = snapshot();
    state.movements = [
      movement('first-in', 1, 'check_in', 'qr', '2026-12-03T13:30:00.000000Z'),
      movement('first-out', 1, 'check_out', 'qr', '2026-12-03T20:59:00.000000Z'),
      movement('second-in', 2, 'check_in', 'biometric', '2026-12-03T14:40:00.000000Z'),
      movement('second-out', 2, 'check_out', 'biometric', '2026-12-03T22:09:00.000000Z'),
    ];
    const original = JSON.stringify(state);
    expect(buildLiveAttendanceReport('2026-12-03', state).summary).toMatchObject({ present: 2, movements: 4 });
    expect(buildLiveAttendanceReport('2026-12-04', state).summary).toMatchObject({ present: 0, movements: 0 });
    expect(JSON.stringify(state)).toBe(original);
  });

  it('respects the historical 05:00 boundary and switches to 04:40 without gaps or overlap', () => {
    const state = snapshot();
    state.movements = [
      movement('before', 1, 'check_in', 'qr', '2026-09-16T01:59:59.999999Z'),
      movement('start', 2, 'check_out', 'qr', '2026-09-16T02:00:00.000000Z'),
      movement('last', 3, 'break_in', 'biometric', '2026-09-17T01:39:59.999999Z'),
      movement('next', 4, 'check_in', 'qr', '2026-09-17T01:40:00.000000Z'),
    ];
    const present = (workDate: string) => buildLiveAttendanceReport(workDate, state).groups
      .flatMap(group => group.workers).filter(worker => worker.present).map(worker => worker.id).sort();
    expect(present('2026-09-15')).toEqual([1]);
    expect(present('2026-09-16')).toEqual([2, 3]);
    expect(present('2026-09-17')).toEqual([4]);
  });

  it('keeps unknown and deleted worker references visible as unmatched, without inventing a worker or a group count', () => {
    const state = snapshot(); state.movements = [movement('a', null), movement('b', 999)];
    const result = buildLiveAttendanceReport(date, state);
    expect(result.summary).toMatchObject({ present: 0, workers: 5, unmatchedMovements: 2 });
  });

  it('keeps all group members, empty groups and ungrouped workers visible, including inactive workers with historical evidence', () => {
    const state = snapshot(); state.movements = [movement('a', 5)];
    const result = buildLiveAttendanceReport(date, state);
    expect(result.groups.find(group => group.id === 6)).toMatchObject({ presentCount: 0, workers: [] });
    expect(result.groups.find(group => group.id === null)).toMatchObject({ name: 'بدون مجموعة', presentCount: 1, shiftRate: null });
    expect(result.groups.flatMap(group => group.workers)).toHaveLength(5);
  });

  it('does not count a receipt twice and returns chronological movements without mutating the snapshot', () => {
    const state = snapshot();
    state.movements = [movement('b', 1, 'check_out', 'qr', '2026-12-01T12:00:00.000000Z'), movement('a', 1), movement('a', 1)];
    const original = JSON.stringify(state);
    const result = buildLiveAttendanceReport(date, state);
    expect(result.summary.movements).toBe(2);
    expect(result.groups.find(group => group.id === 4)?.workers[0].movements.map(item => item.id)).toEqual(['a', 'b']);
    expect(JSON.stringify(state)).toBe(original);
  });

  it('rejects impossible dates and accepts leap days', () => {
    for (const input of ['2026-02-29', '2026-04-31', '2026-13-01', '', '2026-12-01; DROP TABLE workers']) expect(() => liveAttendanceDate(input)).toThrow();
    expect(liveAttendanceDate('2028-02-29')).toBe('2028-02-29');
  });
});

function api(role: string | null) {
  const read = vi.fn(async (_date: string) => snapshot());
  const saveWorkerRate = vi.fn(async () => {});
  const load = vi.fn(async () => ({ read, saveWorkerRate }));
  const procedures = createLiveAttendanceProcedures(load);
  return { caller: router(procedures).createCaller({ user: role ? { id: 7, role } : null } as never), load, read, procedures };
}

describe('live report API', () => {
  it('permits existing attendance reviewers and denies other roles before touching storage', async () => {
    for (const role of ['admin_affairs', 'accountant', 'auditor', 'finance_manager', 'super_admin']) {
      const f = api(role); await f.caller.report({ date }); expect(f.read).toHaveBeenCalledWith(date);
    }
    for (const role of [null, 'guard', 'supervisor_tolan', 'data_entry', 'executive', 'operations_cost_accountant', 'unknown']) {
      const f = api(role); await expect(f.caller.report({ date })).rejects.toMatchObject({ code: role ? 'FORBIDDEN' : 'UNAUTHORIZED' });
      expect(f.load).not.toHaveBeenCalled();
    }
  });

  it('validates date and rejects unrequested fields before loading a database', async () => {
    const f = api('auditor');
    await expect(f.caller.report({ date: '2026-02-30' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(f.caller.report({ date, status: 'accepted' } as never)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(f.load).not.toHaveBeenCalled();
  });

  it('keeps report reads as a query and returns safe errors rather than showing unavailable data as zero', async () => {
    const f = api('accountant');
    expect(Object.keys(f.procedures)).toEqual(['report', 'saveWorkerRate']);
    expect(f.procedures.report._def.type).toBe('query');
    f.read.mockRejectedValueOnce(new Error('PRIVATE_DATABASE_CREDENTIAL'));
    const error = await f.caller.report({ date }).catch(error => error);
    expect(error.code).toBe('INTERNAL_SERVER_ERROR'); expect(error.message).not.toContain('PRIVATE');
    f.read.mockRejectedValueOnce(new LiveAttendanceError('LIVE_ATTENDANCE_DATABASE_MISMATCH'));
    await expect(f.caller.report({ date })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });
});
