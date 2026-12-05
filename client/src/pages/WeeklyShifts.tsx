import { useEffect, useState } from 'react';
import { trpc } from '@/lib/trpc';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { toast } from 'sonner';
import { Calendar, Clock, Save, LockKeyhole, History } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';

const DAYS_OF_WEEK = [
  { id: 0, name: 'الأحد', nameEn: 'Sunday' },
  { id: 1, name: 'الإثنين', nameEn: 'Monday' },
  { id: 2, name: 'الثلاثاء', nameEn: 'Tuesday' },
  { id: 3, name: 'الأربعاء', nameEn: 'Wednesday' },
  { id: 4, name: 'الخميس', nameEn: 'Thursday' },
  { id: 5, name: 'الجمعة', nameEn: 'Friday' },
  { id: 6, name: 'السبت', nameEn: 'Saturday' },
];

interface DaySchedule {
  dayOfWeek: number;
  startTime: string;
  endTime: string;
  requiredHours: number;
  isActive: boolean;
  dailyRate: string; // ✅ الراتب اليومي المخصص لهذا اليوم (فارغ = استخدام راتب المجموعة)
}

const riyadhDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' });
const arabicDate = new Intl.DateTimeFormat('ar-SA-u-ca-gregory', { timeZone: 'Asia/Riyadh', dateStyle: 'long' });
function displayDate(value: string) {
  return arabicDate.format(new Date(value + 'T12:00:00Z'));
}

