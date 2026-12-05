import { and, asc, eq, gte, inArray, lte, or, sql } from 'drizzle-orm';
import {
  assignmentSettlements, dailyWorkAssignments, groups, payrollBatches, payrollBatchGroups,
  payrollBatchItems, temporaryAssignments, workerDailyFinance, workers,
} from '../../drizzle/schema';
import type { DatabaseReadExecutor, getDb } from './connection';

type Database = NonNullable<Awaited<ReturnType<typeof getDb>>>;

// Older batches have no scope snapshot. Use group links retained for that batch.
function documentedGroup(group: number | typeof groups.id) {
  return sql`(${payrollBatches.groupId} = ${group}
    OR EXISTS (SELECT 1 FROM ${payrollBatchItems} WHERE ${payrollBatchItems.batchId} = ${payrollBatches.id}
      AND ${payrollBatchItems.groupId} = ${group})
    OR EXISTS (SELECT 1 FROM ${workerDailyFinance} WHERE ${workerDailyFinance.lockedBatchId} = ${payrollBatches.id}
      AND ${workerDailyFinance.effectiveGroupId} = ${group})
    OR EXISTS (SELECT 1 FROM ${assignmentSettlements} JOIN ${temporaryAssignments}
      ON ${temporaryAssignments.id} = ${assignmentSettlements.assignmentId}
      WHERE ${assignmentSettlements.fromBatchId} = ${payrollBatches.id} AND ${temporaryAssignments.fromGroupId} = ${group})
    OR EXISTS (SELECT 1 FROM ${assignmentSettlements} JOIN ${temporaryAssignments}
      ON ${temporaryAssignments.id} = ${assignmentSettlements.assignmentId}
      WHERE ${assignmentSettlements.toBatchId} = ${payrollBatches.id} AND ${temporaryAssignments.toGroupId} = ${group}))`;
}

export function payrollPeriodsForSchedule(db: DatabaseReadExecutor, groupId: number, fromDate: string) {
  return db.select({
    batchCode: payrollBatches.batchCode,
    periodStart: payrollBatches.periodStart,
    periodEnd: payrollBatches.periodEnd,
    status: payrollBatches.status,
  }).from(payrollBatches)
    .where(and(gte(payrollBatches.periodEnd, fromDate), sql`(
      EXISTS (SELECT 1 FROM ${payrollBatchGroups} WHERE ${payrollBatchGroups.batchId} = ${payrollBatches.id}
        AND ${payrollBatchGroups.groupId} = ${groupId})
      OR (NOT EXISTS (SELECT 1 FROM ${payrollBatchGroups} WHERE ${payrollBatchGroups.batchId} = ${payrollBatches.id})
        AND ${documentedGroup(groupId)}))`))
    .orderBy(asc(payrollBatches.periodStart), asc(payrollBatches.id));
}

/** Weekly schedule writers take the same group locks before checking batch periods. */
export async function lockPayrollGroups(db: Database, groupIds: number[]) {
  if (groupIds.length === 0) return [];
  const rows = await db.select({ id: groups.id }).from(groups)
    .where(inArray(groups.id, groupIds)).orderBy(groups.id).for('update');
  return rows.map(row => row.id);
}

export async function lockGroupsForNewPayrollBatch(db: Database, scope: {
  groupId?: number | null;
  costCenterId?: number | null;
  groupIds?: number[];
  periodStart: string;
  periodEnd: string;
  items: { workerId: number }[];
}) {
  if (scope.costCenterId || scope.groupId) {
    const costCenter = scope.costCenterId ? and(eq(groups.costCenterId, scope.costCenterId),
      scope.groupIds?.length ? inArray(groups.id, scope.groupIds) : undefined) : undefined;
    const rows = await db.select({ id: groups.id }).from(groups)
      .where(or(costCenter, scope.groupId ? eq(groups.id, scope.groupId) : undefined))
      .orderBy(groups.id).for('update');
    return rows.map(row => row.id);
  }

  // Older entry points submit a worker list (or all workers) without an explicit group.
  // Each paid day may belong to a different group even when older finance rows have no group.
  const workerIds = scope.items.map(item => item.workerId);
  const workerGroups = await db.selectDistinct({
    groupId: sql<number | null>`COALESCE(${dailyWorkAssignments.operationalGroupId},
      (SELECT ${temporaryAssignments.toGroupId} FROM ${temporaryAssignments}
       WHERE ${temporaryAssignments.workerId}=${workers.id} AND ${temporaryAssignments.status}='active'
         AND ${workerDailyFinance.workDate} BETWEEN ${temporaryAssignments.startDate} AND ${temporaryAssignments.endDate} LIMIT 1),
      ${workerDailyFinance.effectiveGroupId}, ${workers.groupId})`,
  }).from(workers)
    .leftJoin(workerDailyFinance, and(eq(workerDailyFinance.workerId, workers.id),
      gte(workerDailyFinance.workDate, scope.periodStart.split('T')[0]), lte(workerDailyFinance.workDate, scope.periodEnd.split('T')[0])))
    .leftJoin(dailyWorkAssignments, and(eq(dailyWorkAssignments.workerId, workers.id),
      eq(dailyWorkAssignments.workDate, workerDailyFinance.workDate)))
    .where(workerIds.length ? inArray(workers.id, workerIds) : undefined);
  return lockPayrollGroups(db, workerGroups.flatMap(row => row.groupId === null ? [] : [row.groupId]));
}

/** Repeated additions keep the same scope. Only deleting the batch releases it. */
export async function recordPayrollBatchGroups(db: Database, batchId: number, groupIds: number[]) {
  if (groupIds.length === 0) return;
  await db.insert(payrollBatchGroups).values(groupIds.map(groupId => ({ batchId, groupId })))
    .onDuplicateKeyUpdate({ set: { groupId: sql`${payrollBatchGroups.groupId}` } });
}

// The caller holds the batch row lock. The first extension of an older batch must
// retain its previously documented groups when the new snapshot becomes authoritative.
export async function extendPayrollBatchGroups(db: Database, batchId: number, groupIds: number[]) {
  if (!groupIds.length) return;
  const [snapshot] = await db.select({ groupId: payrollBatchGroups.groupId }).from(payrollBatchGroups)
    .where(eq(payrollBatchGroups.batchId, batchId)).limit(1);
  if (snapshot) return recordPayrollBatchGroups(db, batchId, groupIds);

  const legacy = await db.select({ groupId: groups.id }).from(groups)
    .where(sql`EXISTS (SELECT 1 FROM ${payrollBatches} WHERE ${payrollBatches.id} = ${batchId}
      AND ${documentedGroup(groups.id)})`);
  const complete = new Set([...legacy.map(row => row.groupId), ...groupIds]);
  await recordPayrollBatchGroups(db, batchId, Array.from(complete));
}
