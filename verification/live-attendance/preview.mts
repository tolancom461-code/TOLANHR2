// Local synthetic preview of the production build. No .env or database is loaded.
import path from 'node:path';
import express from 'express';
import { createExpressMiddleware } from '@trpc/server/adapters/express';
import { router, publicProcedure } from '../../server/_core/trpc';
import { createLiveAttendanceProcedures } from '../../server/live-attendance/router';
import type { LiveAttendanceSnapshot } from '../../server/live-attendance/types';

let extra = false;
const store = {
  async read(date: string): Promise<LiveAttendanceSnapshot> {
    const past = date === '2026-11-30';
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
    return { groups: [{ id: 4, name: 'مجموعة الزراعة' }, { id: 5, name: 'مجموعة النظافة والتشغيل بالموقع الرئيسي' }, { id: 6, name: 'مجموعة بدون عمال' }], workers, movements, directoryAvailable: true };
  },
};
const api = router({
  auth: router({ me: publicProcedure.query(() => ({ id: 7, name: 'مسؤول تجريبي', role: 'super_admin' })) }),
  attendance: router({ getPendingCount: publicProcedure.query(() => 0) }),
  notifications: router({ list: publicProcedure.query(() => []), unreadCount: publicProcedure.query(() => 0), getVapidPublicKey: publicProcedure.query(() => null) }),
  liveAttendance: router(createLiveAttendanceProcedures(async () => store)),
});
const root = path.resolve(import.meta.dirname, '../..');
const built = path.join(root, 'tmp/live-attendance-build');
const app = express();
app.get('/api/csrf-token', (_req, res) => res.json({ token: 'synthetic-only' }));
app.get('/fixture/add', (_req, res) => { extra = true; res.json({ synthetic: true }); });
app.get('/fixture/reset', (_req, res) => { extra = false; res.json({ synthetic: true }); });
app.use('/api/trpc', createExpressMiddleware({ router: api, createContext: () => ({ user: { id: 7, role: 'super_admin' } } as never) }));
app.use(express.static(built));
app.get('*', (_req, res) => res.sendFile(path.join(built, 'index.html')));
const server = app.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ url: `http://127.0.0.1:${(server.address() as any).port}/attendance/live-report`, synthetic: true })));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