export default function WeeklyShifts() {
  const [selectedGroupId, setSelectedGroupId] = useState<number | null>(null);
  const [applyOption, setApplyOption] = useState<'today' | 'custom' | null>(null);
  const [customDate, setCustomDate] = useState('');
  const [edits, setEdits] = useState<Record<number, Partial<DaySchedule>>>({});
  const [showHistory, setShowHistory] = useState(false);
  const today = riyadhDay.format(new Date());
  const effectiveDate = applyOption === 'custom' ? customDate : today;
  const dateReady = /^[1-9]\d{3}-\d{2}-\d{2}$/.test(effectiveDate);

  const utils = trpc.useUtils();
  const { data: groups, isLoading: loadingGroups } = trpc.groups.list.useQuery();
  const versions = trpc.groupSchedules.listByGroup.useQuery({ groupId: selectedGroupId! }, { enabled: !!selectedGroupId });
  const editor = trpc.groupSchedules.editorState.useQuery(
    { groupId: selectedGroupId!, effectiveDate },
    { enabled: !!selectedGroupId && dateReady, refetchInterval: 15_000, refetchIntervalInBackground: false },
  );
  useEffect(() => {
    if (!editor.data || applyOption !== null) return;
    setCustomDate(editor.data.startDate);
    setApplyOption(editor.data.rateHistoryDays.length && today >= editor.data.startDate ? 'today' : 'custom');
  }, [editor.data, applyOption, today]);
  const saveSchedulesMutation = trpc.groupSchedules.saveWeeklySchedules.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.groupSchedules.listByGroup.invalidate({ groupId: selectedGroupId! }),
        utils.groupSchedules.editorState.invalidate({ groupId: selectedGroupId! }),
        utils.liveAttendance.report.invalidate(),
      ]);
      setEdits({});
      toast.success('تم حفظ الورديات الأسبوعية بنجاح');
    },
    onError: error => {
      toast.error(error.message);
      if (error.data?.code === 'CONFLICT') void versions.refetch();
      void editor.refetch();
    },
  });
  const editable = applyOption !== null && dateReady && versions.isSuccess && editor.isSuccess
    && effectiveDate >= editor.data.startDate && !saveSchedulesMutation.isPending;
  const existingSchedules = versions.data;
  // listByGroup orders versions by descending date and id; an undated row is the legacy baseline.
  const selectedVersions = DAYS_OF_WEEK.map(day => existingSchedules?.find(s =>
    s.dayOfWeek === day.id && (!s.effectiveDate || s.effectiveDate <= effectiveDate)));
  const baseline: DaySchedule[] = selectedVersions.map((row, day) => {
    const rate = editor.data?.rates.find(item => item.dayOfWeek === day);
    return {
      dayOfWeek: day,
      startTime: row?.startTime ?? '08:00',
      endTime: row?.endTime ?? '16:00',
      requiredHours: Number(row?.requiredHours ?? 8),
      isActive: row ? Boolean(row.isActive) : true,
      dailyRate: (rate ? rate.dailyRate : row?.dailyRate) ?? '',
    };
  });
  const schedules = baseline.map(s => ({ ...s, ...edits[s.dayOfWeek] }));
  const changeDay = (day: number, changes: Partial<DaySchedule>) =>
    setEdits(previous => ({ ...previous, [day]: { ...previous[day], ...changes } }));
  const lockedDays = new Set(editor.data?.locks.map(lock => lock.dayOfWeek));
  const hasLockedEdit = schedules.some((shift, day) => lockedDays.has(day) && (
    shift.startTime !== baseline[day].startTime || shift.endTime !== baseline[day].endTime || shift.isActive !== baseline[day].isActive));
  const handleSaveAll = () => {
    if (!editable || !selectedGroupId || hasLockedEdit) return;
    saveSchedulesMutation.mutate({
      groupId: selectedGroupId, effectiveDate,
      schedules: schedules.map(s => {
        const row = selectedVersions[s.dayOfWeek];
        const expected = row ? { startTime: row.startTime, endTime: row.endTime, requiredHours: Number(row.requiredHours),
          isActive: Boolean(row.isActive), dailyRate: row.dailyRate } : null;
        return { ...s, dailyRate: s.dailyRate || undefined, expected, expectedDailyRate: baseline[s.dayOfWeek].dailyRate || null };
      }),
    });
  };

  const calculateHours = (startTime: string, endTime: string): number => {
    const [startHour, startMin] = startTime.split(':').map(Number);
    const [endHour, endMin] = endTime.split(':').map(Number);
    
    let hours = endHour - startHour;
    let minutes = endMin - startMin;
    
    if (hours < 0) hours += 24; // Handle overnight shifts
    if (minutes < 0) {
      hours -= 1;
      minutes += 60;
    }
    
    return hours + minutes / 60;
  };

  // Group schedules by effective date for history
  const scheduleHistory: Record<string, NonNullable<typeof existingSchedules>> = {};
  for (const row of existingSchedules ?? []) {
    (scheduleHistory[row.effectiveDate ?? ''] ??= []).push(row);
  }
  const historyDates = Object.keys(scheduleHistory).sort().reverse();

  return (
    <div className="container mx-auto py-6 space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-3xl font-bold">إدارة الورديات الأسبوعية</h1>
          <p className="text-muted-foreground mt-2">
            قم بتعيين أوقات وردية مختلفة لكل يوم من أيام الأسبوع
          </p>
        </div>
      </div>

      {/* Group Selection */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Calendar className="h-5 w-5" />
            اختيار المجموعة
          </CardTitle>
          <CardDescription>
            اختر المجموعة التي تريد إدارة ورديات أيامها الأسبوعية
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <Label>المجموعة</Label>
            <Select
              value={selectedGroupId?.toString() || ''}
              disabled={saveSchedulesMutation.isPending}
              onValueChange={value => { setSelectedGroupId(Number(value)); setApplyOption(null); setEdits({}); setShowHistory(false); }}
            >
              <SelectTrigger>
                <SelectValue placeholder="اختر مجموعة" />
              </SelectTrigger>
              <SelectContent>
                {loadingGroups ? (
                  <SelectItem value="loading" disabled>
                    جاري التحميل...
                  </SelectItem>
                ) : (
                  groups?.map((group: any) => (
                    <SelectItem key={group.id} value={group.id.toString()}>
                      {group.nameAr || group.name}
                    </SelectItem>
                  ))
                )}
              </SelectContent>
            </Select>
          </div>
        </CardContent>
      </Card>

      {/* Apply Date Options */}
      {selectedGroupId && (
        <>
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Calendar className="h-5 w-5" />
                تاريخ سريان أوقات الورديات
              </CardTitle>
              <CardDescription>
                يحدد هذا التاريخ بداية تطبيق تغيير الأوقات وتفعيل أيام العمل.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <RadioGroup value={applyOption ?? ''} disabled={applyOption === null || saveSchedulesMutation.isPending}
                onValueChange={value => { setApplyOption(value === 'custom' ? 'custom' : 'today'); setEdits({}); }}>
                <div className="flex items-center space-x-2 space-x-reverse">
                  <RadioGroupItem value="today" id="today" />
                  <Label htmlFor="today" className="cursor-pointer">
                    من اليوم ({displayDate(today)})
                  </Label>
                </div>
                <div className="flex items-center space-x-2 space-x-reverse">
                  <RadioGroupItem value="custom" id="custom" />
                  <Label htmlFor="custom" className="cursor-pointer">
                    من تاريخ محدد
                  </Label>
                </div>
              </RadioGroup>

              {applyOption === 'custom' && (
                <div className="space-y-2 mr-6">
                  <Label htmlFor="weekly-effective-date">تاريخ سريان الأوقات والتفعيل</Label>
                  <Input id="weekly-effective-date" type="date" value={customDate} min={editor.data?.startDate} max="9999-12-31"
                    disabled={saveSchedulesMutation.isPending}
                    onChange={e => { setCustomDate(e.target.value); setEdits({}); }} />
                </div>
              )}
              {dateReady && editor.data && effectiveDate < editor.data.startDate && (
                <p role="alert" className="text-sm text-destructive">اختر {displayDate(editor.data.startDate)} أو تاريخًا بعده لحفظ الورديات.</p>
              )}
              {(versions.isError || editor.isError) && <Alert variant="destructive">
                <AlertDescription>تعذّر تحميل الورديات أو مبالغها أو التحقق من قفل دفعات الرواتب.
                  <Button variant="link" onClick={() => { void versions.refetch(); if (dateReady) void editor.refetch(); }}>إعادة المحاولة</Button>
                </AlertDescription>
              </Alert>}
            </CardContent>
          </Card>

          {/* Weekly Schedule */}
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Clock className="h-5 w-5" />
                جدول الورديات الأسبوعي
              </CardTitle>
              {editor.data && <CardDescription>
                عند الحفظ يُطبّق مبلغ كل يوم على جميع تواريخه المفتوحة من {displayDate(editor.data.startDate)}، بما فيها التواريخ السابقة.
                تحتفظ الأيام المشمولة بدفعات رواتب بمبالغها. بعد حذف آخر دفعة تغطي اليوم، احفظ مجددًا لتحديث مبلغه.
              </CardDescription>}
            </CardHeader>
            <CardContent>
              <div className="space-y-4">
                {DAYS_OF_WEEK.map((day) => {
                  const schedule = schedules.find(s => s.dayOfWeek === day.id)!;
                  const calculatedHours = calculateHours(schedule.startTime, schedule.endTime);
                  const lock = editor.data?.locks.find(item => item.dayOfWeek === day.id);
                  const readOnly = !editable || !!lock;

                  return (
                    <div
                      key={day.id}
                      className={`p-4 border rounded-lg ${
                        schedule.isActive ? 'bg-background' : 'bg-muted/50'
                      }`}
                    >
                      <div className="grid gap-4 md:grid-cols-6 items-end">
                        <div className="space-y-2">
                          <Label className="text-base font-semibold">{day.name}</Label>
                          <div className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={schedule.isActive}
                              aria-label={`تفعيل ${day.name}`} disabled={readOnly}
                              onChange={e => changeDay(day.id, { isActive: e.target.checked })}
                              className="h-4 w-4"
                            />
                            <span className="text-sm text-muted-foreground">
                              {schedule.isActive ? 'فعّال' : 'معطّل'}
                            </span>
                          </div>
                        </div>

                        <div className="space-y-2">
                          <Label>وقت البداية</Label>
                          <Input
                            type="time"
                            value={schedule.startTime}
                            aria-label={`بداية وردية ${day.name}`}
                            onChange={e => changeDay(day.id, { startTime: e.target.value })}
                            disabled={readOnly || !schedule.isActive}
                          />
                        </div>

                        <div className="space-y-2">
                          <Label>وقت النهاية</Label>
                          <Input
                            type="time"
                            value={schedule.endTime}
                            aria-label={`نهاية وردية ${day.name}`}
                            onChange={e => changeDay(day.id, { endTime: e.target.value })}
                            disabled={readOnly || !schedule.isActive}
                          />
                        </div>

                        <div className="space-y-2">
                          <Label>عدد الساعات</Label>
                          <div className="flex items-center h-10 px-3 border rounded-md bg-muted">
                            <span className="text-sm font-medium">
                              {calculatedHours.toFixed(1)} ساعة
                            </span>
                          </div>
                        </div>

                        {/* ✅ حقل الراتب اليومي المخصص لهذا اليوم */}
                        <div className="space-y-2">
                          <Label>مبلغ الوردية (ريال)</Label>
                          <Input
                            type="number"
                            step="0.01"
                            min="0"
                            placeholder="افتراضي"
                            value={schedule.dailyRate}
                            aria-label={`مبلغ وردية ${day.name}`}
                            onChange={e => changeDay(day.id, { dailyRate: e.target.value })}
                            disabled={!editable || !schedule.isActive}
                            className={schedule.dailyRate ? 'border-green-500' : ''}
                          />
                        </div>

                        <div className="space-y-2">
                          <Label className="opacity-0">الإجراءات</Label>
                          <Badge variant={schedule.isActive ? "default" : "secondary"}>
                            {schedule.isActive ? '✓ نشط' : '✕ معطل'}
                          </Badge>
                        </div>
                      </div>
                      {lock && <p className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
                        <LockKeyhole className="h-4 w-4 shrink-0" />
                        <span>الأوقات والتفعيل مقفلة لأن دفعة <bdi>{lock.batchCode}</bdi> تشمل {displayDate(lock.lockedDate)}.</span>
                      </p>}
                    </div>
                  );
                })}
              </div>

              {hasLockedEdit && <Alert className="mt-4">
                <AlertDescription>أُقفلت أوقات إحدى الورديات أو تفعيلها بعد إنشاء دفعة رواتب.
                  <Button variant="link" onClick={() => setEdits(previous => Object.fromEntries(
                    Object.entries(previous).map(([day, edit]) => [day, !lockedDays.has(Number(day)) ? edit
                      : edit.dailyRate === undefined ? {} : { dailyRate: edit.dailyRate }])))}>تجاهل تعديلات الوقت والتفعيل للأيام المقفلة</Button>
                </AlertDescription>
              </Alert>}
              <div className="flex gap-4 mt-6">
                <Button
                  onClick={handleSaveAll}
                  disabled={!editable || hasLockedEdit}
                  className="flex-1"
                >
                  <Save className="h-4 w-4 ml-2" />
                  {saveSchedulesMutation.isPending ? 'جاري الحفظ...' : 'حفظ جميع التغييرات'}
                </Button>
                <Button
                  variant="outline"
                  onClick={() => setShowHistory(!showHistory)}
                  disabled={historyDates.length === 0}
                >
                  <History className="h-4 w-4 ml-2" />
                  {showHistory ? 'إخفاء السجل' : 'عرض السجل'}
                </Button>
              </div>
            </CardContent>
          </Card>

          {/* Schedule History */}
          {showHistory && historyDates.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <History className="h-5 w-5" />
                  سجل التغييرات
                </CardTitle>
                <CardDescription>
                  عرض الجداول السابقة والحالية
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="space-y-4">
                  {historyDates.map(date => {
                    const schedules = scheduleHistory[date];
                    
                    return (
                      <div key={date} className="p-4 border rounded-lg">
                        <div className="flex items-center justify-between mb-3">
                          <div className="flex items-center gap-2">
                            <h3 className="font-semibold">
                              {date ? `تغييرات من ${displayDate(date)}` : 'ورديات بدون تاريخ سريان مسجّل'}
                            </h3>
                          </div>
                        </div>
                        <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-sm">
                          {DAYS_OF_WEEK.map(day => {
                            const schedule = schedules.find(s => s.dayOfWeek === day.id);
                            if (!schedule) return null;
                            
                            return (
                              <div key={day.id} className="flex items-center gap-2">
                                <span className="font-medium">{day.name}:</span>
                                <span className="text-muted-foreground">
                                  {Number(schedule.isActive) === 0 ? 'معطّل' : <>
                                    {schedule.startTime} - {schedule.endTime} · {schedule.dailyRate == null ? 'افتراضي' : `${schedule.dailyRate} ريال`}
                                  </>}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </CardContent>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
