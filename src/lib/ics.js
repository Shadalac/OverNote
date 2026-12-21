// Builds an iCalendar (.ics) file from Planner events (and, optionally,
// checklist tasks that have due dates). Google Calendar, Outlook and Apple
// Calendar can all import it. Framework-free so it can be tested on its own.
//
// - Timed events are written in UTC, so they land at the right moment in
//   whatever time zone the importing calendar uses.
// - All-day events use DATE values; the file's end date is exclusive, so we
//   add a day to OverNote's inclusive end.
// - Each reminder becomes a VALARM. (All-day reminders are 9:00 AM that day,
//   matching OverNote's own reminders.)

import { parseLocal } from "./planner.js";
import { normalizeRecur } from "./recurrence.js";

const pad = (n) => String(n).padStart(2, "0");

function icsDate(d) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

function icsUtc(d) {
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  );
}

function icsLocal(d) {
  return `${icsDate(d)}T${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

const BYDAY = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

// Repeating timed events are written in the calendar's own time zone (TZID),
// not UTC — otherwise "every Tuesday at 9pm" would turn into a different
// weekday in UTC. All-day events use plain dates.
function rruleFor(recur, startD, allDay) {
  const r = normalizeRecur(recur, startD);
  if (!r) return null;
  const parts = [`FREQ=${r.freq.toUpperCase()}`];
  if (r.interval > 1) parts.push(`INTERVAL=${r.interval}`);
  if (r.freq === "weekly" && r.days.length) parts.push(`BYDAY=${r.days.map((d) => BYDAY[d]).join(",")}`);
  if (r.until) {
    const u = parseLocal(r.until);
    if (allDay) parts.push(`UNTIL=${icsDate(u)}`);
    else parts.push(`UNTIL=${icsUtc(new Date(u.getFullYear(), u.getMonth(), u.getDate(), 23, 59, 59))}`);
  } else if (r.count > 0) {
    parts.push(`COUNT=${r.count}`);
  }
  return `RRULE:${parts.join(";")}`;
}

function escapeText(s) {
  return String(s ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\r?\n/g, "\\n")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;");
}

// Lines longer than 75 bytes are folded: CRLF + one space.
function fold(line) {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  const parts = [];
  let cur = "";
  let curBytes = 0;
  let limit = 75;
  for (const ch of line) {
    const b = enc.encode(ch).length;
    if (curBytes + b > limit) {
      parts.push(cur);
      cur = "";
      curBytes = 0;
      limit = 74; // continuation lines start with a space
    }
    cur += ch;
    curBytes += b;
  }
  parts.push(cur);
  return parts.join("\r\n ");
}

function alarmLines(minutesBefore, title, allDay) {
  // all-day events start at midnight; their reminder time is 9:00 AM
  const offsetFromStart = allDay ? 9 * 60 - minutesBefore : -minutesBefore;
  const sign = offsetFromStart < 0 ? "-" : "";
  const abs = Math.abs(offsetFromStart);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  const dur = `${sign}PT${h ? `${h}H` : ""}${m || !h ? `${m}M` : ""}`;
  return [
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    `DESCRIPTION:${escapeText(title)}`,
    `TRIGGER:${dur}`,
    "END:VALARM",
  ];
}

/**
 * events: rows from listEvents(); tasks: extractTasks(notes) (optional);
 * noteTitles: optional { [noteId]: title } to mention linked notes.
 */
export function buildIcs({
  events = [],
  tasks = [],
  noteTitles = {},
  now = new Date(),
  timeZone = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    } catch {
      return "";
    }
  })(),
} = {}) {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//OverNote//Planner//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "X-WR-CALNAME:OverNote",
    ...(timeZone ? [`X-WR-TIMEZONE:${timeZone}`] : []),
  ];
  const stamp = icsUtc(now);

  for (const ev of events) {
    const start = parseLocal(ev.start_at);
    const end = parseLocal(ev.end_at);
    if (!start) continue;
    const title = `${ev.emoji ? ev.emoji + " " : ""}${ev.title || "Untitled event"}`;
    lines.push("BEGIN:VEVENT", `UID:overnote-event-${ev.id}@overnote.local`, `DTSTAMP:${stamp}`);
    const repeats = !!ev.recur && !!normalizeRecur(ev.recur, start);
    if (ev.all_day) {
      const endExclusive = new Date((end || start).getFullYear(), (end || start).getMonth(), (end || start).getDate() + 1);
      lines.push(`DTSTART;VALUE=DATE:${icsDate(start)}`, `DTEND;VALUE=DATE:${icsDate(endExclusive)}`);
    } else {
      const realEnd = end && end > start ? end : new Date(start.getTime() + 60 * 60000);
      if (repeats && timeZone) {
        lines.push(`DTSTART;TZID=${timeZone}:${icsLocal(start)}`, `DTEND;TZID=${timeZone}:${icsLocal(realEnd)}`);
      } else {
        lines.push(`DTSTART:${icsUtc(start)}`, `DTEND:${icsUtc(realEnd)}`);
      }
    }
    if (repeats) {
      const rule = rruleFor(ev.recur, start, ev.all_day);
      if (rule) lines.push(rule);
      for (const skip of ev.skip_dates || []) {
        const sd = parseLocal(skip);
        if (!sd) continue;
        if (ev.all_day) {
          lines.push(`EXDATE;VALUE=DATE:${icsDate(sd)}`);
        } else {
          const at = new Date(sd.getFullYear(), sd.getMonth(), sd.getDate(), start.getHours(), start.getMinutes());
          lines.push(timeZone ? `EXDATE;TZID=${timeZone}:${icsLocal(at)}` : `EXDATE:${icsUtc(at)}`);
        }
      }
    }
    lines.push(`SUMMARY:${escapeText(title)}`);
    let desc = ev.description || "";
    if (ev.note_id && noteTitles[ev.note_id]) {
      desc += `${desc ? "\n\n" : ""}OverNote note: ${noteTitles[ev.note_id]}`;
    }
    if (desc) lines.push(`DESCRIPTION:${escapeText(desc)}`);
    const tags = (ev.tags || "").split(",").map((t) => t.trim()).filter(Boolean);
    if (tags.length) lines.push(`CATEGORIES:${tags.map(escapeText).join(",")}`);
    for (const m of Array.isArray(ev.reminders) ? ev.reminders : []) {
      if (typeof m === "number" && m >= 0) lines.push(...alarmLines(m, title, !!ev.all_day));
    }
    lines.push("END:VEVENT");
  }

  for (const t of tasks) {
    const due = parseLocal(t.due);
    if (!due) continue;
    const timed = t.due.includes("T");
    lines.push("BEGIN:VEVENT", `UID:overnote-task-${t.key.replace(/[^\w-]/g, "_")}@overnote.local`, `DTSTAMP:${stamp}`);
    if (timed) {
      lines.push(`DTSTART:${icsUtc(due)}`, `DTEND:${icsUtc(new Date(due.getTime() + 30 * 60000))}`);
    } else {
      const next = new Date(due.getFullYear(), due.getMonth(), due.getDate() + 1);
      lines.push(`DTSTART;VALUE=DATE:${icsDate(due)}`, `DTEND;VALUE=DATE:${icsDate(next)}`);
    }
    lines.push(`SUMMARY:${escapeText(`${t.checked ? "✔ " : "☐ "}${t.text || "Task"}`)}`);
    lines.push(`DESCRIPTION:${escapeText(`Task from the note "${t.noteTitle || "Untitled note"}"`)}`);
    lines.push("END:VEVENT");
  }

  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}
