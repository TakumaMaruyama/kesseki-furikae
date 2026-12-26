import type { Express, Request, Response, NextFunction } from "express";
import { createServer, type Server } from "http";
import rateLimit from "express-rate-limit";
import { storage } from "./storage";
import { db } from "./db";
import { classSlots, absences, requests, trialParticipants, closureEvents, closureEventSlots, globalSettings, batchBookingSchema } from "@shared/schema";
import { createHash } from "node:crypto";
import { eq, and, gte, lte, lt, asc, desc, inArray, sql } from "drizzle-orm";
import {
  createAbsencesBatchRequestSchema,
  createClosureEventRequestSchema,
  searchSlotsRequestSchema,
  bookRequestSchema,
  updateSlotCapacityRequestSchema,
  createSlotRequestSchema,
  updateSlotRequestSchema,
  deleteSlotRequestSchema,
  createAbsenceRequestSchema,
  createCourseRequestSchema,
  updateCourseRequestSchema,
  createTrialParticipantRequestSchema,
  updateTrialParticipantRequestSchema,
  createNewEnrolleeRequestSchema,
  updateNewEnrolleeRequestSchema,
  updateClosureEventSlotsRequestSchema,
  validateClosureCodeRequestSchema,
  redeemClosureCodeRequestSchema,
} from "@shared/schema";
import type { Absence, BatchBooking, BookRequest, InsertNewEnrollee } from "@shared/schema";
import { sendConfirmationEmail, sendExpiredEmail, sendAbsenceConfirmationEmail, sendMakeupConfirmationEmail, sendCancellationEmail, sendRequestCancellationEmail } from "./email-service";
import { createId } from "@paralleldrive/cuid2";
import { format, addDays } from "date-fns";
import { ja } from "date-fns/locale";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import { ZodError, z } from "zod";
import {
  addJstDays,
  endOfJstDay,
  formatJstDate,
  getJstDayOfWeek,
  parseJstDate,
  parseJstDateTime,
  startOfJstDay,
} from "@shared/jst";
import { getActualCurrent, getRemainingCapacity, hasRemainingCapacity } from "@shared/capacity";
import { buildCanonicalSlotId } from "@shared/slotId";
import { isValidConfirmCode, normalizeConfirmCode } from "@shared/confirmCode";
import {
  getCanonicalSlotStartDateTime,
  getSlotDateISO,
  isDeadlineExpired,
  isSlotStarted,
} from "@shared/slotDateTime";
import { isOperatingDay, isSlotOpen } from "@shared/operatingDays";
import { weeklyCourses, weeklyCourseMigration, weeklyCourseEndSchema, slotIdAliases, lessonDateSchema } from "@shared/schema";
import { createWeeklyCourses, ensureWeeklyCourses, lockSchedules, matchingSchedule, normalizedTime, occupiedSlots, setCourseEnd, updateWeeklyCapacity } from "./weeklyCourses";
import { migrateWeeklyCourses } from "./weeklyCourseMigration";
import { createClassSlots } from "./slotCreation";
import {
  reconcileDriftedSlotIdConflict,
  SLOT_ID_REKEY_TARGET_EXISTS,
} from "./slotIdReconciliation";
import {
  resolveAbsenceSlotReference,
  resolveRequestSlotReference,
  resolveSlotReference,
  upsertSlotIdAlias,
} from "./slotIdAliases";
import {
  generateUniqueAbsenceConfirmCode,
  isAbsenceConfirmCodeUniqueViolation,
} from "./confirmCode";
import { getAdminAbsenceHistory, getAdminRequestHistory } from "./adminHistory";
import { toPublicLookupAbsence, toPublicLookupRequest } from "./publicLookup";
import { registerTransportRoutes } from "./transport";


const ADMIN_HISTORY_MONTH_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/;
const COACH_LOGIN_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const coachCredentialUpdateSchema = z.object({
  loginId: z
    .string()
    .trim()
    .min(1, "ログインIDを入力してください")
    .max(64, "ログインIDは64文字以内で入力してください")
    .regex(COACH_LOGIN_ID_PATTERN, "ログインIDは英数字、ピリオド、ハイフン、アンダースコアで入力してください"),
  password: z
    .string()
    .min(8, "パスワードは8文字以上で入力してください")
    .max(200, "パスワードは200文字以内で入力してください"),
});

type StaffRole = "admin" | "coach";

function getAdminHistoryMonth(req: Request, res: Response): string | null {
  const { month } = req.query;
  if (typeof month !== "string" || !ADMIN_HISTORY_MONTH_PATTERN.test(month)) {
    res.status(400).json({ error: "表示月をYYYY-MM形式で指定してください。" });
    return null;
  }

  const year = Number(month.slice(0, 4));
  if (year < 1 || year >= 9999) {
    res.status(400).json({ error: "表示月をYYYY-MM形式で指定してください。" });
    return null;
  }

  return month;
}

function getStaffRole(req: Request): StaffRole | null {
  const sess = req.session as any;

  if (sess?.staffRole === "admin" || sess?.staffRole === "coach") {
    return sess.staffRole;
  }

  // Keep existing administrator sessions valid after the role field is added.
  return sess?.isAdmin === true ? "admin" : null;
}

function saveStaffSession(req: Request, role: StaffRole): Promise<void> {
  return new Promise((resolve, reject) => {
    req.session.regenerate((regenerateError) => {
      if (regenerateError) {
        reject(regenerateError);
        return;
      }

      const session = req.session as any;
      session.staffRole = role;
      session.isAdmin = role === "admin";
      req.session.save((saveError) => {
        if (saveError) {
          reject(saveError);
          return;
        }
        resolve();
      });
    });
  });
}

function destroyStaffSession(req: Request, res: Response): void {
  req.session.destroy((error) => {
    if (error) {
      res.status(500).json({ error: "ログアウトに失敗しました" });
      return;
    }
    res.clearCookie("connect.sid");
    res.json({ success: true });
  });
}

// Administrator-only authentication middleware
function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (getStaffRole(req) === "admin") {
    next();
  } else {
    res.status(401).json({ error: "認証が必要です" });
  }
}

// Coach-only authentication middleware. Coach sessions never pass requireAdmin.
function requireCoach(req: Request, res: Response, next: NextFunction) {
  if (getStaffRole(req) === "coach") {
    next();
  } else {
    res.status(401).json({ error: "コーチ認証が必要です" });
  }
}

function requireStaff(req: Request, res: Response, next: NextFunction) {
  if (getStaffRole(req)) next();
  else res.status(401).json({ error: "スタッフ認証が必要です" });
}

function normalizeOptionalAdminField(value?: string | null): string | null | undefined {
  if (value === undefined || value === null) {
    return value;
  }

  const trimmed = value.trim();
  return trimmed || null;
}

async function buildNewEnrolleeCreateData(input: {
  childName: string;
  grade?: string | null;
  classBand?: string | null;
  joinedAtISO: string;
  courseId: string;
  sourceTrialParticipantId?: string | null;
}): Promise<InsertNewEnrollee> {
  const course = await storage.getCourseById(input.courseId);
  if (!course) {
    throw new Error("COURSE_NOT_FOUND");
  }

  const sourceTrialParticipantId = normalizeOptionalAdminField(input.sourceTrialParticipantId);
  if (sourceTrialParticipantId) {
    const trialParticipant = await storage.getTrialParticipantById(sourceTrialParticipantId);
    if (!trialParticipant) {
      throw new Error("TRIAL_PARTICIPANT_NOT_FOUND");
    }
  }

  return {
    childName: input.childName.trim(),
    grade: normalizeOptionalAdminField(input.grade) ?? null,
    classBand: input.classBand ?? null,
    joinedAt: parseJstDate(input.joinedAtISO),
    courseId: course.id,
    courseNameSnapshot: course.name.trim(),
    targetDayOfWeek: course.dayOfWeek,
    targetStartTime: course.startTime,
    sourceTrialParticipantId: sourceTrialParticipantId ?? null,
  };
}

async function buildNewEnrolleeUpdateData(input: {
  childName?: string;
  grade?: string | null;
  classBand?: string | null;
  joinedAtISO?: string;
  courseId?: string;
  sourceTrialParticipantId?: string | null;
}): Promise<Partial<InsertNewEnrollee>> {
  const data: Partial<InsertNewEnrollee> = {};

  if (input.childName !== undefined) data.childName = input.childName.trim();
  if (input.grade !== undefined) data.grade = normalizeOptionalAdminField(input.grade) ?? null;
  if (input.classBand !== undefined) data.classBand = input.classBand ?? null;
  if (input.joinedAtISO !== undefined) data.joinedAt = parseJstDate(input.joinedAtISO);

  if (input.courseId !== undefined) {
    const course = await storage.getCourseById(input.courseId);
    if (!course) {
      throw new Error("COURSE_NOT_FOUND");
    }
    data.courseId = course.id;
    data.courseNameSnapshot = course.name.trim();
    data.targetDayOfWeek = course.dayOfWeek;
    data.targetStartTime = course.startTime;
  }

  if (input.sourceTrialParticipantId !== undefined) {
    const sourceTrialParticipantId = normalizeOptionalAdminField(input.sourceTrialParticipantId);
    if (sourceTrialParticipantId) {
      const trialParticipant = await storage.getTrialParticipantById(sourceTrialParticipantId);
      if (!trialParticipant) {
        throw new Error("TRIAL_PARTICIPANT_NOT_FOUND");
      }
    }
    data.sourceTrialParticipantId = sourceTrialParticipantId ?? null;
  }

  return data;
}

async function getClassSlotByExactId(executor: any, slotId: string) {
  const [slot] = await executor
    .select()
    .from(classSlots)
    .where(eq(classSlots.id, slotId))
    .limit(1);
  return slot;
}

async function getTrialParticipantCountForSlot(executor: any, slotId: string): Promise<number> {
  const [row] = await executor
    .select({ count: sql<number>`count(*)` })
    .from(trialParticipants)
    .where(eq(trialParticipants.slotId, slotId));

  return Number(row?.count || 0);
}

function withTrialParticipantCount<T extends typeof classSlots.$inferSelect>(
  slot: T,
  trialParticipantCount: number,
) {
  return {
    ...slot,
    trialParticipantCount,
  };
}

async function rekeyDriftedSlotId(tx: Transaction, args: {
  currentSlot: typeof classSlots.$inferSelect;
  targetSlotId: string;
  targetSlotStartDateTime: Date;
}) {
  const currentSlot = await getClassSlotByExactId(tx, args.currentSlot.id);

  if (!currentSlot) {
    return;
  }

  if (currentSlot.id === args.targetSlotId) {
    return;
  }

  const conflictingTarget = await getClassSlotByExactId(tx, args.targetSlotId);
  if (conflictingTarget) {
    throw new Error(SLOT_ID_REKEY_TARGET_EXISTS);
  }

  await tx
    .insert(classSlots)
    .values({
      id: args.targetSlotId,
      date: currentSlot.date,
      startTime: currentSlot.startTime,
      courseLabel: currentSlot.courseLabel,
      classBand: currentSlot.classBand,
      isClosed: currentSlot.isClosed,
      manualSlot: currentSlot.manualSlot,
      weeklyCourseId: currentSlot.weeklyCourseId,
      courseEndDate: currentSlot.courseEndDate,
      capacityLimit: currentSlot.capacityLimit,
      capacityCurrent: currentSlot.capacityCurrent,
      capacityMakeupUsed: currentSlot.capacityMakeupUsed || 0,
      waitlistCount: currentSlot.waitlistCount || 0,
      lessonStartDateTime: args.targetSlotStartDateTime,
      lastNotifiedRequestId: currentSlot.lastNotifiedRequestId || null,
      createdAt: currentSlot.createdAt,
      updatedAt: new Date(),
    });

  await tx
    .update(requests)
    .set({
      toSlotId: args.targetSlotId,
      toSlotStartDateTime: args.targetSlotStartDateTime,
    })
    .where(eq(requests.toSlotId, currentSlot.id));

  await tx
    .update(absences)
    .set({
      originalSlotId: args.targetSlotId,
      updatedAt: new Date(),
    })
    .where(eq(absences.originalSlotId, currentSlot.id));

  await tx
    .update(closureEventSlots)
    .set({ slotId: args.targetSlotId })
    .where(eq(closureEventSlots.slotId, currentSlot.id));

  await tx
    .update(trialParticipants)
    .set({
      slotId: args.targetSlotId,
      updatedAt: new Date(),
    })
    .where(eq(trialParticipants.slotId, currentSlot.id));

  await upsertSlotIdAlias(tx, {
    legacySlotId: currentSlot.id,
    canonicalSlotId: args.targetSlotId,
    source: "rekey_drifted_slot_id",
  });

  await tx.delete(classSlots).where(eq(classSlots.id, currentSlot.id));
}

function summarizeAbsenceBatchBody(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      bodyType: Array.isArray(body) ? "array" : typeof body,
    };
  }

  const top = body as Record<string, unknown>;
  const items = Array.isArray(top.items) ? top.items : null;
  const firstItem =
    items && items[0] && typeof items[0] === "object" && !Array.isArray(items[0])
      ? (items[0] as Record<string, unknown>)
      : null;

  return {
    topLevelKeys: Object.keys(top),
    hasItemsArray: Array.isArray(top.items),
    itemsLength: items?.length ?? null,
    firstItemKeys: firstItem ? Object.keys(firstItem) : null,
    reportTypeType: typeof top.reportType,
    contactEmailType: typeof top.contactEmail,
    reasonType: typeof top.reason,
  };
}

function summarizeZodIssues(error: ZodError) {
  return error.issues.map((issue) => ({
    path: issue.path.join("."),
    code: issue.code,
    message: issue.message,
  }));
}

function looksLikeLegacyAbsencePayload(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return false;
  }

  const top = body as Record<string, unknown>;
  if ("items" in top) {
    return false;
  }

  return (
    "childName" in top ||
    "declaredClassBand" in top ||
    "classBand" in top ||
    "absentDateISO" in top ||
    "originalSlotId" in top
  );
}

async function getSlotAbsencesAndMakeups(slotId: string) {
  const slot = await storage.getClassSlotById(slotId);

  if (!slot) return null;

  const slotAbsences = await storage.getAbsencesByOriginalSlotId(slotId);
  const makeupRequests = await storage.getConfirmedRequestsBySlotId(slotId);
  const trialParticipantCount = await getTrialParticipantCountForSlot(db, slot.id);

  return {
    slot: withTrialParticipantCount(slot, trialParticipantCount),
    absences: slotAbsences,
    makeupRequests,
  };
}

type DailyStatusAbsentee = {
  childName: string;
  courseLabel: string;
  classBand: string;
  startTime: string;
  reportType: "ABSENCE" | "LATE";
  reason: string | null;
};

type DailyStatusMakeup = {
  childName: string;
  courseLabel: string;
  classBand: string;
  startTime: string;
};

type DailyStatusTrialParticipant = {
  id: string;
  participantName: string;
  grade: string;
  swimLevel: string;
  slotId: string;
  courseLabel: string;
  classBand: string;
  startTime: string;
};

type DailyStatusNewEnrollee = {
  id: string;
  childName: string;
  grade: string | null;
  classBand: string | null;
  joinedAt: string;
  courseId: string | null;
  courseName: string;
  startTime: string;
  sourceTrialParticipantId: string | null;
};

type DailyStatusData = {
  date: string;
  absentees: DailyStatusAbsentee[];
  makeups: DailyStatusMakeup[];
  trialParticipants: DailyStatusTrialParticipant[];
  newEnrollees: DailyStatusNewEnrollee[];
};

