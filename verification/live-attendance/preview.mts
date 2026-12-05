// Local synthetic preview of the production build. No .env or database is loaded.
import path from 'node:path';
import express from 'express';
import { z } from 'zod';
import { createExpressMiddleware } from '@trpc/server/adapters/express';
import { router, publicProcedure } from '../../server/_core/trpc';
import { createLiveAttendanceProcedures } from '../../server/live-attendance/router';
import { buildLiveAttendanceReport, liveAttendanceDate, liveWorkerAmount } from '../../server/live-attendance/service';
import { LiveAttendanceError, type LiveAttendanceSnapshot, type LiveAttendanceStore } from '../../server/live-attendance/types';

let extra = false;
const workerRates = new Map<string, { workerId: number; workDate: string; amount: string }>();
const store: LiveAttendanceStore = {
  async read(date: string): Promise<LiveAttendanceSnapshot> {
    liveAttendanceDate(date);
    const past = date === '2026-12-04';
    const workers = Array.from({ length: 8 }, (_, index) => ({ id: index + 1, code: `W${index + 1}`,
      name: ['أحمد — عامل تجريبي', 'خالد — عامل تجريبي', 'سعيد — عامل تجريبي', 'علي — عامل تجريبي', 'محمد — عامل تجريبي', 'عبدالله — عامل تجريبي', 'ناصر — عامل تجريبي', 'عامل بدون مجموعة'][index],
      groupId: index < 6 ? 4 : index === 6 ? 5 : null, status: 'active' }));
    const movements: LiveAttendanceSnapshot['movements'] = [
      { id: 'a', workerId: 1, source: 'qr', eventType: 'check_in', eventTimeUtc: `${date}T05:00:00.000000Z` },
      ...(!past ? [
        { id: 'b', workerId: 1, source: 'biometric' as const, eventType: 'check_out' as const, eventTimeUtc: `${date}T14:00:00.000000Z` },
        { id: 'c', workerId: 2, source: 'biometric' as const, eventType: 'check_out' as const, eventTimeUtc: `${date}T13:00:00.000000Z` },
        { id: 'd', workerId: 3, source: 'biometric' as const, eventType: 'break_in' as const, eventTimeUtc: `${date}T08:00:00.000000Z` },
        { id: 'e', workerId: 4, source: 'qr' as const, eventType: 'overtime_in' as const, eventTimeUtc: `${date}T12:00:00.000000Z` },
        { id: 'f', workerId: null, source: 'biometric' as const, eventType: 'check_in' as const, eventTimeUtc: `${date}T07:00:00.000000Z` },
      ] : []),
    ];
    if (extra && !past) movements.push({ id: 'g', workerId: 5, source: 'biometric', eventType: 'break_out', eventTimeUtc: `${date}T10:00:00.000000Z` });
    return { groups: [{ id: 4, name: 'مجموعة الزراعة', shiftRate: { status: 'amount', amount: past ? '100.00' : '120.00' } },
      { id: 5, name: 'مجموعة النظافة والتشغيل بالموقع الرئيسي', shiftRate: { status: 'default' } },
      { id: 6, name: 'مجموعة بدون عمال', shiftRate: { status: 'unrecorded' } }], workers, movements, directoryAvailable: true,
      workerRatesAvailable: true,
      workerRateOverrides: Array.from(workerRates.values()).filter(rate => rate.workDate === date).map(rate => ({ ...rate })),
    };
  },
  async saveWorkerRate(input, actorId) {
    const date = liveAttendanceDate(input.date);
    if (![input.workerId, actorId].every(id => Number.isSafeInteger(id) && id > 0 && id <= 2_147_483_647)) {
      throw new LiveAttendanceError('LIVE_ATTENDANCE_INVALID_WORKER');
    }
    const amount = input.amount === null ? null : liveWorkerAmount(input.amount);
    const expectedAmount = input.expectedAmount === null ? null : liveWorkerAmount(input.expectedAmount);
    const report = buildLiveAttendanceReport(date, await store.read(date));
    const worker = report.groups.flatMap(group => group.workers).find(item => item.id === input.workerId);
    if (!worker?.present) throw new LiveAttendanceError('LIVE_ATTENDANCE_WORKER_NOT_PRESENT');
    const key = `${input.workerId}:${date}`;
    const current = workerRates.get(key)?.amount ?? null;
    if (current !== expectedAmount) throw new LiveAttendanceError('LIVE_ATTENDANCE_WORKER_RATE_CONFLICT');
    if (amount === null) workerRates.delete(key);
    else workerRates.set(key, { workerId: input.workerId, workDate: date, amount });
  },
};
const weekday = z.object({ dayOfWeek: z.number().int(), startTime: z.string(), endTime: z.string(), requiredHours: z.number(),
  isActive: z.boolean(), dailyRate: z.string().optional(), expectedDailyRate: z.string().nullable() });
