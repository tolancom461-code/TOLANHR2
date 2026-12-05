import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import mysql from 'mysql2/promise';
import { startTolanHrMysql } from '../tolanhr-pilot-mysql.mjs';
import { createMysqlLiveAttendanceStore } from '../../server/live-attendance/mysql-store';
import { buildLiveAttendanceReport } from '../../server/live-attendance/service';
import { createMysqlAttendanceSourceInboxStore } from '../../server/attendance-source-inbox/mysql-store';
import { prepareSourceEvent } from '../../server/attendance-source-inbox/validation';

const lab = await startTolanHrMysql();
let pool: mysql.Pool | undefined;
let admin: mysql.Connection | undefined;
let checks = 0;
try {
  admin = await lab.connect(); // Harness proves the private datadir and random loopback port before returning this connection.
  const sourceSql = await fs.readFile(new URL('../../docs/sql/attendance-source-events-2026-11-19/02-create.sql', import.meta.url), 'utf8');
  const sourceDdl = sourceSql.match(/CREATE TABLE[\s\S]*?;/)![0].replace('`test`.`attendance_source_events`', '`attendance_source_events`');
  assert.ok(!sourceDdl.includes('`test`.'));
  await admin.query(sourceDdl);
  const directorySql = await fs.readFile(new URL('../../docs/sql/attendance-biometric-directory-2026-11-19.TESTCOPY2.sql', import.meta.url), 'utf8');
  const directoryDdl = directorySql.match(/^CREATE TABLE[^\r\n]*\([\s\S]*?;/gm) ?? [];
  assert.equal(directoryDdl.length, 2);
  for (const ddl of directoryDdl) {
    const local = ddl.replace(/`TESTCOPY2`\./g, '');
    assert.ok(!local.includes('`TESTCOPY2`.'));
    await admin.query(local);
  }
  await admin.query("INSERT INTO `groups` (id,code,name) VALUES (4,'G4','الزراعة'),(5,'G5','النظافة'),(6,'G6','فارغة')");
  for (let id = 1; id <= 6; id++) await admin.execute('INSERT INTO workers(id,code,full_name,group_id,status) VALUES (?,?,?,?,?)',
    [id, `W${id}`, `عامل ${id}`, id <= 3 ? 4 : id <= 5 ? 5 : null, id === 5 ? 'inactive' : 'active']);
  const stream = randomUUID();
  const old = randomUUID();
  const current = randomUUID();
  const link = async (id: string, identity: string, worker: number, status = 'active', foreignStream = stream) => {
    await admin!.execute(`INSERT INTO attendance_biometric_worker_links
      (id,stream_id,source_identity_id,worker_id,status,device_id_snapshot,device_user_id_snapshot,worker_name_snapshot,created_by,created_at_utc)
      VALUES (?,?,?,?,?,'7',?,?,7,'2026-11-01 00:00:00.000000')`, [id, foreignStream, identity, worker, status, `00${identity}`, `عامل ${worker}`]);
  };
  await link(old, '1', 1, 'revoked');
  await link(current, '1', 2);
  await link(randomUUID(), '2', 3);
  await link(randomUUID(), '3', 4);
  await link(randomUUID(), '1', 5, 'active', randomUUID()); // Same PIN/identity in another stream must not match.
  pool = mysql.createPool(lab.databaseUrl);
  const inbox = createMysqlAttendanceSourceInboxStore(pool, lab.schema);
  const capture = async (options: Record<string, unknown> = {}, status = 'pending', note: string | null = null) => {
    const prepared = prepareSourceEvent({ source: 'biometric', sourceEventId: `synthetic:${randomUUID()}`, eventType: 'check_out',
      eventTimeUtc: '2026-12-01T05:00:00.123456Z', sourceDeviceId: '7', sourceDeviceUserId: '002', sourceIdentityId: '2', ...options } as any);
    const result = await inbox.insert(prepared);
    await admin!.execute('UPDATE attendance_source_events SET status=?,decision_note=? WHERE id=?', [status, note, result.event.id]);
    return result.event.id;
  };
  const movements = ['check_in', 'check_out', 'break_out', 'break_in', 'overtime_in', 'overtime_out'];
  const statuses = ['pending', 'review_only', 'unmapped', 'accepted', 'rejected', 'manual_review'];
  for (let i = 0; i < 6; i++) await capture({ eventType: movements[i] }, statuses[i]);
  await capture({ sourceIdentityId: '1', sourceDeviceUserId: '001' });
  await capture({ sourceIdentityId: '1', sourceDeviceUserId: '001' }, 'accepted', JSON.stringify({ v: 1, s: stream, a: '2026-11-01T00:00:00.000000Z', w: 1, l: old, p: 1 }));
  await capture({ source: 'qr', workerId: 1, sourceIdentityId: null, sourceDeviceId: null, sourceDeviceUserId: null }, 'rejected');
  await capture({ sourceIdentityId: '3', sourceDeviceUserId: '003', eventType: 'break_out', eventTimeUtc: '2026-11-30T21:00:00.000000Z' });
  await capture({ sourceIdentityId: '3', sourceDeviceUserId: '003', eventType: 'break_in', eventTimeUtc: '2026-12-01T20:59:59.999999Z' });
  await capture({ sourceIdentityId: '3', sourceDeviceUserId: '003', eventTimeUtc: '2026-11-30T20:59:59.999999Z' });
  await capture({ sourceIdentityId: '3', sourceDeviceUserId: '003', eventTimeUtc: '2026-12-01T21:00:00.000000Z' });
  await capture({ sourceDeviceId: '8' });
  await capture({ sourceIdentityId: null });
  await capture({ source: 'qr', workerId: 999, sourceIdentityId: null, sourceDeviceId: null, sourceDeviceUserId: null });
  const tables = ['groups','workers','attendance_source_events','attendance_biometric_worker_links','attendance_events','worker_daily_finance'];
  const digest = async () => {
    const result: Record<string, string> = {};
    for (const table of tables) {
      const [rows] = await admin!.query(`SELECT * FROM \`${table}\` ORDER BY id`);
      result[table] = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    }
    return result;
  };
  const before = await digest();
  const store = createMysqlLiveAttendanceStore(pool, lab.schema, stream);
  const report = buildLiveAttendanceReport('2026-12-01', await store.read('2026-12-01'));
  assert.equal(report.summary.present, 4); checks++;
  assert.equal(report.groups.find(g => g.id === 4)!.presentCount, 3); checks++;
  assert.equal(report.groups.find(g => g.id === 5)!.presentCount, 1); checks++;
  assert.equal(report.summary.unmatchedMovements, 3); checks++;
  assert.equal(report.groups.find(g => g.id === 4)!.workers.find(w => w.id === 3)!.movements.length, 6); checks++;
  assert.equal(report.groups.find(g => g.id === 4)!.workers.find(w => w.id === 1)!.movements.length, 2); checks++;
  assert.equal(report.groups.find(g => g.id === 4)!.workers.find(w => w.id === 2)!.movements.length, 1); checks++;
  assert.equal(report.groups.find(g => g.id === 5)!.workers.find(w => w.id === 4)!.movements.length, 2); checks++;
  assert.equal(report.groups.find(g => g.id === 5)!.workers.find(w => w.id === 5)!.present, false); checks++;
  assert.equal(report.groups.find(g => g.id === 6)!.presentCount, 0); checks++;
  assert.equal(report.groups.find(g => g.id === null)!.workers.length, 1); checks++;
  assert.deepEqual(await digest(), before); checks++;
  assert.deepEqual(report.groups.find(g => g.id === 4)!.shiftRate, { status: 'unavailable' }); checks++;
  await admin.query(`CREATE TABLE group_schedule_rate_history (
    group_id INT NOT NULL, day_of_week INT NOT NULL, effective_date DATE NOT NULL, daily_rate DECIMAL(10,2), is_active TINYINT NOT NULL,
    PRIMARY KEY (group_id, day_of_week, effective_date))`);
  await admin.query(`INSERT INTO group_schedule_rate_history VALUES
    (4,0,'2026-11-02',100,1),(4,6,'2026-11-02',95,1),(4,6,'2026-12-05',120,1),(4,6,'2026-12-19',130,0),
    (5,0,'2026-11-29',NULL,1),(6,6,'2026-12-05',0,1)`);
  const ratesOn = async (date: string) => (await store.read(date)).groups.map(g => g.shiftRate);
  assert.deepEqual(await ratesOn('2026-11-29'), [{ status: 'amount', amount: '100.00' }, { status: 'default' }, { status: 'unrecorded' }]); checks++;
  assert.deepEqual((await ratesOn('2026-11-28'))[0], { status: 'amount', amount: '95.00' }); checks++;
  assert.deepEqual(await ratesOn('2026-12-05'), [{ status: 'amount', amount: '120.00' }, { status: 'unrecorded' }, { status: 'amount', amount: '0.00' }]); checks++;
  assert.deepEqual((await ratesOn('2026-12-19'))[0], { status: 'inactive' }); checks++;
  assert.deepEqual((await ratesOn('2026-11-01'))[0], { status: 'unrecorded' }); checks++;
  await admin.query('DROP TABLE attendance_biometric_worker_links'); // Owned synthetic fixture only.
  const degraded = buildLiveAttendanceReport('2026-12-01', await store.read('2026-12-01'));
  assert.equal(degraded.directoryAvailable, false); checks++;
  assert.equal(degraded.summary.present, 1); checks++;
  assert.equal(degraded.summary.unmatchedMovements, 13); checks++;
  console.log(JSON.stringify({ checks, report: report.summary, readOnly: true, syntheticMysql: true }));
} finally {
  await pool?.end(); await admin?.end();
  console.log(JSON.stringify({ cleanup: await lab.close() }));
}
