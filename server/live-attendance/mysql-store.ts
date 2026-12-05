import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { createMysqlAttendanceSourceInboxStore } from '../attendance-source-inbox/mysql-store';
import { normalizeUtc } from '../attendance-source-inbox/validation';
import { reviewId } from '../attendance-source-review/validation';
import { getAdministrativeDayRange } from '../attendance-logic';
import { buildLiveAttendanceReport, liveAttendanceDate, liveWorkerAmount } from './service';
import { LiveAttendanceError, type LiveAttendanceSnapshot, type LiveAttendanceStore, type ShiftDailyRate } from './types';
import type { MovementType, SourceSystem } from '../attendance-source-inbox/types';

const MAX_MOVEMENTS = 50_000;
const uuidSql = '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';

function shiftRate(row: RowDataPacket, historyAvailable: boolean): ShiftDailyRate {
  if (!historyAvailable) return { status: 'unavailable' };
  if (row.rate_group_id == null || Number(row.is_active) === -1) return { status: 'unrecorded' };
  if (Number(row.is_active) === 0) return { status: 'inactive' };
  if (row.daily_rate == null) return { status: 'default' };
  return { status: 'amount', amount: String(row.daily_rate) };
}

/** Resolve enrollment identities, never names or a reused PIN. Outcomes do not filter presence. */
export function liveMovementSql(directoryAvailable: boolean) {
  const journal = (key: string) => `JSON_UNQUOTE(JSON_EXTRACT(s.journal,'$.${key}'))`;
  const asciiJournal = (key: string) => `CAST(LOWER(${journal(key)}) AS CHAR CHARACTER SET ascii) COLLATE ascii_bin`;
  const frozen = "JSON_CONTAINS_PATH(s.journal,'one','$.w','$.l')";
  const joins = directoryAvailable ? `
    LEFT JOIN attendance_biometric_worker_links h ON s.source='biometric'
      AND JSON_TYPE(JSON_EXTRACT(s.journal,'$.v'))='INTEGER' AND ${journal('v')}='1'
      AND ${journal('l')} REGEXP '${uuidSql}' AND h.id=${asciiJournal('l')}
      AND ${journal('s')} REGEXP '${uuidSql}' AND h.stream_id=${asciiJournal('s')}
      AND JSON_TYPE(JSON_EXTRACT(s.journal,'$.w'))='INTEGER'
      AND ${journal('w')} REGEXP '^[1-9][0-9]{0,9}$' AND h.worker_id=CAST(${journal('w')} AS UNSIGNED)
      AND h.source_identity_id=s.source_identity_id AND h.device_id_snapshot=s.source_device_id
      AND h.device_user_id_snapshot=s.source_device_user_id
    LEFT JOIN attendance_biometric_worker_links c ON s.source='biometric' AND NOT ${frozen}
      AND c.stream_id=COALESCE(CASE WHEN ${journal('s')} REGEXP '${uuidSql}' THEN ${asciiJournal('s')} END,ctx.stream_id)
      AND c.current_source_identity_id=s.source_identity_id AND c.status='active'
      AND c.device_id_snapshot=s.source_device_id AND c.device_user_id_snapshot=s.source_device_user_id` : '';
  const worker = directoryAvailable
    ? `CASE WHEN s.source='qr' THEN s.worker_id WHEN ${frozen} THEN h.worker_id ELSE c.worker_id END`
    : "CASE WHEN s.source='qr' THEN s.worker_id ELSE NULL END";
  return `WITH ctx AS (SELECT CAST(? AS CHAR CHARACTER SET ascii) COLLATE ascii_bin AS stream_id),
    receipts AS (SELECT id,source,worker_id,source_identity_id,source_device_id,source_device_user_id,event_type,event_time_utc,
      CASE WHEN JSON_VALID(decision_note) THEN decision_note ELSE '{}' END AS journal
      FROM attendance_source_events WHERE event_time_utc>=? AND event_time_utc<?)
    SELECT s.id,s.source,s.event_type,${worker} AS resolved_worker_id,
      DATE_FORMAT(s.event_time_utc,'%Y-%m-%dT%H:%i:%s.%fZ') AS event_iso
    FROM receipts s CROSS JOIN ctx ${joins}
    ORDER BY s.event_time_utc,s.id LIMIT ${MAX_MOVEMENTS + 1}`;
}

