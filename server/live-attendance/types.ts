import type { MovementType, SourceSystem } from '../attendance-source-inbox/types';

export interface LiveMovement {
  id: string;
  source: SourceSystem;
  eventType: MovementType;
  eventTimeUtc: string;
}

export interface LiveWorker {
  id: number;
  code: string;
  name: string;
  status: string;
  present: boolean;
  movements: LiveMovement[];
  dailyRate: ShiftDailyRate | null;
  rateOverride: string | null;
}

export type ShiftDailyRate =
  | { status: 'amount'; amount: string }
  | { status: 'default' | 'inactive' | 'unrecorded' | 'unavailable' };

interface LiveGroup {
  id: number;
  name: string;
  shiftRate: ShiftDailyRate;
}

export interface LiveAttendanceReport {
  date: string;
  generatedAtUtc: string;
  directoryAvailable: boolean;
  workerRatesAvailable: boolean;
  summary: { groups: number; workers: number; present: number; movements: number; unmatchedMovements: number };
  groups: Array<{ id: number | null; name: string; shiftRate: ShiftDailyRate | null; attendanceTotal: ShiftDailyRate | null;
    workers: LiveWorker[]; presentCount: number }>;
}

export interface LiveAttendanceSnapshot {
  groups: LiveGroup[];
  workers: Array<{ id: number; code: string; name: string; status: string; groupId: number | null }>;
  movements: Array<LiveMovement & { workerId: number | null }>;
  directoryAvailable: boolean;
  workerRatesAvailable?: boolean;
  workerRateOverrides?: Array<{ workerId: number; workDate: string; amount: string }>;
}

export interface LiveWorkerRateChange {
  date: string;
  workerId: number;
  amount: string | null;
  expectedAmount: string | null;
}

export interface LiveAttendanceStore {
  read(date: string): Promise<LiveAttendanceSnapshot>;
  saveWorkerRate(change: LiveWorkerRateChange, actorId: number): Promise<void>;
}

export class LiveAttendanceError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'LiveAttendanceError';
  }
}
