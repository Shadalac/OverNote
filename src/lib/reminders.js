// Reminder engine — framework-free so it can be tested on its own.
//
// An event stores `reminders`: an array of "minutes before start" (e.g. [15]
// or [60, 10, 0]). Every few seconds the app calls pollReminders() with the
// current events + dated tasks; it returns the alerts that just became due.
//
// Rules worth knowing:
//  - Each (event, start time, offset) fires once. Moving an event re-arms it,
//    because the start time is part of the key.
//  - Reminders only fire while the app is running. On launch, anything that
//    came due while it was closed shows up once, as long as the event hasn't
//    ended (and, for timed events, started less than an hour ago).
//  - All-day events remind at 9:00 AM on their first day (minus the offset).
//  - Tasks with a due *time* remind at the default offset before it.
//  - Snoozed alerts survive a restart.

import { parseLocal, formatTime, addDays, startOfDay } from "./planner.js";
import { expandEvent } from "./recurrence.js";

const PREFS_KEY = "overnote-reminder-prefs";
const FIRED_KEY = "overnote-reminders-fired";
const SNOOZED_KEY = "overnote-reminders-snoozed";

const MIN = 60000;
const ALL_DAY_HOUR = 9;
const LATE_WINDOW_MS = 60 * MIN; // how long after the start a missed reminder still shows
const KEEP_FIRED_MS = 3 * 24 * 60 * MIN;

export const REMINDER_OPTIONS = [
  { m: 0, label: "At start" },
  { m: 5, label: "5 min" },
  { m: 10, label: "10 min" },
  { m: 15, label: "15 min" },
  { m: 30, label: "30 min" },
  { m: 60, label: "1 hour" },
  { m: 120, label: "2 hours" },
  { m: 1440, label: "1 day" },
];

export const DEFAULT_CHOICES = [
  { m: -1, label: "None" },
  ...REMINDER_OPTIONS,
];

export function reminderLabel(m) {
  const o = REMINDER_OPTIONS.find((x) => x.m === m);
  if (o) return o.label === "At start" ? "At start" : `${o.label} before`;
  if (m % 1440 === 0) return `${m / 1440} days before`;
  if (m % 60 === 0) return `${m / 60} hours before`;
  return `${m} min before`;
}

// ---- Preferences (device-level, localStorage) --------------------------------
const PREF_DEFAULTS = {
  on: true, // master switch
  defaultMin: 15, // default for new events; -1 = no reminder
  sound: true, // chime when a reminder pops
  os: true, // Windows notification when the app isn't in front
  pet: true, // the Holo-Pet says it out loud
  tray: false, // closing the window keeps the app running in the tray
};

export function getReminderPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    return raw ? { ...PREF_DEFAULTS, ...JSON.parse(raw) } : { ...PREF_DEFAULTS };
  } catch {
    return { ...PREF_DEFAULTS };
  }
}

export function setReminderPref(key, value) {
  const next = { ...getReminderPrefs(), [key]: value };
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(next));
  } catch {
    // best-effort
  }
  return next;
}

export function defaultReminders() {
  const { defaultMin } = getReminderPrefs();
  return defaultMin >= 0 ? [defaultMin] : [];
}

// ---- Persistent bookkeeping ----------------------------------------------------
function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}
function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // best-effort
  }
}

// ---- Building candidate reminders ------------------------------------------------
// A repeating event is expanded into the occurrences that could matter right
// now (a couple of days back, over a week ahead); each occurrence has its own
// start time, so each gets its own once-only reminder keys.
function eventCandidates(ev, nowMs = Date.now()) {
  const today = startOfDay(new Date(nowMs));
  const occurrences = ev.recur
    ? expandEvent(ev, addDays(today, -2), addDays(today, 9))
    : [ev];
  const out = [];
  for (const occ of occurrences) out.push(...occurrenceCandidates(occ));
  return out;
}

function occurrenceCandidates(ev) {
  const out = [];
  const startD = parseLocal(ev.start_at);
  const endD = parseLocal(ev.end_at);
  if (!startD || !endD) return out;
  let startMs;
  let endMs;
  let baseMs;
  if (ev.all_day) {
    // first day at 9:00 is the reference; the event runs through the end of its last day
    const d = new Date(startD);
    d.setHours(ALL_DAY_HOUR, 0, 0, 0);
    baseMs = d.getTime();
    startMs = startD.getTime();
    const e = new Date(endD);
    e.setDate(e.getDate() + 1);
    e.setHours(0, 0, 0, 0);
    endMs = e.getTime();
  } else {
    startMs = baseMs = startD.getTime();
    endMs = Math.max(endD.getTime(), startMs + 1);
  }
  const offsets = Array.isArray(ev.reminders) ? ev.reminders : [];
  for (const m of offsets) {
    if (typeof m !== "number" || m < 0) continue;
    out.push({
      key: `e:${ev.id}:${ev.start_at}:${m}`,
      kind: "event",
      refId: ev.id,
      noteId: ev.note_id || null,
      title: ev.title || "Untitled event",
      emoji: ev.emoji || "",
      tags: ev.tags || "",
      colorHint: ev.color || "",
      allDay: !!ev.all_day,
      offset: m,
      triggerMs: baseMs - m * MIN,
      startMs: ev.all_day ? baseMs : startMs,
      endMs,
    });
  }
  return out;
}

