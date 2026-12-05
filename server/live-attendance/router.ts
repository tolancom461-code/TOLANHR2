import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { protectedProcedure, requirePermissionFlag } from '../_core/trpc';
import { createMysqlLiveAttendanceStore } from './mysql-store';
import { buildLiveAttendanceReport, liveAttendanceDate, liveWorkerAmount } from './service';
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
  const date = z.string().refine(value => { try { liveAttendanceDate(value); return true; } catch { return false; } }, 'اختر تاريخًا صحيحًا');
  const amount = z.string().refine(value => { try { liveWorkerAmount(value); return true; } catch { return false; } }, 'أدخل مبلغًا صحيحًا من صفر إلى 99,999,999.99 ريال، بمنزلتين عشريتين كحد أقصى').nullable();
  return {
    report: protectedProcedure.use(requirePermissionFlag('canViewAttendanceLog'))
      .input(z.object({ date }).strict())
      .query(async ({ input }) => {
        try { return buildLiveAttendanceReport(input.date, await (await load()).read(input.date)); }
        catch (error) {
          const code = error instanceof LiveAttendanceError ? error.code : '';
          if (/SCHEMA|DATABASE_MISMATCH/.test(code)) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'سجل حركات المصادر غير جاهز للقراءة في قاعدة الاتصال الحالية.' });
          if (code === 'LIVE_ATTENDANCE_LIMIT_EXCEEDED') throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'عدد حركات اليوم تجاوز حد التقرير. لم تُعرض أعداد جزئية؛ يلزم مراجعة حجم السجل.' });
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'تعذر تحميل تقرير الحضور المباشر. أعد المحاولة.' });
        }
      }),
    saveWorkerRate: protectedProcedure.use(requirePermissionFlag('canViewAttendanceLog')).use(requirePermissionFlag('canEditAttendanceLog'))
      .input(z.object({ date, workerId: z.number().int().min(1).max(2_147_483_647), amount, expectedAmount: amount }).strict())
      .mutation(async ({ input, ctx }) => {
        try {
          await (await load()).saveWorkerRate(input, ctx.user.id);
          return { success: true };
        } catch (error) {
          const code = error instanceof LiveAttendanceError ? error.code : '';
          if (/SCHEMA|DATABASE_MISMATCH/.test(code)) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'تعديل مبلغ العامل غير متاح حاليًا. يلزم استكمال تهيئة حفظ مبالغ التقرير.' });
          if (code === 'LIVE_ATTENDANCE_WORKER_RATE_CONFLICT') throw new TRPCError({ code: 'CONFLICT', message: 'عُدّل مبلغ العامل منذ فتح التعديل. حدّث التقرير ثم أعد المحاولة.' });
          if (code === 'LIVE_ATTENDANCE_WORKER_NOT_PRESENT') throw new TRPCError({ code: 'BAD_REQUEST', message: 'يمكن تعديل مبلغ العامل الحاضر في اليوم المختار فقط.' });
          if (/INVALID_(DATE|AMOUNT|WORKER)$/.test(code)) throw new TRPCError({ code: 'BAD_REQUEST', message: 'بيانات تعديل المبلغ غير صالحة.' });
          if (code === 'LIVE_ATTENDANCE_LIMIT_EXCEEDED') throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'تعذر التحقق من حضور العامل لأن عدد حركات اليوم تجاوز حد التقرير.' });
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'تعذر حفظ مبلغ العامل. أعد المحاولة.' });
        }
      }),
  };
}

export const liveAttendanceProcedures = createLiveAttendanceProcedures();
