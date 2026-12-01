import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { protectedProcedure, requirePermissionFlag } from '../_core/trpc';
import { createMysqlLiveAttendanceStore } from './mysql-store';
import { buildLiveAttendanceReport, liveAttendanceDate } from './service';
import { LiveAttendanceError, type LiveAttendanceStore } from './types';

async function applicationStore(): Promise<LiveAttendanceStore> {
  const database = process.env.ATTENDANCE_SOURCE_DB_CONFIRMED_NAME;
  if (!database || !/^[A-Za-z0-9_]+$/.test(database)) throw new LiveAttendanceError('LIVE_ATTENDANCE_SCHEMA_NOT_READY');
  const { getDb } = await import('../db/connection');
  const client = (await getDb())?.$client;
  if (!client || typeof client.promise !== 'function') throw new LiveAttendanceError('LIVE_ATTENDANCE_UNAVAILABLE');
  return createMysqlLiveAttendanceStore(client.promise(), database, process.env.BIOMETRIC_SOURCE_STREAM_ID ?? null);
}

export function createLiveAttendanceProcedures(load: () => Promise<LiveAttendanceStore> = applicationStore) {
  return {
    report: protectedProcedure.use(requirePermissionFlag('canViewAttendanceLog'))
      .input(z.object({ date: z.string().refine(value => { try { liveAttendanceDate(value); return true; } catch { return false; } }, 'اختر تاريخًا صحيحًا') }).strict())
      .query(async ({ input }) => {
        try { return buildLiveAttendanceReport(input.date, await (await load()).read(input.date)); }
        catch (error) {
          const code = error instanceof LiveAttendanceError ? error.code : '';
          if (/SCHEMA|DATABASE_MISMATCH/.test(code)) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'سجل حركات المصادر غير جاهز للقراءة في قاعدة الاتصال الحالية.' });
          if (code === 'LIVE_ATTENDANCE_LIMIT_EXCEEDED') throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'عدد حركات اليوم تجاوز حد التقرير. لم تُعرض أعداد جزئية؛ يلزم مراجعة حجم السجل.' });
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'تعذر تحميل تقرير الحضور المباشر. أعد المحاولة.' });
        }
      }),
  };
}

export const liveAttendanceProcedures = createLiveAttendanceProcedures();
