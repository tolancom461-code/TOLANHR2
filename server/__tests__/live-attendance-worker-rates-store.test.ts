import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'mysql2/promise';
import { createMysqlLiveAttendanceStore } from '../live-attendance/mysql-store';

vi.mock('../db', () => ({ getDb: vi.fn() }));
vi.mock('../attendance-source-inbox/mysql-store', () => ({
  createMysqlAttendanceSourceInboxStore: () => ({ assertReady: vi.fn(async () => {}) }),
}));

function database(options: { available?: boolean; present?: boolean; currentAmount?: string } = {}) {
  const stored = new Map<string, string>();
  if (options.currentAmount !== undefined) stored.set('12:2026-12-03', options.currentAmount);
  const connection = {
    query: vi.fn(async (sql: string) => {
      if (sql === 'SELECT DATABASE() AS database_name') return [[{ database_name: 'test_attendance' }]];
      if (sql.startsWith('SELECT id,name FROM')) return [[{ id: 4, name: 'الزراعة' }]];
      if (sql.startsWith('SELECT id,code,full_name')) return [[{ id: 12, code: 'W12', full_name: 'عامل', group_id: 4, status: 'active' }]];
      return [[]];
    }),
    execute: vi.fn(async (sql: string, values: unknown[] = []) => {
      if (sql.includes('information_schema.TABLES')) return [options.available === false ? [] : [{ name: 'live_attendance_worker_rates' }]];
      if (sql.startsWith('SELECT worker_id,amount')) return [Array.from(stored).flatMap(([key, amount]) => {
        const [worker, date] = key.split(':');
        return date === values[0] ? [{ worker_id: Number(worker), amount }] : [];
      })];
      if (sql.startsWith('WITH ctx')) return [options.present === false ? [] : [{ id: 'receipt', source: 'qr', event_type: 'check_out', resolved_worker_id: 12, event_iso: '2026-12-03T22:09:00.000000Z' }]];
      if (sql.startsWith('SELECT id FROM workers')) return [[{ id: 12 }]];
      if (sql.startsWith('SELECT amount FROM')) {
        const amount = stored.get(`${values[0]}:${values[1]}`);
        return [amount === undefined ? [] : [{ amount }]];
      }
      if (sql.startsWith('INSERT INTO live_attendance_worker_rates')) stored.set(`${values[0]}:${values[1]}`, String(values[2]));
      if (sql.startsWith('DELETE FROM live_attendance_worker_rates')) stored.delete(`${values[0]}:${values[1]}`);
      return [[]];
    }),
    beginTransaction: vi.fn(async () => {}),
    commit: vi.fn(async () => {}),
    rollback: vi.fn(async () => {}),
    release: vi.fn(),
  };
  const pool = { getConnection: vi.fn(async () => connection) } as unknown as Pool;
  return { store: createMysqlLiveAttendanceStore(pool, 'test_attendance', null), connection, stored };
}

const change = { date: '2026-12-03', workerId: 12, amount: '150', expectedAmount: null };

describe('live report worker amount storage', () => {
  it('reads only overrides for the selected work date and preserves availability when empty', async () => {
    const f = database({ currentAmount: '150.00' });
    const first = await f.store.read(change.date);
    expect(first.workerRatesAvailable).toBe(true);
    expect(first.workerRateOverrides).toEqual([{ workerId: 12, workDate: change.date, amount: '150.00' }]);
    expect((await f.store.read('2026-12-04')).workerRateOverrides).toEqual([]);
  });

  it('saves an override only for the selected worker/date with the signed-in actor', async () => {
    const f = database();
    await f.store.saveWorkerRate(change, 7);
    expect(f.stored.get('12:2026-12-03')).toBe('150.00');
    const writes = f.connection.execute.mock.calls.filter(([sql]) => /^(INSERT|UPDATE|DELETE)/.test(sql));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toEqual([expect.stringContaining('INSERT INTO live_attendance_worker_rates'), [12, '2026-12-03', '150.00', 7]]);
    expect(f.connection.execute).toHaveBeenCalledWith('SELECT id FROM workers WHERE id=? FOR UPDATE', [12]);
    expect(f.connection.commit).toHaveBeenCalledTimes(2);
    expect(f.connection.release).toHaveBeenCalledTimes(2);
  });

  it('keeps zero overrides and can reset the selected day to its group rate', async () => {
    const f = database();
    await f.store.saveWorkerRate({ ...change, amount: '0' }, 7);
    expect(f.stored.get('12:2026-12-03')).toBe('0.00');
    await f.store.saveWorkerRate({ ...change, amount: null, expectedAmount: '0' }, 7);
    expect(f.stored.size).toBe(0);
  });

  it('rejects stale first edits and stale updates without overwriting another editor', async () => {
    const f = database({ currentAmount: '160.00' });
    await expect(f.store.saveWorkerRate(change, 7)).rejects.toMatchObject({ code: 'LIVE_ATTENDANCE_WORKER_RATE_CONFLICT' });
    await expect(f.store.saveWorkerRate({ ...change, expectedAmount: '120' }, 7)).rejects.toMatchObject({ code: 'LIVE_ATTENDANCE_WORKER_RATE_CONFLICT' });
    expect(f.stored.get('12:2026-12-03')).toBe('160.00');
    expect(f.connection.rollback).toHaveBeenCalledTimes(2);
    expect(f.connection.execute.mock.calls.some(([sql]) => /^(INSERT|DELETE)/.test(sql))).toBe(false);
  });

  it('rejects an absent worker and invalid actor before any override write', async () => {
    const f = database({ present: false });
    await expect(f.store.saveWorkerRate(change, 7)).rejects.toMatchObject({ code: 'LIVE_ATTENDANCE_WORKER_NOT_PRESENT' });
    await expect(f.store.saveWorkerRate(change, 0)).rejects.toMatchObject({ code: 'LIVE_ATTENDANCE_INVALID_WORKER' });
    expect(f.stored.size).toBe(0);
    expect(f.connection.execute.mock.calls.some(([sql]) => /^(INSERT|DELETE)/.test(sql))).toBe(false);
  });

  it('keeps the report readable before the new table is created and blocks editing clearly', async () => {
    const f = database({ available: false });
    const state = await f.store.read(change.date);
    expect(state.workerRatesAvailable).toBe(false);
    expect(state.workerRateOverrides).toEqual([]);
    await expect(f.store.saveWorkerRate(change, 7)).rejects.toMatchObject({ code: 'LIVE_ATTENDANCE_WORKER_RATES_SCHEMA_NOT_READY' });
    expect(f.connection.execute.mock.calls.some(([sql]) => /^(INSERT|DELETE)/.test(sql))).toBe(false);
  });
});
