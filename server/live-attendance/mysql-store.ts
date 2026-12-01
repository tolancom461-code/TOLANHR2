import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { createMysqlAttendanceSourceInboxStore } from '../attendance-source-inbox/mysql-store';
import { normalizeUtc } from '../attendance-source-inbox/validation';
import { reviewId, riyadhCalendarBounds } from '../attendance-source-review/validation';
import { liveAttendanceDate } from './service';
import { LiveAttendanceError, type LiveAttendanceSnapshot, type LiveAttendanceStore } from './types';
import type { MovementType, SourceSystem } from '../attendance-source-inbox/types';

const MAX_MOVEMENTS = 50_000;
const uuidSql = '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';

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
  return {
    async read(value) {
      const date = liveAttendanceDate(value);
      const bounds = riyadhCalendarBounds(date, date);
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
          "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_TYPE='BASE TABLE' AND TABLE_NAME='attendance_biometric_worker_links'", [expectedDatabase]);
        const directoryAvailable = tables.length === 1;
        const [groups] = await connection.query<RowDataPacket[]>('SELECT id,name FROM `groups` ORDER BY id');
        const [workers] = await connection.query<RowDataPacket[]>('SELECT id,code,full_name,group_id,status FROM workers ORDER BY id');
        const [movements] = await connection.execute<RowDataPacket[]>(liveMovementSql(directoryAvailable), [streamId, bounds.lowerUtc, bounds.upperUtcExclusive]);
        if (movements.length > MAX_MOVEMENTS) throw new LiveAttendanceError('LIVE_ATTENDANCE_LIMIT_EXCEEDED');
        await connection.commit();
        transaction = false;
        const snapshot: LiveAttendanceSnapshot = {
          groups: groups.map(row => ({ id: Number(row.id), name: String(row.name) })),
          workers: workers.map(row => ({ id: Number(row.id), code: String(row.code), name: String(row.full_name), status: String(row.status),
            groupId: row.group_id === null ? null : Number(row.group_id) })),
          movements: movements.map(row => ({ id: String(row.id), source: row.source as SourceSystem, eventType: row.event_type as MovementType,
            workerId: row.resolved_worker_id === null ? null : Number(row.resolved_worker_id), eventTimeUtc: normalizeUtc(row.event_iso) })),
          directoryAvailable,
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
  };
}
