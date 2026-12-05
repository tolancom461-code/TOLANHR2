import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import mysql from 'mysql2/promise';
import { startTolanHrMysql } from './tolanhr-pilot-mysql.mjs';

// The application must work with only the two newly created, empty tables.
const lab = await startTolanHrMysql({ allowDeletes: true });
let admin: mysql.Connection | undefined;
let pool: mysql.Pool | undefined;
let closeApp: (() => Promise<void>) | undefined;
try {
  admin = await lab.connect();
  assert.match(lab.schema, /^tolanhr_pilot_test_[a-f0-9]+$/);
  process.env.DATABASE_URL = lab.databaseUrl;
  process.env.BIOMETRIC_SOURCE_PROMOTION_ENABLED = 'false';
  const { getDb } = await import('../server/db/connection');
  const app = await getDb();
  assert.ok(app);
  closeApp = () => app.$client.promise().end();
  const { saveWeeklySchedules, getScheduleEditorState, updateGroupSchedule, ScheduleWriteError } = await import('../server/db/group-schedules');
  const { readActiveShift } = await import('../server/db/dated-schedules');
  const { createPayrollBatch, deleteBatch } = await import('../server/db/payroll-batches');
  const { createMysqlLiveAttendanceStore } = await import('../server/live-attendance/mysql-store');
  const { buildLiveAttendanceReport } = await import('../server/live-attendance/service');
  await admin.query('CREATE TABLE assignment_settlements (assignment_id INT, from_batch_id INT, to_batch_id INT)');
  await admin.query('CREATE TABLE payroll_batch_sequences (year INT PRIMARY KEY, counter INT NOT NULL)');
  await admin.query("CREATE TABLE deduction_entries (id INT PRIMARY KEY, worker_id INT, amount DECIMAL(10,2), due_date DATE, reason TEXT, status VARCHAR(12), approved_by INT, approved_at TIMESTAMP NULL, posted_batch_id INT, posted_at TIMESTAMP NULL, created_by INT, created_at TIMESTAMP NULL, updated_at TIMESTAMP NULL)");
  const sourceSql = await readFile(new URL('../docs/sql/attendance-source-events-2026-11-19/02-create.sql', import.meta.url), 'utf8');
  await admin.query(sourceSql.match(/CREATE TABLE[\s\S]*?;/)![0].replace('`test`.`attendance_source_events`', '`attendance_source_events`'));
  await admin.query("INSERT INTO `groups` (id,code,name) VALUES (1,'A','الزراعة'),(2,'B','النقل'),(3,'C','قديمة'),(4,'D','بدون ورديات')");
  await admin.query("INSERT INTO workers (id,code,full_name,group_id) VALUES (1,'T','عامل تجريبي',1)");
  for (let day = 0; day < 7; day++) {
    await admin.execute("INSERT INTO group_schedules(group_id,day_of_week,start_time,end_time,required_hours,daily_rate,effective_date) VALUES(1,?,'08:00','16:00',8,?,'2026-11-02')",
      [day, day === 6 ? 120 : day === 0 ? 100 : 90]);
  }
  await admin.query("INSERT INTO group_schedules(group_id,day_of_week,start_time,end_time,required_hours,daily_rate,effective_date) VALUES (1,6,'09:00','17:00',8,180,'2026-12-19'),(3,4,'08:00','16:00',8,55,NULL)");
  await admin.query("INSERT INTO payroll_batches(id,batch_code,period_start,period_end,group_id) VALUES (800,'future','2026-12-19','2026-12-19',1),(801,'legacy','2026-11-30','2026-12-04',3),(802,'unknown','2026-12-05','2026-12-05',4)");
  const ddl = await readFile(new URL('../drizzle/0030_weekly_schedule_rates.sql', import.meta.url), 'utf8');
  const statements = ddl.split(/\r?\n/).filter(line => !line.startsWith('--')).join('\n').split(';').filter(sql => sql.trim());
  assert.equal(statements.length, 2);
  for (let run = 0; run < 2; run++) for (const statement of statements) await admin.query(statement);
  const [[emptyRates]] = await admin.query<mysql.RowDataPacket[]>('SELECT COUNT(*) AS total FROM group_schedule_rate_history');
  const [[emptyGroups]] = await admin.query<mysql.RowDataPacket[]>('SELECT COUNT(*) AS total FROM payroll_batch_groups');
  assert.equal(Number(emptyRates.total), 0);
  assert.equal(Number(emptyGroups.total), 0);
  pool = mysql.createPool(lab.databaseUrl);
  const reportStore = createMysqlLiveAttendanceStore(pool, lab.schema, null);
  const readRate = async (date: string, id = 1) => {
    const report = buildLiveAttendanceReport(date, await reportStore.read(date));
    return report.groups.find(group => group.id === id)?.shiftRate;
  };
  const shift = (dayOfWeek: number, dailyRate: string) => ({
    dayOfWeek, dailyRate, startTime: '08:00', endTime: '16:00', requiredHours: 8, isActive: true,
  });
  const amount = (value: string) => ({status: 'amount', amount: value});
  const conflict = (error: unknown) => error instanceof ScheduleWriteError && error.code === 'CONFLICT';
  const start = '2026-12-03';
  const saturday = '2026-12-05';
  const nextSaturday = '2026-12-12';
  const allWeek = Array.from({length: 7}, (_, day) => shift(day, day === 6 ? '120' : day === 0 ? '100' : '90'));
  assert.deepEqual((await getScheduleEditorState(1, start)).rateHistoryDays, []);
  assert.deepEqual(await readRate(saturday), {status: 'unrecorded'});
  assert.equal((await saveWeeklySchedules(1, allWeek, start)).count, 7);
  assert.equal((await getScheduleEditorState(1, start)).rateHistoryDays.length, 7);
  assert.equal((await saveWeeklySchedules(1, allWeek, start)).count, 0);
  assert.deepEqual(await readRate(saturday), amount('120.00'));
  assert.deepEqual(await readRate('2026-12-06'), amount('100.00'));
  assert.deepEqual(await readRate('2026-11-28'), {status: 'unrecorded'});
  assert.equal((await readActiveShift(app,1,'2026-11-28'))?.dailyRate, '120.00');
  assert.deepEqual(await readRate('2026-12-19'), amount('180.00'));
  assert.equal((await readActiveShift(app,1,'2026-12-19'))?.startTime, '09:00');
  // A legacy week that starts after Dec3 supplies its configured rate to first Save.
  await admin.query("INSERT INTO group_schedules(group_id,day_of_week,start_time,end_time,required_hours,daily_rate,effective_date) VALUES (2,0,'10:00','18:00',8,95,'2026-12-13')");
  const futureEditor = await getScheduleEditorState(2,start);
  assert.equal(futureEditor.rates.find(row=>row.dayOfWeek===0)?.dailyRate, '95.00');
  await saveWeeklySchedules(2, [{...shift(0,'95'),expected:null,expectedDailyRate:'95.00'}], start);
  assert.deepEqual(await readRate('2026-12-06',2), amount('95.00'));
  assert.equal((await readActiveShift(app,2,'2026-12-13'))?.startTime, '10:00');

  const batchInput = {groupId: 1, periodStart: saturday, periodEnd: saturday, createdBy: 1,
    items: [{workerId: 1, baseAmount: '120', deductions: '0', bonuses: '0', netAmount: '120'}]};
  const first = await createPayrollBatch(batchInput);
  const second = await createPayrollBatch(batchInput);
  await admin.query('UPDATE workers SET group_id=2 WHERE id=1');
  await saveWeeklySchedules(1, [shift(6,'160')], start);
  assert.deepEqual(await readRate(saturday), amount('120.00'));
  assert.deepEqual(await readRate(nextSaturday), amount('160.00'));
  assert.deepEqual(await readRate('2026-12-19'), amount('180.00'));
  assert.deepEqual(await readRate('2026-12-26'), amount('160.00'));
  assert.equal((await readActiveShift(app,1,saturday))?.dailyRate, '120.00');
  assert.equal((await readActiveShift(app,1,nextSaturday))?.dailyRate, '160.00');

  // Rate changes may pass covered dates, while time changes remain protected.
  await assert.rejects(saveWeeklySchedules(1, [shift(0,'999'), {...shift(6,'160'),startTime:'09:00'}], saturday), conflict);
  assert.deepEqual(await readRate('2026-12-06'), amount('100.00'));
  const [[lockedShift]] = await admin.execute<mysql.RowDataPacket[]>(
    'SELECT id FROM group_schedules WHERE group_id=1 AND day_of_week=6 AND effective_date=?', [saturday]);
  await assert.rejects(updateGroupSchedule(lockedShift.id, '09:00', undefined, undefined, saturday), conflict);
  await deleteBatch(first.batchId);
  await saveWeeklySchedules(1, [shift(6,'170')], start);
  assert.deepEqual(await readRate(saturday), amount('120.00'));
  await deleteBatch(second.batchId);
  assert.deepEqual(await readRate(saturday), amount('120.00'));
  await saveWeeklySchedules(1, [shift(6,'160')], start);
  assert.deepEqual(await readRate(saturday), amount('160.00'));
  assert.deepEqual(await readRate('2026-12-19'), amount('180.00'));
  const state = await getScheduleEditorState(1, start);
  assert.equal(state.rates.find(row => row.dayOfWeek === 6)?.dailyRate, '160.00');
  await assert.rejects(saveWeeklySchedules(1, [{...shift(6,'200'),expectedDailyRate:'120'}], start), conflict);
  assert.equal((await saveWeeklySchedules(1, [{...shift(6,'160'),expectedDailyRate:'120'}], start)).count, 0);

  // An old batch without a scope row still freezes a documented amount.
  await saveWeeklySchedules(3, [shift(4,'160')], start);
  assert.deepEqual(await readRate(start, 3), amount('55.00'));
  assert.deepEqual(await readRate('2026-12-10', 3), amount('160.00'));
  await deleteBatch(801);
  await saveWeeklySchedules(3, [shift(4,'160')], start);
  assert.deepEqual(await readRate(start, 3), amount('160.00'));

  // A missing old shift/price remains unknown on a covered date.
  await saveWeeklySchedules(4, [shift(6,'75')], start);
  assert.equal((await saveWeeklySchedules(4, [{...shift(6,'75'),expected:null}], start)).count, 0);
  assert.deepEqual(await readRate(saturday, 4), {status:'unrecorded'});
  assert.equal(await readActiveShift(app,4,saturday), undefined);
  assert.deepEqual(await readRate(nextSaturday,4), amount('75.00'));
  await deleteBatch(802);
  await saveWeeklySchedules(4, [shift(6,'75')], start);
  assert.deepEqual(await readRate(saturday,4), amount('75.00'));

  // Explicit default and zero remain distinct, including after a covered amount.
  await saveWeeklySchedules(1, [{...shift(6,'0'),dailyRate:undefined}], start);
  assert.deepEqual(await readRate(saturday), {status:'default'});
  assert.equal((await getScheduleEditorState(1,start)).rates.find(row=>row.dayOfWeek===6)?.dailyRate, null);
  await saveWeeklySchedules(1, [shift(6,'0')], start);
  assert.deepEqual(await readRate(saturday), amount('0.00'));
  assert.deepEqual(await readRate('2026-12-19'), amount('180.00'));
  const {checkPayrollScope} = await import('./weekly-schedule-payroll-checks.mts');
  await checkPayrollScope(admin);
  console.log('Passed empty-table first Save, open-day rates, covered dates, overlapping batches, deletion/resave and legacy scope.');
} finally {
  try {await pool?.end(); await closeApp?.(); await admin?.end();}
  finally {await lab.close();}
}
