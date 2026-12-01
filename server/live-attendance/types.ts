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
}

export interface LiveAttendanceReport {
  date: string;
  generatedAtUtc: string;
  directoryAvailable: boolean;
  summary: { groups: number; workers: number; present: number; movements: number; unmatchedMovements: number };
  groups: Array<{ id: number | null; name: string; workers: LiveWorker[]; presentCount: number }>;
}

export interface LiveAttendanceSnapshot {
  groups: Array<{ id: number; name: string }>;
  workers: Array<{ id: number; code: string; name: string; status: string; groupId: number | null }>;
  movements: Array<LiveMovement & { workerId: number | null }>;
  directoryAvailable: boolean;
}

export interface LiveAttendanceStore {
  read(date: string): Promise<LiveAttendanceSnapshot>;
}

export class LiveAttendanceError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'LiveAttendanceError';
  }
}