async function getDailyStatusForDate(
  targetDate: Date,
  options: { includeNewEnrollees?: boolean } = {},
): Promise<DailyStatusData> {
  const slots = await storage.getClassSlotsByDate(targetDate);
  const absentees: DailyStatusAbsentee[] = [];
  const makeups: DailyStatusMakeup[] = [];

  for (const slot of slots) {
    const slotAbsences = await storage.getAbsencesByOriginalSlotId(slot.id);
    for (const absence of slotAbsences) {
      absentees.push({
        childName: absence.childName,
        courseLabel: slot.courseLabel,
        classBand: slot.classBand,
        startTime: slot.startTime,
        reportType: absence.reportType as "ABSENCE" | "LATE",
        reason: absence.reason,
      });
    }

    const slotMakeups = await storage.getConfirmedRequestsBySlotId(slot.id);
    for (const request of slotMakeups) {
      makeups.push({
        childName: request.childName,
        courseLabel: slot.courseLabel,
        classBand: slot.classBand,
        startTime: slot.startTime,
      });
    }
  }

  const trialParticipants = (await storage.getTrialParticipantsByDate(targetDate)).map((participant) => ({
    id: participant.id,
    participantName: participant.participantName,
    grade: participant.grade,
    swimLevel: participant.swimLevel,
    slotId: participant.slotId,
    courseLabel: participant.courseLabel,
    classBand: participant.classBand,
    startTime: participant.startTime,
  }));
  const newEnrollees = options.includeNewEnrollees
    ? (await storage.getNewEnrolleesVisibleOnDate(targetDate)).map((enrollee) => ({
        id: enrollee.id,
        childName: enrollee.childName,
        grade: enrollee.grade,
        classBand: enrollee.classBand,
        joinedAt: formatJstDate(enrollee.joinedAt),
        courseId: enrollee.courseId,
        courseName: enrollee.courseNameSnapshot,
        startTime: enrollee.targetStartTime,
        sourceTrialParticipantId: enrollee.sourceTrialParticipantId,
      }))
    : [];

  const sortByTimeAndName = (a: { startTime: string; childName: string }, b: { startTime: string; childName: string }) => {
    const timeCompare = a.startTime.localeCompare(b.startTime);
    if (timeCompare !== 0) return timeCompare;
    return a.childName.localeCompare(b.childName, "ja");
  };

  absentees.sort(sortByTimeAndName);
  makeups.sort(sortByTimeAndName);
  trialParticipants.sort((a, b) => {
    const timeCompare = a.startTime.localeCompare(b.startTime);
    if (timeCompare !== 0) return timeCompare;
    return a.participantName.localeCompare(b.participantName, "ja");
  });
  newEnrollees.sort(sortByTimeAndName);

  return {
    date: formatJstDate(targetDate),
    absentees,
    makeups,
    trialParticipants,
    newEnrollees,
  };
}

function resolveDailyStatusDate(value: unknown): Date {
  if (value === undefined) {
    return startOfJstDay(new Date());
  }

  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error("DAILY_STATUS_DATE_INVALID");
  }

  const targetDate = parseJstDate(value);
  if (formatJstDate(targetDate) !== value) {
    throw new Error("DAILY_STATUS_DATE_INVALID");
  }
  return targetDate;
}

type AbsenceEntryInput = {
  childId?: string;
  childName: string;
  declaredClassBand: "初級" | "中級" | "上級";
  absentDateISO: string;
  originalSlotId: string;
};

type ReportType = "ABSENCE" | "LATE";

type NormalAbsenceBatchPayload = {
  reportType: ReportType;
  items: AbsenceEntryInput[];
  contactEmail?: string;
  reason?: string;
};

type CreateAbsenceInternalOptions = {
  contactEmail: string | null;
  reason: string | null;
  reportType: ReportType;
  sourceType: "NORMAL" | "CLOSURE_CODE";
  closureEventId: string | null;
  enforceBeforeStart: boolean;
  decrementOriginalSlotCurrent: boolean;
  makeupDeadlineCap?: Date;
};

type CreatedAbsenceInternal = {
  absenceId: string;
  resumeToken: string;
  confirmCode: string;
  makeupDeadline: Date;
  childName: string;
  declaredClassBand: "初級" | "中級" | "上級";
  absentDateISO: string;
  reportType: ReportType;
  originalSlot: typeof classSlots.$inferSelect;
};

class BatchRowError extends Error {
  rowIndex: number;
  errorCode?: string;

  constructor(
    rowIndex: number,
    message: string,
    details: { errorCode?: string } = {},
  ) {
    super(message);
    this.name = "BatchRowError";
    this.rowIndex = rowIndex;
    this.errorCode = details.errorCode;
  }
}

class DuplicateAbsenceError extends Error {
  errorCode = "DUPLICATE_ABSENCE";

  constructor() {
    super("同じ時間帯・級・名前の連絡が既に登録されています。");
    this.name = "DuplicateAbsenceError";
  }
}

const PUBLIC_ABSENCE_CREATE_MESSAGES = new Set([
  "休館日またはコース終了後の枠は受付できません。",
  "指定されたレッスン枠が見つかりません。",
  "休講対象枠のため通常欠席登録できません。休講用の共通コード導線をご利用ください。",
  "選択したレッスン枠の日付が欠席日と一致しません。",
  "選択したレッスン枠のクラス帯が一致しません。",
  "レッスン開始時刻までに欠席連絡がないため、振替登録はできません。",
]);

function isConfirmCodeGenerationFailure(error: any): boolean {
  return error?.message === "CONFIRM_CODE_EXHAUSTED" || error?.message === "CONFIRM_CODE_INVALID";
}

function toAbsenceBatchRowError(index: number, error: any): BatchRowError {
  if (error instanceof BatchRowError) {
    return error;
  }
  if (error instanceof DuplicateAbsenceError) {
    return new BatchRowError(index, error.message, {
      errorCode: error.errorCode,
    });
  }
  if (isConfirmCodeGenerationFailure(error)) {
    return new BatchRowError(
      index,
      "確認コードの発行に失敗しました。時間をおいて再度お試しください。",
      { errorCode: "CONFIRM_CODE_FAILURE" },
    );
  }
  if (PUBLIC_ABSENCE_CREATE_MESSAGES.has(error?.message)) {
    return new BatchRowError(index, error.message);
  }

  console.error("[absence:create] Unexpected failure", {
    name: error?.name,
    code: error?.code ?? error?.cause?.code,
    constraint: error?.constraint_name ?? error?.constraint ?? error?.cause?.constraint,
  });
  return new BatchRowError(
    index,
    "登録に失敗しました。時間をおいてもう一度お試しください。",
    { errorCode: "ABSENCE_CREATE_FAILED" },
  );
}

function sendAbsenceBatchRowError(res: Response, error: BatchRowError) {
  const status = error.errorCode === "DUPLICATE_ABSENCE"
    ? 409
    : error.errorCode === "CONFIRM_CODE_FAILURE" || error.errorCode === "ABSENCE_CREATE_FAILED"
      ? 503
      : 400;

  return res.status(status).json({
    error: error.message,
    rowIndex: error.rowIndex,
    code: error.errorCode,
  });
}

function normalizeAbsenceNameForDuplicate(childName: string): string {
  return childName.normalize("NFKC").replace(/[\s\u3000]+/g, "");
}

function normalizeOptionalText(value: string | undefined | null): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function normalizeOptionalEmail(value: string | undefined | null): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function normalizeSharedCode(value: string): string {
  return value.trim().toUpperCase();
}

function parseNormalAbsenceBatchPayload(body: unknown): {
  data: NormalAbsenceBatchPayload;
  payloadMode: "batch" | "legacy-single";
} {
  const batchResult = createAbsencesBatchRequestSchema.safeParse(body);
  if (batchResult.success) {
    return {
      data: batchResult.data,
      payloadMode: "batch",
    };
  }

  const singleResult = createAbsenceRequestSchema.safeParse(body);
  if (singleResult.success) {
    const singleData = singleResult.data;
    return {
      data: {
        reportType: singleData.reportType,
        contactEmail: singleData.contactEmail,
        reason: singleData.reason,
        items: [{
          childId: singleData.childId,
          childName: singleData.childName,
          declaredClassBand: singleData.declaredClassBand,
          absentDateISO: singleData.absentDateISO,
          originalSlotId: singleData.originalSlotId,
        }],
      },
      payloadMode: "legacy-single",
    };
  }

  if (looksLikeLegacyAbsencePayload(body)) {
    throw singleResult.error;
  }

  throw batchResult.error;
}

function resolveMakeupDeadline(baseDeadline: Date, cap?: Date): Date {
  if (!cap) {
    return baseDeadline;
  }
  return cap.getTime() < baseDeadline.getTime() ? cap : baseDeadline;
}

async function syncClosedSlotFlags(tx: any) {
  const activeRows = await tx
    .select({ slotId: closureEventSlots.slotId })
    .from(closureEventSlots)
    .innerJoin(closureEvents, eq(closureEventSlots.closureEventId, closureEvents.id))
    .where(eq(closureEvents.isArchived, false));

  const closedSlotIds = Array.from(new Set((activeRows as Array<{ slotId: string }>).map((row) => row.slotId)));
  const now = new Date();

  await tx
    .update(classSlots)
    .set({
      isClosed: false,
      updatedAt: now,
    });

  if (closedSlotIds.length > 0) {
    await tx
      .update(classSlots)
      .set({
        isClosed: true,
        updatedAt: now,
      })
      .where(inArray(classSlots.id, closedSlotIds));
  }
}

async function createAbsenceRecordInTransaction(
  tx: any,
  entry: AbsenceEntryInput,
  options: CreateAbsenceInternalOptions,
): Promise<CreatedAbsenceInternal> {
  const absentDate = parseJstDate(entry.absentDateISO);
  const originalSlotRef = await resolveSlotReference(tx, entry.originalSlotId);
  const originalSlot = originalSlotRef && (await lockSlots(tx, [originalSlotRef.canonicalSlotId]))[0];
  if (!originalSlotRef || !originalSlot) {
    throw new Error("指定されたレッスン枠が見つかりません。");
  }

  if (!isSlotOpen({ ...originalSlot, isClosed: false })) {
    throw new Error("休館日またはコース終了後の枠は受付できません。");
  }
  if (options.sourceType === "NORMAL" && originalSlot.isClosed) {
    throw new Error("休講対象枠のため通常欠席登録できません。休講用の共通コード導線をご利用ください。");
  }

  const slotDateStr = getSlotDateISO(originalSlot);
  if (slotDateStr !== entry.absentDateISO) {
    throw new Error("選択したレッスン枠の日付が欠席日と一致しません。");
  }

  if (originalSlot.classBand !== entry.declaredClassBand) {
    throw new Error("選択したレッスン枠のクラス帯が一致しません。");
  }

  if (options.enforceBeforeStart) {
    const now = new Date();
    if (isSlotStarted(originalSlot, now)) {
      throw new Error("レッスン開始時刻までに欠席連絡がないため、振替登録はできません。");
    }
  }

  const normalizedChildName = normalizeAbsenceNameForDuplicate(entry.childName);
  const duplicateLockKey = `absence:${originalSlotRef.canonicalSlotId}:${options.reportType}:${normalizedChildName}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${duplicateLockKey}))`);

  const existingAbsences = await tx
    .select({
      childName: absences.childName,
      declaredClassBand: absences.declaredClassBand,
      reportType: absences.reportType,
      makeupStatus: absences.makeupStatus,
    })
    .from(absences)
    .where(and(
      inArray(absences.originalSlotId, originalSlotRef.knownSlotIds),
      eq(absences.declaredClassBand, entry.declaredClassBand),
      eq(absences.reportType, options.reportType),
      sql`${absences.makeupStatus} NOT IN ('CANCELLED', 'EXPIRED')`,
    ));

  const duplicateAbsence = existingAbsences.find((existing: { childName: string }) => (
    normalizeAbsenceNameForDuplicate(existing.childName) === normalizedChildName
  ));
  if (duplicateAbsence) {
    throw new DuplicateAbsenceError();
  }

  const settings = await storage.getGlobalSettings();
  const makeupWindowDays = settings?.makeupWindowDays || 30;
  const rawMakeupDeadline = addJstDays(absentDate, makeupWindowDays);
  const makeupDeadline = resolveMakeupDeadline(rawMakeupDeadline, options.makeupDeadlineCap);
  const resumeToken = createId();
  const absenceId = createId();
  let confirmCode: string | null = null;

  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate = await generateUniqueAbsenceConfirmCode(tx);

    try {
      await tx.insert(absences).values({
        id: absenceId,
        userId: null,
        childId: entry.childId || null,
        childName: entry.childName,
        declaredClassBand: entry.declaredClassBand,
        reportType: options.reportType,
        absentDate,
        originalSlotId: originalSlotRef.canonicalSlotId,
        contactEmail: options.contactEmail,
        reason: options.reason,
        sourceType: options.sourceType,
        closureEventId: options.closureEventId,
        resumeToken,
        confirmCode: candidate,
        makeupDeadline,
        makeupStatus: "PENDING",
      });
      confirmCode = candidate;
      break;
    } catch (error: any) {
      if (isAbsenceConfirmCodeUniqueViolation(error)) {
        continue;
      }
      throw error;
    }
  }

  if (!confirmCode) {
    throw new Error("CONFIRM_CODE_EXHAUSTED");
  }

  if (options.decrementOriginalSlotCurrent && options.sourceType === "NORMAL" && options.reportType === "ABSENCE") {
    await tx
      .update(classSlots)
      .set({
        capacityCurrent: sql`GREATEST(0, ${classSlots.capacityCurrent} - 1)`,
        updatedAt: new Date(),
      })
      .where(eq(classSlots.id, originalSlotRef.canonicalSlotId));
  }

  return {
    absenceId,
    resumeToken,
    confirmCode,
    makeupDeadline,
    childName: entry.childName,
    declaredClassBand: entry.declaredClassBand,
    absentDateISO: entry.absentDateISO,
    reportType: options.reportType,
    originalSlot,
  };
}

const ABSENCE_CANCELLED_STATUSES = new Set(["CANCELLED", "EXPIRED"]);
const REQUEST_CANCELLED_STATUSES = new Set(["却下", "期限切れ", "キャンセル", "辞退"]);

function isAbsenceCancelledStatus(status: string | null | undefined): boolean {
  return !!status && ABSENCE_CANCELLED_STATUSES.has(status);
}

function isRequestCancelledStatus(status: string | null | undefined): boolean {
  return !!status && REQUEST_CANCELLED_STATUSES.has(status);
}

function isWithinAbsenceGracePeriod(absenceCreatedAt: Date | null | undefined): boolean {
  const createdAt = absenceCreatedAt || new Date();
  const now = new Date();
  return now.getTime() - createdAt.getTime() <= 10 * 60 * 1000;
}

type CancelAbsenceOptions = {
  enforceGraceRule: boolean;
};

type CancelAbsenceResult = {
  childName: string;
  alreadyCancelled: boolean;
};

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function lockSlots(tx: Transaction, slotIds: string[]) {
  if (!slotIds.length) return [];
  return tx.select().from(classSlots)
    .where(inArray(classSlots.id, slotIds)).orderBy(asc(classSlots.id)).for("update");
}

async function deleteSelectedSlots(tx: Transaction, ids: string[]) {
  const slots = await lockSlots(tx, ids);
  let skipped = 0;
  let deletedRequests = 0;
  for (const slot of slots) {
    const ref = await resolveSlotReference(tx, slot.id);
    const known = ref!.knownSlotIds;
    const [absence] = await tx.select({ id: absences.id }).from(absences).where(and(
      inArray(absences.originalSlotId, known),
      sql`${absences.makeupStatus} NOT IN ('CANCELLED', 'EXPIRED')`,
    )).limit(1);
    if (absence) {
      skipped++;
      continue;
    }
    const deleted = await tx.delete(requests).where(inArray(requests.toSlotId, known)).returning({ id: requests.id });
    deletedRequests += deleted.length;
    await tx.delete(classSlots).where(eq(classSlots.id, slot.id));
  }
  if (skipped && skipped === slots.length) throw new Error("対象枠には欠席登録があるため削除できません。");
  return { success: true, count: slots.length - skipped, skipped, deletedRequests };
}