const weekInput = z.object({ groupId: z.number(), effectiveDate: z.string() });
const saveInput = weekInput.extend({ schedules: z.array(weekday) });
const submissions: z.infer<typeof saveInput>[] = [];
let batchExists = true;
const versions = [
  { id: 4, groupId: 4, dayOfWeek: 4, effectiveDate: '2026-11-02', startTime: '08:00', endTime: '16:00', requiredHours: '8', isActive: 1, dailyRate: '120.00' },
  { id: 3, groupId: 4, dayOfWeek: 6, effectiveDate: '2026-12-05', startTime: '08:00', endTime: '16:00', requiredHours: '8', isActive: 1, dailyRate: '120.00' },
  { id: 2, groupId: 4, dayOfWeek: 6, effectiveDate: '2026-11-02', startTime: '08:00', endTime: '16:00', requiredHours: '8', isActive: 1, dailyRate: '95.00' },
  { id: 1, groupId: 4, dayOfWeek: 0, effectiveDate: '2026-11-02', startTime: '08:00', endTime: '16:00', requiredHours: '8', isActive: 1, dailyRate: '100.00' },
];
const api = router({
  auth: router({ me: publicProcedure.query(() => ({ id: 7, name: 'مسؤول تجريبي', role: 'super_admin' })) }),
  attendance: router({ getPendingCount: publicProcedure.query(() => 0) }),
  notifications: router({ list: publicProcedure.query(() => []), unreadCount: publicProcedure.query(() => 0), getVapidPublicKey: publicProcedure.query(() => null) }),
  groups: router({ list: publicProcedure.query(() => [{ id: 4, name: 'مجموعة الزراعة' }, { id: 6, name: 'مجموعة بدون جدول' }]) }),
  groupSchedules: router({
    listByGroup: publicProcedure.input(z.object({ groupId: z.number() })).query(({ input }) => versions.filter(v => v.groupId === input.groupId)),
    editorState: publicProcedure.input(weekInput).query(({ input }) => {
      const saved = submissions.filter(s => s.groupId === input.groupId).at(-1);
      const rates = (saved?.schedules ?? []).map(s => ({ dayOfWeek: s.dayOfWeek, dailyRate: s.dailyRate ?? null }));
      const locks = batchExists && input.groupId === 4 && input.effectiveDate <= '2026-12-10'
        ? [{ dayOfWeek: 4, batchCode: 'DEC-10', periodStart: '2026-12-10', periodEnd: '2026-12-10', lockedDate: '2026-12-10', status: 'draft' }] : [];
      return { startDate: '2026-12-03', rates, rateHistoryDays: rates.map(r => r.dayOfWeek), locks };
    }),
    saveWeeklySchedules: publicProcedure.input(saveInput).mutation(({ input }) => { submissions.push(input); return { success: true, count: input.schedules.length }; }),
  }),
  liveAttendance: router(createLiveAttendanceProcedures(async () => store)),
});
const root = path.resolve(import.meta.dirname, '../..');
const built = path.resolve(root, process.env.LIVE_ATTENDANCE_PREVIEW_BUILD ?? 'tmp/live-attendance-build');
const app = express();
app.get('/api/csrf-token', (_req, res) => res.json({ token: 'synthetic-only' }));
app.get('/fixture/add', (_req, res) => { extra = true; res.json({ synthetic: true }); });
app.get('/fixture/reset', (_req, res) => { extra = false; workerRates.clear(); submissions.length = 0; batchExists = true; res.json({ synthetic: true }); });
app.get('/fixture/submitted', (_req, res) => res.json(submissions));
app.get('/fixture/delete-batch', (_req, res) => { batchExists = false; res.json({ synthetic: true }); });
app.use('/api/trpc', createExpressMiddleware({ router: api, createContext: () => ({ user: { id: 7, role: 'super_admin' } } as never) }));
app.use(express.static(built));
app.get('*', (_req, res) => res.sendFile(path.join(built, 'index.html')));
const server = app.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ url: `http://127.0.0.1:${(server.address() as any).port}/attendance/live-report`, synthetic: true })));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
