import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import { createPayrollBatch, deleteBatch } from '../server/db/payroll-batches';
import { extendPayrollBatchGroups, payrollPeriodsForSchedule } from '../server/db/payroll-batch-groups';
import { getDb, withPayrollTransaction } from '../server/db/connection';
import { saveWeeklySchedules, ScheduleWriteError } from '../server/db/group-schedules';

export async function checkPayrollScope(admin: Connection) {
  const [[identity]] = await admin.query<RowDataPacket[]>('SELECT DATABASE() AS name');
  assert.match(identity.name, /^tolanhr_pilot_test_[a-f0-9]+$/);
  await admin.query(`INSERT INTO \`groups\` (id,code,name,cost_center_id) VALUES
    (31,'P31','group one',91),(32,'P32','group two',91),(33,'P33','group three',91),(34,'P34','another center',92)`);
  await admin.query("INSERT INTO workers (id,code,full_name,group_id) VALUES (310,'P310','sample',31)");
  const sunday = '2030-11-10';
  const batch = { periodStart: sunday, periodEnd: sunday, createdBy: 1, items: [] };
  const scope = async (id: number) => {
    const [rows] = await admin.execute<RowDataPacket[]>(
      'SELECT group_id FROM payroll_batch_groups WHERE batch_id=? ORDER BY group_id', [id]);
    return rows.map(row => row.group_id);
  };

  const selected = await createPayrollBatch({ ...batch, costCenterId: 91, groupIds: [31,33,34] });
  assert.deepEqual(await scope(selected.batchId), [31,33]);
  await deleteBatch(selected.batchId);
  const wholeCenter = await createPayrollBatch({ ...batch, costCenterId: 91 });
  assert.deepEqual(await scope(wholeCenter.batchId), [31,32,33]);
  await deleteBatch(wholeCenter.batchId);

  const item = {workerId: 310, baseAmount: '100', netAmount: '100', deductions: '0', bonuses: '0'};
  const workerBatch = await createPayrollBatch({ ...batch, items: [item] });
  await admin.query('UPDATE workers SET group_id=32 WHERE id=310');
  assert.deepEqual(await scope(workerBatch.batchId), [31]);
  await deleteBatch(workerBatch.batchId);

  // Three dates, one worker, three effective groups. The item keeps only its last group.
  // The scope must also retain the earlier stored and temporary groups with legacy null rows.
  const mixedDates = ['2031-03-02', '2031-03-03', '2031-03-04'];
  for (const [index, date] of mixedDates.entries()) {
    await admin.execute('INSERT INTO worker_daily_finance(worker_id,work_date,effective_group_id) VALUES (310,?,?)',
      [date, index === 0 ? 34 : null]);
    await admin.execute("INSERT INTO attendance_events(worker_id,event_type,event_time,work_date) VALUES (310,'check_in',?,?)",
      [date + ' 08:00:00', date]);
  }
  await admin.execute('INSERT INTO temporary_assignments(worker_id,to_cost_center_id,to_group_id,start_date,end_date) VALUES(310,91,33,?,?)',
    [mixedDates[1],mixedDates[2]]);
  await admin.execute('INSERT INTO daily_work_assignments(worker_id,restaurant_id,operational_group_id,work_date) VALUES(310,1,31,?)', [mixedDates[2]]);
  const mixed = await createPayrollBatch({ ...batch, periodStart: mixedDates[0], periodEnd: mixedDates[2] });
  assert.deepEqual((await scope(mixed.batchId)).filter(id => id >= 31), [31,33,34]);
  await deleteBatch(mixed.batchId);

  // Pause the payroll INSERT after its scope has been written but before it can commit.
  // Waiting on observable InnoDB locks makes the ordering independent of wall-clock timing.
  await admin.query('CREATE TABLE payroll_test_latch (id INT PRIMARY KEY)');
  await admin.query('INSERT INTO payroll_test_latch VALUES (1)');
  await admin.query(`CREATE TRIGGER payroll_test_pause BEFORE INSERT ON payroll_batch_items FOR EACH ROW
    BEGIN DECLARE locked_id INT; SELECT id INTO locked_id FROM payroll_test_latch WHERE id=1 FOR UPDATE; END`);
  const waitForRowLock = async (table: string) => {
    const until = Date.now() + 10000;
    while (Date.now() < until) {
      const [waiting] = await admin.execute<RowDataPacket[]>(`SELECT 1 FROM performance_schema.data_lock_waits w
        INNER JOIN performance_schema.data_locks d ON d.ENGINE_LOCK_ID=w.REQUESTING_ENGINE_LOCK_ID
        WHERE d.OBJECT_SCHEMA=DATABASE() AND d.OBJECT_NAME=? LIMIT 1`, [table]);
      if (waiting.length) return;
      await delay(30);
    }
    throw new Error('No expected row lock on ' + table);
  };
  const initial = { dayOfWeek: 0, dailyRate: '100', startTime: '08:00', endTime: '16:00', requiredHours: 8, isActive: true };
  await saveWeeklySchedules(31, [initial], '2030-11-03');
  const shift = [{ ...initial, dailyRate: '150', startTime: '09:00', endTime: '17:00' }];
  const tasks: Promise<unknown>[] = [];
  try {
    await admin.beginTransaction();
    await admin.query('SELECT id FROM payroll_test_latch WHERE id=1 FOR UPDATE');
    const creation = createPayrollBatch({ ...batch, groupId: 31, items: [item] });
    tasks.push(creation);
    await Promise.race([waitForRowLock('payroll_test_latch'), creation.then(() => assert.fail('Batch skipped latch'))]);
    const edit = assert.rejects(saveWeeklySchedules(31, shift, sunday), (e: unknown) => e instanceof ScheduleWriteError && e.code === 'CONFLICT');
    tasks.push(edit);
    await Promise.race([waitForRowLock('groups'), edit.then(() => assert.fail('Edit skipped batch group lock'))]);
    await admin.commit();
    const result = await creation;
    await edit;
    assert.deepEqual(await scope(result.batchId), [31]);
    await deleteBatch(result.batchId);
  } finally {
    await admin.rollback();
    await Promise.allSettled(tasks);
    await admin.query('DROP TRIGGER payroll_test_pause');
  }

  // An item insert failure must roll back both the batch and its group lock.
  await admin.query(`CREATE TRIGGER payroll_test_reject BEFORE INSERT ON payroll_batch_items FOR EACH ROW
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic payroll item failure'`);
  try {
    await assert.rejects(createPayrollBatch({ ...batch, groupId: 31, items: [item] }), (error: unknown) =>
      error instanceof Error && error.cause instanceof Error && error.cause.message.includes('synthetic payroll item failure'));
  } finally {
    await admin.query('DROP TRIGGER payroll_test_reject');
  }
  const [headers] = await admin.execute<RowDataPacket[]>('SELECT id FROM payroll_batches WHERE group_id=31 AND period_start=?', [sunday]);
  assert.deepEqual(headers, []);
  const [links] = await admin.query<RowDataPacket[]>('SELECT batch_id FROM payroll_batch_groups WHERE group_id=31');
  assert.deepEqual(links, []);
  await saveWeeklySchedules(31, shift, sunday);

  // A batch made before the scope table existed has no snapshot. Use retained group
  // references on the batch, items, locked finance and both sides of settlements.
  await admin.query(`INSERT INTO \`groups\` (id,code,name) VALUES
    (35,'P35','source'),(36,'P36','destination'),(37,'P37','additional')`);
  const date = '2032-01-04';
  await admin.execute(`INSERT INTO payroll_batches (id,batch_code,period_start,period_end,group_id)
    VALUES (9010,'legacy-mixed',?,?,31)`, [date,date]);
  await admin.query('INSERT INTO payroll_batch_items (batch_id,worker_id,group_id) VALUES (9010,310,33)');
  await admin.execute(`INSERT INTO worker_daily_finance (worker_id,work_date,locked_batch_id,effective_group_id)
    VALUES (310,?,9010,34)`, [date]);
  await admin.execute(`INSERT INTO temporary_assignments (id,worker_id,from_group_id,to_group_id,to_cost_center_id,start_date,end_date)
    VALUES (350,310,35,37,91,?,?), (351,310,37,36,91,?,?)`, [date,date,date,date]);
  await admin.query(`INSERT INTO assignment_settlements (assignment_id,from_batch_id,to_batch_id)
    VALUES (350,9010,NULL),(351,NULL,9010)`);
  const db = await getDb();
  assert.ok(db);
  async function covered(groupId: number) {
    const periods = await payrollPeriodsForSchedule(db!, groupId, date);
    return periods.some(period => period.batchCode === 'legacy-mixed');
  }
  for (const groupId of [31,33,34,35,36]) assert.equal(await covered(groupId), true);
  assert.equal(await covered(32), false); // Worker 310's current group.
  assert.equal(await covered(37), false); // Other side of each settlement.
  assert.deepEqual(await scope(9010), []);

  await withPayrollTransaction(async () => {
    const tx = await getDb();
    assert.ok(tx);
    await extendPayrollBatchGroups(tx, 9010, [37]);
  });
  assert.deepEqual(await scope(9010), [31,33,34,35,36,37]);
  await admin.query('UPDATE payroll_batch_items SET group_id=32 WHERE batch_id=9010');
  assert.equal(await covered(32), false);
  assert.equal(await covered(33), true);
  assert.equal(await covered(37), true);
}