async function cancelAbsenceWithRelated(absenceId: string, options: CancelAbsenceOptions): Promise<CancelAbsenceResult> {
  return db.transaction(async (tx) => {
    const [absence] = await tx.select().from(absences).where(eq(absences.id, absenceId)).for("update");
    if (!absence) {
      throw new Error("NOT_FOUND_ABSENCE");
    }
    const shouldRestoreOriginalSlotCurrent = absence.sourceType === "NORMAL" && absence.reportType === "ABSENCE";
    const originalSlotRef = shouldRestoreOriginalSlotCurrent
      ? await resolveAbsenceSlotReference(tx, absence)
      : undefined;

    if (isAbsenceCancelledStatus(absence.makeupStatus)) {
      if (absence.makeupStatus !== "CANCELLED") {
        await tx
          .update(absences)
          .set({ makeupStatus: "CANCELLED", updatedAt: new Date() })
          .where(eq(absences.id, absence.id));
      }

      return {
        childName: absence.childName,
        alreadyCancelled: true,
      };
    }

    const relatedRequests = await tx.select().from(requests)
      .where(eq(requests.absenceId, absence.id)).orderBy(asc(requests.id)).for("update");
    const destinationIds = new Map<string, string>();
    for (const request of relatedRequests) {
      if (request.status !== "確定") continue;
      const reference = await resolveRequestSlotReference(tx, request);
      if (reference) destinationIds.set(request.id, reference.canonicalSlotId);
    }
    const slotIds = Array.from(destinationIds.values());
    if (originalSlotRef) slotIds.push(originalSlotRef.canonicalSlotId);
    const lockedSlots = await lockSlots(tx, slotIds);

    if (shouldRestoreOriginalSlotCurrent && options.enforceGraceRule && !isWithinAbsenceGracePeriod(absence.createdAt)) {
      const originalSlot = lockedSlots.find(slot => slot.id === originalSlotRef?.canonicalSlotId);
      if (!originalSlot) {
        throw new Error("ORIGINAL_SLOT_NOT_FOUND");
      }
      const trialParticipantCount = await getTrialParticipantCountForSlot(
        tx,
        originalSlot.id,
      );
      if (!hasRemainingCapacity({ ...originalSlot, trialParticipantCount }, 1)) {
        throw new Error("GRACE_RULE_BLOCKED");
      }
    }

    const [claimedAbsence] = await tx
      .update(absences)
      .set({
        makeupStatus: "CANCELLED",
        updatedAt: new Date(),
      })
      .where(and(
        eq(absences.id, absence.id),
        sql`${absences.makeupStatus} NOT IN ('CANCELLED', 'EXPIRED')`,
      ))
      .returning();

    if (!claimedAbsence) {
      return {
        childName: absence.childName,
        alreadyCancelled: true,
      };
    }

    for (const request of relatedRequests) {
      if (request.status === "確定") {
        const destinationId = destinationIds.get(request.id);
        if (destinationId) {
          await tx
            .update(classSlots)
            .set({
              capacityMakeupUsed: sql`GREATEST(0, ${classSlots.capacityMakeupUsed} - 1)`,
              updatedAt: new Date(),
            })
            .where(eq(classSlots.id, destinationId));
        }

        await tx
          .update(requests)
          .set({
            status: "却下",
          })
          .where(eq(requests.id, request.id));
        continue;
      }

      if (request.status === "キャンセル" || request.status === "辞退") {
        await tx
          .update(requests)
          .set({
            status: "却下",
          })
          .where(eq(requests.id, request.id));
      }
    }

    if (shouldRestoreOriginalSlotCurrent) {
      if (originalSlotRef) {
        await tx
          .update(classSlots)
          .set({
            capacityCurrent: sql`${classSlots.capacityCurrent} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(classSlots.id, originalSlotRef.canonicalSlotId));
      }
    }

    return {
      childName: absence.childName,
      alreadyCancelled: false,
    };
  });
}

type CancelRequestResult = {
  request: typeof requests.$inferSelect;
  slot: typeof classSlots.$inferSelect | undefined;
  alreadyCancelled: boolean;
  wasConfirmed: boolean;
};

async function cancelRequestUnified(requestId: string): Promise<CancelRequestResult> {
  return db.transaction(async (tx) => {
    const [reference] = await tx.select({ absenceId: requests.absenceId })
      .from(requests).where(eq(requests.id, requestId));
    if (!reference) {
      throw new Error("NOT_FOUND_REQUEST");
    }

    // Match absence cancellation's lock order: absence -> request -> slots.
    // Read the booking status only after locking, so retries see the committed cancellation.
    if (reference.absenceId) {
      await tx.select({ id: absences.id }).from(absences)
        .where(eq(absences.id, reference.absenceId)).for("update");
    }
    const [request] = await tx.select().from(requests).where(eq(requests.id, requestId)).for("update");
    if (!request) {
      throw new Error("NOT_FOUND_REQUEST");
    }

    const slotRef = await resolveRequestSlotReference(tx, request);
    const slot = slotRef?.slot;

    if (isRequestCancelledStatus(request.status)) {
      if (request.status !== "却下") {
        await tx
          .update(requests)
          .set({
            status: "却下",
          })
          .where(eq(requests.id, request.id));
      }

      return {
        request: { ...request, status: "却下" },
        slot,
        alreadyCancelled: true,
        wasConfirmed: false,
      };
    }

    const wasConfirmed = request.status === "確定";
    if (wasConfirmed && slotRef) {
      await tx
        .update(classSlots)
        .set({
          capacityMakeupUsed: sql`GREATEST(0, ${classSlots.capacityMakeupUsed} - 1)`,
          updatedAt: new Date(),
        })
        .where(eq(classSlots.id, slotRef.canonicalSlotId));
    }

    await tx
      .update(requests)
      .set({
        status: "却下",
      })
      .where(eq(requests.id, request.id));

    if (wasConfirmed && request.absenceId) {
      const [absence] = await tx.select().from(absences).where(eq(absences.id, request.absenceId));
      if (absence && absence.makeupStatus === "MAKEUP_CONFIRMED") {
        await tx
          .update(absences)
          .set({ makeupStatus: "PENDING", updatedAt: new Date() })
          .where(eq(absences.id, absence.id));
      }
    }

    return {
      request: { ...request, status: "却下" },
      slot,
      alreadyCancelled: false,
      wasConfirmed,
    };
  });
}

type MakeupBookingOptions = {
  allowOverCapacity: boolean;
  requireAbsence: boolean;
  requireReceipt?: boolean;
};

const receiptError = "保存した連絡詳細リンク、または確認コードから開き直してください。";

class BookingError extends Error {
  constructor(code: string, readonly rowIndex: number) {
    super(code);
  }
}

function checkBookableAbsence(absence: Absence, now: Date, index: number) {
  if (absence.makeupStatus === "CANCELLED") throw new BookingError("BOOK_ABSENCE_CANCELLED", index);
  if (absence.reportType === "LATE") throw new BookingError("BOOK_LATE_NOT_BOOKABLE", index);
  if (absence.makeupStatus === "EXPIRED" || isDeadlineExpired(absence.makeupDeadline, now)) {
    throw new BookingError("BOOK_ABSENCE_DEADLINE", index);
  }
  if (absence.makeupStatus === "MAKEUP_CONFIRMED") throw new BookingError("BOOK_ABSENCE_ALREADY_CONFIRMED", index);
  if (absence.makeupStatus !== "PENDING") throw new BookingError("BOOK_ABSENCE_NOT_PENDING", index);
}

function makeupDateRange(absentDate: Date, days: number) {
  return {
    startRange: addJstDays(absentDate, -days),
    endRange: endOfJstDay(addJstDays(absentDate, days)),
  };
}

type BookingInput = BookRequest | BatchBooking["items"][number];

async function createMakeupBookings(
  inputs: BookingInput[],
  options: MakeupBookingOptions,
  attemptId?: string,
  checkOnly = false,
) {
  return db.transaction(async (tx) => {
    // Cancellation also starts with the absence. Lock all rows in database order
    // before resolving slots, including when another family submits in reverse.
    const ids = inputs.flatMap(input => input.absenceId ? [input.absenceId] : []);
    const lockedAbsences = ids.length ? await tx.select().from(absences)
      .where(inArray(absences.id, ids)).orderBy(asc(absences.id)).for("update") : [];
    const entries = inputs.map((input, index) => {
      const absence = lockedAbsences.find(row => row.id === input.absenceId);
      if (options.requireAbsence && !input.absenceId) throw new BookingError("BOOK_ABSENCE_REQUIRED", index);
      if (options.requireReceipt && (!absence || absence.resumeToken !== input.resumeToken)) {
        throw new BookingError("BOOK_RECEIPT_INVALID", index);
      }
      if (input.absenceId && !absence) throw new BookingError("BOOK_ABSENCE_NOT_FOUND", index);
      if (absence && "childName" in input && absence.declaredClassBand !== input.declaredClassBand) {
        throw new BookingError("BOOK_CLASS_BAND_MISMATCH", index);
      }
      if (absence && "childName" in input && (
        absence.childName !== input.childName
        || formatJstDate(absence.absentDate) !== input.absentDateISO
      )) throw new BookingError("BOOK_ABSENCE_MISMATCH", index);

      // Bind a retry to this submission and absence without storing a new batch
      // record. A cancelled request keeps its ID and cannot be recreated.
      const id = attemptId
        ? createHash("sha256").update(JSON.stringify([attemptId, input.absenceId])).digest("hex")
        : createId();
      return { input, absence, id, index };
    });

    const references = await Promise.all(entries.map(({ input }) => resolveSlotReference(tx, input.toSlotId)));
    const slotIds = references.flatMap(ref => ref ? [ref.canonicalSlotId] : []);
    const lockedSlots = await lockSlots(tx, slotIds);
    const bookings = entries.map((entry, index) => {
      const slot = lockedSlots.find(row => row.id === references[index]?.canonicalSlotId);
      if (!slot) throw new BookingError("BOOK_SLOT_NOT_FOUND", index);
      const { absence, input } = entry;
      const details = absence ?? ("childName" in input ? input : undefined);
      if (!details) throw new BookingError("BOOK_ABSENCE_REQUIRED", index);
      const start = getCanonicalSlotStartDateTime(slot);
      const key = `booking:${normalizeAbsenceNameForDuplicate(details.childName)}:${start.toISOString()}`;
      return { ...entry, slot, details, start, key };
    });

    const existing = ids.length ? await tx.select().from(requests)
      .where(inArray(requests.absenceId, ids)) : [];
    if (attemptId) {
      const previous = bookings.map(({ id, absence, slot, start }) => existing.find(row =>
        row.id === id && row.absenceId === absence?.id && row.toSlotId === slot.id
        && row.toSlotStartDateTime.getTime() === start.getTime()
        && row.status === "確定" && absence?.makeupStatus === "MAKEUP_CONFIRMED"
      ));
      if (previous.every(Boolean)) return { created: false as const, bookings };
      const replay = bookings.find(({ id }) => existing.some(row => row.id === id));
      if (replay) throw new BookingError("BOOK_REPLAY_CHANGED", replay.index);
      if (checkOnly) return null;
    }

    // Different absences for one child may point to different grade slots
    // at the same time. Acquire these locks in the same order in both flows.
    const keys = bookings.map(booking => booking.key);
    for (const key of Array.from(new Set(keys)).sort()) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
    }
    const sameTime = await tx.select({ childName: requests.childName, start: requests.toSlotStartDateTime })
      .from(requests).where(and(eq(requests.status, "確定"), inArray(requests.toSlotStartDateTime, bookings.map(b => b.start))));
    const occupied = new Set(sameTime.map(row => `booking:${normalizeAbsenceNameForDuplicate(row.childName)}:${row.start.toISOString()}`));
    const [settings] = await tx.select().from(globalSettings).where(eq(globalSettings.id, 1));
    const now = new Date();
    for (const { index, slot, absence, details, key } of bookings) {
      if (absence) {
        checkBookableAbsence(absence, now, index);
        if (existing.some(row => row.absenceId === absence.id && row.status === "確定")) {
          throw new BookingError("BOOK_ABSENCE_ALREADY_CONFIRMED", index);
        }
        if (options.requireReceipt) {
          const { startRange, endRange } = makeupDateRange(absence.absentDate, settings?.makeupWindowDays || 30);
          if (slot.date < startRange || slot.date > endRange) throw new BookingError("BOOK_SLOT_OUTSIDE_RANGE", index);
        }
      }
      if (slot.classBand !== details.declaredClassBand) throw new BookingError("BOOK_CLASS_BAND_MISMATCH", index);
      if (!isSlotOpen(slot)) throw new BookingError("BOOK_SLOT_CLOSED", index);
      if (isSlotStarted(slot, now)) throw new BookingError("BOOK_SLOT_STARTED", index);
      if (occupied.has(key)) throw new BookingError("BOOK_DUPLICATE_CHILD", index);
      occupied.add(key);
    }

    for (const slot of lockedSlots) {
      const group = bookings.filter(booking => booking.slot.id === slot.id);
      const seats = group.length;
      const capacityCondition = options.allowOverCapacity
        ? eq(classSlots.id, slot.id)
        : and(eq(classSlots.id, slot.id),
            sql`${classSlots.capacityLimit} - ${classSlots.capacityCurrent} - ${classSlots.capacityMakeupUsed} - (
              SELECT COUNT(*) FROM ${trialParticipants} WHERE ${trialParticipants.slotId} = ${classSlots.id}
            ) >= ${seats}`);
      const [updated] = await tx.update(classSlots)
        .set({ capacityMakeupUsed: sql`${classSlots.capacityMakeupUsed} + ${seats}`, updatedAt: now })
        .where(capacityCondition).returning({ id: classSlots.id });
      if (!updated) throw new BookingError("BOOK_SLOT_FULL", group[0].index);
    }

    const created = [];
    for (const booking of bookings) {
      const { absence, details, slot, id, start, index } = booking;
      if (absence) {
        const [claimed] = await tx.update(absences).set({ makeupStatus: "MAKEUP_CONFIRMED", updatedAt: now })
          .where(and(eq(absences.id, absence.id), eq(absences.makeupStatus, "PENDING"))).returning({ id: absences.id });
        if (!claimed) throw new BookingError("BOOK_ABSENCE_NOT_PENDING", index);
      }
      const cancelToken = createId();
      await tx.insert(requests).values({
        id,
        userId: null,
        childId: absence?.childId ?? ("childId" in details ? details.childId : null),
        absenceId: absence?.id ?? null,
        childName: details.childName,
        declaredClassBand: details.declaredClassBand,
        absentDate: "absentDate" in details ? details.absentDate : parseJstDate(details.absentDateISO),
        toSlotId: slot.id,
        status: "確定",
        contactEmail: absence?.contactEmail ?? null,
        confirmToken: null,
        declineToken: null,
        cancelToken,
        confirmCode: absence?.confirmCode ?? null,
        toSlotStartDateTime: start,
      });
      created.push({ ...booking, cancelToken });
    }
    return { created: true as const, bookings: created };
  });
}

async function notifyBookings(result: NonNullable<Awaited<ReturnType<typeof createMakeupBookings>>>) {
  if (!result.created) return;
  for (const { absence, slot, id, cancelToken } of result.bookings) {
    if (!absence?.contactEmail) continue;
    try {
      await sendMakeupConfirmationEmail(
        absence.contactEmail, absence.childName, slot.courseLabel,
        format(slot.date, "yyyy年M月d日(E)", { locale: ja }), slot.startTime, slot.classBand, id, cancelToken,
      );
    } catch {
      console.error("振替確定メール送信エラー");
    }
  }
}

const bookingMessages: Record<string, string> = {
  BOOK_SLOT_NOT_FOUND: "指定された枠が見つかりません。",
  BOOK_CLASS_BAND_MISMATCH: "クラス帯が一致しません。",
  BOOK_SLOT_STARTED: "この枠は開始時刻を過ぎているため予約できません。",
  BOOK_SLOT_FULL: "この枠は満席のため予約できません。",
  BOOK_SLOT_CLOSED: "この枠は休講のため予約できません。",
  BOOK_DUPLICATE_CHILD: "同じお子様は既にこの枠に登録済みです。重複して登録することはできません。",
  BOOK_ABSENCE_REQUIRED: "公開予約には欠席情報が必要です。",
  BOOK_ABSENCE_MISMATCH: "欠席情報と予約内容が一致しません。",
  BOOK_ABSENCE_NOT_FOUND: "欠席情報が見つかりません。",
  BOOK_ABSENCE_CANCELLED: "キャンセル済みの欠席連絡では予約できません。",
  BOOK_LATE_NOT_BOOKABLE: "遅刻連絡では振替予約できません。",
  BOOK_ABSENCE_NOT_PENDING: "この欠席連絡は現在予約可能な状態ではありません。",
  BOOK_ABSENCE_DEADLINE: "振替期限が過ぎているため予約できません。",
  BOOK_ABSENCE_ALREADY_CONFIRMED: "この欠席連絡は既に振替予約が確定しています。",
  BOOK_SLOT_OUTSIDE_RANGE: "この欠席の振替可能期間外です。",
  BOOK_REPLAY_CHANGED: "予約状況が変わりました。確認コードで現在の予約をご確認ください。",
  BOOK_RECEIPT_INVALID: receiptError,
};

function respondMakeupBookingError(res: Response, error: unknown) {
  if (error instanceof ZodError) {
    return res.status(400).json({ success: false, message: "予約内容を確認してください。" });
  }
  if (!(error instanceof BookingError)) {
    return res.status(500).json({ success: false, message: "予約結果を確認できませんでした。" });
  }
  const code = error.message;
  if (code === "BOOK_RECEIPT_INVALID") return res.status(403).json({ success: false, message: receiptError });
  return res.status(code === "BOOK_SLOT_NOT_FOUND" ? 404 : 400).json({
    success: false, message: bookingMessages[code], code, rowIndex: error.rowIndex,
  });
}

async function handleBatchBooking(req: Request, res: Response, checkOnly: boolean) {
  try {
    const { items, attemptId } = batchBookingSchema.parse(req.body);
    const result = await createMakeupBookings(items, {
      allowOverCapacity: false, requireAbsence: true, requireReceipt: true,
    }, attemptId, checkOnly);
    if (!result) return res.json({ status: "unknown" });
    await notifyBookings(result);
    return res.json({
      status: "確定",
      bookings: result.bookings.map(({ id, absence, slot }) => ({
        requestId: id, absenceId: absence!.id, classBand: slot.classBand,
        date: formatJstDate(slot.date), startTime: slot.startTime,
      })),
    });
  } catch (error) {
    return respondMakeupBookingError(res, error);
  }
}

async function handleMakeupBooking(req: Request, res: Response, options: MakeupBookingOptions) {
  try {
    const data = bookRequestSchema.parse(req.body);
    const result = await createMakeupBookings([data], options);
    if (result) await notifyBookings(result);
    return res.json({ success: true, status: "確定", message: "振替予約が成立しました。" });
  } catch (error: any) {
    return respondMakeupBookingError(res, error);
  }
}

export async function registerRoutes(app: Express): Promise<Server> {
  // Validate session secret in production
  const sessionSecret = process.env.SESSION_SECRET;
  if (process.env.NODE_ENV === "production" && !sessionSecret) {
    console.error("⚠️ 本番環境ではSESSION_SECRET環境変数を設定してください。");
    throw new Error("SESSION_SECRET is required in production");
  }

  // Always set admin password from environment variable if it exists
  const envPassword = process.env.ADMIN_PASSWORD;
  if (envPassword) {
    const bcrypt = await import("bcryptjs");
    const salt = await bcrypt.default.genSalt(10);
    const hash = await bcrypt.default.hash(envPassword, salt);
    await storage.setAdminPasswordHash(hash);
    console.log("✅ 環境変数ADMIN_PASSWORDから管理者パスワードを設定しました。");
  } else {
    const adminPasswordHash = await storage.getAdminPasswordHash();
    if (!adminPasswordHash) {
      console.warn("⚠️ 管理者パスワードが設定されていません。");
      console.warn("   環境変数ADMIN_PASSWORDを設定するか、以下のコマンドで設定してください:");
      console.warn("   npx tsx set-admin-password.ts <password>");
    }
  }

  // Simple session setup for admin (no user auth needed)
  const PgSession = connectPgSimple(session);
  app.set("trust proxy", 1);
  app.use(
    session({
      store: new PgSession({
        conString: process.env.DATABASE_URL,
        tableName: "admin_sessions",
        createTableIfMissing: true,
      }),
      secret: sessionSecret || "hamasui-session-secret-2025",
      resave: false,
      saveUninitialized: false,
      cookie: {
        secure: process.env.NODE_ENV === "production",
        httpOnly: true,
        maxAge: 10 * 365 * 24 * 60 * 60 * 1000,
      },
    })
  );

  await ensureWeeklyCourses();
  const refresh = setInterval(() => {
    ensureWeeklyCourses().catch(() => console.error("定期コースの延長に失敗しました。"));
  }, 60 * 60 * 1000);
  refresh.unref();
  app.use("/api", async (req, res, next) => {
    if (req.path === "/admin/weekly-courses/preview") return next();
    try {
      await ensureWeeklyCourses();
      next();
    } catch {
      res.status(503).json({ error: "振替枠の更新に失敗しました。再度お試しください。" });
    }
  });

  registerTransportRoutes(app, requireAdmin, requireStaff);

  // Successful logins do not consume this limit; failed attempts do.
  const adminLoginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    message: { error: "ログイン試行が多すぎます。しばらく待ってから再試行してください。" },
  });

  // Shared administrator/coach authentication endpoint
  app.post("/api/admin/login", adminLoginLimiter, async (req, res) => {
    try {
      const rawLoginId = typeof req.body?.loginId === "string" ? req.body.loginId.trim() : "";
      const loginId = rawLoginId || "admin";
      const password = typeof req.body?.password === "string" ? req.body.password : "";

      if (!password) {
        await new Promise<void>((resolve) => setTimeout(resolve, 1500));
        return res.status(401).json({ error: "ログインIDまたはパスワードが正しくありません" });
      }

      const bcrypt = await import("bcryptjs");
      let role: StaffRole | null = null;
      let passwordHash: string | undefined;

      if (loginId === "admin") {
        role = "admin";
        passwordHash = await storage.getAdminPasswordHash();
      } else {
        const coachCredential = await storage.getCoachCredential();
        if (coachCredential && coachCredential.loginId === loginId) {
          role = "coach";
          passwordHash = coachCredential.passwordHash;
        }
      }

      if (!role || !passwordHash) {
        await new Promise<void>((resolve) => setTimeout(resolve, 1500));
        return res.status(401).json({ error: "ログインIDまたはパスワードが正しくありません" });
      }

      const isMatch = await bcrypt.default.compare(password, passwordHash);

      if (isMatch) {
        await saveStaffSession(req, role);
        return res.json({ success: true, role });
      }

      await new Promise<void>((resolve) => setTimeout(resolve, 1500));
      return res.status(401).json({ error: "ログインIDまたはパスワードが正しくありません" });
    } catch (error: any) {
      console.error("スタッフログインエラー:", error);
      res.status(500).json({ error: "認証処理に失敗しました" });
    }
  });

  app.get("/api/admin/check", (req, res) => {
    const role = getStaffRole(req);
    res.json({ authenticated: role === "admin", role: role === "admin" ? "admin" : null });
  });

  app.get("/api/staff/check", (req, res) => {
    const role = getStaffRole(req);
    res.json({ authenticated: role !== null, role });
  });

  app.post("/api/staff/logout", (req, res) => {
    destroyStaffSession(req, res);
  });

  // Keep the old endpoint available for existing admin clients.
  app.post("/api/admin/logout", (req, res) => {
    destroyStaffSession(req, res);
  });

  app.get("/api/admin/coach-account", requireAdmin, async (_req, res) => {
    try {
      const credential = await storage.getCoachCredential();
      res.json({
        configured: Boolean(credential),
        loginId: credential?.loginId ?? "",
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/admin/coach-account", requireAdmin, async (req, res) => {
    try {
      const data = coachCredentialUpdateSchema.parse(req.body);
      if (data.loginId.toLowerCase() === "admin") {
        return res.status(400).json({ error: "コーチIDにadminは使用できません" });
      }

      const bcrypt = await import("bcryptjs");
      const passwordHash = await bcrypt.default.hash(data.password, 10);
      const credential = await storage.upsertCoachCredential(data.loginId, passwordHash);

      res.json({
        success: true,
        configured: true,
        loginId: credential.loginId,
      });
    } catch (error: any) {
      if (error instanceof ZodError) {
        return res.status(400).json({ error: error.issues[0]?.message || "入力内容を確認してください" });
      }
      res.status(500).json({ error: error.message });
    }
  });

  // Lookup by confirm code (for parents to check their status)
  app.get("/api/lookup/:confirmCode", lookupRateLimiter, async (req, res) => {
    try {
      const confirmCode = normalizeConfirmCode(req.params.confirmCode || "");

      if (!isValidConfirmCode(confirmCode)) {
        return res.status(400).json({ error: "6文字の英数字で確認コードを入力してください" });
      }

      const userAbsences = await storage.getAbsencesByConfirmCode(confirmCode);
      const userRequests = userAbsences.length === 0
        ? []
        : (await Promise.all(
            userAbsences.map((absence) => storage.getRequestsByAbsenceId(absence.id)),
          )).flat().sort((a, b) => {
            const aTime = new Date(a.createdAt || 0).getTime();
            const bTime = new Date(b.createdAt || 0).getTime();
            return bTime - aTime;
          });

      // The lookup response is intentionally display-only. Action tokens and
      // contact details stay server-side and are exchanged only when needed.
      res.json({
        absences: userAbsences.map(toPublicLookupAbsence),
        requests: userRequests.map(toPublicLookupRequest),
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Exchange a confirmation code and absence ID for the booking capability
  // only after both values are verified. The token never appears in lookup.
  app.post("/api/booking-token", bookingTokenRateLimiter, async (req, res) => {
    try {
      const confirmCode = normalizeConfirmCode(String(req.body?.confirmCode || ""));
      const absenceId = typeof req.body?.absenceId === "string" ? req.body.absenceId : "";

      if (!isValidConfirmCode(confirmCode) || !absenceId) {
        return res.status(400).json({ error: "無効なリクエストです" });
      }

      const absence = await storage.getAbsenceById(absenceId);
      if (!absence || normalizeConfirmCode(absence.confirmCode) !== confirmCode) {
        return res.status(403).json({ error: "確認コードが一致しません" });
      }

      return res.json({ resumeToken: absence.resumeToken });
    } catch (_error: any) {
      res.status(500).json({ error: "振替予約の準備に失敗しました。" });
    }
  });

  app.get("/api/courses", async (req, res) => {
    try {
      const courses = await storage.getActiveCourses();
      res.json(courses);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/admin/courses", requireAdmin, async (req, res) => {
    try {
      const courses = await storage.getAllCourses();
      res.json(courses);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/admin/courses", requireAdmin, async (req, res) => {
    try {
      const data = createCourseRequestSchema.parse(req.body);
      const course = await storage.createCourse({
        name: data.name,
        dayOfWeek: data.dayOfWeek,
        startTime: data.startTime,
        isActive: true,
      });
      res.json(course);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.put("/api/admin/courses/:id", requireAdmin, async (req, res) => {
    try {
      const courseId = req.params.id;
      const data = updateCourseRequestSchema.parse({ ...req.body, id: courseId });

      const course = await storage.updateCourse(courseId, {
        name: data.name,
        dayOfWeek: data.dayOfWeek,
        startTime: data.startTime,
        isActive: data.isActive,
      });

      if (!course) {
        return res.status(404).json({ error: "コースが見つかりません" });
      }

      res.json(course);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.delete("/api/admin/courses/:id", requireAdmin, async (req, res) => {
    try {
      const courseId = req.params.id;
      const success = await storage.deleteCourse(courseId);

      if (!success) {
        return res.status(404).json({ error: "コースが見つかりません" });
      }

      res.json({ success: true });
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  // Cancel absence (欠席キャンセル) - GET info and POST action
  app.get("/api/cancel-absence/:token/info", async (req, res) => {
    try {
      const { token } = req.params;

      const absence = await storage.getAbsenceByResumeToken(token);
      if (!absence) {
        return res.status(404).json({ error: "無効なトークンです" });
      }

      if (isAbsenceCancelledStatus(absence.makeupStatus)) {
        return res.status(400).json({ error: "この欠席は既にキャンセルされています" });
      }

      const slotRef = absence.originalSlotId
        ? await resolveAbsenceSlotReference(db, absence)
        : null;
      const slot = slotRef?.slot ?? null;

      res.json({
        childName: absence.childName,
        absentDate: format(absence.absentDate, "yyyy年M月d日"),
        classBand: absence.declaredClassBand,
        courseLabel: slot?.courseLabel,
        startTime: slot?.startTime,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/cancel-absence/:token", async (req, res) => {
    try {
      const { token } = req.params;

      const absence = await storage.getAbsenceByResumeToken(token);
      if (!absence) {
        return res.status(404).json({ error: "無効なトークンです" });
      }

      const result = await cancelAbsenceWithRelated(absence.id, { enforceGraceRule: true });

      res.json({
        success: true,
        message: result.alreadyCancelled ? "欠席連絡は既にキャンセル済みです。" : "欠席連絡をキャンセルしました",
        childName: result.childName,
        alreadyCancelled: result.alreadyCancelled,
      });
    } catch (error: any) {
      if (error.message === "GRACE_RULE_BLOCKED") {
        return res.status(400).json({
          error: "10分の猶予期間を過ぎているため、元のレッスン枠に空きがない場合はキャンセルできません",
        });
      }
      if (error.message === "ORIGINAL_SLOT_NOT_FOUND") {
        return res.status(400).json({ error: "元のレッスン枠が見つかりません。" });
      }
      res.status(500).json({ error: error.message });
    }
  });

  // Cancel absence by confirm code
  app.post("/api/cancel-absence-by-id/:absenceId", cancelByCodeRateLimiter, async (req, res) => {
    try {
      const absenceId = req.params.absenceId;
      const confirmCode = normalizeConfirmCode(String(req.body?.confirmCode || ""));

      if (!isValidConfirmCode(confirmCode)) {
        return res.status(400).json({ error: "6文字の英数字で確認コードを入力してください" });
      }

      const absence = await storage.getAbsenceById(absenceId);

      if (!absence) {
        return res.status(404).json({ error: "欠席連絡が見つかりません。" });
      }

      if (absence.confirmCode !== confirmCode) {
        return res.status(403).json({ error: "確認コードが一致しません。" });
      }

      const result = await cancelAbsenceWithRelated(absence.id, { enforceGraceRule: true });

      res.json({
        success: true,
        message: result.alreadyCancelled ? "欠席連絡は既にキャンセル済みです。" : "欠席連絡をキャンセルしました。",
        alreadyCancelled: result.alreadyCancelled,
      });
    } catch (error: any) {
      if (error.message === "GRACE_RULE_BLOCKED") {
        return res.status(400).json({
          error: "欠席登録から10分以上経過しているため、元のレッスンに空きがない場合は欠席キャンセルできません。",
        });
      }
      if (error.message === "ORIGINAL_SLOT_NOT_FOUND") {
        return res.status(400).json({ error: "元のレッスン枠が見つかりません。" });
      }
      res.status(400).json({ error: error.message });
    }
  });

  // Cancel request by confirm code
  app.post("/api/cancel-request/:requestId", cancelByCodeRateLimiter, async (req, res) => {
    try {
      const requestId = req.params.requestId;
      const confirmCode = normalizeConfirmCode(String(req.body?.confirmCode || ""));

      if (!isValidConfirmCode(confirmCode)) {
        return res.status(400).json({ error: "6文字の英数字で確認コードを入力してください" });
      }

      const request = await storage.getRequestById(requestId);

      if (!request) {
        return res.status(404).json({ error: "予約が見つかりません。" });
      }

      if (request.confirmCode !== confirmCode) {
        return res.status(403).json({ error: "確認コードが一致しません。" });
      }

      const result = await cancelRequestUnified(requestId);
      res.json({
        success: true,
        message: result.alreadyCancelled ? "予約は既にキャンセル済みです。" : "予約をキャンセルしました。",
        alreadyCancelled: result.alreadyCancelled,
      });
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get("/api/admin/daily-lessons", requireAdmin, async (req, res) => {
    try {
      const { date } = req.query;

      if (!date || typeof date !== 'string') {
        return res.status(400).json({ message: "dateが必要です" });
      }

      const targetDate = parseJstDate(date);
      const slots = await storage.getClassSlotsByDate(targetDate);

      const lessonsWithStatus = await Promise.all(
        slots.map(async (slot) => {
          const status = await getSlotAbsencesAndMakeups(slot.id);
          return {
            ...(status?.slot || slot),
            acceptsParticipants: isSlotOpen(slot),
            absenceCount: status?.absences.filter((absence) => absence.reportType === "ABSENCE").length || 0,
            makeupCount: status?.makeupRequests.length || 0,
          };
        })
      );

      res.json(lessonsWithStatus);
    } catch (error: any) {
      console.error("日別レッスン取得エラー:", error);
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/confirmed", requireAdmin, async (req, res) => {
    try {
      const allConfirmed = await storage.getConfirmedRequests();
      const filtered = allConfirmed.filter(r => r.contactEmail === null);
      res.json(filtered);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Admin: Get absences for the selected JST month
  app.get("/api/admin/absences", requireAdmin, async (req, res) => {
    try {
      const month = getAdminHistoryMonth(req, res);
      if (!month) return;

      res.json(await getAdminAbsenceHistory(month));
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Admin: Get makeup requests for the selected JST destination month
  app.get("/api/admin/requests", requireAdmin, async (req, res) => {
    try {
      const month = getAdminHistoryMonth(req, res);
      if (!month) return;

      res.json(await getAdminRequestHistory(month));
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/admin/closure-events", requireAdmin, async (_req, res) => {
    try {
      const events = await db
        .select()
        .from(closureEvents)
        .orderBy(asc(closureEvents.isArchived), asc(closureEvents.expiresAt), asc(closureEvents.createdAt));

      if (events.length === 0) {
        return res.json([]);
      }

      const eventIds = events.map((event) => event.id);
      const linkedSlots = await db
        .select({
          closureEventId: closureEventSlots.closureEventId,
          slotId: classSlots.id,
          date: classSlots.date,
          startTime: classSlots.startTime,
          classBand: classSlots.classBand,
          courseLabel: classSlots.courseLabel,
          isClosed: classSlots.isClosed,
        })
        .from(closureEventSlots)
        .innerJoin(classSlots, eq(closureEventSlots.slotId, classSlots.id))
        .where(inArray(closureEventSlots.closureEventId, eventIds))
        .orderBy(asc(classSlots.date), asc(classSlots.startTime), asc(classSlots.classBand));

      const slotsByEventId = linkedSlots.reduce((acc, slot) => {
        if (!acc[slot.closureEventId]) {
          acc[slot.closureEventId] = [];
        }
        acc[slot.closureEventId].push(slot);
        return acc;
      }, {} as Record<string, typeof linkedSlots>);

      res.json(events.map((event) => ({
        ...event,
        usageRemaining: Math.max(0, event.usageLimit - event.usageUsed),
        slots: (slotsByEventId[event.id] || []).map((slot) => ({
          ...slot,
          date: formatJstDate(slot.date),
        })),
      })));
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/admin/closure-events", requireAdmin, async (req, res) => {
    try {
      const data = createClosureEventRequestSchema.parse(req.body);
      const normalizedCode = normalizeSharedCode(data.sharedCode);
      const uniqueSlotIds = Array.from(new Set(data.slotIds));
      const expiresAt = parseJstDate(data.expiresAtISO);

      const [existingCode] = await db
        .select({ id: closureEvents.id })
        .from(closureEvents)
        .where(eq(closureEvents.sharedCode, normalizedCode));

      if (existingCode) {
        return res.status(400).json({ error: "同じ共通コードが既に使われています。" });
      }

      const slots = await db
        .select({ id: classSlots.id })
        .from(classSlots)
        .where(inArray(classSlots.id, uniqueSlotIds));

      if (slots.length !== uniqueSlotIds.length) {
        return res.status(400).json({ error: "対象枠に存在しないIDが含まれています。" });
      }

      const created = await db.transaction(async (tx) => {
        const eventId = createId();
        const now = new Date();
        const [event] = await tx
          .insert(closureEvents)
          .values({
            id: eventId,
            name: data.name.trim(),
            sharedCode: normalizedCode,
            usageLimit: data.usageLimit,
            usageUsed: 0,
            expiresAt,
            isArchived: false,
            createdAt: now,
            updatedAt: now,
          })
          .returning();

        await tx.insert(closureEventSlots).values(
          uniqueSlotIds.map((slotId) => ({
            closureEventId: eventId,
            slotId,
          })),
        );

        await tx
          .update(classSlots)
          .set({
            isClosed: true,
            updatedAt: now,
          })
          .where(inArray(classSlots.id, uniqueSlotIds));

        return event;
      });

      res.json({
        success: true,
        event: created,
      });
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.post("/api/admin/closure-events/:id/close-slots", requireAdmin, async (req, res) => {
    try {
      const eventId = req.params.id;
      const data = updateClosureEventSlotsRequestSchema.parse(req.body);
      const uniqueSlotIds = Array.from(new Set(data.slotIds));

      const slots = await db
        .select({ id: classSlots.id })
        .from(classSlots)
        .where(inArray(classSlots.id, uniqueSlotIds));

      if (slots.length !== uniqueSlotIds.length) {
        return res.status(400).json({ error: "対象枠に存在しないIDが含まれています。" });
      }

      await db.transaction(async (tx) => {
        const [event] = await tx.select().from(closureEvents).where(eq(closureEvents.id, eventId));
        if (!event) {
          throw new Error("CLOSURE_EVENT_NOT_FOUND");
        }

        await tx.delete(closureEventSlots).where(eq(closureEventSlots.closureEventId, eventId));
        await tx.insert(closureEventSlots).values(
          uniqueSlotIds.map((slotId) => ({
            closureEventId: eventId,
            slotId,
          })),
        );

        await tx
          .update(closureEvents)
          .set({ updatedAt: new Date() })
          .where(eq(closureEvents.id, eventId));

        await syncClosedSlotFlags(tx);
      });

      res.json({ success: true });
    } catch (error: any) {
      if (error.message === "CLOSURE_EVENT_NOT_FOUND") {
        return res.status(404).json({ error: "休講イベントが見つかりません。" });
      }
      res.status(400).json({ error: error.message });
    }
  });

  app.post("/api/admin/closure-events/:id/archive", requireAdmin, async (req, res) => {
    try {
      const eventId = req.params.id;

      await db.transaction(async (tx) => {
        const [event] = await tx.select().from(closureEvents).where(eq(closureEvents.id, eventId));
        if (!event) {
          throw new Error("CLOSURE_EVENT_NOT_FOUND");
        }

        await tx
          .update(closureEvents)
          .set({
            isArchived: true,
            updatedAt: new Date(),
          })
          .where(eq(closureEvents.id, eventId));

        await syncClosedSlotFlags(tx);
      });

      res.json({ success: true });
    } catch (error: any) {
      if (error.message === "CLOSURE_EVENT_NOT_FOUND") {
        return res.status(404).json({ error: "休講イベントが見つかりません。" });
      }
      res.status(400).json({ error: error.message });
    }
  });

  // Admin: Dashboard stats
  app.get("/api/admin/dashboard-stats", requireAdmin, async (req, res) => {
    try {
      const today = startOfJstDay(new Date());

      // Get today's slots
      const todaySlots = await storage.getClassSlotsByDate(today);

      // Count today's absences and makeups
      let todayAbsences = 0;
      let todayMakeups = 0;

      for (const slot of todaySlots) {
        const slotAbsences = await storage.getAbsencesByOriginalSlotId(slot.id);
        const slotMakeups = await storage.getConfirmedRequestsBySlotId(slot.id);
        todayAbsences += slotAbsences.filter((absence) => absence.reportType === "ABSENCE").length;
        todayMakeups += slotMakeups.length;
      }

      // Get total pending absences (makeup not yet confirmed)
      const allAbsences = await storage.getAllAbsences();
      const pendingAbsences = allAbsences.filter(a => a.makeupStatus === "PENDING" && a.reportType === "ABSENCE").length;

      res.json({
        todayAbsences,
        todayMakeups,
        pendingAbsences,
        todayLessons: todaySlots.length,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Admin: Daily status - get detailed absences, makeups, and trial participants.
  app.get("/api/admin/daily-status", requireAdmin, async (req, res) => {
    try {
      const targetDate = resolveDailyStatusDate(req.query.date);
      res.json(await getDailyStatusForDate(targetDate, { includeNewEnrollees: true }));
    } catch (error: any) {
      if (error.message === "DAILY_STATUS_DATE_INVALID") {
        return res.status(400).json({ error: "dateはYYYY-MM-DD形式の有効な日付で指定してください" });
      }
      console.error("Daily status error:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // Coach: read-only daily status projection without course, slot, contact, or action-token fields.
  app.get("/api/coach/daily-status", requireCoach, async (req, res) => {
    try {
      const targetDate = resolveDailyStatusDate(req.query.date);
      const dailyStatus = await getDailyStatusForDate(targetDate);

      res.json({
        date: dailyStatus.date,
        absentees: dailyStatus.absentees.map(({ childName, classBand, startTime, reportType, reason }) => ({
          childName,
          classBand,
          startTime,
          reportType,
          reason,
        })),
        makeups: dailyStatus.makeups.map(({ childName, classBand, startTime }) => ({
          childName,
          classBand,
          startTime,
        })),
        trialParticipants: dailyStatus.trialParticipants.map(({ participantName, grade, swimLevel, classBand, startTime }) => ({
          participantName,
          grade,
          swimLevel,
          classBand,
          startTime,
        })),
      });
    } catch (error: any) {
      if (error.message === "DAILY_STATUS_DATE_INVALID") {
        return res.status(400).json({ error: "dateはYYYY-MM-DD形式の有効な日付で指定してください" });
      }
      console.error("Coach daily status error:", error);
      res.status(500).json({ error: "日別状況の取得に失敗しました" });
    }
  });

  app.get("/api/admin/trial-participants/search", requireAdmin, async (req, res) => {
    try {
      const query = typeof req.query.query === "string" ? req.query.query : "";
      const results = await storage.searchTrialParticipants(query, 20);

      res.json(results.map((participant) => ({
        id: participant.id,
        participantName: participant.participantName,
        grade: participant.grade,
        swimLevel: participant.swimLevel,
        slotId: participant.slotId,
        slotDate: formatJstDate(participant.slotDate),
        startTime: participant.startTime,
        courseLabel: participant.courseLabel,
        classBand: participant.classBand,
      })));
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/admin/trial-participants", requireAdmin, async (req, res) => {
    try {
      const data = createTrialParticipantRequestSchema.parse(req.body);

      const created = await db.transaction(async tx => {
        const [slot] = await lockSlots(tx, [data.slotId]);
        if (!slot || !isSlotOpen(slot)) throw new Error("指定された参加枠は受付対象外です。");
        const [participant] = await tx.insert(trialParticipants).values(data).returning();
        return participant;
      });
      res.json({ success: true, trialParticipant: created });
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.put("/api/admin/trial-participants/:id", requireAdmin, async (req, res) => {
    try {
      const id = req.params.id;
      const data = updateTrialParticipantRequestSchema.parse(req.body);

      const existing = await storage.getTrialParticipantById(id);
      if (!existing) {
        return res.status(404).json({ error: "指定された体験者が見つかりません。" });
      }

      const updated = await db.transaction(async tx => {
        if (data.slotId && data.slotId !== existing.slotId) {
          const [slot] = await lockSlots(tx, [data.slotId]);
          if (!slot || !isSlotOpen(slot)) throw new Error("指定された参加枠は受付対象外です。");
        }
        const [participant] = await tx.update(trialParticipants).set({ ...data, updatedAt: new Date() })
          .where(eq(trialParticipants.id, id)).returning();
        return participant;
      });
      if (!updated) {
        return res.status(404).json({ error: "指定された体験者が見つかりません。" });
      }

      res.json({ success: true, trialParticipant: updated });
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.delete("/api/admin/trial-participants/:id", requireAdmin, async (req, res) => {
    try {
      const id = req.params.id;
      const deleted = await storage.deleteTrialParticipant(id);

      if (!deleted) {
        return res.status(404).json({ error: "指定された体験者が見つかりません。" });
      }

      res.json({ success: true, message: "体験者情報を削除しました。" });
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.post("/api/admin/new-enrollees", requireAdmin, async (req, res) => {
    try {
      const data = createNewEnrolleeRequestSchema.parse(req.body);
      const created = await storage.createNewEnrollee(await buildNewEnrolleeCreateData(data));
      res.json({ success: true, newEnrollee: created });
    } catch (error: any) {
      if (error.message === "COURSE_NOT_FOUND") {
        return res.status(400).json({ error: "指定されたコースが見つかりません。" });
      }
      if (error.message === "TRIAL_PARTICIPANT_NOT_FOUND") {
        return res.status(400).json({ error: "指定された体験者が見つかりません。" });
      }
      res.status(400).json({ error: error.message });
    }
  });

  app.put("/api/admin/new-enrollees/:id", requireAdmin, async (req, res) => {
    try {
      const data = updateNewEnrolleeRequestSchema.parse(req.body);
      const existing = await storage.getNewEnrolleeById(req.params.id);
      if (!existing) {
        return res.status(404).json({ error: "指定された新規入会者が見つかりません。" });
      }

      const updated = await storage.updateNewEnrollee(
        req.params.id,
        await buildNewEnrolleeUpdateData(data),
      );
      if (!updated) {
        return res.status(404).json({ error: "指定された新規入会者が見つかりません。" });
      }
      res.json({ success: true, newEnrollee: updated });
    } catch (error: any) {
      if (error.message === "COURSE_NOT_FOUND") {
        return res.status(400).json({ error: "指定されたコースが見つかりません。" });
      }
      if (error.message === "TRIAL_PARTICIPANT_NOT_FOUND") {
        return res.status(400).json({ error: "指定された体験者が見つかりません。" });
      }
      res.status(400).json({ error: error.message });
    }
  });

  app.delete("/api/admin/new-enrollees/:id", requireAdmin, async (req, res) => {
    try {
      const deleted = await storage.deleteNewEnrollee(req.params.id);
      if (!deleted) {
        return res.status(404).json({ error: "指定された新規入会者が見つかりません。" });
      }
      res.json({ success: true, message: "新規入会者を削除しました。" });
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  // Admin: Cancel absence (with slot capacity update)
  app.post("/api/admin/cancel-absence/:id", requireAdmin, async (req, res) => {
    try {
      const absenceId = req.params.id;

      const absence = await storage.getAbsenceById(absenceId);
      if (!absence) {
        return res.status(404).json({ error: "欠席連絡が見つかりません" });
      }

      const result = await cancelAbsenceWithRelated(absence.id, { enforceGraceRule: false });

      res.json({
        success: true,
        message: result.alreadyCancelled ? "欠席連絡は既にキャンセル済みです。" : "欠席連絡をキャンセルしました",
        childName: result.childName,
        alreadyCancelled: result.alreadyCancelled,
      });
    } catch (error: any) {
      if (error.message === "ORIGINAL_SLOT_NOT_FOUND") {
        return res.status(400).json({ error: "元のレッスン枠が見つかりません。" });
      }
      res.status(500).json({ error: error.message });
    }
  });

  // Admin: Cancel request (with slot capacity update)
  app.post("/api/admin/cancel-request/:id", requireAdmin, async (req, res) => {
    try {
      const requestId = req.params.id;

      const request = await storage.getRequestById(requestId);
      if (!request) {
        return res.status(404).json({ error: "振替予約が見つかりません" });
      }

      const result = await cancelRequestUnified(requestId);

      res.json({
        success: true,
        message: result.alreadyCancelled ? "振替予約は既にキャンセル済みです。" : "振替予約をキャンセルしました",
        childName: result.request.childName,
        alreadyCancelled: result.alreadyCancelled,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/check-slots-availability", async (req, res) => {
    try {
      const slotCount = await storage.countFutureSlots();
      res.json({ hasSlots: slotCount > 0, count: slotCount });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/class-slots", async (req, res) => {
    try {
      const { date, classBand } = req.query;

      if (!date || typeof date !== 'string') {
        return res.status(400).json({ error: "日付を指定してください。" });
      }

      if (!classBand || typeof classBand !== 'string') {
        return res.status(400).json({ error: "クラス帯を指定してください。" });
      }

      const targetDate = parseJstDate(lessonDateSchema.parse(date));
      const slots = await storage.getClassSlotsByDateAndClassBand(targetDate, classBand);
      const openSlots = slots.filter(isSlotOpen);

      const now = new Date();
      res.json({
        success: true,
        slots: openSlots.map(slot => {
          const canonicalSlotStartDateTime = getCanonicalSlotStartDateTime(slot);
          return {
            id: slot.id,
            date: formatJstDate(slot.date),
            startTime: slot.startTime,
            courseLabel: slot.courseLabel,
            classBand: slot.classBand,
            lessonStartDateTime: canonicalSlotStartDateTime.toISOString(),
            isPastLesson: isSlotStarted(slot, now),
          };
        })
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  async function sendAbsenceConfirmationEmails(
    contactEmail: string | null,
    createdAbsences: CreatedAbsenceInternal[],
  ) {
    if (!contactEmail) {
      return;
    }

    for (const created of createdAbsences) {
      try {
        await sendAbsenceConfirmationEmail(
          contactEmail,
          created.childName,
          created.declaredClassBand,
          format(parseJstDate(created.absentDateISO), "yyyy年M月d日"),
          format(created.makeupDeadline, "yyyy年M月d日"),
          created.reportType,
          created.resumeToken,
          created.absenceId,
          created.originalSlot.courseLabel,
          created.originalSlot.startTime,
          created.confirmCode,
        );
      } catch (error: any) {
        console.error("欠席確認メール送信エラー:", error.message);
      }
    }
  }

  function buildBatchAbsenceResponseItems(createdAbsences: CreatedAbsenceInternal[]) {
    return createdAbsences.map((item) => ({
      absenceId: item.absenceId,
      resumeToken: item.resumeToken,
      confirmCode: item.confirmCode,
      makeupDeadline: formatJstDate(item.makeupDeadline),
      childName: item.childName,
      declaredClassBand: item.declaredClassBand,
      absentDateISO: item.absentDateISO,
      reportType: item.reportType,
    }));
  }

  async function createNormalAbsences(data: NormalAbsenceBatchPayload) {
    const contactEmail = normalizeOptionalEmail(data.contactEmail);
    const reason = normalizeOptionalText(data.reason);
    const reportType = data.reportType;

    const slotCount = await storage.countFutureSlots();
    if (slotCount === 0) {
      console.warn("⚠️ 振替可能なレッスン枠が登録されていません。欠席登録は受け付けますが、振替予約はできません。");
    }

    const createdAbsences = await db.transaction(async (tx) => {
      const created: CreatedAbsenceInternal[] = [];
      for (let index = 0; index < data.items.length; index += 1) {
        const row = data.items[index];
        try {
          const item = await createAbsenceRecordInTransaction(tx, row, {
            contactEmail,
            reason,
            reportType,
            sourceType: "NORMAL",
            closureEventId: null,
            enforceBeforeStart: true,
            decrementOriginalSlotCurrent: true,
          });
          created.push(item);
        } catch (error: any) {
          throw toAbsenceBatchRowError(index, error);
        }
      }
      return created;
    });

    await sendAbsenceConfirmationEmails(contactEmail, createdAbsences);

    return {
      reportType,
      contactEmail,
      reason,
      createdAbsences,
    };
  }

  app.post("/api/closure-events/validate-code", closureCodeRateLimiter, async (req, res) => {
    try {
      const data = validateClosureCodeRequestSchema.parse(req.body);
      const sharedCode = normalizeSharedCode(data.sharedCode);
      const now = new Date();
      const [event] = await db
        .select()
        .from(closureEvents)
        .where(and(
          eq(closureEvents.sharedCode, sharedCode),
          eq(closureEvents.isArchived, false),
        ));

      if (!event) {
        return res.status(400).json({ error: "共通コードが無効です。" });
      }

      if (isDeadlineExpired(event.expiresAt, now)) {
        return res.status(400).json({ error: "この共通コードは有効期限切れです。" });
      }

      if (event.usageUsed >= event.usageLimit) {
        return res.status(400).json({ error: "この共通コードの利用上限に達しています。" });
      }

      const slots = await db
        .select({
          id: classSlots.id,
          courseEndDate: classSlots.courseEndDate,
          date: classSlots.date,
          startTime: classSlots.startTime,
          classBand: classSlots.classBand,
          courseLabel: classSlots.courseLabel,
          isClosed: classSlots.isClosed,
        })
        .from(closureEventSlots)
        .innerJoin(classSlots, eq(closureEventSlots.slotId, classSlots.id))
        .where(eq(closureEventSlots.closureEventId, event.id))
        .orderBy(asc(classSlots.date), asc(classSlots.startTime), asc(classSlots.classBand));

      res.json({
        id: event.id,
        name: event.name,
        sharedCode: event.sharedCode,
        usageLimit: event.usageLimit,
        usageUsed: event.usageUsed,
        usageRemaining: Math.max(0, event.usageLimit - event.usageUsed),
        expiresAt: formatJstDate(event.expiresAt),
        slots: slots.filter(slot => isSlotOpen({ ...slot, isClosed: false })).map(({ courseEndDate, ...slot }) => ({
          ...slot,
          date: formatJstDate(slot.date),
        })),
      });
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.post("/api/closure-events/redeem", closureCodeRateLimiter, async (req, res) => {
    try {
      const data = redeemClosureCodeRequestSchema.parse(req.body);
      const sharedCode = normalizeSharedCode(data.sharedCode);
      const contactEmail = normalizeOptionalEmail(data.contactEmail);
      const reason = normalizeOptionalText(data.reason);
      const now = new Date();

      const createdAbsences = await db.transaction(async (tx) => {
        const [event] = await tx
          .select()
          .from(closureEvents)
          .where(and(
            eq(closureEvents.sharedCode, sharedCode),
            eq(closureEvents.isArchived, false),
          ));

        if (!event) {
          throw new Error("共通コードが無効です。");
        }

        if (isDeadlineExpired(event.expiresAt, now)) {
          throw new Error("この共通コードは有効期限切れです。");
        }

        if (event.usageUsed + data.items.length > event.usageLimit) {
          throw new Error("この共通コードの利用上限を超えるため登録できません。");
        }

        const eventSlots = await tx
          .select({ slotId: closureEventSlots.slotId })
          .from(closureEventSlots)
          .where(eq(closureEventSlots.closureEventId, event.id));
        const availableSlotIds = new Set(eventSlots.map((slot: { slotId: string }) => slot.slotId));

        const created: CreatedAbsenceInternal[] = [];
        for (let index = 0; index < data.items.length; index += 1) {
          const row = data.items[index];
          if (!availableSlotIds.has(row.originalSlotId)) {
            throw new BatchRowError(index, "指定した欠席枠はこの休講イベントの対象外です。");
          }

          try {
            const item = await createAbsenceRecordInTransaction(tx, row, {
              contactEmail,
              reason,
              reportType: "ABSENCE",
              sourceType: "CLOSURE_CODE",
              closureEventId: event.id,
              enforceBeforeStart: false,
              decrementOriginalSlotCurrent: false,
              makeupDeadlineCap: event.expiresAt,
            });
            created.push(item);
          } catch (error: any) {
            throw toAbsenceBatchRowError(index, error);
          }
        }

        const [updatedEvent] = await tx
          .update(closureEvents)
          .set({
            usageUsed: sql`${closureEvents.usageUsed} + ${data.items.length}`,
            updatedAt: new Date(),
          })
          .where(and(
            eq(closureEvents.id, event.id),
            sql`${closureEvents.usageUsed} + ${data.items.length} <= ${closureEvents.usageLimit}`,
          ))
          .returning();

        if (!updatedEvent) {
          throw new Error("同時利用により上限を超えたため、もう一度お試しください。");
        }

        return created;
      });

      await sendAbsenceConfirmationEmails(contactEmail, createdAbsences);

      res.json({
        success: true,
        sourceType: "CLOSURE_CODE",
        items: createdAbsences.map((item) => ({
          absenceId: item.absenceId,
          resumeToken: item.resumeToken,
          confirmCode: item.confirmCode,
          makeupDeadline: formatJstDate(item.makeupDeadline),
          childName: item.childName,
          declaredClassBand: item.declaredClassBand,
          absentDateISO: item.absentDateISO,
          reportType: item.reportType,
        })),
      });
    } catch (error: any) {
      if (error instanceof BatchRowError) {
        return sendAbsenceBatchRowError(res, error);
      }
      if (isConfirmCodeGenerationFailure(error)) {
        return res.status(503).json({
          error: "確認コードの発行に失敗しました。時間をおいて再度お試しください。",
        });
      }
      res.status(400).json({ error: error.message });
    }
  });

  app.post("/api/absences/batch", async (req, res) => {
    try {
      const { data, payloadMode } = parseNormalAbsenceBatchPayload(req.body);
      if (payloadMode === "legacy-single") {
        console.warn("Using legacy single payload compatibility path for /api/absences/batch", {
          summary: summarizeAbsenceBatchBody(req.body),
        });
      }

      const { createdAbsences } = await createNormalAbsences(data);

      res.json({
        success: true,
        items: buildBatchAbsenceResponseItems(createdAbsences),
      });
    } catch (error: any) {
      if (error instanceof ZodError) {
        console.warn("Invalid /api/absences/batch payload", {
          preferredParser: looksLikeLegacyAbsencePayload(req.body) ? "legacy-single" : "batch",
          summary: summarizeAbsenceBatchBody(req.body),
          issues: summarizeZodIssues(error),
        });
      }
      if (error instanceof BatchRowError) {
        return sendAbsenceBatchRowError(res, error);
      }
      if (isConfirmCodeGenerationFailure(error)) {
        return res.status(503).json({
          error: "確認コードの発行に失敗しました。時間をおいて再度お試しください。",
        });
      }
      res.status(400).json({ error: error.message });
    }
  });

  app.post("/api/absences", async (req, res) => {
    try {
      const data = createAbsenceRequestSchema.parse(req.body);
      const { createdAbsences } = await createNormalAbsences({
        reportType: data.reportType,
        contactEmail: data.contactEmail,
        reason: data.reason,
        items: [data],
      });
      const [created] = createdAbsences;

      res.json({
        success: true,
        absenceId: created.absenceId,
        resumeToken: created.resumeToken,
        confirmCode: created.confirmCode,
        makeupDeadline: formatJstDate(created.makeupDeadline),
        reportType: created.reportType,
      });
    } catch (error: any) {
      if (error instanceof BatchRowError) {
        return sendAbsenceBatchRowError(res, error);
      }
      if (isConfirmCodeGenerationFailure(error)) {
        return res.status(503).json({
          error: "確認コードの発行に失敗しました。時間をおいて再度お試しください。",
        });
      }
      res.status(400).json({ error: error.message });
    }
  });

  app.get("/api/absences/:token", async (req, res) => {
    try {
      const token = req.params.token;
      const absence = await storage.getAbsenceByResumeToken(token);

      if (!absence) {
        return res.status(404).json({ error: "欠席連絡が見つかりません。" });
      }

      res.json({
        id: absence.id,
        childName: absence.childName,
        declaredClassBand: absence.declaredClassBand,
        reportType: absence.reportType,
        absentDate: formatJstDate(absence.absentDate),
        originalSlotId: absence.originalSlotId,
        contactEmail: absence.contactEmail,
        reason: absence.reason,
        confirmCode: absence.confirmCode,
        sourceType: absence.sourceType,
        closureEventId: absence.closureEventId,
        makeupDeadline: formatJstDate(absence.makeupDeadline),
        makeupStatus: absence.makeupStatus,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/cancel-absence", async (req, res) => {
    try {
      const resumeToken = req.body.resumeToken;

      if (!resumeToken) {
        return res.status(400).json({ error: "resumeTokenが必要です。" });
      }

      const absence = await storage.getAbsenceByResumeToken(resumeToken);

      if (!absence) {
        return res.status(404).json({ error: "欠席連絡が見つかりません。" });
      }

      const result = await cancelAbsenceWithRelated(absence.id, { enforceGraceRule: true });

      if (!result.alreadyCancelled && absence.contactEmail) {
        try {
          await sendCancellationEmail(
            absence.contactEmail,
            absence.childName,
            format(absence.absentDate, "yyyy年M月d日")
          );
        } catch (error) {
          console.error("キャンセルメール送信エラー:", error);
        }
      }

      res.json({
        success: true,
        message: result.alreadyCancelled ? "欠席連絡は既にキャンセル済みです。" : "欠席連絡をキャンセルしました。",
        childName: result.childName,
        alreadyCancelled: result.alreadyCancelled,
      });
    } catch (error: any) {
      if (error.message === "GRACE_RULE_BLOCKED") {
        return res.status(400).json({
          error: "欠席登録から10分以上経過しているため、元のレッスンに空きがない場合は欠席キャンセルできません。",
        });
      }
      if (error.message === "ORIGINAL_SLOT_NOT_FOUND") {
        return res.status(400).json({ error: "元のレッスン枠が見つかりません。" });
      }
      res.status(400).json({ error: error.message });
    }
  });

  app.post("/api/search-slots", async (req, res) => {
    try {
      const data = searchSlotsRequestSchema.parse(req.body);

      const settings = await storage.getGlobalSettings();
      const makeupWindowDays = settings?.makeupWindowDays || 30;

      const { startRange, endRange } = makeupDateRange(parseJstDate(data.absentDateISO), makeupWindowDays);

      const allSlots = await storage.getClassSlotsByDateRange(startRange, endRange);
      const trialParticipantCounts = await storage.getTrialParticipantCountsBySlotIds(
        allSlots.map((slot) => slot.id),
      );
      const now = new Date();

      const slots = allSlots.filter((slot) =>
        slot.classBand === data.declaredClassBand && isSlotOpen(slot) && !isSlotStarted(slot, now)
      );

      const results = slots.map(slot => {
        const slotWithTrials = withTrialParticipantCount(
          slot,
          trialParticipantCounts[slot.id] || 0,
        );
        const remainingSlots = getRemainingCapacity(slotWithTrials);
        const actualCurrent = getActualCurrent(slotWithTrials);
        let statusCode: "〇" | "△" | "×";
        let statusText: string;

        if (remainingSlots >= 2) {
          statusCode = "〇";
          statusText = `振替可能（残り${remainingSlots}枠）`;
        } else if (remainingSlots === 1) {
          statusCode = "△";
          statusText = "残席わずか（残り1枠）";
        } else {
          statusCode = "×";
          statusText = "満席";
        }

        return {
          slotId: slot.id,
          date: formatJstDate(slot.date),
          startTime: slot.startTime,
          courseLabel: slot.courseLabel,
          classBand: slot.classBand,
          statusCode,
          statusText,
          remainingSlots,
          capacityLimit: slot.capacityLimit,
          capacityCurrent: slot.capacityCurrent,
          capacityMakeupUsed: slot.capacityMakeupUsed || 0,
          trialParticipantCount: slotWithTrials.trialParticipantCount,
          actualCurrent,
        };
      });

      res.json(results);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.post("/api/admin/book", requireAdmin, async (req, res) => {
    return handleMakeupBooking(req, res, {
      allowOverCapacity: true,
      requireAbsence: true,
    });
  });

  app.post("/api/admin/book-without-absence", requireAdmin, async (req, res) => {
    return handleMakeupBooking(req, res, {
      allowOverCapacity: true,
      requireAbsence: false,
    });
  });

  // Share the existing code exchange limit. A legacy collision must never
  // expose multiple receipts through a single code.
  app.post("/api/book-batch/add", bookingTokenRateLimiter, async (req, res) => {
    try {
      const code = typeof req.body?.confirmCode === "string" ? normalizeConfirmCode(req.body.confirmCode) : "";
      if (!isValidConfirmCode(code)) return res.status(400).json({ error: "確認コードを6文字で入力してください。" });
      const matches = await storage.getAbsencesByConfirmCode(code);
      if (matches.length !== 1) {
        return res.status(400).json({ error: "確認コードを照合できません。コードを確認して再入力してください。" });
      }
      const [absence] = matches;
      checkBookableAbsence(absence, new Date(), 0);
      return res.json({
        absenceId: absence.id,
        childName: absence.childName,
        declaredClassBand: absence.declaredClassBand,
        absentDateISO: formatJstDate(absence.absentDate),
        makeupDeadline: formatJstDate(absence.makeupDeadline),
        resumeToken: absence.resumeToken,
      });
    } catch (error) {
      return respondMakeupBookingError(res, error);
    }
  });

  app.post("/api/book-batch", (req, res) => handleBatchBooking(req, res, false));
  app.post("/api/book-batch/result", (req, res) => handleBatchBooking(req, res, true));

  app.post("/api/book", async (req, res) => {
    return handleMakeupBooking(req, res, {
      allowOverCapacity: false,
      requireAbsence: true,
      requireReceipt: true,
    });
  });


  app.post("/admin/update-slot-capacity", requireAdmin, async (req, res) => {
    try {
      const data = updateSlotCapacityRequestSchema.parse(req.body);

      const slot = await storage.getClassSlotById(data.slotId);
      if (!slot) {
        return res.status(404).json({ error: "指定された枠が見つかりません。" });
      }

      const updateData: any = {};
      if (data.capacityCurrent !== undefined) updateData.capacityCurrent = data.capacityCurrent;
      if (data.capacityMakeupUsed !== undefined) updateData.capacityMakeupUsed = data.capacityMakeupUsed;

      await storage.updateClassSlot(data.slotId, updateData);

      res.json({ success: true, message: "枠容量を更新しました。" });
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get("/api/cancel", async (req, res) => {
    try {
      const requestId = req.query.requestId as string;
      const token = req.query.token as string;

      if (!requestId || !token) {
        return res.status(400).json({ error: "無効なリクエストです" });
      }

      const request = await storage.getRequestById(requestId);

      if (!request) {
        return res.status(404).json({ error: "リクエストが見つかりません" });
      }

      if (request.cancelToken !== token) {
        return res.status(403).json({ error: "無効なキャンセルトークンです" });
      }

      const statusText = "振替予約";
      const canCancel = request.status === "確定";
      const alreadyCancelled = isRequestCancelledStatus(request.status);

      res.json({
        success: true,
        message: canCancel
          ? `${statusText}をキャンセルできます`
          : alreadyCancelled
            ? `${statusText}は既にキャンセル済みです`
            : "このリクエストは既に処理されています。",
        requestId: request.id,
        childName: request.childName,
        statusText: statusText,
        status: request.status,
        canCancel,
        alreadyCancelled,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message || "エラーが発生しました" });
    }
  });

  app.get("/api/wait-decline", async (req, res) => {
    const renderPage = (
      title: string,
      message: string,
      isSuccess: boolean,
      action?: { label: string; method: "GET" | "POST"; url: string },
    ) => {
      const actionHtml = action
        ? `<form method="${action.method}" action="${action.url}" style="margin-top: 8px;"><button type="submit" class="button">${action.label}</button></form>`
        : `<button class="button" onclick="window.history.back()">戻る</button>`;

      return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <style>
    * {
      margin: 0;
      padding: 0;
      box-sizing: border-box;
    }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans JP', sans-serif;
      background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      padding: 20px;
    }
    .container {
      background: white;
      border-radius: 12px;
      box-shadow: 0 10px 40px rgba(0, 0, 0, 0.2);
      padding: 40px;
      max-width: 500px;
      text-align: center;
    }
    .icon {
      font-size: 48px;
      margin-bottom: 20px;
    }
    h1 {
      font-size: 24px;
      color: #333;
      margin-bottom: 15px;
    }
    p {
      color: #666;
      line-height: 1.6;
      margin-bottom: 30px;
    }
    .button {
      display: inline-block;
      padding: 12px 30px;
      background: #667eea;
      color: white;
      text-decoration: none;
      border-radius: 6px;
      font-weight: 500;
      transition: background 0.3s;
      border: none;
      cursor: pointer;
      font-size: 16px;
    }
    .button:hover {
      background: #5568d3;
    }
    .success .icon { color: #4caf50; }
    .success h1 { color: #2e7d32; }
    .error .icon { color: #f44336; }
    .error h1 { color: #c62828; }
  </style>
</head>
<body>
  <div class="container ${isSuccess ? 'success' : 'error'}">
    <div class="icon">${isSuccess ? '✓' : '✕'}</div>
    <h1>${title}</h1>
    <p>${message}</p>
    ${actionHtml}
  </div>
</body>
</html>`;
    };

    try {
      const token = req.query.token as string;
      if (!token) {
        return res.status(400).send(renderPage(
          "無効なリクエスト",
          "リンクが正しくない、または期限切れの可能性があります。",
          false
        ));
      }

      const allRequests = await db.select().from(requests).where(eq(requests.declineToken, token));
      const request = allRequests[0];

      if (!request) {
        return res.status(404).send(renderPage(
          "リクエストが見つかりません",
          "このリンクで指定されたリクエストが見つかりません。",
          false
        ));
      }

      if (request.status !== "確定" && !isRequestCancelledStatus(request.status)) {
        return res.status(400).send(renderPage(
          "既に処理されています",
          "このリクエストは既に処理されています。",
          false
        ));
      }

      if (isRequestCancelledStatus(request.status)) {
        return res.status(400).send(renderPage(
          "既に処理されています",
          "このリクエストは既に処理されています。",
          false
        ));
      }

      res.send(renderPage(
        "辞退の確認",
        `${request.childName}さんの振替予約を辞退しますか？`,
        false,
        {
          label: "辞退を確定する",
          method: "POST",
          url: `/api/wait-decline?token=${encodeURIComponent(token)}`,
        }
      ));
    } catch (error: any) {
      res.status(500).send(renderPage(
        "エラーが発生しました",
        `予期しないエラーが発生しました。${error.message || "もう一度お試しください。"}`,
        false
      ));
    }
  });

  app.post("/api/wait-decline", async (req, res) => {
    const renderPage = (title: string, message: string, isSuccess: boolean) => {
      return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <style>
    * {
      margin: 0;
      padding: 0;
      box-sizing: border-box;
    }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans JP', sans-serif;
      background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      padding: 20px;
    }
    .container {
      background: white;
      border-radius: 12px;
      box-shadow: 0 10px 40px rgba(0, 0, 0, 0.2);
      padding: 40px;
      max-width: 500px;
      text-align: center;
    }
    .icon {
      font-size: 48px;
      margin-bottom: 20px;
    }
    h1 {
      font-size: 24px;
      color: #333;
      margin-bottom: 15px;
    }
    p {
      color: #666;
      line-height: 1.6;
      margin-bottom: 30px;
    }
    .button {
      display: inline-block;
      padding: 12px 30px;
      background: #667eea;
      color: white;
      text-decoration: none;
      border-radius: 6px;
      font-weight: 500;
      transition: background 0.3s;
      border: none;
      cursor: pointer;
      font-size: 16px;
    }
    .button:hover {
      background: #5568d3;
    }
    .success .icon { color: #4caf50; }
    .success h1 { color: #2e7d32; }
    .error .icon { color: #f44336; }
    .error h1 { color: #c62828; }
  </style>
</head>
<body>
  <div class="container ${isSuccess ? 'success' : 'error'}">
    <div class="icon">${isSuccess ? '✓' : '✕'}</div>
    <h1>${title}</h1>
    <p>${message}</p>
    <button class="button" onclick="window.history.back()">戻る</button>
  </div>
</body>
</html>`;
    };

    try {
      const token = req.query.token as string;
      if (!token) {
        return res.status(400).send(renderPage(
          "無効なリクエスト",
          "リンクが正しくない、または期限切れの可能性があります。",
          false
        ));
      }

      const allRequests = await db.select().from(requests).where(eq(requests.declineToken, token));
      const request = allRequests[0];

      if (!request) {
        return res.status(404).send(renderPage(
          "リクエストが見つかりません",
          "このリンクで指定されたリクエストが見つかりません。",
          false
        ));
      }

      if (request.status !== "確定" && !isRequestCancelledStatus(request.status)) {
        return res.status(400).send(renderPage(
          "既に処理されています",
          "このリクエストは既に処理されています。",
          false
        ));
      }

      const result = await cancelRequestUnified(request.id);
      if (result.alreadyCancelled) {
        return res.status(400).send(renderPage(
          "既に処理されています",
          "このリクエストは既に処理されています。",
          false
        ));
      }

      res.send(renderPage(
        "辞退が完了しました",
        `${request.childName}さんの振替予約を辞退しました。ご利用ありがとうございました。`,
        true
      ));
    } catch (error: any) {
      res.status(500).send(renderPage(
        "エラーが発生しました",
        `予期しないエラーが発生しました。${error.message || "もう一度お試しください。"}`,
        false
      ));
    }
  });

  app.post("/api/cancel-request", async (req, res) => {
    try {
      const { requestId, cancelToken } = req.body;

      const request = await storage.getRequestById(requestId);

      if (!request) {
        return res.status(404).json({ error: "リクエストが見つかりません。" });
      }

      if (request.cancelToken !== cancelToken) {
        return res.status(403).json({ error: "無効なキャンセルトークンです。" });
      }

      const result = await cancelRequestUnified(requestId);

      if (!result.alreadyCancelled && request.contactEmail && result.slot) {
        try {
          await sendRequestCancellationEmail(
            request.contactEmail,
            request.childName,
            result.slot.courseLabel,
            format(result.slot.date, "yyyy年M月d日(E)", { locale: ja }),
            result.slot.startTime,
            request.status,
          );
        } catch (error) {
          console.error("キャンセルメール送信エラー:", error);
        }
      }

      res.json({
        success: true,
        message: result.alreadyCancelled ? "予約は既にキャンセル済みです。" : "予約をキャンセルしました。",
        alreadyCancelled: result.alreadyCancelled,
      });
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });


  app.get("/api/admin/slot-requests-count", requireAdmin, async (req, res) => {
    try {
      const { slotId } = req.query;
      if (!slotId || typeof slotId !== "string") {
        return res.status(400).json({ error: "slotIdが必要です" });
      }

      const slotRequests = await storage.getRequestsBySlotId(slotId);
      const confirmedCount = slotRequests.filter((request) => request.status === "確定").length;

      res.json({
        slotId,
        count: slotRequests.length,
        confirmedCount,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/admin/weekly-courses", requireAdmin, async (_req, res) => {
    try {
      const schedules = await db.select().from(weeklyCourses)
        .orderBy(asc(weeklyCourses.weekday), asc(weeklyCourses.startTime), asc(weeklyCourses.classBand));
      const [migration] = await db.select().from(weeklyCourseMigration);
      const [unresolved] = await db.select({ count: sql<number>`count(*)::int` }).from(classSlots)
        .where(and(sql`${classSlots.weeklyCourseId} IS NULL`, eq(classSlots.manualSlot, false)));
      const bookingSlots = db.select({
        id: classSlots.id, date: classSlots.date, startTime: classSlots.startTime, courseLabel: classSlots.courseLabel,
        classBand: classSlots.classBand, courseEndDate: classSlots.courseEndDate,
        legacyId: slotIdAliases.legacySlotId,
      }).from(classSlots).leftJoin(slotIdAliases, eq(slotIdAliases.canonicalSlotId, classSlots.id)).as("booking_slots");
      const bookings = await db.selectDistinct({
        id: requests.id, childName: requests.childName, date: bookingSlots.date,
        startTime: bookingSlots.startTime, courseLabel: bookingSlots.courseLabel,
        classBand: bookingSlots.classBand, courseEndDate: bookingSlots.courseEndDate,
      }).from(requests).innerJoin(bookingSlots, sql`${requests.toSlotId} = ${bookingSlots.id} OR ${requests.toSlotId} = ${bookingSlots.legacyId}`)
        .where(and(eq(requests.status, "確定"), gte(bookingSlots.date, startOfJstDay(new Date()))))
        .orderBy(asc(bookingSlots.date), asc(bookingSlots.startTime));
      const affected = bookings.filter(slot => !isSlotOpen({ ...slot, isClosed: false }))
        .map(slot => ({ ...slot, date: formatJstDate(slot.date) }));
      res.set("Cache-Control", "no-store").json({ schedules, applied: !!migration, affected, unresolved: unresolved.count });
    } catch {
      res.status(500).json({ error: "定期コースを読み込めませんでした。" });
    }
  });

  app.get("/api/admin/weekly-courses/preview", requireAdmin, async (_req, res) => {
    try {
      const result = await db.transaction(async tx => {
        await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`);
        return migrateWeeklyCourses(tx, false);
      });
      res.set("Cache-Control", "no-store").json(result);
    } catch {
      res.status(500).json({ error: "移行対象を確認できませんでした。" });
    }
  });

  app.post("/api/admin/weekly-courses/migrate", requireAdmin, async (req, res) => {
    try {
      z.object({ apply: z.literal(true) }).strict().parse(req.body);
      const result = await db.transaction(tx => migrateWeeklyCourses(tx, true));
      res.json({ applied: result.applied, migrated: result.migrated, linked: result.linked, unresolved: result.unresolved });
    } catch {
      res.status(400).json({ error: "移行状況を再読み込みして確認してください。" });
    }
  });

  app.put("/api/admin/weekly-courses/:id/end", requireAdmin, async (req, res) => {
    try {
      const { endDate } = weeklyCourseEndSchema.parse(req.body);
      const schedule = await db.transaction(async tx => {
        await lockSchedules(tx);
        return setCourseEnd(tx, req.params.id, endDate);
      });
      if (!schedule) return res.status(404).json({ error: "定期コースが見つかりません。" });
      res.json({ success: true, schedule });
    } catch {
      res.status(400).json({ error: "終了日を確認して再度お試しください。" });
    }
  });

  app.get("/api/admin/slots", requireAdmin, async (req, res) => {
    try {
      const slots = await db.select().from(classSlots).orderBy(asc(classSlots.date), asc(classSlots.startTime));
      const trialParticipantCounts = await storage.getTrialParticipantCountsBySlotIds(slots.map(slot => slot.id));
      const schedules = await db.select().from(weeklyCourses);
      const capacities = new Map(schedules.map(course => [course.id, {
        capacityLimit: course.capacityLimit, capacityCurrent: course.capacityCurrent,
      }]));
      res.json(slots.map(slot => ({
        ...withTrialParticipantCount(slot, trialParticipantCounts[slot.id] || 0),
        weeklyCapacity: slot.weeklyCourseId ? capacities.get(slot.weeklyCourseId) : undefined,
      })));
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/admin/create-slot", requireAdmin, async (req, res) => {
    try {
      const data = createSlotRequestSchema.parse(req.body);
      let autoRepairedCount = 0;
      const { createdSlots, skippedCount } = await db.transaction(async tx => {
        await lockSchedules(tx);
        if (data.autoExtend) return createWeeklyCourses(tx, data);
        const start = parseJstDate(data.date);
        const last = addJstDays(start, (data.isRecurring ? data.recurringWeeks! - 1 : 0) * 7);
        const occupied = await occupiedSlots(tx, start, last);
        const schedules = await tx.select().from(weeklyCourses);
        if (!data.isRecurring && !isOperatingDay(data.date)) throw new Error("休館日は枠を作成できません。");
        return createClassSlots({
          getClassSlotByExactId: async id => {
            const reconciliation = await reconcileDriftedSlotIdConflict({
              getClassSlotByExactId: slotId => getClassSlotByExactId(tx, slotId),
              rekeySlotId: args => rekeyDriftedSlotId(tx, args),
            }, id);
            if (reconciliation === "blocked") throw new Error("CREATE_SLOT_DRIFT_BLOCKED");
            if (reconciliation === "repaired") autoRepairedCount++;
            const existing = await getClassSlotByExactId(tx, id);
            if (!existing && occupied.has(id) && reconciliation !== "repaired") {
              throw new Error("同一の枠または移動元の枠IDが登録済みです。");
            }
            return existing;
          },
          createClassSlot: async slot => {
            const schedule = matchingSchedule(schedules, slot);
            if (schedule?.endDate && formatJstDate(slot.date) > schedule.endDate) {
              throw new Error("この定期コースは終了しています。");
            }
            const [created] = await tx.insert(classSlots).values({
              ...slot, manualSlot: true, weeklyCourseId: schedule?.id, courseEndDate: schedule?.endDate,
            }).returning();
            return created;
          },
        }, data);
      });
      if (!createdSlots.length && !data.autoExtend) {
        return res.status(409).json({
          error: "作成できる枠がありません。休館日と既存枠を確認してください。",
          count: 0, skippedCount,
        });
      }
      res.json({ success: true, count: createdSlots.length, skippedCount, autoRepairedCount,
        message: `${createdSlots.length}個の枠を作成しました`, slots: createdSlots });
    } catch (error: any) {
      if (error.message === "CREATE_SLOT_DRIFT_BLOCKED") {
        return res.status(409).json({
          error: "過去データの枠ID不整合が残っているため、この枠はまだ作成できません。補修後に再度お試しください。",
        });
      }
      res.status(400).json({ error: error.message });
    }
  });

  app.put("/api/admin/update-slot", requireAdmin, async (req, res) => {
    try {
      const data = updateSlotRequestSchema.parse(req.body);

      const result = await db.transaction(async tx => {
        await lockSchedules(tx);
        const reference = await resolveSlotReference(tx, data.id);
        const existing = reference && (await lockSlots(tx, [reference.canonicalSlotId]))[0];
        if (!existing) {
          return null;
        }

        const existingDateISO = getSlotDateISO(existing);
        const existingClassBand = existing.classBand as "初級" | "中級" | "上級";
        const existingCanonicalSlotId = buildCanonicalSlotId(existingDateISO, existing.startTime, existingClassBand);
        const targetDateISO = data.date || existingDateISO;
        const targetStartTime = data.startTime || existing.startTime;
        const targetClassBand = (data.classBand || existingClassBand) as "初級" | "中級" | "上級";
        const targetSlotId = buildCanonicalSlotId(targetDateISO, targetStartTime, targetClassBand);
        const keyFieldsChanged = targetSlotId !== existingCanonicalSlotId;

        if (keyFieldsChanged && (!isOperatingDay(targetDateISO) || (existing.courseEndDate && targetDateISO > existing.courseEndDate))) {
          throw new Error("休館日またはコース終了後には移動できません。");
        }
        const updateData: any = {};
        if (!existing.weeklyCourseId && (keyFieldsChanged || data.courseLabel)) {
          const schedule = matchingSchedule(await tx.select().from(weeklyCourses), {
            date: parseJstDate(targetDateISO), startTime: targetStartTime,
            classBand: targetClassBand, courseLabel: data.courseLabel ?? existing.courseLabel,
          });
          if (schedule?.endDate && targetDateISO > schedule.endDate) throw new Error("この定期コースは終了しています。");
          if (schedule) {
            updateData.weeklyCourseId = schedule.id;
            updateData.courseEndDate = schedule.endDate;
          }
        }
        if (data.date) updateData.date = parseJstDate(data.date);
        if (data.startTime) updateData.startTime = data.startTime;
        if (data.courseLabel) updateData.courseLabel = data.courseLabel;
        if (data.classBand) updateData.classBand = data.classBand;
        if (data.capacityLimit !== undefined) updateData.capacityLimit = data.capacityLimit;
        if (data.capacityCurrent !== undefined) updateData.capacityCurrent = data.capacityCurrent;

        if (data.date && data.startTime) {
          updateData.lessonStartDateTime = parseJstDateTime(data.date, data.startTime);
        } else if (data.date) {
          updateData.lessonStartDateTime = parseJstDateTime(data.date, existing.startTime);
        } else if (data.startTime) {
          const dateStr = getSlotDateISO(existing);
          updateData.lessonStartDateTime = parseJstDateTime(dateStr, data.startTime);
        }

        if (data.applyToFuture) {
          if (keyFieldsChanged) {
            throw new Error("UPDATE_SLOT_KEY_CHANGE_APPLY_TO_FUTURE_UNSUPPORTED");
          }

          if (existing.weeklyCourseId) {
            const changes = {
              capacityLimit: data.capacityLimit,
              capacityCurrent: !data.capacityCurrentIsRoster && data.capacityCurrent === existing.capacityCurrent
                && data.capacityLimit !== undefined ? undefined : data.capacityCurrent,
              courseLabel: data.courseLabel === existing.courseLabel ? undefined : data.courseLabel,
            };
            const count = Object.values(changes).some(value => value !== undefined)
              ? await updateWeeklyCapacity(tx, existing, changes) : 0;
            return { success: true, count };
          }
          if (updateData.weeklyCourseId) throw new Error("定期コースに合流する変更は1枠ずつ行ってください。");
          const currentDate = existing.date;
          const dayOfWeek = getJstDayOfWeek(currentDate);

          const allSlots = await tx.select().from(classSlots)
            .where(and(
              sql`left(${classSlots.startTime}, 5) = ${existing.startTime.slice(0, 5)}`,
              sql`${classSlots.weeklyCourseId} IS NULL`,
              eq(classSlots.classBand, existing.classBand),
              eq(classSlots.courseLabel, existing.courseLabel),
              gte(classSlots.date, currentDate)
            ));

          const sameDaySlots = allSlots.filter(slot => getJstDayOfWeek(slot.date) === dayOfWeek);

          let updatedCount = 0;
          for (const slot of sameDaySlots) {
            const slotUpdateData: any = {};
            if (data.capacityLimit !== undefined) slotUpdateData.capacityLimit = data.capacityLimit;
            if (data.capacityCurrent !== undefined) slotUpdateData.capacityCurrent = data.capacityCurrent;
            if (data.courseLabel) slotUpdateData.courseLabel = data.courseLabel;

            if (Object.keys(slotUpdateData).length > 0) {
              await tx.update(classSlots).set({ ...slotUpdateData, updatedAt: new Date() }).where(eq(classSlots.id, slot.id));
              updatedCount++;
            }
          }

          return {
            success: true,
            message: `${updatedCount}個の枠を更新しました`,
            count: updatedCount,
          };
        } else {
          if (!keyFieldsChanged) {
            const [updated] = await tx.update(classSlots).set({ ...updateData, updatedAt: new Date() }).where(eq(classSlots.id, existing.id)).returning();
            return { success: true, slot: updated };
          }

          const targetDate = parseJstDate(targetDateISO);
          if ((await occupiedSlots(tx, targetDate, targetDate)).has(targetSlotId)) throw new Error("UPDATE_SLOT_ID_CONFLICT");
          const [createdSlot] = await tx
            .insert(classSlots)
            .values({
              id: targetSlotId,
              date: updateData.date || existing.date,
              startTime: updateData.startTime || existing.startTime,
              courseLabel: updateData.courseLabel || existing.courseLabel,
              classBand: updateData.classBand || existing.classBand,
              isClosed: existing.isClosed,
              manualSlot: existing.manualSlot,
              weeklyCourseId: updateData.weeklyCourseId ?? existing.weeklyCourseId,
              courseEndDate: updateData.courseEndDate ?? existing.courseEndDate,
              capacityLimit: updateData.capacityLimit ?? existing.capacityLimit,
              capacityCurrent: updateData.capacityCurrent ?? existing.capacityCurrent,
              capacityMakeupUsed: existing.capacityMakeupUsed || 0,
              waitlistCount: existing.waitlistCount || 0,
              lessonStartDateTime: getCanonicalSlotStartDateTime({
                date: updateData.date || existing.date,
                startTime: updateData.startTime || existing.startTime,
              }),
              lastNotifiedRequestId: existing.lastNotifiedRequestId || null,
              createdAt: existing.createdAt,
              updatedAt: new Date(),
            })
            .returning();

          if (!createdSlot) {
            throw new Error("UPDATE_SLOT_REKEY_FAILED");
          }

          await tx
            .update(requests)
            .set({
              toSlotId: targetSlotId,
              toSlotStartDateTime: createdSlot.lessonStartDateTime,
            })
            .where(eq(requests.toSlotId, existing.id));

          await tx
            .update(absences)
            .set({
              originalSlotId: targetSlotId,
              updatedAt: new Date(),
            })
            .where(eq(absences.originalSlotId, existing.id));

          await tx
            .update(closureEventSlots)
            .set({ slotId: targetSlotId })
            .where(eq(closureEventSlots.slotId, existing.id));

          await tx
            .update(trialParticipants)
            .set({
              slotId: targetSlotId,
              updatedAt: new Date(),
            })
            .where(eq(trialParticipants.slotId, existing.id));

          await upsertSlotIdAlias(tx, {
            legacySlotId: existing.id,
            canonicalSlotId: targetSlotId,
            source: "admin_update_slot",
          });

          await tx.delete(classSlots).where(eq(classSlots.id, existing.id));

          return { success: true, slot: createdSlot };
        }
      });
      if (!result) return res.status(404).json({ error: "指定された枠が見つかりません。" });
      res.json(result);
    } catch (error: any) {
      if (error.message === "UPDATE_SLOT_ID_CONFLICT") {
        return res.status(400).json({ error: "更新後の枠IDが既存枠と重複するため、更新できません。" });
      }
      if (error.message === "UPDATE_SLOT_KEY_CHANGE_APPLY_TO_FUTURE_UNSUPPORTED") {
        return res.status(400).json({ error: "日付・時刻・クラス帯の変更と「以降に適用」は同時に実行できません。" });
      }
      res.status(400).json({ error: error.message });
    }
  });

  app.post("/api/admin/delete-slot", requireAdmin, async (req, res) => {
    try {
      const data = deleteSlotRequestSchema.parse(req.body);
      const result = await db.transaction(async tx => {
        await lockSchedules(tx);
        const existing = (await resolveSlotReference(tx, data.id))?.slot;
        if (!existing) return null;
        if (!data.applyToFuture) return deleteSelectedSlots(tx, [existing.id]);
        if (existing.weeklyCourseId) {
          const previousDay = formatJstDate(addJstDays(existing.date, -1));
          const endDate = existing.courseEndDate && existing.courseEndDate < previousDay
            ? existing.courseEndDate : previousDay;
          await setCourseEnd(tx, existing.weeklyCourseId, endDate);
          return { success: true, stopped: true, count: 0, skipped: 0, deletedRequests: 0 };
        }
        const candidates = await tx.select().from(classSlots).where(and(
          sql`left(${classSlots.startTime}, 5) = ${existing.startTime.slice(0, 5)}`,
          sql`${classSlots.weeklyCourseId} IS NULL`,
          eq(classSlots.classBand, existing.classBand),
          eq(classSlots.courseLabel, existing.courseLabel),
          gte(classSlots.date, existing.date),
        ));
        return deleteSelectedSlots(tx, candidates.filter(slot =>
          getJstDayOfWeek(slot.date) === getJstDayOfWeek(existing.date)).map(slot => slot.id));
      });
      if (!result) return res.status(404).json({ error: "指定された枠が見つかりません。" });
      res.json(result);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.post("/api/admin/delete-slots-bulk", requireAdmin, async (req, res) => {
    try {
      const ids = z.array(z.string().min(1)).parse(req.body.slotIds);
      const result = await db.transaction(async tx => {
        await lockSchedules(tx);
        const slots = await Promise.all(ids.map(id => resolveSlotReference(tx, id)));
        return deleteSelectedSlots(tx, slots.flatMap(ref => ref ? [ref.canonicalSlotId] : []));
      });
      res.json(result);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.post("/api/admin/delete-slots-by-date", requireAdmin, async (req, res) => {
    try {
      const day = parseJstDate(lessonDateSchema.parse(req.body.date));
      const result = await db.transaction(async tx => {
        await lockSchedules(tx);
        const slots = await tx.select({ id: classSlots.id }).from(classSlots).where(and(
          gte(classSlots.date, day), lt(classSlots.date, addJstDays(day, 1)),
        ));
        return deleteSelectedSlots(tx, slots.map(slot => slot.id));
      });
      res.json(result);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get("/api/settings", requireAdmin, async (req, res) => {
    try {
      const settings = await storage.getGlobalSettings();
      res.json(settings || { id: 1, makeupWindowDays: 30, cutoffTime: "16:00" });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/settings", requireAdmin, async (req, res) => {
    try {
      const { makeupWindowDays, cutoffTime } = req.body;
      const settings = await storage.updateGlobalSettings({ makeupWindowDays, cutoffTime });
      res.json(settings);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get("/api/holidays", requireAdmin, async (req, res) => {
    try {
      const allHolidays = await storage.getAllHolidays();
      res.json(allHolidays);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/holidays", requireAdmin, async (req, res) => {
    try {
      const { date, name } = req.body;
      const holiday = await storage.createHoliday({ date: parseJstDate(date), name });
      res.json(holiday);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.delete("/api/holidays/:id", requireAdmin, async (req, res) => {
    try {
      const holidayId = req.params.id;
      const success = await storage.deleteHoliday(holidayId);

      if (!success) {
        return res.status(404).json({ error: "休館日が見つかりません" });
      }

      res.json({ success: true });
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  // New RESTful token-based endpoints

  // Decline (辞退) - GET info and POST action
  app.get("/api/decline/:token/info", async (req, res) => {
    try {
      const { token } = req.params;

      const request = await storage.getRequestByDeclineToken(token);
      if (!request) {
        return res.status(404).json({ error: "無効なトークンです" });
      }

      if (request.status !== "確定") {
        return res.status(400).json({ error: "この予約は既に処理されています" });
      }

      const slot = (await resolveRequestSlotReference(db, request))?.slot;
      if (!slot) {
        return res.status(404).json({ error: "振替枠が見つかりません" });
      }

      res.json({
        childName: request.childName,
        date: format(slot.date, "yyyy年M月d日(E)", { locale: ja }),
        startTime: slot.startTime,
        courseLabel: slot.courseLabel,
        classBand: slot.classBand,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/decline/:token", async (req, res) => {
    try {
      const { token } = req.params;

      const request = await storage.getRequestByDeclineToken(token);
      if (!request) {
        return res.status(404).json({ error: "無効なトークンです" });
      }

      const result = await cancelRequestUnified(request.id);

      res.json({
        success: true,
        message: result.alreadyCancelled ? "この予約は既に処理されています" : "振替予約を辞退しました",
        alreadyCancelled: result.alreadyCancelled,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Cancel request (振替予約キャンセル) - GET info and POST action
  app.get("/api/cancel/:token/info", async (req, res) => {
    try {
      const { token } = req.params;

      const request = await storage.getRequestByCancelToken(token);
      if (!request) {
        return res.status(404).json({ error: "無効なトークンです" });
      }

      if (request.status !== "確定") {
        return res.status(400).json({ error: "この予約は既に処理されています" });
      }

      const slot = (await resolveRequestSlotReference(db, request))?.slot;
      if (!slot) {
        return res.status(404).json({ error: "振替枠が見つかりません" });
      }

      res.json({
        childName: request.childName,
        date: format(slot.date, "yyyy年M月d日(E)", { locale: ja }),
        startTime: slot.startTime,
        courseLabel: slot.courseLabel,
        classBand: slot.classBand,
        status: request.status,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/cancel/:token", async (req, res) => {
    try {
      const { token } = req.params;

      const request = await storage.getRequestByCancelToken(token);
      if (!request) {
        return res.status(404).json({ error: "無効なトークンです" });
      }

      const result = await cancelRequestUnified(request.id);

      res.json({
        success: true,
        message: result.alreadyCancelled ? "振替予約は既にキャンセル済みです。" : "振替予約をキャンセルしました",
        childName: request.childName,
        alreadyCancelled: result.alreadyCancelled,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  const httpServer = createServer(app);
  return httpServer;
}

const lookupRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "試行回数が多すぎます。しばらく待ってから再度お試しください。" },
});

const bookingTokenRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "試行回数が多すぎます。しばらく待ってから再度お試しください。" },
});

const closureCodeRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "試行回数が多すぎます。しばらく待ってから再度お試しください。" },
});

const cancelByCodeRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "試行回数が多すぎます。しばらく待ってから再度お試しください。" },
});