function taskCandidates(tasks, offsetMin) {
  const out = [];
  if (offsetMin < 0) return out;
  for (const t of tasks) {
    if (t.checked || !t.due || !t.due.includes("T")) continue;
    const d = parseLocal(t.due);
    if (!d) continue;
    const startMs = d.getTime();
    out.push({
      key: `t:${t.key}:${t.due}:${offsetMin}`,
      kind: "task",
      refId: t.key,
      noteId: t.noteId,
      title: t.text || "Task",
      emoji: "✅",
      tags: t.noteTags || "",
      colorHint: "",
      allDay: false,
      offset: offsetMin,
      triggerMs: startMs - offsetMin * MIN,
      startMs,
      endMs: startMs + LATE_WINDOW_MS,
    });
  }
  return out;
}

function isDueNow(c, now) {
  if (c.triggerMs > now) return false;
  if (now >= c.endMs) return false; // already over
  if (!c.allDay && now - c.startMs > LATE_WINDOW_MS) return false;
  return true;
}

function makeAlert(c, now, extra = {}) {
  return {
    key: c.key,
    kind: c.kind,
    refId: c.refId,
    noteId: c.noteId,
    title: c.title,
    emoji: c.emoji,
    tags: c.tags,
    colorHint: c.colorHint,
    allDay: c.allDay,
    startMs: c.startMs,
    firedAt: now,
    ...extra,
  };
}

/**
 * Returns the alerts that became due since the last call. Safe to call often.
 * events: rows from listEvents(); tasks: extractTasks(notes)
 */
export function pollReminders(events, tasks, now = Date.now()) {
  const prefs = getReminderPrefs();
  if (!prefs.on) return [];

  const fired = readJson(FIRED_KEY, {});
  const snoozed = readJson(SNOOZED_KEY, {});
  const alerts = [];
  let dirtyFired = false;
  let dirtySnoozed = false;

  // 1) snoozed alerts that are ready again (dropped if their event changed or vanished)
  for (const [key, snap] of Object.entries(snoozed)) {
    if (!snap || snap.until > now) continue;
    delete snoozed[key];
    dirtySnoozed = true;
    const a = snap.alert;
    if (!a) continue;
    if (a.kind === "event") {
      const ev = events.find((e) => e.id === a.refId);
      if (!ev) continue;
      // moved/edited since? (a repeating event keeps its series id, so it stays valid)
      if (!ev.recur && !key.startsWith(`e:${ev.id}:${ev.start_at}:`)) continue;
    }
    alerts.push({ ...a, snoozedAgain: true, firedAt: now });
  }

  // 2) fresh reminders
  const candidates = [];
  for (const ev of events) candidates.push(...eventCandidates(ev, now));
  candidates.push(...taskCandidates(tasks, prefs.defaultMin));
  for (const c of candidates) {
    if (fired[c.key] || snoozed[c.key]) continue;
    if (!isDueNow(c, now)) continue;
    fired[c.key] = now;
    dirtyFired = true;
    alerts.push(makeAlert(c, now));
  }

  // prune old bookkeeping
  for (const [k, t] of Object.entries(fired)) {
    if (now - t > KEEP_FIRED_MS) {
      delete fired[k];
      dirtyFired = true;
    }
  }

  if (dirtyFired) writeJson(FIRED_KEY, fired);
  if (dirtySnoozed) writeJson(SNOOZED_KEY, snoozed);
  return alerts;
}

/** Snooze an alert: it comes back after `minutes`. */
export function snoozeAlert(alert, minutes, now = Date.now()) {
  const snoozed = readJson(SNOOZED_KEY, {});
  snoozed[alert.key] = { until: now + minutes * MIN, alert };
  writeJson(SNOOZED_KEY, snoozed);
}

/** Forget a snooze (when the user dismisses an alert that was snoozed earlier). */
export function clearSnooze(key) {
  const snoozed = readJson(SNOOZED_KEY, {});
  if (snoozed[key]) {
    delete snoozed[key];
    writeJson(SNOOZED_KEY, snoozed);
  }
}

/**
 * Call right after saving an event: any reminder whose time has already
 * passed counts as "already seen", so creating or dragging an event to
 * "in 10 minutes" doesn't instantly pop a 15-minute reminder.
 */
export function markPastRemindersFired(ev, now = Date.now()) {
  const fired = readJson(FIRED_KEY, {});
  let dirty = false;
  for (const c of eventCandidates(ev, now)) {
    if (c.triggerMs <= now && !fired[c.key]) {
      fired[c.key] = now;
      dirty = true;
    }
  }
  if (dirty) writeJson(FIRED_KEY, fired);
}

// ---- Wording -------------------------------------------------------------------
export function whenLabel(alert, now = Date.now()) {
  if (alert.allDay) return "all day today";
  const diffMin = Math.round((alert.startMs - now) / MIN);
  if (diffMin > 90) {
    const h = Math.round(diffMin / 60);
    return `in ${h} hours`;
  }
  if (diffMin > 1) return `in ${diffMin} min`;
  if (diffMin >= -1) return "starting now";
  const ago = -diffMin;
  return ago < 90 ? `started ${ago} min ago` : `started ${Math.round(ago / 60)} h ago`;
}

export function alertSummary(alert, now = Date.now()) {
  const when = whenLabel(alert, now);
  const clock = alert.allDay ? "" : ` (${formatTime(new Date(alert.startMs))})`;
  return `${alert.title} — ${when}${clock}`;
}

