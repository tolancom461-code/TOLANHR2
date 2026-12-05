import { describe, expect, it, vi } from 'vitest';
import { buildLiveAttendanceReport, liveWorkerAmount } from '../live-attendance/service';
import type { LiveAttendanceSnapshot } from '../live-attendance/types';

vi.mock('../db', () => ({ getDb: vi.fn() }));

const date = '2026-12-04';
const amount = (value: string) => ({ status: 'amount', amount: value });
function fixture(): LiveAttendanceSnapshot {
  return {
    groups: [{ id: 1, name: 'الزراعة', shiftRate: { status: 'amount', amount: '120.00' } }],
    workers: Array.from({ length: 5 }, (_, index) => ({
      id: index + 1, code: `W${index + 1}`, name: `عامل ${index + 1}`, groupId: 1, status: 'active',
    })),
    movements: Array.from({ length: 4 }, (_, index) => ({
      id: `event-${index}`, workerId: index + 1, source: 'qr' as const, eventType: 'check_in' as const,
      eventTimeUtc: '2026-12-04T12:00:00.000000Z',
    })),
    directoryAvailable: true, workerRatesAvailable: true, workerRateOverrides: [],
  };
}

describe('daily live report worker amounts', () => {
  it('changes only the chosen present worker from 120 to 150 and the group total from 480 to 510', () => {
    const state = fixture();
    expect(buildLiveAttendanceReport(date, state).groups[0].attendanceTotal).toEqual(amount('480.00'));
    state.workerRateOverrides = [{ workerId: 1, workDate: date, amount: '150' }];
    const original = JSON.stringify(state);
    const report = buildLiveAttendanceReport(date, state);
    const group = report.groups[0];
    expect(group.presentCount).toBe(4);
    expect(group.shiftRate).toEqual(amount('120.00'));
    expect(group.attendanceTotal).toEqual(amount('510.00'));
    expect(group.workers.find(worker => worker.id === 1)).toMatchObject({ dailyRate: amount('150.00'), rateOverride: '150.00' });
    for (const worker of group.workers.filter(worker => worker.id !== 1)) {
      expect(worker.dailyRate).toEqual(amount('120.00'));
      expect(worker.rateOverride).toBeNull();
    }
    expect(JSON.stringify(state)).toBe(original);
  });

  it('isolates an override to its exact work date', () => {
    const state = fixture();
    state.workerRateOverrides = [{ workerId: 1, workDate: date, amount: '150.00' }];
    state.movements.push({ ...state.movements[0], id: 'next-day', eventTimeUtc: '2026-12-05T12:00:00.000000Z' });
    const nextDay = buildLiveAttendanceReport('2026-12-05', state).groups[0];
    expect(nextDay.workers.find(worker => worker.id === 1)).toMatchObject({ dailyRate: amount('120.00'), rateOverride: null });
    expect(nextDay.attendanceTotal).toEqual(amount('120.00'));
    expect(buildLiveAttendanceReport(date, state).groups[0].attendanceTotal).toEqual(amount('510.00'));
  });

  it('retains a manual amount while other workers follow a changed group rate', () => {
    const state = fixture();
    state.workerRateOverrides = [{ workerId: 1, workDate: date, amount: '150.00' }];
    state.groups[0].shiftRate = { status: 'amount', amount: '160.00' };
    const group = buildLiveAttendanceReport(date, state).groups[0];
    expect(group.workers.find(worker => worker.id === 1)?.dailyRate).toEqual(amount('150.00'));
    expect(group.workers.find(worker => worker.id === 2)?.dailyRate).toEqual(amount('160.00'));
    expect(group.attendanceTotal).toEqual(amount('630.00'));
  });

  it('excludes absent workers from the total even when they have saved amounts', () => {
    const state = fixture();
    state.workerRateOverrides = [{ workerId: 5, workDate: date, amount: '999.99' }];
    expect(buildLiveAttendanceReport(date, state).groups[0].attendanceTotal).toEqual(amount('480.00'));
  });

  it('treats zero as an intentional override and sums cents without repeated movement charges', () => {
    const state = fixture();
    state.groups[0].shiftRate = { status: 'amount', amount: '120.35' };
    state.workerRateOverrides = [{ workerId: 1, workDate: date, amount: '0.00' }];
    state.movements.push({ ...state.movements[1], id: 'checkout', eventType: 'check_out' });
    const group = buildLiveAttendanceReport(date, state).groups[0];
    expect(group.presentCount).toBe(4);
    expect(group.attendanceTotal).toEqual(amount('361.05'));
    expect(group.workers.find(worker => worker.id === 1)).toMatchObject({ dailyRate: amount('0.00'), rateOverride: '0.00' });
  });

  it('uses the group amount again when the override has been removed', () => {
    const state = fixture();
    state.workerRateOverrides = [{ workerId: 1, workDate: date, amount: '150.00' }];
    expect(buildLiveAttendanceReport(date, state).groups[0].attendanceTotal).toEqual(amount('510.00'));
    state.workerRateOverrides = [];
    expect(buildLiveAttendanceReport(date, state).groups[0].attendanceTotal).toEqual(amount('480.00'));
  });

  it('does not show a partial total as complete when a present worker has no documented amount', () => {
    const state = fixture();
    state.groups[0].shiftRate = { status: 'unrecorded' };
    state.workerRateOverrides = [{ workerId: 1, workDate: date, amount: '150.00' }];
    expect(buildLiveAttendanceReport(date, state).groups[0].attendanceTotal).toEqual({ status: 'unrecorded' });
    state.workerRateOverrides = [1, 2, 3, 4].map(workerId => ({ workerId, workDate: date, amount: '150.00' }));
    expect(buildLiveAttendanceReport(date, state).groups[0].attendanceTotal).toEqual(amount('600.00'));
  });

  it('returns zero for an empty group with a known rate and keeps missing migration read-only', () => {
    const state = fixture();
    state.movements = [];
    delete state.workerRatesAvailable;
    const report = buildLiveAttendanceReport(date, state);
    expect(report.groups[0].attendanceTotal).toEqual(amount('0.00'));
    expect(report.workerRatesAvailable).toBe(false);
  });
});

describe('manual amount validation', () => {
  it.each([['0', '0.00'], ['150', '150.00'], ['120.3', '120.30'], ['120.35', '120.35'], ['99999999.99', '99999999.99']])(
    'normalizes %s without accepting excess precision', (value, expected) => {
      expect(liveWorkerAmount(value)).toBe(expected);
    },
  );
  it.each(['', '-1', '1.001', '100000000', 'NaN', 'Infinity', '1e2', ' 120 ', '120.', '01', '١٢٠', '1; DROP TABLE workers'])(
    'rejects invalid amount %s', value => {
      expect(() => liveWorkerAmount(value)).toThrow('LIVE_ATTENDANCE_INVALID_AMOUNT');
    },
  );
});
