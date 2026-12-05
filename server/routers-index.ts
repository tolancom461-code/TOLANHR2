import { COOKIE_NAME } from "@shared/const";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import jwt from "jsonwebtoken";
import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import { publicProcedure, protectedProcedure, adminProcedure, router, requireRole, requirePermissionFlag } from "./_core/trpc";
import * as db from "./db";
import { sql, and, eq, gte, desc } from "drizzle-orm";
import { attendanceEvents } from "../drizzle/schema";
import { ROLE_PERMISSIONS, hasPageAccess, canApproveBatchAtStage, cannotSelfReview } from "./permissions";
import { generateAttendanceExcel, generatePayrollExcel, type AttendanceReportRow, type PayrollReportRow } from "./excelExport";
import { parseGroupsFromExcel, parseWorkersFromExcel, generateGroupsExcelTemplate, generateWorkersExcelTemplate, generateGroupsExcelExport, generateWorkersExcelExport } from "./excelImportExport";
import * as analytics from "./analytics";
import { sendNotification } from "./notifications";
import * as QRCode from "qrcode";
import PDFDocument from "pdfkit";
import ExcelJS from "exceljs";
import path from "path";
import { fileURLToPath } from "url";
import { authRouter } from './routers/auth';
import { dashboardRouter } from './routers/dashboard';
import { notificationsRouter } from './routers/notifications';
import { analyticsRouter } from './routers/analytics';
import { usersRouter } from './routers/users';
import { restaurantsRouter } from './routers/restaurants';
import { groupsRouter } from './routers/groups';
import { workersRouter } from './routers/workers';
import { costCentersRouter } from './routers/cost-centers';
import { profileRouter } from './routers/profile';
import { attendanceRouter } from './routers/attendance';
import { workDaysRouter } from './routers/work-days';
import { dailyFinanceRouter } from './routers/daily-finance';
import { attendanceAdjustRouter } from './routers/attendance-adjust';
import { payOverridesRouter } from './routers/pay-overrides';
import { exportRouter } from './routers/export';
import { financialReportsRouter } from './routers/financial-reports';
import { payrollRouter } from './routers/payroll';
import { deductionsRouter } from './routers/deductions';
import { attendanceStatusRouter } from './routers/attendance-status';
import { operationalFlagsRouter } from './routers/operational-flags';
import { payrollFunctionsRouter } from './routers/payroll-functions';
import { groupSchedulesRouter } from './routers/group-schedules';
import { excelImportExportRouter } from './routers/excel-import-export';
import { auditRouter } from './routers/audit';
import { temporaryAssignmentsRouter } from './routers/temporary-assignments';
import { executiveRouter } from './routers/executive';
import { operationalDashboardRouter } from './routers/operational-dashboard';
import { costCenterReportRouter } from './routers/cost-center-report';
import { backupRouter } from './routers/backup';
import { migrationRouter } from './routers/migration';
import { financialRecalculationRouter } from './routers/financial-recalculation';
import { dailyPayrollReportRouter } from './routers/daily-payroll-report';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const appRouter = router({
  system: systemRouter,

  auth: authRouter,

  // Dashboard Statistics
  dashboard: dashboardRouter,

  notifications: notificationsRouter,

  // AI-Powered Analytics
  analytics: analyticsRouter,

  // User Management
  users: usersRouter,

  // Role Management
  // NOTE: roles and permissions routers have been removed.
  // All users are now treated as Admin with full access.
  // Restaurants Management (ميزة التشغيل وتكاليف المطاعم)
  restaurants: restaurantsRouter,

  // Groups Management
  groups: groupsRouter,

  // Workers Management
  workers: workersRouter,

  // Cost Centers
  costCenters: costCentersRouter,

  // Profile Management
  profile: profileRouter,

  // Attendance System (Phase 4)
  attendance: attendanceRouter,

  // Work Days Management
  workDays: workDaysRouter,

  // Daily Finance (Attendance to Finance)
  dailyFinance: dailyFinanceRouter,

  // Attendance Adjustment (HR)
  attendanceAdjust: attendanceAdjustRouter,

  // Pay Overrides (Exceptions)
  payOverrides: payOverridesRouter,

  // Excel Export
  export: exportRouter,

  // Financial Reports
  financialReports: financialReportsRouter,

  // Payroll Batches
  payroll: payrollRouter,
  deductions: deductionsRouter,

  // Operational Flags
  // Attendance Status Types
  attendanceStatus: attendanceStatusRouter,

  operationalFlags: operationalFlagsRouter,

  // ============================================
  // Payroll Advanced Functions
  // ============================================
  payrollFunctions: payrollFunctionsRouter,

  // Group Schedules Router
  groupSchedules: groupSchedulesRouter,

  // Excel Import/Export Router
  excelImportExport: excelImportExportRouter,

  // Audit Log (سجل التدقيق)
  audit: auditRouter,

  // ============================================
  // Temporary Assignments (الانتدابات المؤقتة)
  // ============================================
  temporaryAssignments: temporaryAssignmentsRouter,

  // ============================================
  // Executive Dashboard (لوحة الإدارة العليا)
  // ============================================
  executive: executiveRouter,

  // ============================================
  // Operational Dashboard (العمليات التشغيلية)
  // ============================================
  operationalDashboard: operationalDashboardRouter,

  // ============================================
  // Backup - النسخ الاحتياطي
  // ============================================
  // تقرير مستحقات العمالة التشغيلية حسب مركز التكلفة
  // ============================================
  costCenterReport: costCenterReportRouter,

  // ============================================
  backup: backupRouter,

  // TEMPORARY: Migration endpoint for flexible schedule feature
  migration: migrationRouter,

  // Financial Recalculation (Global Recalculator)
  financialRecalculation: financialRecalculationRouter,

  // Database console for debugging
  dbQuery: adminProcedure
    .input(z.object({ query: z.string() }))
    .mutation(async ({ input }) => {
      try {
        const connection = await db.getRawConnection();
        if (!connection) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Database connection not available',
          });
        }
        
        // Execute raw SQL query using mysql2 directly
        const [rows, fields] = await connection.query(input.query);
        
        // Return results with proper structure
        return { 
          rows: Array.isArray(rows) ? rows : [], 
          affectedRows: (rows as any).affectedRows || 0 
        };
      } catch (error: any) {
        console.error('Database query error:', error);
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: error.message || 'Query execution failed',
        });
      }
    }),

  // Daily Payroll Report
  dailyPayrollReport: dailyPayrollReportRouter,
});

export type AppRouter = typeof appRouter;
