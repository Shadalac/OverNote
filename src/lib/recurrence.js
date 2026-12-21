// Repeating events. Framework-free so it can be tested on its own.
//
// An event row stores its FIRST occurrence in start_at/end_at, plus:
//   recur:      null, or { freq, interval, days, until, count }
//                 freq     "daily" | "weekly" | "monthly" | "yearly"
//                 interval every N days/weeks/months/years (1+)
//                 days     weekly only: weekdays, 0 = Sunday … 6 = Saturday
//                 until    "YYYY-MM-DD" last possible day, or ""
//                 count    stop after this many occurrences, or 0
//   skip_dates: ["YYYY-MM-DD", …] occurrences deleted one at a time
//
// expandEvent() turns a row into the concrete occurrences that overlap a
// date window. Each occurrence is a copy of the row with its own start_at /
// end_at, plus occKey ("<id>@<date>") and occDate.

import { parseLocal, dateKey, addDays, startOfDay, startOfWeek } from "./planner.js";

export const RECUR_FREQS = [
  { id: "daily", label: "Daily", unit: "day" },
  { id: "weekly", label: "Weekly", unit: "week" },
  { id: "monthly", label: "Monthly", unit: "month" },
  { id: "yearly", label: "Yearly", unit: "year" },
];

const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MAX_STEPS = 20000; // hard stop so a bad rule can never hang the app
const MAX_OCCURRENCES = 1500; // per event, per window

// Cleans up whatever is stored / typed into a safe rule (or null).
export function normalizeRecur(r, fallbackStart = null) {
  if (!r || typeof r !== "object") return null;
  if (!RECUR_FREQS.some((f) => f.id === r.freq)) return null;
  const interval = Math.max(1, Math.min(99, Math.floor(Number(r.interval)) || 1));
  let days = Array.isArray(r.days)
    ? [...new Set(r.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort()
    : [];
  if (r.freq !== "weekly") days = [];
  if (r.freq === "weekly" && days.length === 0 && fallbackStart) days = [fallbackStart.getDay()];
  const until = typeof r.until === "string" && /^\d{4}-\d{2}-\d{2}$/.test(r.until) ? r.until : "";
  const count = until ? 0 : Math.max(0, Math.min(999, Math.floor(Number(r.count)) || 0));
  return { freq: r.freq, interval, days, until, count };
}

export function parseRecurJson(text) {
  if (!text) return null;
  try {
    return normalizeRecur(JSON.parse(text));
  } catch {
    return null;
  }
}

export function parseSkipDates(text) {
  return (text || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s));
}

// Whole days from a to b (calendar days, so daylight-saving can't skew it).
export function dayDiff(a, b) {
  return Math.round(
    (Date.UTC(b.getFullYear(), b.getMonth(), b.getDate()) -
      Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())) /
      86400000
  );
}

// Yields the start DAY of each occurrence, in order, forever (or until the
// rule ends). The caller decides when to stop.
function* occurrenceDays(startDay, r) {
  const untilD = r.until ? parseLocal(r.until) : null;
  const past = (d) => untilD && d > untilD;

  if (r.freq === "daily") {
    for (let k = 0; k < MAX_STEPS; k++) {
      const d = addDays(startDay, k * r.interval);
      if (past(d)) return;
      yield d;
    }
  } else if (r.freq === "weekly") {
    const days = r.days.length ? r.days : [startDay.getDay()];
    const anchor = startOfWeek(startDay);
    for (let w = 0; w < MAX_STEPS; w++) {
      for (const wd of days) {
        const d = addDays(anchor, w * 7 * r.interval + wd);
        if (d < startDay) continue;
        if (past(d)) return;
        yield d;
      }
    }
  } else if (r.freq === "monthly") {
    const dom = startDay.getDate();
    for (let k = 0; k < MAX_STEPS; k++) {
      const total = startDay.getMonth() + k * r.interval;
      const y = startDay.getFullYear() + Math.floor(total / 12);
      const m = total % 12;
      const d = new Date(y, m, dom);
      if (d.getMonth() !== m) continue; // e.g. the 31st in a 30-day month: skipped
      if (past(d)) return;
      yield d;
    }
  } else if (r.freq === "yearly") {
    const m = startDay.getMonth();
    const dom = startDay.getDate();
    for (let k = 0; k < MAX_STEPS; k++) {
      const d = new Date(startDay.getFullYear() + k * r.interval, m, dom);
      if (d.getMonth() !== m) continue; // Feb 29 in a non-leap year: skipped
      if (past(d)) return;
      yield d;
    }
  }
}

