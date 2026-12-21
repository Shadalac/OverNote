// Shared, framework-free helpers for the Planner tab: local-date math (the
// planner works in wall-clock "YYYY-MM-DDTHH:MM" strings, never UTC, so an
// event at 3pm stays at 3pm no matter what), tag colors, and reading/
// writing checklist due dates inside a note's saved body text.
//
// Kept separate from the Svelte components so the same parsing is used by
// the Planner (reading every note's tasks) and by App (rewriting one note's
// body when you check off or reschedule a task from the calendar).

// ---- Dates ---------------------------------------------------------------

export const DAY_MS = 24 * 60 * 60 * 1000;
export const WEEKDAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const MONTHS_SHORT = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];
export const MONTHS_LONG = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const pad = (n) => String(n).padStart(2, "0");

// "YYYY-MM-DD" for a Date, in local time.
export function dateKey(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// "YYYY-MM-DDTHH:MM" for a Date, in local time.
export function dateTimeKey(d) {
  return `${dateKey(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// Parses "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM" as LOCAL time (new Date("2026-
// 12-21") would be UTC midnight, which is the previous evening here).
export function parseLocal(str) {
  if (!str) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(str);
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], m[4] ? +m[4] : 0, m[5] ? +m[5] : 0);
}

export function startOfDay(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

export function addDays(d, n) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours(), d.getMinutes());
}

export function addMinutes(d, n) {
  return new Date(d.getTime() + n * 60000);
}

// Weeks start on Sunday.
export function startOfWeek(d) {
  return addDays(startOfDay(d), -d.getDay());
}

export function sameDay(a, b) {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

export function minutesOfDay(d) {
  return d.getHours() * 60 + d.getMinutes();
}

export function formatTime(d) {
  let h = d.getHours();
  const m = d.getMinutes();
  const ampm = h >= 12 ? "pm" : "am";
  h = h % 12 || 12;
  return m === 0 ? `${h}${ampm}` : `${h}:${pad(m)}${ampm}`;
}

export function formatHourLabel(h) {
  if (h === 0) return "12 AM";
  if (h === 12) return "12 PM";
  return h < 12 ? `${h} AM` : `${h - 12} PM`;
}

// The Planner's "Day 1–7" option: days are named by their place in the
// (Sunday-first) week instead of Sun–Sat. Stored as a device preference.
export const DAY_NUMBERS_KEY = "overnote-planner-day-numbers";

export function readDayNumbersPref() {
  try {
    return localStorage.getItem(DAY_NUMBERS_KEY) === "true";
  } catch {
    return false;
  }
}

export function weekdayName(d, dayNumbers = readDayNumbersPref()) {
  return dayNumbers ? `Day ${d.getDay() + 1}` : WEEKDAYS_SHORT[d.getDay()];
}

// Short label for a due date: "Today 3pm", "Tomorrow", "Fri 9:30am",
// "Dec 30", "Jan 4, 2027".
export function formatDueLabel(due, now = new Date(), dayNumbers = readDayNumbersPref()) {
  const d = parseLocal(due);
  if (!d) return "";
  const hasTime = due.includes("T");
  const today = startOfDay(now);
  const diff = Math.round((startOfDay(d) - today) / DAY_MS);
  let day;
  if (diff === 0) day = "Today";
  else if (diff === 1) day = "Tomorrow";
  else if (diff === -1) day = "Yesterday";
  else if (diff > 1 && diff < 7) day = weekdayName(d, dayNumbers);
  else if (d.getFullYear() === now.getFullYear()) day = `${MONTHS_SHORT[d.getMonth()]} ${d.getDate()}`;
  else day = `${MONTHS_SHORT[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
  return hasTime ? `${day} ${formatTime(d)}` : day;
}

// A task is overdue once its due moment has passed — a date-only due date
// counts as due by the end of that day.
export function isOverdue(due, now = new Date()) {
  const d = parseLocal(due);
  if (!d) return false;
  if (!due.includes("T")) return startOfDay(now) > d;
  return now > d;
}

// ---- "@" due-date shorthand ---------------------------------------------
//
// Typing a trailing "@fri 3pm" (or "@tomorrow", "@12/30", "@3pm", ...) at
// the end of a checklist item turns into a real due date when you leave the
// row: the shorthand is stripped from the text and the item gets a date
// chip instead. Anything that doesn't parse is left alone as plain text.

const WEEKDAY_NAMES = {
  sun: 0, sunday: 0,
  mon: 1, monday: 1,
  tue: 2, tues: 2, tuesday: 2,
  wed: 3, weds: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4,
  fri: 5, friday: 5,
  sat: 6, saturday: 6,
};

function parseTimeToken(tok) {
  const t = tok.toLowerCase();
  if (t === "noon") return [12, 0];
  if (t === "midnight") return [0, 0];
  const m = /^(\d{1,2})(?::(\d{2}))?(am|pm|a|p)?$/.exec(t);
  if (!m) return null;
  let h = +m[1];
  const min = m[2] ? +m[2] : 0;
  const mer = m[3];
  if (min > 59) return null;
  if (mer) {
    if (h < 1 || h > 12) return null;
    if (mer.startsWith("p") && h !== 12) h += 12;
    if (mer.startsWith("a") && h === 12) h = 0;
  } else {
    // Bare numbers are only a time with a colon ("15:00"), so "@5" isn't
    // silently read as 5am.
    if (!m[2] || h > 23) return null;
  }
  return [h, min];
}

function parseDateToken(tok, now) {
  const t = tok.toLowerCase();
  const today = startOfDay(now);
  if (t === "today" || t === "tod") return today;
  if (t === "tomorrow" || t === "tmr" || t === "tmrw" || t === "tom") return addDays(today, 1);
  if (t in WEEKDAY_NAMES) {
    const delta = (WEEKDAY_NAMES[t] - today.getDay() + 7) % 7;
    return addDays(today, delta);
  }
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t);
  if (m) return validDate(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?$/.exec(t);
  if (m) {
    let year = m[3] ? +m[3] : today.getFullYear();
    if (year < 100) year += 2000;
    const d = validDate(year, +m[1], +m[2]);
    // A month/day with no year that's already behind us means next year's.
    if (d && !m[3] && d < today) return validDate(year + 1, +m[1], +m[2]);
    return d;
  }
  return null;
}

function validDate(y, mo, d) {
  const date = new Date(y, mo - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
  return date;
}

// Returns { text, due } with the shorthand removed, or null if the text has
// no trailing "@..." that parses.
export function parseDueShorthand(text, now = new Date()) {
  const m = /(^|\s)@([^\s@]+)(?:\s+([^\s@]+))?\s*$/.exec(text);
  if (!m) return null;
  const first = m[2];
  const second = m[3];
  let date = parseDateToken(first, now);
  let time = null;

  if (date) {
    if (second) {
      time = parseTimeToken(second);
      if (!time) return null; // "@fri something" — not ours, leave it be
    }
  } else {
    // "@3pm" alone: today, or tomorrow if that time has already passed.
    if (second) return null;
    time = parseTimeToken(first);
    if (!time) return null;
    date = startOfDay(now);
    const candidate = new Date(date.getFullYear(), date.getMonth(), date.getDate(), time[0], time[1]);
    if (candidate <= now) date = addDays(date, 1);
  }

  const due = time
    ? dateTimeKey(new Date(date.getFullYear(), date.getMonth(), date.getDate(), time[0], time[1]))
    : dateKey(date);
  const stripped = text.slice(0, m.index).replace(/\s+$/, "");
  return { text: stripped, due };
}

// ---- Tag colors ------------------------------------------------------------
//
// Every tag has one color across the whole app (note chips, sidebar filter,
// calendar events). Until you pick one, a tag gets a stable color from this
// palette based on its name, so the same tag is always the same color.

export const TAG_PALETTE = [
  "#3b82f6", // blue
  "#f97316", // orange
  "#22c55e", // green
  "#e11d48", // rose
  "#a855f7", // purple
  "#eab308", // yellow
  "#14b8a6", // teal
  "#ec4899", // pink
  "#6366f1", // indigo
  "#84cc16", // lime
  "#06b6d4", // cyan
  "#f43f5e", // red
];

export function defaultTagColor(tag) {
  const key = (tag || "").toLowerCase();
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return TAG_PALETTE[h % TAG_PALETTE.length];
}

export function tagColor(tag, tagColors = {}) {
  return tagColors[(tag || "").toLowerCase()] || defaultTagColor(tag);
}

export function splitTags(tagString) {
  return (tagString || "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

// An event's display color: its own override, else its first tag's color,
// else null (the caller falls back to the theme accent).
export function eventColor(event, tagColors = {}) {
  if (event.color) return event.color;
  const first = splitTags(event.tags)[0];
  return first ? tagColor(first, tagColors) : null;
}

// ---- Checklist tasks inside a note's body ----------------------------------
//
// A note body stores each checklist group as:
//   -# Group title            (optional)
//   -@ID id1,id2,id3          (one id per item, by position)
//   -@DUE id1=2026-12-26T15:00,id3=2026-12-27   (optional; only items with a due date)
//   - [ ] item one
//   - [x] item two
//   - [ ] item three
// scanBody() walks that format and records the line numbers of everything,
// so both reading tasks and rewriting one item can share it.

const RE_TITLE = /^-# (.*)$/;
const RE_IDS = /^-@ID (.*)$/;
const RE_DUE = /^-@DUE (.*)$/;
// Items can be indented under one another with leading tabs.
const RE_ITEM = /^(\t*)- \[( |x)\] (.*)$/;

export function parseDueLine(str) {
  const map = {};
  for (const pair of (str || "").split(",")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const id = pair.slice(0, eq).trim();
    const val = pair.slice(eq + 1).trim();
    if (id && parseLocal(val)) map[id] = val;
  }
  return map;
}

export function formatDueLine(map) {
  return Object.entries(map)
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
}

function scanBody(body) {
  const lines = (body || "").split("\n");
  const groups = [];
  let g = null;
  const newGroup = (title = "") => {
    g = { title, idLine: -1, dueLine: -1, ids: [], due: {}, items: [], insertAfter: -1 };
    groups.push(g);
  };
  lines.forEach((line, i) => {
    let m;
    if ((m = RE_TITLE.exec(line))) {
      newGroup(m[1]);
      g.insertAfter = i;
    } else if ((m = RE_IDS.exec(line))) {
      if (!g || g.items.length > 0 || g.idLine !== -1) newGroup();
      g.idLine = i;
      g.ids = m[1].split(",").filter(Boolean);
    } else if ((m = RE_DUE.exec(line))) {
      if (!g) newGroup();
      g.dueLine = i;
      g.due = parseDueLine(m[1]);
    } else if ((m = RE_ITEM.exec(line))) {
      if (!g) newGroup();
      const idx = g.items.length;
      g.items.push({
        line: i,
        id: g.ids[idx] || null,
        indent: m[1],
        checked: m[2] === "x",
        text: m[3],
      });
    } else {
      g = null;
    }
  });
  return { lines, groups };
}

// Every checklist item that has a due date, across all notes.
export function extractTasks(notes) {
  const tasks = [];
  for (const note of notes) {
    if (!note.body || !note.body.includes("-@DUE")) continue;
    const { groups } = scanBody(note.body);
    for (const g of groups) {
      for (const it of g.items) {
        const due = it.id ? g.due[it.id] : null;
        if (!due) continue;
        tasks.push({
          key: `${note.id}:${it.id}`,
          noteId: note.id,
          noteTitle: note.title || "Untitled note",
          noteTags: note.tags || "",
          groupTitle: g.title,
          itemId: it.id,
          text: it.text,
          checked: it.checked,
          due,
        });
      }
    }
  }
  return tasks;
}

// Returns the body with one item checked/unchecked (or the original body if
// the item isn't found).
export function setTaskCheckedInBody(body, itemId, checked) {
  const { lines, groups } = scanBody(body);
  for (const g of groups) {
    const it = g.items.find((x) => x.id === itemId);
    if (it) {
      lines[it.line] = `${it.indent}- [${checked ? "x" : " "}] ${it.text}`;
      return lines.join("\n");
    }
  }
  return body;
}

// Returns the body with one item's due date set (or cleared, with due = "").
export function setTaskDueInBody(body, itemId, due) {
  const { lines, groups } = scanBody(body);
  for (const g of groups) {
    if (!g.items.some((x) => x.id === itemId)) continue;
    const map = { ...g.due };
    if (due) map[itemId] = due;
    else delete map[itemId];
    const text = formatDueLine(map);
    if (g.dueLine !== -1) {
      if (text) lines[g.dueLine] = `-@DUE ${text}`;
      else lines.splice(g.dueLine, 1);
    } else if (text && g.idLine !== -1) {
      lines.splice(g.idLine + 1, 0, `-@DUE ${text}`);
    }
    return lines.join("\n");
  }
  return body;
}

// ---- Laying out timed blocks in a day column -------------------------------
//
// Given blocks with { startMin, endMin }, assigns each a column index and
// column count so overlapping blocks sit side by side instead of on top of
// each other (the same packing every calendar app uses).
export function layoutColumns(blocks) {
  const sorted = [...blocks].sort((a, b) => a.startMin - b.startMin || b.endMin - a.endMin);
  let cluster = [];
  let clusterEnd = -1;
  const finish = () => {
    const cols = [];
    for (const b of cluster) {
      let c = cols.findIndex((end) => end <= b.startMin);
      if (c === -1) {
        c = cols.length;
        cols.push(b.endMin);
      } else {
        cols[c] = b.endMin;
      }
      b.col = c;
    }
    for (const b of cluster) b.cols = cols.length;
    cluster = [];
  };
  for (const b of sorted) {
    if (cluster.length && b.startMin >= clusterEnd) {
      finish();
      clusterEnd = -1;
    }
    cluster.push(b);
    clusterEnd = Math.max(clusterEnd, b.endMin);
  }
  if (cluster.length) finish();
  return sorted;
}
