import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { protectedProcedure, requirePermissionFlag, router } from "../_core/trpc";
import * as db from "../db";

const scheduleDate = z.string().date().refine(date => date >= '1000-01-01', 'تاريخ سريان غير صالح');
const scheduleTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/);
const shiftHours = z.number().min(0).max(24);
const dailyRate = z.string().regex(/^\d{1,8}(\.\d{1,2})?$/);
const weeklyShift = z.object({
  dayOfWeek: z.number().int().min(0).max(6),
  startTime: scheduleTime,
  endTime: scheduleTime,
  requiredHours: shiftHours,
  isActive: z.boolean(),
  dailyRate: dailyRate.optional(),
  expectedDailyRate: z.string().nullable().optional(),
  expected: z.object({
    startTime: z.string(), endTime: z.string(), requiredHours: z.number(),
    isActive: z.boolean(), dailyRate: z.string().nullable(),
  }).nullable().optional(),
});

function throwScheduleError(error: unknown, fallback: string): never {
  if (error instanceof db.ScheduleWriteError) {
    throw new TRPCError({ code: error.code, message: error.message, cause: error });
  }
  throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: fallback, cause: error });
}

export const groupSchedulesRouter = router({
    listByGroup: protectedProcedure
      .input(z.object({
        groupId: z.number().optional(),
      }))
      .query(async ({ input }) => {
        try {
          const schedules = await db.getGroupSchedules(input.groupId);
          return schedules;
        } catch (error) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to fetch group schedules',
            cause: error,
          });
        }
      }),

    update: protectedProcedure
      .input(z.object({
        id: z.number(),
        startTime: scheduleTime.optional(),
        endTime: scheduleTime.optional(),
        requiredHours: shiftHours.optional(),
        effectiveDate: scheduleDate.optional(),
      }))
      .use(requirePermissionFlag('canManageGroups'))
      .mutation(async ({ input, ctx }) => {
        try {
          const updated = await db.updateGroupSchedule(
            input.id,
            input.startTime,
            input.endTime,
            input.requiredHours,
            input.effectiveDate
          );
          await db.logAudit({ userId: ctx.user?.id, action: 'UPDATE_GROUP_SCHEDULE', tableName: 'groups', recordId: input.id, newValues: { startTime: input.startTime, endTime: input.endTime, requiredHours: input.requiredHours, effectiveDate: input.effectiveDate } });
          return updated;
        } catch (error) {
          throwScheduleError(error, 'تعذّر تحديث الوردية');
        }
      }),

    saveWeeklySchedules: protectedProcedure
      .input(z.object({
        groupId: z.number(),
        schedules: z.array(weeklyShift).min(1).max(7).refine(
          rows => new Set(rows.map(row => row.dayOfWeek)).size === rows.length, 'تكرر يوم الأسبوع'),
        effectiveDate: scheduleDate.optional(),
      }))
      .use(requirePermissionFlag('canManageGroups'))
      .mutation(async ({ input, ctx }) => {
        try {
          const result = await db.saveWeeklySchedules(
            input.groupId,
            input.schedules,
            input.effectiveDate
          );
          await db.logAudit({ userId: ctx.user?.id, action: 'UPDATE_WEEKLY_SCHEDULES', tableName: 'groups', recordId: input.groupId, newValues: { schedulesCount: input.schedules.length, effectiveDate: input.effectiveDate } });
          return result;
        } catch (error) {
          throwScheduleError(error, 'تعذّر حفظ الورديات الأسبوعية');
        }
      }),

    editorState: protectedProcedure
      .input(z.object({ groupId: z.number().int().positive(), effectiveDate: scheduleDate }))
      .query(({ input }) => db.getScheduleEditorState(input.groupId, input.effectiveDate)),

    weekdayLocks: protectedProcedure
      .input(z.object({ groupId: z.number().int().positive(), effectiveDate: scheduleDate }))
      .query(({ input }) => db.getScheduleWeekdayLocks(input.groupId, input.effectiveDate)),

    checkDateConflict: protectedProcedure
      .input(z.object({
        groupId: z.number(),
        effectiveDate: scheduleDate,
      }))
      .query(async ({ input }) => {
        try {
          const conflict = await db.checkScheduleDateConflict(
            input.groupId,
            input.effectiveDate
          );
          return conflict;
        } catch (error) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to check date conflict',
            cause: error,
          });
        }
      }),

    getEarliestSafeDate: protectedProcedure
      .input(z.object({
        groupId: z.number(),
      }))
      .query(async ({ input }) => {
        try {
          const safeDate = await db.getEarliestSafeEffectiveDate(input.groupId);
          return { safeDate };
        } catch (error) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to get earliest safe date',
            cause: error,
          });
        }
      }),

    getRecentChanges: protectedProcedure
      .input(z.object({
        hoursThreshold: z.number().optional().default(24),
      }))
      .query(async ({ input }) => {
        try {
          const changes = await db.getRecentScheduleChanges(input.hoursThreshold);
          return changes;
        } catch (error) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to get recent schedule changes',
            cause: error,
          });
        }
      }),
});
