import { describe, expect, it, vi } from 'vitest';
import { router } from '../_core/trpc';
import { createLiveAttendanceProcedures } from '../live-attendance/router';
import { LiveAttendanceError, type LiveAttendanceSnapshot } from '../live-attendance/types';

vi.mock('../db', () => ({ getDb: vi.fn() }));

const input = { date: '2026-12-03', workerId: 12, amount: '150.00', expectedAmount: null };
function api(role: string | null) {
  const saveWorkerRate = vi.fn(async () => {});
  const read = vi.fn(async (): Promise<LiveAttendanceSnapshot> => ({ groups: [], workers: [], movements: [], directoryAvailable: true }));
  const load = vi.fn(async () => ({ read, saveWorkerRate }));
  return { caller: router(createLiveAttendanceProcedures(load)).createCaller({ user: role ? { id: 7, role } : null } as never), load, saveWorkerRate };
}

describe('live report worker rate API', () => {
  it('allows attendance editors and derives the actor from the signed-in user', async () => {
    for (const role of ['admin_affairs', 'super_admin']) {
      const f = api(role);
      await expect(f.caller.saveWorkerRate(input)).resolves.toEqual({ success: true });
      expect(f.saveWorkerRate).toHaveBeenCalledWith(input, 7);
    }
  });

  it('denies read-only reviewers and other roles before loading storage', async () => {
    for (const role of [null, 'accountant', 'auditor', 'finance_manager', 'guard', 'data_entry', 'executive', 'unknown']) {
      const f = api(role);
      await expect(f.caller.saveWorkerRate(input)).rejects.toMatchObject({ code: role ? 'FORBIDDEN' : 'UNAUTHORIZED' });
      expect(f.load).not.toHaveBeenCalled();
    }
  });

  it('validates dates, money, worker IDs and unexpected fields before loading storage', async () => {
    for (const invalid of [
      { ...input, date: '2026-02-30' },
      { ...input, workerId: 0 },
      { ...input, workerId: 1.5 },
      { ...input, amount: '-1' },
      { ...input, amount: '100000000' },
      { ...input, amount: '12.345' },
      { ...input, expectedAmount: '-1' },
      { ...input, actorId: 99 },
    ]) {
      const f = api('super_admin');
      await expect(f.caller.saveWorkerRate(invalid)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(f.load).not.toHaveBeenCalled();
    }
  });

  it('accepts a zero amount and an explicit reset to the group rate', async () => {
    const f = api('admin_affairs');
    await f.caller.saveWorkerRate({ ...input, amount: '0' });
    await f.caller.saveWorkerRate({ ...input, amount: null, expectedAmount: '150' });
    expect(f.saveWorkerRate).toHaveBeenNthCalledWith(1, { ...input, amount: '0' }, 7);
    expect(f.saveWorkerRate).toHaveBeenNthCalledWith(2, { ...input, amount: null, expectedAmount: '150' }, 7);
  });

  it('maps stale changes and unavailable storage to fixed errors without leaking database details', async () => {
    const f = api('admin_affairs');
    f.saveWorkerRate.mockRejectedValueOnce(new LiveAttendanceError('LIVE_ATTENDANCE_WORKER_RATE_CONFLICT'));
    await expect(f.caller.saveWorkerRate(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    f.saveWorkerRate.mockRejectedValueOnce(new LiveAttendanceError('LIVE_ATTENDANCE_WORKER_RATES_SCHEMA_NOT_READY'));
    await expect(f.caller.saveWorkerRate(input)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    f.saveWorkerRate.mockRejectedValueOnce(new LiveAttendanceError('LIVE_ATTENDANCE_WORKER_NOT_PRESENT'));
    await expect(f.caller.saveWorkerRate(input)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    f.saveWorkerRate.mockRejectedValueOnce(new Error('PRIVATE_DATABASE_CREDENTIAL'));
    const error = await f.caller.saveWorkerRate(input).catch(error => error);
    expect(error.code).toBe('INTERNAL_SERVER_ERROR');
    expect(error.message).not.toContain('PRIVATE');
  });
});