function withOcc(ev, startAt, endAt, key, dateStr) {
  return {
    ...ev,
    start_at: startAt,
    end_at: endAt,
    occKey: key,
    occDate: dateStr,
    isRecurring: !!ev.recur,
  };
}

/**
 * Occurrences of `ev` that overlap [winStart, winEnd) (both Dates).
 * Non-repeating events come back as a single occurrence.
 */
export function expandEvent(ev, winStart, winEnd) {
  const baseStart = parseLocal(ev.start_at);
  const baseEnd = parseLocal(ev.end_at);
  if (!baseStart || !baseEnd) return [];
  if (!ev.recur) {
    return [withOcc(ev, ev.start_at, ev.end_at, String(ev.id), dateKey(baseStart))];
  }

  const r = normalizeRecur(ev.recur, baseStart);
  if (!r) return [withOcc(ev, ev.start_at, ev.end_at, String(ev.id), dateKey(baseStart))];

  const startDay = startOfDay(baseStart);
  const spanDays = dayDiff(baseStart, baseEnd);
  const startTime = ev.start_at.slice(10); // "T10:00"
  const endTime = ev.end_at.slice(10);
  const skip = new Set(ev.skip_dates || []);
  const out = [];
  let n = 0;

  for (const day of occurrenceDays(startDay, r)) {
    n++;
    if (r.count > 0 && n > r.count) break;
    if (day >= winEnd) break;
    const endDay = addDays(day, spanDays);
    // the occurrence lasts through endDay (inclusive for all-day; timed ones end that day)
    if (addDays(endDay, 1) <= winStart) continue;
    const key = dateKey(day);
    if (skip.has(key)) continue;
    out.push(withOcc(ev, key + startTime, dateKey(endDay) + endTime, `${ev.id}@${key}`, key));
    if (out.length >= MAX_OCCURRENCES) break;
  }
  return out;
}

export function expandEvents(events, winStart, winEnd) {
  const out = [];
  for (const ev of events) out.push(...expandEvent(ev, winStart, winEnd));
  return out;
}

// Dragging one occurrence moves the whole series. For a weekly rule that
// lists weekdays, those weekdays move with it.
export function shiftRecur(recur, dayDelta) {
  if (!recur) return recur;
  if (recur.freq === "weekly" && recur.days?.length && dayDelta) {
    return {
      ...recur,
      days: [...new Set(recur.days.map((d) => (((d + dayDelta) % 7) + 7) % 7))].sort(),
    };
  }
  return recur;
}

export function describeRecur(r) {
  if (!r) return "Does not repeat";
  const every = (unit) => (r.interval === 1 ? `Every ${unit}` : `Every ${r.interval} ${unit}s`);
  let s;
  if (r.freq === "daily") s = r.interval === 1 ? "Daily" : every("day");
  else if (r.freq === "weekly") {
    const days = r.days?.length ? ` on ${r.days.map((d) => WD[d]).join(", ")}` : "";
    s = (r.interval === 1 ? "Weekly" : every("week")) + days;
  } else if (r.freq === "monthly") s = r.interval === 1 ? "Monthly" : every("month");
  else s = r.interval === 1 ? "Yearly" : every("year");
  if (r.until) s += `, until ${r.until}`;
  else if (r.count > 0) s += `, ${r.count} times`;
  return s;
}
