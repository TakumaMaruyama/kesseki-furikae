import { and, asc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { addJstDays, endOfJstDay, formatJstDate, getJstDayOfWeek, parseJstDate, parseJstDateTime, startOfJstDay } from "@shared/jst";
import { isOperatingDay } from "@shared/operatingDays";
import { buildCanonicalSlotId, parseSlotId, type ClassBand } from "@shared/slotId";
import {
  absences, classSlots, DEFAULT_RECURRING_SLOT_WEEKS, slotIdAliases, weeklyCourses,
  type ClassSlot, type CreateSlotRequest, type InsertClassSlot, type WeeklyCourse,
} from "@shared/schema";
import { db } from "./db";

export type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// One writer at a time for schedule changes, cursor advancement and slot identity.
export async function lockSchedules(tx: Transaction) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('weekly-course-schedules'))`);
}

export function normalizedTime(time: string) {
  return time.replace(/^(\d{2}:\d{2}):00$/, "$1");
}

function slotKey(slot: Pick<ClassSlot, "date" | "startTime" | "classBand">) {
  return buildCanonicalSlotId(formatJstDate(slot.date), slot.startTime, slot.classBand as ClassBand);
}

// Existing legacy IDs, moved-away aliases, and different labels can all occupy
// the same canonical day/time/band. Preserve those rows and never reuse an alias.
export async function occupiedSlots(tx: Transaction, from: Date, until: Date) {
  const slots = await tx.select({
    id: classSlots.id, date: classSlots.date, startTime: classSlots.startTime, classBand: classSlots.classBand,
  }).from(classSlots).where(and(gte(classSlots.date, from), lte(classSlots.date, endOfJstDay(until))));
  const occupied = new Set<string>();
  for (const slot of slots) {
    occupied.add(slot.id);
    if (/^\d{2}:\d{2}(:\d{2})?$/.test(slot.startTime) && ["初級", "中級", "上級"].includes(slot.classBand)) {
      occupied.add(slotKey(slot));
    }
  }
  for (const { legacySlotId } of await tx.select({ legacySlotId: slotIdAliases.legacySlotId }).from(slotIdAliases)) {
    const parsed = parseSlotId(legacySlotId);
    if (parsed?.classBand) occupied.add(buildCanonicalSlotId(parsed.dateISO, parsed.startTime, parsed.classBand));
  }
  return occupied;
}

export function matchingSchedule(schedules: WeeklyCourse[], slot: Pick<ClassSlot, "date" | "startTime" | "classBand" | "courseLabel">) {
  return schedules.find(course => course.weekday === getJstDayOfWeek(slot.date)
    && course.startTime === normalizedTime(slot.startTime)
    && course.classBand === slot.classBand && course.courseLabel === slot.courseLabel.trim()
    && formatJstDate(slot.date) >= course.startDate);
}

export async function linkMatchingSlots(tx: Transaction, schedule: WeeklyCourse) {
  const existing = await tx.select().from(classSlots).where(and(
    isNull(classSlots.weeklyCourseId), eq(classSlots.classBand, schedule.classBand),
    gte(classSlots.date, parseJstDate(schedule.startDate)),
  ));
  const ids = existing.filter(slot => matchingSchedule([schedule], slot)).map(slot => slot.id);
  if (ids.length) {
    await tx.update(classSlots).set({ weeklyCourseId: schedule.id, courseEndDate: schedule.endDate })
      .where(inArray(classSlots.id, ids));
  }
  return ids.length;
}

export async function fillSchedules(tx: Transaction, schedules: WeeklyCourse[], now: Date) {
  const today = startOfJstDay(now);
  const horizon = addJstDays(today, DEFAULT_RECURRING_SLOT_WEEKS * 7);
  const through = formatJstDate(horizon);
  const due = schedules.filter(schedule => schedule.throughDate < through &&
    (!schedule.endDate || schedule.throughDate < schedule.endDate));
  if (!due.length) return [];
  const occupied = await occupiedSlots(tx, today, horizon);
  const values: InsertClassSlot[] = [];
  for (const schedule of due) {
    const last = schedule.endDate && schedule.endDate < through ? schedule.endDate : through;
    let day = addJstDays(parseJstDate(schedule.throughDate), 7);
    if (day < today) {
      day = addJstDays(today, (schedule.weekday - getJstDayOfWeek(today) + 7) % 7);
    }
    let cursor = schedule.throughDate;
    for (; formatJstDate(day) <= last; day = addJstDays(day, 7)) {
      cursor = formatJstDate(day);
      if (!isOperatingDay(cursor)) continue;
      const lessonStartDateTime = parseJstDateTime(cursor, schedule.startTime);
      if (lessonStartDateTime <= now) continue;
      const id = buildCanonicalSlotId(cursor, schedule.startTime, schedule.classBand as ClassBand);
      if (occupied.has(id)) continue;
      occupied.add(id);
      values.push({
        id, date: day, startTime: schedule.startTime, courseLabel: schedule.courseLabel,
        classBand: schedule.classBand, capacityLimit: schedule.capacityLimit,
        capacityCurrent: schedule.capacityCurrent, weeklyCourseId: schedule.id,
        courseEndDate: schedule.endDate, lessonStartDateTime,
      });
    }
    if (cursor !== schedule.throughDate) {
      await tx.update(weeklyCourses).set({ throughDate: cursor }).where(eq(weeklyCourses.id, schedule.id));
    }
  }
  const created: ClassSlot[] = [];
  for (let i = 0; i < values.length; i += 500) {
    created.push(...await tx.insert(classSlots).values(values.slice(i, i + 500)).onConflictDoNothing().returning());
  }
  return created;
}

export async function extendWeeklyCourses(now = new Date()) {
  return db.transaction(async tx => {
    await lockSchedules(tx);
    const schedules = await tx.select().from(weeklyCourses).orderBy(asc(weeklyCourses.id));
    return fillSchedules(tx, schedules, now);
  });
}

// Autoscale instances may sleep through a timer. The first request after a
// change of JST day shares the same pending work as the timer and startup.
let refreshedDate = "";
let pending: Promise<void> | undefined;
export async function ensureWeeklyCourses() {
  const now = new Date();
  const today = formatJstDate(now);
  if (today === refreshedDate) return;
  if (!pending) {
    pending = extendWeeklyCourses(now).then(() => { refreshedDate = today; })
      .finally(() => { pending = undefined; });
  }
  await pending;
}

export async function createWeeklyCourses(tx: Transaction, data: CreateSlotRequest) {
  const start = parseJstDate(data.date);
  const now = new Date();
  const today = startOfJstDay(now);
  const weekday = getJstDayOfWeek(start);
  if (weekday === 4) throw new Error("木曜は休館日です。");
  if (start < today || start > addJstDays(today, DEFAULT_RECURRING_SLOT_WEEKS * 7)) {
    throw new Error("開始日は今日から52週間以内で指定してください。");
  }
  const startTime = normalizedTime(data.startTime);
  const schedules: WeeklyCourse[] = [];
  for (const classBand of data.classBands) {
    const capacity = data.classBandCapacities[classBand];
    if (!capacity) throw new Error("クラス帯ごとの定員と在籍人数を入力してください。");
    const [schedule] = await tx.insert(weeklyCourses).values({
      courseLabel: data.courseLabel, weekday, startTime, classBand,
      capacityLimit: capacity.capacityLimit, capacityCurrent: capacity.capacityCurrent,
      startDate: data.date, throughDate: formatJstDate(addJstDays(start, -7)),
    }).onConflictDoNothing().returning();
    if (!schedule) throw new Error("同じ曜日・時刻・クラス帯の定期コースが登録済みです。");
    await linkMatchingSlots(tx, schedule);
    schedules.push(schedule);
  }
  const createdSlots = await fillSchedules(tx, schedules, now);
  const owned = await tx.select({ id: classSlots.weeklyCourseId }).from(classSlots)
    .where(inArray(classSlots.weeklyCourseId, schedules.map(schedule => schedule.id)));
  if (schedules.some(schedule => !owned.some(slot => slot.id === schedule.id))) {
    throw new Error("作成できる営業日の枠がありません。日付と既存枠を確認してください。");
  }
  return { createdSlots, skippedCount: 0 };
}

export async function setCourseEnd(tx: Transaction, id: string, endDate: string | null) {
  const [schedule] = await tx.update(weeklyCourses).set({ endDate }).where(eq(weeklyCourses.id, id)).returning();
  if (!schedule) return;
  // Use the same lock order as a family booking spanning several weeks.
  await tx.select({ id: classSlots.id }).from(classSlots).where(eq(classSlots.weeklyCourseId, id))
    .orderBy(asc(classSlots.id)).for("update");
  await tx.update(classSlots).set({ courseEndDate: endDate }).where(eq(classSlots.weeklyCourseId, id));
  await fillSchedules(tx, [schedule], new Date());
  return schedule;
}

export async function updateWeeklyCapacity(tx: Transaction, existing: ClassSlot, changes: {
  capacityLimit?: number; capacityCurrent?: number; courseLabel?: string;
}) {
  const id = existing.weeklyCourseId!;
  const [schedule] = await tx.update(weeklyCourses).set(changes).where(eq(weeklyCourses.id, id)).returning();
  if (!schedule) throw new Error("定期コースが見つかりません。");
  if (changes.courseLabel) await linkMatchingSlots(tx, schedule);
  const targets = await tx.select().from(classSlots).where(and(
    eq(classSlots.weeklyCourseId, id), gte(classSlots.date, existing.date),
  )).orderBy(asc(classSlots.id)).for("update");
  const counts = new Map<string, number>();
  if (changes.capacityCurrent !== undefined) {
    const ids = targets.map(slot => slot.id);
    const aliases = await tx.select().from(slotIdAliases).where(inArray(slotIdAliases.canonicalSlotId, ids));
    const canonicalId = new Map(aliases.map(row => [row.legacySlotId, row.canonicalSlotId]));
    const rows = await tx.select({ id: absences.originalSlotId, count: sql<number>`count(*)::int` })
      .from(absences).where(and(inArray(absences.originalSlotId, [...ids, ...Array.from(canonicalId.keys())]),
        eq(absences.sourceType, "NORMAL"), eq(absences.reportType, "ABSENCE"),
        sql`${absences.makeupStatus} <> 'CANCELLED'`)).groupBy(absences.originalSlotId);
    for (const row of rows) {
      const id = canonicalId.get(row.id) ?? row.id;
      counts.set(id, (counts.get(id) ?? 0) + row.count);
    }
  }
  for (const target of targets) {
    await tx.update(classSlots).set({
      ...changes,
      capacityCurrent: changes.capacityCurrent === undefined ? undefined :
        Math.max(0, changes.capacityCurrent - (counts.get(target.id) ?? 0)),
      updatedAt: new Date(),
    }).where(eq(classSlots.id, target.id));
  }
  return targets.length;
}
