import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { formatJstDate, getJstDayOfWeek, parseJstDate, startOfJstDay } from "@shared/jst";
import { isOperatingDay } from "@shared/operatingDays";
import { absences, classSlots, courses, slotIdAliases, weeklyCourseMigration, weeklyCourses } from "@shared/schema";
import { fillSchedules, linkMatchingSlots, lockSchedules, normalizedTime, type Transaction } from "./weeklyCourses";

type Occurrence = {
  id: string;
  day: string;
  createdAt: Date | null;
  capacityLimit: number;
  capacityCurrent: number;
  ordinary: boolean;
};

type Group = {
  courseLabel: string;
  weekday: number;
  startTime: string;
  classBand: string;
  rows: Occurrence[];
};

function weeksApart(first: Occurrence, second: Occurrence) {
  return (parseJstDate(second.day).getTime() - parseJstDate(first.day).getTime()) / 604800000;
}

function sameBatch(first: Occurrence, second: Occurrence) {
  return !!first.createdAt && !!second.createdAt &&
    Math.abs(first.createdAt.getTime() - second.createdAt.getTime()) < 60_000;
}

// Walk back from the latest occurrence. A lone new lesson must not revive a
// disconnected historic schedule. Closed weeks and deleted dates can leave gaps.
function recentRun(rows: Occurrence[]) {
  let index = rows.length - 1;
  while (index > 0) {
    const gap = weeksApart(rows[index - 1], rows[index]);
    if (gap > 3 && !sameBatch(rows[index - 1], rows[index])) break;
    index--;
  }
  return rows.slice(index);
}

function usualValue(rows: Occurrence[], field: "capacityLimit" | "capacityCurrent") {
  const counts = new Map<number, number>();
  for (const row of rows) counts.set(row[field], (counts.get(row[field]) ?? 0) + 1);
  // Prefer the latest value with independent evidence over a one-day override.
  const repeated = rows.find(row => (counts.get(row[field]) ?? 0) >= 2);
  return repeated?.[field] ?? (counts.size === 1 ? rows[0][field] : undefined);
}

