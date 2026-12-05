import { useState } from 'react';
import { Activity, AlertCircle, CalendarDays, ChevronDown, ChevronLeft, ChevronRight, Fingerprint, Loader2, QrCode, RefreshCw, Search, UsersRound } from 'lucide-react';
import { trpc } from '@/lib/trpc';
import { useAuth } from '@/_core/hooks/useAuth';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { toast } from 'sonner';
import type { LiveAttendanceReport as LiveReport, LiveMovement, LiveWorker, ShiftDailyRate } from '../../../server/live-attendance/types';

const movementNames: Record<LiveMovement['eventType'], string> = {
  check_in: 'دخول', check_out: 'انصراف', break_out: 'خروج للاستراحة', break_in: 'عودة من الاستراحة',
  overtime_in: 'بداية إضافي', overtime_out: 'نهاية إضافي',
};
const clock = new Intl.DateTimeFormat('ar-SA', { timeZone: 'Asia/Riyadh', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
const rateFormat = new Intl.NumberFormat('ar-SA-u-nu-latn', { maximumFractionDigits: 2 });
const rateLabels = { default: 'افتراضي', inactive: 'اليوم معطّل', unrecorded: 'غير مسجّل', unavailable: 'غير متاح' };

function ShiftRate({ rate, label = 'مبلغ الوردية اليومي' }: { rate: ShiftDailyRate; label?: string }) {
  return <span className="shrink-0 text-right">
    <span className="block text-xs text-muted-foreground">{label}</span>
    <span className="mt-1 block text-sm font-medium tabular-nums">
      {rate.status === 'amount' ? <><bdi>{rateFormat.format(Number(rate.amount))}</bdi> ريال</> : rateLabels[rate.status]}
    </span>
  </span>;
}

function GroupAttendanceTotal({ rate }: { rate: ShiftDailyRate | null }) {
  return <span className="shrink-0 text-right">
    <span className="block text-xs text-muted-foreground">إجمالي مبلغ الحضور</span>
    <span className="mt-1 block text-sm font-semibold tabular-nums">
      {rate?.status === 'amount'
        ? <><bdi>{rateFormat.format(Number(rate.amount))}</bdi> ريال</>
        : rate ? rateLabels[rate.status] : rateLabels.unrecorded}
    </span>
  </span>;
}

function ReportTotals({ data }: { data: LiveReport }) {
  let totalCents = 0;
  let missingAmountCount = 0;
  for (const group of data.groups) {
    for (const worker of group.workers) {
      if (!worker.present) continue;
      if (worker.dailyRate?.status === 'amount') totalCents += Math.round(Number(worker.dailyRate.amount) * 100);
      else missingAmountCount++;
    }
  }
  return <section aria-labelledby="live-report-totals" className="space-y-3">
    <h2 id="live-report-totals" className="text-base font-semibold">الإجماليات</h2>
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Card className="gap-0 py-0 shadow-none"><CardContent className="p-4">
        <p className="text-xs text-muted-foreground">إجمالي الحاضرين</p>
        <p className="mt-2 text-3xl font-bold tabular-nums text-emerald-700 dark:text-emerald-400">{data.summary.present}</p>
      </CardContent></Card>
      <Card className="gap-0 py-0 shadow-none"><CardContent className="p-4">
        <p className="text-xs text-muted-foreground">إجمالي المبالغ</p>
        <p className="mt-2 break-words text-2xl font-bold tabular-nums text-emerald-700 dark:text-emerald-400">
          {missingAmountCount > 0 ? 'غير مكتمل' : <><bdi>{rateFormat.format(totalCents / 100)}</bdi> <span className="text-sm font-medium">ريال</span></>}
        </p>
        {missingAmountCount > 0 && <p className="mt-2 text-xs text-muted-foreground">حاضرون لم يتحدد لهم مبلغ: <bdi>{missingAmountCount}</bdi></p>}
      </CardContent></Card>
      <Card className="gap-0 py-0 shadow-none"><CardContent className="p-4"><p className="text-xs text-muted-foreground">إجمالي العمال</p><p className="mt-2 text-3xl font-bold tabular-nums">{data.summary.workers}</p></CardContent></Card>
      <Card className="gap-0 py-0 shadow-none"><CardContent className="p-4"><p className="text-xs text-muted-foreground">المجموعات</p><p className="mt-2 text-3xl font-bold tabular-nums">{data.summary.groups}</p></CardContent></Card>
    </div>
  </section>;
}

function todayInRiyadh() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function validDate(value: string) {
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
function moveDate(value: string, days: number) {
  const date = new Date(`${value}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
function Time({ value }: { value: string }) {
  return <time dateTime={value} className="whitespace-nowrap tabular-nums">{clock.format(new Date(value))}</time>;
}
function Source({ source }: { source: LiveMovement['source'] }) {
  return <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
    {source === 'biometric' ? <Fingerprint className="size-3.5" /> : <QrCode className="size-3.5" />}{source === 'biometric' ? 'بصمة' : 'QR'}
  </span>;
}

function WorkerRow({ worker, canEditRate, onEditRate }: {
  worker: LiveWorker;
  canEditRate: boolean;
  onEditRate: (worker: LiveWorker) => void;
}) {
  const first = worker.movements[0];
  const last = worker.movements[worker.movements.length - 1];
  return <div className="rounded-xl border bg-background p-3 sm:p-4">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 flex-1 basis-32"><p className="break-words font-medium">{worker.name}</p>
        <p className="mt-1 text-xs text-muted-foreground"><bdi>{worker.code}</bdi>
          {worker.status !== 'active' && <span> · {worker.status === 'archived' ? 'مؤرشف' : 'غير نشط'}</span>}</p>
      </div>
      <div className="flex max-w-full flex-wrap items-start gap-3">
        {worker.present && <div className="space-y-1.5">
          <ShiftRate rate={worker.dailyRate ?? { status: 'unrecorded' }} label="مبلغ العامل اليومي" />
          {worker.rateOverride != null && <span className="block text-xs text-amber-700 dark:text-amber-400">معدّل يدويًا</span>}
          {canEditRate && <Button type="button" size="sm" variant="outline" onClick={() => onEditRate(worker)}
            aria-label={`تعديل مبلغ ${worker.name}`}>تعديل المبلغ</Button>}
        </div>}
        <Badge variant="outline" className={worker.present ? 'shrink-0 border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-200' : 'shrink-0 text-muted-foreground'}>
          {worker.present ? 'حضر' : 'لا توجد حركة'}
        </Badge>
      </div>
    </div>
    {first && last && <>
      <div className="mt-3 grid grid-cols-2 gap-3 text-sm">
        <div><p className="mb-1 text-xs text-muted-foreground">أول حركة</p><Time value={first.eventTimeUtc} /></div>
        <div><p className="mb-1 text-xs text-muted-foreground">آخر حركة</p><Time value={last.eventTimeUtc} /></div>
      </div>
      <details className="mt-3 border-t pt-3">
        <summary className="cursor-pointer text-sm font-medium text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">عرض الحركات ({worker.movements.length})</summary>
        <ul className="mt-3 space-y-2" aria-label={`حركات ${worker.name}`}>
          {worker.movements.map(movement => <li key={movement.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/40 px-3 py-2 text-sm">
            <span>{movementNames[movement.eventType]}</span><Source source={movement.source} /><Time value={movement.eventTimeUtc} />
          </li>)}
        </ul>
      </details>
    </>}
  </div>;
}

type WorkerRateEdit = {
  date: string;
  workerId: number;
  workerName: string;
  workerCode: string;
  expectedAmount: string | null;
  amount: string;
};

export default function LiveAttendanceReport() {
  const { user } = useAuth();
  const utils = trpc.useUtils();
  const today = todayInRiyadh();
  const [date, setDate] = useState(today);
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<string[]>([]);
  const [presentOnly, setPresentOnly] = useState(false);
  const [editingRate, setEditingRate] = useState<WorkerRateEdit | null>(null);
  const canManageRates = ['admin_affairs', 'super_admin'].some(role => role === user?.role);
  const saveWorkerRate = trpc.liveAttendance.saveWorkerRate.useMutation({
    onSuccess: (_result, input) => {
      setEditingRate(null);
      void utils.liveAttendance.report.invalidate({ date: input.date });
      toast.success(input.amount === null ? 'تم استخدام مبلغ المجموعة لهذا العامل واليوم' : 'تم حفظ مبلغ العامل لهذا اليوم');
    },
    onError: (error, input) => {
      if (error.data?.code === 'CONFLICT') {
        setEditingRate(null);
        void utils.liveAttendance.report.invalidate({ date: input.date });
        toast.error('تغيّر مبلغ العامل منذ فتح التعديل. حُدّث التقرير؛ افتح التعديل مرة أخرى.');
        return;
      }
      toast.error(error.message);
    },
  });
  const dateIsValid = validDate(date);
  const report = trpc.liveAttendance.report.useQuery({ date }, {
    enabled: dateIsValid, retry: false, staleTime: 5_000, refetchInterval: 15_000, refetchIntervalInBackground: false,
  });
  const data = dateIsValid ? report.data : undefined;
  const canEditRates = canManageRates && Boolean(data?.workerRatesAvailable) && !saveWorkerRate.isPending;
  const groups = (data?.groups ?? []).filter(group => group.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  const changeDate = (value: string) => { setDate(value); setExpanded([]); };
  const openRateEditor = (worker: LiveWorker) => {
    if (!canEditRates || !worker.present) return;
    saveWorkerRate.reset();
    setEditingRate({ date, workerId: worker.id, workerName: worker.name, workerCode: worker.code,
      expectedAmount: worker.rateOverride ?? null, amount: worker.dailyRate?.status === 'amount' ? worker.dailyRate.amount : '' });
  };
  const amountIsValid = editingRate !== null && /^(?:0|[1-9]\d{0,7})(?:\.\d{1,2})?$/.test(editingRate.amount);
  const persistWorkerRate = (amount: string | null) => {
    if (!editingRate || !canEditRates || (amount !== null && !amountIsValid)) return;
    saveWorkerRate.mutate({ date: editingRate.date, workerId: editingRate.workerId,
      amount, expectedAmount: editingRate.expectedAmount });
  };

  return <div dir="rtl" className="mx-auto w-full max-w-6xl space-y-5 p-4 md:p-6">
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div><div className="flex items-center gap-2"><Activity className="size-6 text-primary" /><h1 className="text-xl font-bold sm:text-2xl">تقرير الحضور المباشر</h1></div>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">يُحتسب العامل حاضرًا عند تسجيل أي حركة بالبصمة أو QR خلال اليوم الوظيفي المختار، مرة واحدة مهما تعددت حركاته.</p>
      </div>
      <Button variant="outline" disabled={!dateIsValid || report.isFetching} onClick={() => void report.refetch()}>
        <RefreshCw className={`size-4 ${report.isFetching ? 'animate-spin' : ''}`} />تحديث
      </Button>
    </header>

    <Card className="gap-0 py-0 shadow-none"><CardContent className="space-y-4 p-4">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end">
        <div className="space-y-2"><Label htmlFor="live-attendance-date">التاريخ</Label><div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="icon" aria-label="اليوم السابق" disabled={!dateIsValid || date === '1000-01-01'} onClick={() => changeDate(moveDate(date, -1))}><ChevronRight className="size-4" /></Button>
          <Input id="live-attendance-date" type="date" min="1000-01-01" max="9999-12-31" className="w-40 sm:w-44" value={date} onChange={event => changeDate(event.target.value)} />
          <Button variant="outline" size="icon" aria-label="اليوم التالي" disabled={!dateIsValid || date === '9999-12-31'} onClick={() => changeDate(moveDate(date, 1))}><ChevronLeft className="size-4" /></Button>
          <Button variant="ghost" disabled={date === today} onClick={() => changeDate(today)}>اليوم</Button>
        </div></div>
        <div className="flex-1 space-y-2"><Label htmlFor="live-attendance-search">المجموعة</Label><div className="relative">
          <Search className="absolute right-3 top-2.5 size-4 text-muted-foreground" /><Input id="live-attendance-search" className="pr-9" placeholder="ابحث عن مجموعة" value={search} onChange={event => setSearch(event.target.value)} />
        </div></div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5"><CalendarDays className="size-3.5" />حسب اليوم الوظيفي المعتمد في البرنامج بتوقيت الرياض</span>
        <span role="status">{report.isFetching ? 'جارٍ تحديث التقرير…' : data ? <>آخر تحديث: <Time value={data.generatedAtUtc} /> · تحديث تلقائي كل 15 ثانية</> : 'تحديث تلقائي كل 15 ثانية'}</span>
      </div>
    </CardContent></Card>

    {!dateIsValid && <p role="alert" className="rounded-xl border border-destructive/30 p-4 text-sm text-destructive">اختر تاريخًا صحيحًا لعرض الحضور.</p>}
    {dateIsValid && report.error && <div role="alert" className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">
      <AlertCircle className="mt-0.5 size-4 shrink-0" /><div><p>{report.error.message}</p>{data && <p className="mt-1">البيانات الظاهرة من آخر تحديث ناجح؛ تعذر تحديثها الآن.</p>}</div>
    </div>}
    {dateIsValid && report.isLoading && <div role="status" className="flex items-center justify-center gap-2 py-16 text-muted-foreground"><Loader2 className="size-5 animate-spin" />جارٍ تحميل المجموعات والحضور…</div>}

    {data && <>
      <ReportTotals data={data} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">اضغط على اسم المجموعة لعرض عمالها · وفق مجموعات العمال الحالية</p>
        <label className="flex cursor-pointer items-center gap-2 text-sm"><input type="checkbox" className="size-4 accent-primary" checked={presentOnly} onChange={event => setPresentOnly(event.target.checked)} />الحاضرون فقط</label>
      </div>
      <div className="space-y-3">
        {groups.map(group => {
          const workers = presentOnly ? group.workers.filter(worker => worker.present) : group.workers;
          const key = String(group.id ?? 'ungrouped');
          return <Collapsible key={key} open={expanded.includes(key)} onOpenChange={open => setExpanded(previous => open ? [...previous, key] : previous.filter(item => item !== key))} className="rounded-xl border bg-card px-4">
            <CollapsibleTrigger asChild><button type="button" data-live-group-trigger className="group flex w-full flex-wrap items-center justify-between gap-3 rounded-lg py-4 text-right outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <span className="flex min-w-0 flex-1 basis-40 items-center gap-3"><UsersRound className="size-5 shrink-0 text-muted-foreground" />
                <span className="min-w-0"><span className="break-words text-base font-semibold">{group.name} <span className={group.presentCount ? 'text-emerald-700 dark:text-emerald-400' : 'text-muted-foreground'}>({group.presentCount})</span></span>
                  <span className="mt-1 block text-xs font-normal text-muted-foreground">من {group.workers.length} عامل</span></span>
              </span><ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180 sm:order-last" />
              <span className="flex w-full flex-wrap items-start gap-x-6 gap-y-3 sm:w-auto">
                {group.shiftRate && <ShiftRate rate={group.shiftRate} />}
                <GroupAttendanceTotal rate={group.attendanceTotal} />
              </span>
            </button></CollapsibleTrigger>
            <CollapsibleContent data-live-group-content><div className="grid gap-3 border-t py-4 md:grid-cols-2">
              {workers.map(worker => <WorkerRow key={worker.id} worker={worker} canEditRate={canEditRates} onEditRate={openRateEditor} />)}
              {workers.length === 0 && <p className="py-5 text-center text-sm text-muted-foreground md:col-span-2">{presentOnly ? 'لا يوجد حاضرون في هذه المجموعة لهذا التاريخ.' : 'لا يوجد عمال منتمون إلى هذه المجموعة.'}</p>}
            </div></CollapsibleContent>
          </Collapsible>;
        })}
      </div>
      {groups.length === 0 && <p className="rounded-xl border py-12 text-center text-sm text-muted-foreground">{search ? 'لا توجد مجموعة تطابق البحث.' : 'لا توجد مجموعات أو عمال لعرضهم.'}</p>}
    </>}
    <Dialog open={editingRate !== null} onOpenChange={open => { if (!open && !saveWorkerRate.isPending) setEditingRate(null); }}>
      <DialogContent dir="rtl" showCloseButton={!saveWorkerRate.isPending}>
        <form className="space-y-5" onSubmit={event => { event.preventDefault(); persistWorkerRate(editingRate?.amount ?? ''); }}>
          <DialogHeader className="text-right sm:text-right">
            <DialogTitle>تعديل مبلغ العامل</DialogTitle>
            <DialogDescription>
              تعديل مبلغ هذا العامل في اليوم الوظيفي المحدد فقط، ويُحدَّث إجمالي حضور مجموعته بعد الحفظ.
            </DialogDescription>
          </DialogHeader>
          {editingRate && <>
            <div className="space-y-1 rounded-lg bg-muted/50 p-3 text-sm">
              <p className="break-words font-medium">{editingRate.workerName} <bdi className="text-muted-foreground">({editingRate.workerCode})</bdi></p>
              <p>اليوم الوظيفي: <bdi>{editingRate.date}</bdi></p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="live-worker-rate">المبلغ اليومي بالريال</Label>
              <Input id="live-worker-rate" dir="ltr" inputMode="decimal" maxLength={11}
                value={editingRate.amount} disabled={saveWorkerRate.isPending} placeholder="120.00"
                aria-describedby="live-worker-rate-help" aria-invalid={editingRate.amount !== '' && !amountIsValid}
                onChange={event => setEditingRate(previous => previous ? { ...previous, amount: event.target.value } : null)} />
              <p id="live-worker-rate-help" className="text-xs text-muted-foreground">من 0 إلى 99,999,999.99 ريال، بحد أقصى منزلتين عشريتين.</p>
            </div>
            <DialogFooter className="flex-wrap">
              {editingRate.expectedAmount !== null && <Button type="button" variant="outline" disabled={!canEditRates}
                onClick={() => persistWorkerRate(null)}>استخدام مبلغ المجموعة</Button>}
              <Button type="button" variant="outline" disabled={saveWorkerRate.isPending} onClick={() => setEditingRate(null)}>إلغاء</Button>
              <Button type="submit" disabled={!canEditRates || !amountIsValid}>
                {saveWorkerRate.isPending && <Loader2 className="size-4 animate-spin" />}{saveWorkerRate.isPending ? 'جارٍ الحفظ…' : 'حفظ المبلغ'}
              </Button>
            </DialogFooter>
          </>}
        </form>
      </DialogContent>
    </Dialog>
  </div>;
}