export function createMysqlLiveAttendanceStore(pool: Pool, expectedDatabase: string, configuredStream: string | null): LiveAttendanceStore {
  if (!/^[A-Za-z0-9_]+$/.test(expectedDatabase)) throw new LiveAttendanceError('LIVE_ATTENDANCE_SCHEMA_NOT_READY');
  const streamId = configuredStream === null ? null : reviewId(configuredStream);
  const inbox = createMysqlAttendanceSourceInboxStore(pool, expectedDatabase);
  const store: LiveAttendanceStore = {
    async read(value) {
      const date = liveAttendanceDate(value);
      const bounds = getAdministrativeDayRange(date);
      // Source timestamps are true UTC; legacy attendance SQL uses a different codec.
      const sqlUtc = (value: Date) => value.toISOString().replace('T', ' ').replace('Z', '').padEnd(26, '0');
      let connection: PoolConnection | undefined;
      let transaction = false;
      try {
        await inbox.assertReady();
        connection = await pool.getConnection();
        const [[selected]] = await connection.query<RowDataPacket[]>('SELECT DATABASE() AS database_name');
        if (selected?.database_name !== expectedDatabase) throw new LiveAttendanceError('LIVE_ATTENDANCE_DATABASE_MISMATCH');
        await connection.query("SET SESSION time_zone = '+00:00'");
        await connection.beginTransaction();
        transaction = true;
        const [tables] = await connection.execute<RowDataPacket[]>(
          "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_TYPE='BASE TABLE' AND TABLE_NAME IN ('attendance_biometric_worker_links','group_schedule_rate_history','live_attendance_worker_rates')", [expectedDatabase]);
        const directoryAvailable = tables.some(table => table.name === 'attendance_biometric_worker_links');
        const historyAvailable = tables.some(table => table.name === 'group_schedule_rate_history');
        const workerRatesAvailable = tables.some(table => table.name === 'live_attendance_worker_rates');
        const [groups] = historyAvailable
          ? await connection.execute<RowDataPacket[]>(`SELECT g.id, g.name, rate.group_id AS rate_group_id, rate.is_active, rate.daily_rate
              FROM \`groups\` g LEFT JOIN (
                SELECT group_id, day_of_week, MAX(effective_date) AS effective_date FROM group_schedule_rate_history
                WHERE day_of_week = DAYOFWEEK(?) - 1 AND effective_date <= ? GROUP BY group_id, day_of_week
              ) latest ON latest.group_id = g.id
              LEFT JOIN group_schedule_rate_history rate
                ON rate.group_id = latest.group_id AND rate.day_of_week = latest.day_of_week AND rate.effective_date = latest.effective_date
              ORDER BY g.id`, [date, date])
          : await connection.query<RowDataPacket[]>('SELECT id,name FROM `groups` ORDER BY id');
        const [workers] = await connection.query<RowDataPacket[]>('SELECT id,code,full_name,group_id,status FROM workers ORDER BY id');
        const [workerRates] = workerRatesAvailable
          ? await connection.execute<RowDataPacket[]>('SELECT worker_id,amount FROM live_attendance_worker_rates WHERE work_date=?', [date])
          : [[]];
        const [movements] = await connection.execute<RowDataPacket[]>(liveMovementSql(directoryAvailable), [streamId, sqlUtc(bounds.start), sqlUtc(bounds.endExclusive)]);
        if (movements.length > MAX_MOVEMENTS) throw new LiveAttendanceError('LIVE_ATTENDANCE_LIMIT_EXCEEDED');
        await connection.commit();
        transaction = false;
        const snapshot: LiveAttendanceSnapshot = {
          groups: groups.map(row => ({ id: Number(row.id), name: String(row.name), shiftRate: shiftRate(row, historyAvailable) })),
          workers: workers.map(row => ({ id: Number(row.id), code: String(row.code), name: String(row.full_name), status: String(row.status),
            groupId: row.group_id === null ? null : Number(row.group_id) })),
          movements: movements.map(row => ({ id: String(row.id), source: row.source as SourceSystem, eventType: row.event_type as MovementType,
            workerId: row.resolved_worker_id === null ? null : Number(row.resolved_worker_id), eventTimeUtc: normalizeUtc(row.event_iso) })),
          directoryAvailable,
          workerRatesAvailable,
          workerRateOverrides: workerRates.map(row => ({ workerId: Number(row.worker_id), workDate: date, amount: liveWorkerAmount(String(row.amount)) })),
        };
        return snapshot;
      } catch (error) {
        if (transaction) { try { await connection?.rollback(); } catch { /* Preserve the original failure. */ } }
        if (error instanceof LiveAttendanceError) throw error;
        const code = (error as { code?: string }).code;
        throw new LiveAttendanceError(['INBOX_SCHEMA_NOT_READY', 'ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR'].includes(code ?? '')
          ? 'LIVE_ATTENDANCE_SCHEMA_NOT_READY' : 'LIVE_ATTENDANCE_UNAVAILABLE');
      } finally { connection?.release(); }
    },
    async saveWorkerRate(input, actorId) {
      const date = liveAttendanceDate(input.date);
      if (![input.workerId, actorId].every(id => Number.isSafeInteger(id) && id > 0 && id <= 2_147_483_647)) {
        throw new LiveAttendanceError('LIVE_ATTENDANCE_INVALID_WORKER');
      }
      const amount = input.amount === null ? null : liveWorkerAmount(input.amount);
      const expectedAmount = input.expectedAmount === null ? null : liveWorkerAmount(input.expectedAmount);
      const snapshot = await store.read(date);
      if (!snapshot.workerRatesAvailable) throw new LiveAttendanceError('LIVE_ATTENDANCE_WORKER_RATES_SCHEMA_NOT_READY');
      const report = buildLiveAttendanceReport(date, snapshot);
      const worker = report.groups.flatMap(group => group.workers).find(item => item.id === input.workerId);
      if (!worker?.present) throw new LiveAttendanceError('LIVE_ATTENDANCE_WORKER_NOT_PRESENT');

      let connection: PoolConnection | undefined;
      let transaction = false;
      try {
        connection = await pool.getConnection();
        const [[selected]] = await connection.query<RowDataPacket[]>('SELECT DATABASE() AS database_name');
        if (selected?.database_name !== expectedDatabase) throw new LiveAttendanceError('LIVE_ATTENDANCE_DATABASE_MISMATCH');
        await connection.query("SET SESSION time_zone = '+00:00'");
        await connection.beginTransaction();
        transaction = true;
        // The worker lock also serializes concurrent first overrides with no row yet.
        const [workers] = await connection.execute<RowDataPacket[]>('SELECT id FROM workers WHERE id=? FOR UPDATE', [input.workerId]);
        if (!workers.length) throw new LiveAttendanceError('LIVE_ATTENDANCE_INVALID_WORKER');
        const [rates] = await connection.execute<RowDataPacket[]>(
          'SELECT amount FROM live_attendance_worker_rates WHERE worker_id=? AND work_date=? FOR UPDATE', [input.workerId, date]);
        const currentAmount = rates.length ? liveWorkerAmount(String(rates[0].amount)) : null;
        if (currentAmount !== expectedAmount) throw new LiveAttendanceError('LIVE_ATTENDANCE_WORKER_RATE_CONFLICT');
        if (amount === null) {
          await connection.execute('DELETE FROM live_attendance_worker_rates WHERE worker_id=? AND work_date=?', [input.workerId, date]);
        } else {
          await connection.execute(`INSERT INTO live_attendance_worker_rates (worker_id,work_date,amount,updated_by,updated_at)
            VALUES (?,?,?,?,UTC_TIMESTAMP(6)) ON DUPLICATE KEY UPDATE amount=VALUES(amount),updated_by=VALUES(updated_by),updated_at=UTC_TIMESTAMP(6)`,
          [input.workerId, date, amount, actorId]);
        }
        await connection.commit();
        transaction = false;
      } catch (error) {
        if (transaction) { try { await connection?.rollback(); } catch { /* Preserve the original failure. */ } }
        if (error instanceof LiveAttendanceError) throw error;
        const code = (error as { code?: string }).code;
        throw new LiveAttendanceError(['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR'].includes(code ?? '')
          ? 'LIVE_ATTENDANCE_WORKER_RATES_SCHEMA_NOT_READY' : 'LIVE_ATTENDANCE_UNAVAILABLE');
      } finally { connection?.release(); }
    },
  };
  return store;
}
