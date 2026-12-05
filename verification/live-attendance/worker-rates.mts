import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import mysql from 'mysql2/promise';
import { osEnvironmentKeys, startTolanHrMysql } from '../tolanhr-pilot-mysql.mjs';

// This process may use only its owned, randomly named loopback database.
// Never load .env or inherit a customer database connection into application modules.
const osKeys = new Set(osEnvironmentKeys);
for (const key of Object.keys(process.env)) if (!osKeys.has(key)) delete process.env[key];
process.env.NODE_ENV = 'test';
process.env.BIOMETRIC_SOURCE_PROMOTION_ENABLED = 'false';
process.env.ATTENDANCE_SOURCE_QR_ENABLED = 'false';

const lab = await startTolanHrMysql({ allowDeletes: true });
let admin: mysql.Connection | undefined;
let pool: mysql.Pool | undefined;
let freshPool: mysql.Pool | undefined;
let checks = 0;
const check = (condition: unknown) => { assert.ok(condition); checks++; };
const equal = (actual: unknown, expected: unknown) => { assert.deepEqual(actual, expected); checks++; };

try {
  assert.match(lab.schema, /^tolanhr_pilot_test_[a-f0-9]+$/);
  process.env.DATABASE_URL = lab.databaseUrl;
  process.env.ATTENDANCE_SOURCE_DB_CONFIRMED_NAME = lab.schema;
  admin = await lab.connect(); // Harness verifies the server's private datadir and random port.
  const { createMysqlLiveAttendanceStore } = await import('../../server/live-attendance/mysql-store');
  const { buildLiveAttendanceReport } = await import('../../server/live-attendance/service');
  const { createMysqlAttendanceSourceInboxStore } = await import('../../server/attendance-source-inbox/mysql-store');
  const { createAttendanceSourceInbox } = await import('../../server/attendance-source-inbox/service');

  const sourceSql = await fs.readFile(new URL('../../docs/sql/attendance-source-events-2026-11-19/02-create.sql', import.meta.url), 'utf8');
  const sourceDdl = sourceSql.match(/CREATE TABLE[\s\S]*?;/)![0]
    .replace('`test`.`attendance_source_events`', '`attendance_source_events`');
  assert.ok(!sourceDdl.includes('`test`.'));
  await admin.query(sourceDdl);
  await admin.query(`CREATE TABLE group_schedule_rate_history (
    group_id INT NOT NULL, day_of_week INT NOT NULL, effective_date DATE NOT NULL,
    daily_rate DECIMAL(10,2), is_active TINYINT NOT NULL,
    PRIMARY KEY (group_id, day_of_week, effective_date))`);
  await admin.query("INSERT INTO users(id,username,full_name,role) VALUES (7,'synthetic_admin','مدير تجريبي','super_admin')");
  await admin.query("INSERT INTO `groups`(id,code,name) VALUES (1,'G1','الزراعة'),(2,'G2','النظافة')");
  for (let id = 1; id <= 6; id++) {
    await admin.execute('INSERT INTO workers(id,code,full_name,group_id,status) VALUES (?,?,?,?,?)',
      [id, `W${id}`, `عامل تجريبي ${id}`, id === 6 ? 2 : 1, 'active']);
  }
  for (let day = 0; day < 7; day++) {
    await admin.execute("INSERT INTO group_schedule_rate_history VALUES (1,?,'2026-12-03',120,1),(2,?,'2026-12-03',90,1)", [day, day]);
    await admin.execute("INSERT INTO group_schedules(group_id,day_of_week,start_time,end_time,required_hours,daily_rate,effective_date) VALUES (1,?,'16:30','01:09',8,120,'2026-12-03')", [day]);
  }
  // Sentinel legacy/financial records must remain byte-for-byte unchanged.
  await admin.query("INSERT INTO attendance_events(worker_id,event_type,event_time,work_date,method) VALUES (5,'check_in','2026-12-05 16:00:00','2026-12-05','manual')");
  await admin.query("INSERT INTO worker_daily_finance(worker_id,work_date,base_amount,net_amount) VALUES (1,'2026-12-05',75,65)");

  pool = mysql.createPool(lab.databaseUrl);
  const inbox = createAttendanceSourceInbox(createMysqlAttendanceSourceInboxStore(pool, lab.schema));
  const capture = async (workerId: number, eventType: 'check_in' | 'check_out', eventTimeUtc: string) => inbox.capture({
    source: 'qr', sourceEventId: `synthetic:${randomUUID()}`, workerId, eventType, eventTimeUtc,
  });
  await capture(1, 'check_in', '2026-12-05T13:30:00.000000Z');
  await capture(1, 'check_out', '2026-12-05T20:59:00.000000Z');
  await capture(2, 'check_out', '2026-12-05T21:00:00.000000Z');
  await capture(3, 'check_in', '2026-12-05T14:40:00.000000Z');
  await capture(4, 'check_out', '2026-12-05T22:09:00.000000Z');
  await capture(5, 'check_in', '2026-12-05T01:39:59.999999Z'); // Previous workday, not present on Dec5.
  await capture(6, 'check_in', '2026-12-05T14:00:00.000000Z');
  await capture(1, 'check_in', '2026-12-06T13:30:00.000000Z');

  const protectedTables = ['users', 'groups', 'workers', 'attendance_source_events', 'attendance_events',
    'worker_daily_finance', 'group_schedules', 'group_schedule_rate_history'];
  const digest = async () => {
    const result: Record<string, string> = {};
    for (const table of protectedTables) {
      const [rows] = await admin!.query(`SELECT * FROM \`${table}\``);
      const canonical = (rows as mysql.RowDataPacket[]).map(row => JSON.stringify(row)).sort();
      result[table] = createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
    }
    return result;
  };
  const before = await digest();
  const date = '2026-12-05';
  const nextDate = '2026-12-06';
  const store = createMysqlLiveAttendanceStore(pool, lab.schema, null);
  const read = async (workDate = date, selectedStore = store) =>
    buildLiveAttendanceReport(workDate, await selectedStore.read(workDate));
  type Report = Awaited<ReturnType<typeof read>>;
  const group = (report: Report) => report.groups.find(item => item.id === 1)!;
  const worker = (report: Report, id = 1) => report.groups.flatMap(item => item.workers).find(item => item.id === id)!;
  const amount = (value: string) => ({ status: 'amount', amount: value });
  const rejects = async (action: () => Promise<unknown>, code?: string) => {
    await assert.rejects(action, code ? { code } : undefined); checks++;
  };
  const save = (workerId: number, value: string | null, expectedAmount: string | null, workDate = date) =>
    store.saveWorkerRate({ date: workDate, workerId, amount: value, expectedAmount }, 7);

  // Backward-compatible reads must work before the new migration is applied.
  const old = await read();
  equal(old.workerRatesAvailable, false);
  equal(group(old).presentCount, 4);
  equal(group(old).attendanceTotal, amount('480.00'));
  equal(worker(old, 5).present, false);
  await rejects(() => save(1, '150', null), 'LIVE_ATTENDANCE_WORKER_RATES_SCHEMA_NOT_READY');

  const migration = await fs.readFile(new URL('../../drizzle/0031_live_attendance_worker_rates.sql', import.meta.url), 'utf8');
  const statements = migration.split(/\r?\n/).filter(line => !line.trimStart().startsWith('--'))
    .join('\n').split(';').map(sql => sql.trim()).filter(Boolean);
  assert.ok(statements.length > 0 && statements.every(sql => /^CREATE TABLE IF NOT EXISTS /i.test(sql)));
  for (let run = 0; run < 2; run++) for (const sql of statements) await admin.query(sql);
  equal((await read()).workerRatesAvailable, true);
  const [[initialRows]] = await admin.query<mysql.RowDataPacket[]>('SELECT COUNT(*) AS total FROM live_attendance_worker_rates');
  equal(Number(initialRows.total), 0);

  // The agreed example: changing one of four workers changes only that worker's day.
  await save(1, '150', null);
  const changed = await read();
  equal(group(changed).attendanceTotal, amount('510.00'));
  equal(group(changed).shiftRate, amount('120.00'));
  equal(worker(changed).dailyRate, amount('150.00'));
  equal(worker(changed).rateOverride, '150.00');
  equal([2, 3, 4].map(id => worker(changed, id).dailyRate), [amount('120.00'), amount('120.00'), amount('120.00')]);
  equal(worker(changed, 6).dailyRate, amount('90.00'));
  equal(group(await read(nextDate)).attendanceTotal, amount('120.00'));
  freshPool = mysql.createPool(lab.databaseUrl);
  const freshStore = createMysqlLiveAttendanceStore(freshPool, lab.schema, null);
  equal(worker(await read(date, freshStore)).rateOverride, '150.00');
  const [[saved]] = await admin.query<mysql.RowDataPacket[]>('SELECT amount,updated_by,updated_at FROM live_attendance_worker_rates WHERE worker_id=1 AND work_date=?', [date]);
  equal(saved.amount, '150.00');
  equal(Number(saved.updated_by), 7);
  check(saved.updated_at != null);

  // Stale forms, absent/missing workers and invalid money cannot write a row.
  await rejects(() => save(1, '160', null), 'LIVE_ATTENDANCE_WORKER_RATE_CONFLICT');
  await rejects(() => save(5, '150', null), 'LIVE_ATTENDANCE_WORKER_NOT_PRESENT');
  await rejects(() => save(999, '150', null), 'LIVE_ATTENDANCE_WORKER_NOT_PRESENT');
  await rejects(() => save(0, '150', null), 'LIVE_ATTENDANCE_INVALID_WORKER');
  for (const invalid of ['-1', '1.001', 'NaN', '1e2', '100000000', 'Infinity', '']) {
    await rejects(() => save(1, invalid, '150.00'), 'LIVE_ATTENDANCE_INVALID_AMOUNT');
  }
  await rejects(() => save(1, '160', '150.00', '2026-02-30'), 'LIVE_ATTENDANCE_INVALID_DATE');
  equal(worker(await read()).rateOverride, '150.00');

  // Zero is a valid explicit amount; cents and maximum values keep exact totals.
  await save(1, '0', '150.00');
  equal(worker(await read()).dailyRate, amount('0.00'));
  equal(group(await read()).attendanceTotal, amount('360.00'));
  await save(1, null, '0.00');
  equal(group(await read()).attendanceTotal, amount('480.00'));
  equal(worker(await read()).rateOverride, null);
  await save(1, '120.35', null);
  equal(group(await read()).attendanceTotal, amount('480.35'));
  await save(1, '99999999.99', '120.35');
  equal(group(await read()).attendanceTotal, amount('100000359.99'));
  await save(1, null, '99999999.99');

  // Two editors of the same prior value cannot silently overwrite one another.
  const concurrent = await Promise.allSettled([save(1, '151', null), save(1, '152', null)]);
  equal(concurrent.filter(result => result.status === 'fulfilled').length, 1);
  equal(concurrent.filter(result => result.status === 'rejected').length, 1);
  equal((concurrent.find(result => result.status === 'rejected') as PromiseRejectedResult).reason.code,
    'LIVE_ATTENDANCE_WORKER_RATE_CONFLICT');
  const winner = worker(await read()).rateOverride;
  check(winner === '151.00' || winner === '152.00');
  await save(1, null, winner);
  await Promise.all([save(1, '130', null), save(2, '140', null)]);
  equal(group(await read()).attendanceTotal, amount('510.00'));
  equal(worker(await read()).rateOverride, '130.00');
  equal(worker(await read(), 2).rateOverride, '140.00');
  await Promise.all([save(1, null, '130.00'), save(2, null, '140.00')]);
  equal(group(await read()).attendanceTotal, amount('480.00'));

  await save(1, '200', null, nextDate);
  equal(group(await read()).attendanceTotal, amount('480.00'));
  equal(group(await read(nextDate)).attendanceTotal, amount('200.00'));
  await save(1, null, '200.00', nextDate);
  equal(group(await read(nextDate)).attendanceTotal, amount('120.00'));

  equal(await digest(), before);
  console.log(JSON.stringify({ checks, syntheticMysql: true, persistedDayOverrides: true,
    concurrentEditsProtected: true, existingAttendanceAndFinanceUnchanged: true }));
} finally {
  try { await freshPool?.end(); await pool?.end(); await admin?.end(); }
  finally { console.log(JSON.stringify({ cleanup: await lab.close() })); }
}
