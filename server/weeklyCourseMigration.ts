import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { addJstDays, formatJstDate, getJstDayOfWeek, parseJstDate } from "@shared/jst";
import { isOperatingDay } from "@shared/operatingDays";
import { absences, classSlots, courses, slotIdAliases, weeklyCourseMigration, weeklyCourses, type Course } from "@shared/schema";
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

function matchesMaster(course: Course, group: Omit<Group, "rows">) {
  return course.name.trim() === group.courseLabel && course.dayOfWeek[0] === "日月火水木金土"[group.weekday] &&
    normalizedTime(course.startTime) === group.startTime;
}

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
  const recentCutoff = formatJstDate(addJstDays(now, -28));
  const reports = [];
  const excluded: string[] = [];
  let unresolved = 0;
  const additions: (typeof weeklyCourses.$inferSelect)[] = [];
  let migrated = 0;
  let linked = 0;
  // Determine eligibility for all labels before writing anything. The same
  // evidence must be used for both a candidate and its possible competitors.
  const candidates = Array.from(groups.values()).map(({ rows, ...identity }) => {
    const { courseLabel, weekday, startTime, classBand } = identity;
    const matches = master.filter(course => matchesMaster(course, identity));
    const active = matches.some(c => c.isActive);
    let run = recentRun(rows);
    // An active matching master plus a recurring history supports continuation
    // across a longer holiday. Do not rely on a historic pair alone.
    if (active && run.length === 1 && rows.length >= 3 &&
      recentRun(rows.slice(0, -1)).length >= 2) run = rows;
    const future = run.filter(row => row.day >= today);
    const throughDate = rows.at(-1)!.day;
    const expired = future.length === 0;
    // Historical-only schedules need stronger evidence than a live schedule.
    // Use six weekly dates ending at the last registered lesson, even if all
    // earlier rows share a creation timestamp with the last one.
    const recent = run.filter(row => weeksApart(row, rows.at(-1)!) < 6 && isOperatingDay(row.day));
    const normal = (expired ? recent : run).filter(row => row.ordinary).reverse();
    const capacityLimit = usualValue(normal, "capacityLimit");
    const capacityCurrent = usualValue(normal, "capacityCurrent");
    const overCapacityBy = capacityLimit !== undefined && capacityLimit >= 0 && capacityCurrent !== undefined
      ? Math.max(0, capacityCurrent - capacityLimit) : 0;
    const matchingPairs = normal.filter(row => row.capacityLimit === capacityLimit &&
      row.capacityCurrent === capacityCurrent).length;
    const overlaps = existing.some(c => c.weekday === weekday && c.startTime === startTime && c.classBand === classBand);
    let decision = "weekly";
    if (rows.length === 1) decision = "single";
    else if (matches.length && !active) decision = "inactive";
    else if (weekday === 4) decision = "closed-weekday";
    else if (overlaps) decision = "already-managed";
    else if (!courseLabel || !/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime) ||
      !["初級", "中級", "上級"].includes(classBand)) decision = "invalid";
    else if (expired && throughDate < recentCutoff) decision = "stale";
    else if (expired && !active) decision = "unmatched";
    else if (expired && recent.length < 3) decision = "insufficient-history";
    else if (run.length < 2 || (run.length === 2 && !active && !sameBatch(run[0], run[1]))) decision = "isolated";
    else if (new Set(run.map(row => row.day)).size !== run.length) decision = "conflict";
    else if (capacityLimit === undefined || capacityCurrent === undefined ||
      capacityLimit < 0 || capacityCurrent < 0 ||
      ((expired || overCapacityBy > 0) && matchingPairs < 2)) decision = "uncertain-capacity";
    else if (expired) decision = "expired-weekly";
    const eligible = decision === "weekly" || decision === "expired-weekly";
    return { identity, rows, run, normal, throughDate, future, capacityLimit, capacityCurrent, overCapacityBy, decision, eligible,
      master: active ? "active" : matches.length ? "inactive" : "unmatched" };
  });
  const competing = new Map<string, number>();
  const key = (identity: Omit<Group, "rows">) => JSON.stringify([identity.weekday, identity.startTime, identity.classBand]);
  for (const candidate of candidates) {
    // A recurring label awaiting a correction still claims the same schedule.
    // Preserve its own diagnostic and hold any other label that could take it.
    if (!candidate.eligible && !["uncertain-capacity", "conflict"].includes(candidate.decision)) continue;
    const scheduleKey = key(candidate.identity);
    competing.set(scheduleKey, (competing.get(scheduleKey) ?? 0) + 1);
  }
  for (const candidate of candidates) {
    const { identity, rows, run, normal, throughDate, future, capacityLimit, capacityCurrent } = candidate;
    const decision = candidate.eligible && (competing.get(key(identity)) ?? 0) > 1 ? "conflict" : candidate.decision;
    reports.push({
      ...identity, decision, master: candidate.master,
      first: run[0].day, throughDate, occurrences: run.length, future: future.length,
      ordinary: normal.length, capacityLimit, capacityCurrent,
      overCapacityBy: candidate.overCapacityBy,
      exceptions: normal.filter(row => row.capacityCurrent !== capacityCurrent || row.capacityLimit !== capacityLimit).length,
    });
    if (!["weekly", "expired-weekly"].includes(decision) || capacityLimit === undefined || capacityCurrent === undefined) {
      if (["conflict", "uncertain-capacity", "invalid", "stale", "unmatched", "insufficient-history"].includes(decision)) unresolved++;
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
  if (apply) await fillSchedules(tx, additions, now);
  return { applied: applied || apply, ready, groups: reports, migrated, linked, unresolved };
}
