import { formatJstDate, getJstDayOfWeek, parseJstDate } from "./jst";

export function isOperatingDay(dateISO: string): boolean {
  const day = Number(dateISO.slice(8));
  const january = dateISO.slice(5, 7) === "01";
  return getJstDayOfWeek(parseJstDate(dateISO)) !== 4 && (january ? day >= 4 : day <= 28);
}

export function isSlotOpen(slot: {
  date: Date | string;
  isClosed: boolean;
  courseEndDate?: string | null;
}): boolean {
  const date = formatJstDate(slot.date);
  return !slot.isClosed && isOperatingDay(date) && (!slot.courseEndDate || date <= slot.courseEndDate);
}
