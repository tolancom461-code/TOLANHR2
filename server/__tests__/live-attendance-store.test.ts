import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'mysql2/promise';
import { createMysqlLiveAttendanceStore } from '../live-attendance/mysql-store';

vi.mock('../db', () => ({ getDb: vi.fn() }));
vi.mock('../attendance-source-inbox/mysql-store', () => ({
  createMysqlAttendanceSourceInboxStore: () => ({ assertReady: vi.fn(async () => {}) }),
}));

describe('live attendance workday source query', () => {
  it.each([
    ['2026-12-03', '2026-12-03 01:40:00.000000', '2026-12-04 01:40:00.000000'],
    ['2026-09-15', '2026-09-15 02:00:00.000000', '2026-09-16 02:00:00.000000'],
    ['2026-09-16', '2026-09-16 02:00:00.000000', '2026-09-17 01:40:00.000000'],
  ])('queries source UTC timestamps for work date %s', async (date, lower, upper) => {
    const connection = {
      query: vi.fn(async (sql: string) => sql === 'SELECT DATABASE() AS database_name'
        ? [[{ database_name: 'test_attendance' }]] : [[]]),
      execute: vi.fn(async () => [[]]),
      beginTransaction: vi.fn(async () => {}),
      commit: vi.fn(async () => {}),
      rollback: vi.fn(async () => {}),
      release: vi.fn(),
    };
    const pool = { getConnection: vi.fn(async () => connection) } as unknown as Pool;
    const store = createMysqlLiveAttendanceStore(pool, 'test_attendance', null);
    await store.read(date);
    expect(connection.execute).toHaveBeenLastCalledWith(
      expect.stringContaining('FROM attendance_source_events WHERE event_time_utc>=? AND event_time_utc<?'),
      [null, lower, upper],
    );
    expect(connection.commit).toHaveBeenCalledOnce();
    expect(connection.release).toHaveBeenCalledOnce();
  });
});