export async function migrateWeeklyCourses(tx: Transaction, apply: boolean, now = new Date()) {
  if (apply) {
    await lockSchedules(tx);
    // Imposes a short, consistent snapshot of the old schedules and attendance.
    await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
    await tx.execute(sql`LOCK TABLE courses, absences, class_slots IN SHARE ROW EXCLUSIVE MODE`);
  }
  const schema = await tx.execute<{ ready: boolean }>(sql`
    SELECT to_regclass('weekly_course_migration') IS NOT NULL AS ready`);
  const ready = schema[0].ready;
  if (apply && !ready) throw new Error("定期コースの追加スキーマを先に適用してください。");
  const applied = ready && (await tx.select().from(weeklyCourseMigration)).length > 0;

  const existing = ready ? await tx.select().from(weeklyCourses) : [];
  const master = await tx.select().from(courses);
  const slots = await tx.select({
    id: classSlots.id, date: classSlots.date, startTime: classSlots.startTime,
    courseLabel: classSlots.courseLabel, classBand: classSlots.classBand,
    capacityLimit: classSlots.capacityLimit, capacityCurrent: classSlots.capacityCurrent,
    createdAt: classSlots.createdAt, isClosed: classSlots.isClosed,
  }).from(classSlots).where(ready ? and(isNull(classSlots.weeklyCourseId), eq(classSlots.manualSlot, false)) : undefined).orderBy(asc(classSlots.date), asc(classSlots.id));
  const attendance = await tx.selectDistinct({ id: absences.originalSlotId }).from(absences)
    .where(and(eq(absences.sourceType, "NORMAL"), eq(absences.reportType, "ABSENCE")));
  const used = new Set(attendance.map(row => row.id));
  for (const alias of await tx.select().from(slotIdAliases)) {
    if (used.has(alias.legacySlotId)) used.add(alias.canonicalSlotId);
  }
  const groups = new Map<string, Group>();
  for (const slot of slots) {
    const weekday = getJstDayOfWeek(slot.date);
    const startTime = normalizedTime(slot.startTime);
    const courseLabel = slot.courseLabel.trim();
    const key = JSON.stringify([courseLabel, weekday, startTime, slot.classBand]);
    const group = groups.get(key) ?? { courseLabel, weekday, startTime, classBand: slot.classBand, rows: [] };
    const day = formatJstDate(slot.date);
    group.rows.push({
      id: slot.id, day, createdAt: slot.createdAt, capacityLimit: slot.capacityLimit,
      capacityCurrent: slot.capacityCurrent, ordinary: !slot.isClosed && !used.has(slot.id) && isOperatingDay(day),
    });
    groups.set(key, group);
  }
  const today = formatJstDate(now);
  const reports = [];
  const excluded: string[] = [];
  let unresolved = 0;
  const additions: (typeof weeklyCourses.$inferSelect)[] = [];
  let migrated = 0;
  let linked = 0;
  for (const { rows, ...identity } of Array.from(groups.values())) {
    const { courseLabel, weekday, startTime, classBand } = identity;
    const matches = master.filter(c => c.name.trim() === courseLabel &&
      c.dayOfWeek[0] === "日月火水木金土"[weekday] && normalizedTime(c.startTime) === startTime);
    const active = matches.some(c => c.isActive);
    let run = recentRun(rows);
    // An active matching master plus a recurring history supports continuation
    // across a longer holiday. Do not rely on a historic pair alone.
    if (active && run.length === 1 && rows.length >= 3 &&
      recentRun(rows.slice(0, -1)).length >= 2) run = rows;
    const future = run.filter(row => row.day >= today);
    const normal = run.filter(row => row.ordinary).reverse();
    const capacityLimit = usualValue(normal, "capacityLimit");
    const capacityCurrent = usualValue(normal, "capacityCurrent");
    const throughDate = rows.at(-1)!.day;
    const overlaps = existing.some(c => c.weekday === weekday && c.startTime === startTime && c.classBand === classBand);
    const otherLabel = Array.from(groups.values()).some(g => g.courseLabel !== courseLabel &&
      g.weekday === weekday && g.startTime === startTime && g.classBand === classBand &&
      g.rows.at(-1)!.day >= today && recentRun(g.rows).length >= 2);
    let decision = "weekly";
    if (!future.length) decision = "past";
    else if (run.length < 2) decision = rows.length === 1 ? "single" : "isolated";
    else if (run.length === 2 && !active && !sameBatch(run[0], run[1])) decision = "isolated";
    else if (matches.length && !active) decision = "inactive";
    else if (weekday === 4) decision = "closed-weekday";
    else if (overlaps) decision = "already-managed";
    else if (!courseLabel || !/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime) ||
      !["初級", "中級", "上級"].includes(classBand)) decision = "invalid";
    else if (otherLabel || new Set(run.map(row => row.day)).size !== run.length) decision = "conflict";
    else if (capacityLimit === undefined || capacityCurrent === undefined ||
      capacityCurrent < 0 || capacityLimit < capacityCurrent) decision = "uncertain-capacity";
    reports.push({
      ...identity, decision, master: active ? "active" : matches.length ? "inactive" : "unmatched",
      first: run[0].day, throughDate, occurrences: run.length, future: future.length,
      ordinary: normal.length, capacityLimit, capacityCurrent,
      exceptions: normal.filter(row => row.capacityCurrent !== capacityCurrent || row.capacityLimit !== capacityLimit).length,
    });
    if (decision !== "weekly" || capacityLimit === undefined || capacityCurrent === undefined) {
      if (["conflict", "uncertain-capacity", "invalid"].includes(decision)) unresolved++;
      else excluded.push(...rows.map(row => row.id));
      continue;
    }
    migrated++;
    linked += run.length;
    if (apply) {
      const [schedule] = await tx.insert(weeklyCourses).values({
        ...identity, capacityLimit, capacityCurrent, throughDate, startDate: run[0].day,
      }).returning();
      await linkMatchingSlots(tx, schedule);
      additions.push(schedule);
      excluded.push(...rows.slice(0, rows.length - run.length).map(row => row.id));
    }
  }
  if (apply && excluded.length) {
    await tx.update(classSlots).set({ manualSlot: true })
      .where(and(isNull(classSlots.weeklyCourseId), inArray(classSlots.id, excluded)));
  }
  if (apply && !applied) await tx.insert(weeklyCourseMigration).values({ id: 1 });
  if (apply) await fillSchedules(tx, additions, startOfJstDay(now));
  return { applied: applied || apply, ready, groups: reports, migrated, linked, unresolved };
}
