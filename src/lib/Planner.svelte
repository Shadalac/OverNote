<script>
  import { onMount, onDestroy, untrack } from "svelte";
  import TabSwitch from "./TabSwitch.svelte";
  import {
    DAY_MS,
    WEEKDAYS_SHORT,
    MONTHS_SHORT,
    MONTHS_LONG,
    TAG_PALETTE,
    dateKey,
    dateTimeKey,
    parseLocal,
    startOfDay,
    addDays,
    addMinutes,
    startOfWeek,
    sameDay,
    minutesOfDay,
    formatTime,
    formatHourLabel,
    formatDueLabel,
    isOverdue,
    tagColor,
    splitTags,
    eventColor,
    extractTasks,
    layoutColumns,
    DAY_NUMBERS_KEY,
    weekdayName,
  } from "./planner.js";
  import { REMINDER_OPTIONS, reminderLabel, defaultReminders } from "./reminders.js";
  import { buildIcs } from "./ics.js";
  import StickerLayer from "./StickerLayer.svelte";
  import { registerSurface } from "./stickerDnd.js";
  import {
    placements as stickerPlacements,
    stickerBook,
    bookOpen as stickerBookOpen,
    stickDown,
    changePlacement,
    removePlacement,
    freshPlacementId,
  } from "./stickerStore.js";
  import {
    RECUR_FREQS,
    expandEvents,
    expandEvent,
    normalizeRecur,
    shiftRecur,
    dayDiff,
    describeRecur,
  } from "./recurrence.js";
  import { save as saveDialog } from "@tauri-apps/plugin-dialog";
  import { invoke } from "@tauri-apps/api/core";

  // The Planner tab: its own sidebar (mini month, tag filters, upcoming)
  // plus a Day/Week timeline. Events live in the `events` table; tasks are
  // checklist items in notes that have a due date — they show up here and
  // checking one off (or dragging it to a new time) writes straight back
  // into that note.
  let {
    events = [],
    notes = [],
    tagColors = {},
    sidebarVisible = true,
    onSwitchTab,
    onSaveEvent,
    onDeleteEvent,
    onToggleTask,
    onMoveTask,
    onOpenNote,
    onCreateNoteForEvent,
    onSetTagColor,
    onToggleTimer,
    focusRequest = null,
  } = $props();

  // ---- Stickers on days and hours ---------------------------------------------
  // Month view: a sticker lives inside one day's cell (x, y = fractions of
  // the cell). Week / day view: it lives in one day's column (x = fraction of
  // the column, y = fraction of the 24 hours).
  let mgridEl;

  function stickerItem(p, left, top) {
    const st = $stickerBook.find((b) => b.id === p.sticker_id);
    if (!st) return null;
    return {
      id: p.id,
      stickerId: st.id,
      data: st.data,
      w: st.w,
      h: st.h,
      size: p.size,
      rot: p.rot,
      left,
      top,
    };
  }

  const monthStickers = $derived.by(() => {
    const index = new Map(monthDays.map((d, i) => [dateKey(d), i]));
    const out = [];
    for (const p of $stickerPlacements) {
      if (p.kind !== "month" || !index.has(p.scope)) continue;
      const i = index.get(p.scope);
      const it = stickerItem(
        p,
        ((i % 7) + p.x) / 7 * 100 + "%",
        (Math.floor(i / 7) + p.y) / 6 * 100 + "%"
      );
      if (it) out.push(it);
    }
    return out;
  });

  const timeStickers = $derived.by(() => {
    const index = new Map(days.map((d, i) => [dateKey(d), i]));
    const out = [];
    for (const p of $stickerPlacements) {
      if (p.kind !== "time" || !index.has(p.scope)) continue;
      const it = stickerItem(
        p,
        (index.get(p.scope) + p.x) / days.length * 100 + "%",
        p.y * 24 * HOUR_PX + "px"
      );
      if (it) out.push(it);
    }
    return out;
  });

  $effect(() => {
    const offMonth = registerSurface({
      getEl: () => (view === "month" ? mgridEl : null),
      drop: ({ stickerId, clientX, clientY, rot, placedId }) => {
        if (view !== "month" || !mgridEl) return false;
        const r = mgridEl.getBoundingClientRect();
        const fx = Math.min(0.9999, Math.max(0, (clientX - r.left) / r.width)) * 7;
        const fy = Math.min(0.9999, Math.max(0, (clientY - r.top) / r.height)) * 6;
        const cell = monthDays[Math.floor(fy) * 7 + Math.floor(fx)];
        if (!cell) return false;
        return stickDown(
          { stickerId, placedId, rot },
          { kind: "month", scope: dateKey(cell), x: fx - Math.floor(fx), y: fy - Math.floor(fy) }
        );
      },
    });
    const offTime = registerSurface({
      getEl: () => (view !== "month" ? colsEl : null),
      drop: ({ stickerId, clientX, clientY, rot, placedId }) => {
        if (view === "month" || !colsEl) return false;
        const r = colsEl.getBoundingClientRect();
        const n = days.length;
        const fx = Math.min(0.9999, Math.max(0, (clientX - r.left) / r.width)) * n;
        const day = days[Math.floor(fx)];
        if (!day) return false;
        const y = Math.min(1, Math.max(0, (clientY - r.top) / (r.height || 24 * HOUR_PX)));
        return stickDown(
          { stickerId, placedId, rot },
          { kind: "time", scope: dateKey(day), x: fx - Math.floor(fx), y }
        );
      },
    });
    return () => {
      offMonth();
      offTime();
    };
  });

  function resizeSticker(id, factor) {
    const p = $stickerPlacements.find((q) => q.id === id);
    if (p) changePlacement(id, { size: Math.max(24, Math.min(240, Math.round(p.size * factor))) });
  }
  function rotateSticker(id, delta) {
    const p = $stickerPlacements.find((q) => q.id === id);
    if (p) changePlacement(id, { rot: Math.round((p.rot + delta) % 360) });
  }

  const HOUR_PX = 52;
  const SNAP = 15;
  const TASK_MINUTES = 30;

  // ---- View state (device-level display prefs live in localStorage) ------
  function loadPref(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  }
  function savePref(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // best-effort
    }
  }

  let view = $state(loadPref("overnote-planner-view", "week")); // "day" | "week"
  let focusDate = $state(startOfDay(new Date()));
  let now = $state(new Date());
  let hiddenTags = $state(loadPref("overnote-planner-hidden-tags", [])); // lowercased
  let showTasks = $state(loadPref("overnote-planner-show-tasks", true));
  // "Day 1–7" instead of Sun–Sat (Day 1 = Sunday, the first day of the week).
  let dayNumbers = $state(loadPref(DAY_NUMBERS_KEY, false));

  function toggleDayNumbers() {
    dayNumbers = !dayNumbers;
    savePref(DAY_NUMBERS_KEY, dayNumbers);
  }

  const dayName = (d) => weekdayName(d, dayNumbers);
  let miniMonth = $state(new Date(new Date().getFullYear(), new Date().getMonth(), 1));

  let scrollEl;
  let colsEl;
  let alldayEl;
  let clock;

  onMount(() => {
    clock = setInterval(() => (now = new Date()), 30000);
    // Start the timeline scrolled to a sensible spot: a bit above the
    // current time, or 7am.
    const target = Math.max(0, minutesOfDay(now) / 60 - 1.5);
    if (scrollEl) scrollEl.scrollTop = Math.min(target, 7) * HOUR_PX;
  });
  onDestroy(() => {
    clearInterval(clock);
    stopMonthListeners();
  });

  function setView(v) {
    view = v;
    savePref("overnote-planner-view", v);
  }

  function goToday() {
    focusDate = startOfDay(new Date());
    miniMonth = new Date(focusDate.getFullYear(), focusDate.getMonth(), 1);
  }

  function step(dir) {
    if (view === "month") {
      focusDate = new Date(focusDate.getFullYear(), focusDate.getMonth() + dir, 1);
    } else {
      focusDate = addDays(focusDate, dir * (view === "day" ? 1 : 7));
    }
    miniMonth = new Date(focusDate.getFullYear(), focusDate.getMonth(), 1);
  }

  function focusOn(date, switchToDay = false) {
    focusDate = startOfDay(date);
    miniMonth = new Date(focusDate.getFullYear(), focusDate.getMonth(), 1);
    if (switchToDay) setView("day");
  }

  let days = $derived.by(() => {
    if (view === "day") return [focusDate];
    const start = startOfWeek(focusDate);
    return Array.from({ length: 7 }, (_, i) => addDays(start, i));
  });

  // Month view: a 6-week grid starting on the Sunday on/before the 1st.
  let monthDays = $derived.by(() => {
    const first = new Date(focusDate.getFullYear(), focusDate.getMonth(), 1);
    const start = startOfWeek(first);
    return Array.from({ length: 42 }, (_, i) => addDays(start, i));
  });

  let headerLabel = $derived.by(() => {
    if (view === "month") {
      return `${MONTHS_LONG[focusDate.getMonth()]} ${focusDate.getFullYear()}`;
    }
    const first = days[0];
    const last = days[days.length - 1];
    if (view === "day") {
      return `${dayName(first)}, ${MONTHS_LONG[first.getMonth()]} ${first.getDate()}, ${first.getFullYear()}`;
    }
    if (first.getMonth() === last.getMonth()) {
      return `${MONTHS_LONG[first.getMonth()]} ${first.getFullYear()}`;
    }
    const yr = first.getFullYear() === last.getFullYear() ? "" : ` ${first.getFullYear()}`;
    return `${MONTHS_SHORT[first.getMonth()]}${yr} – ${MONTHS_SHORT[last.getMonth()]} ${last.getFullYear()}`;
  });

  // ---- Tags ---------------------------------------------------------------
  let allTags = $derived.by(() => {
    const seen = new Map();
    for (const src of [...notes, ...events]) {
      for (const t of splitTags(src.tags)) {
        const k = t.toLowerCase();
        if (!seen.has(k)) seen.set(k, t);
      }
    }
    return [...seen.values()].sort((a, b) => a.localeCompare(b));
  });

  function toggleTagVisible(tag) {
    const k = tag.toLowerCase();
    hiddenTags = hiddenTags.includes(k) ? hiddenTags.filter((t) => t !== k) : [...hiddenTags, k];
    savePref("overnote-planner-hidden-tags", hiddenTags);
  }

  function toggleShowTasks() {
    showTasks = !showTasks;
    savePref("overnote-planner-show-tasks", showTasks);
  }

  // Something is hidden only when every one of its tags is switched off —
  // untagged things always show.
  function tagsVisible(tagString) {
    const list = splitTags(tagString);
    if (list.length === 0) return true;
    return list.some((t) => !hiddenTags.includes(t.toLowerCase()));
  }

  // ---- Drag state (declared before the derived data that previews it) ----
  //   { mode: "create", di, anchor, startMin, endMin, moved }
  //   { mode: "move" | "resize", kind: "event" | "task", id, origStart, origEnd,
  //     offset, newStart, newEnd, moved, startX, startY }
  //   { mode: "allday", kind, id, origDi, di, moved, startX }
  let drag = $state(null);

  // ---- Normalized events + tasks (with live drag previews applied) --------
  // Repeating events become one entry per occurrence, but only for the dates
  // any part of the screen can show (week, month grid, mini month, next 7 days).
  let expanded = $derived.by(() => {
    const today = startOfDay(now);
    const starts = [days[0], miniDays[0], monthDays[0], today];
    const ends = [
      addDays(days[days.length - 1], 1),
      addDays(miniDays[miniDays.length - 1], 1),
      addDays(monthDays[monthDays.length - 1], 1),
      addDays(today, 8),
    ];
    const winStart = new Date(Math.min(...starts));
    const winEnd = new Date(Math.max(...ends));
    return expandEvents(events, winStart, winEnd);
  });

  function findOcc(key) {
    return expanded.find((e) => e.occKey === key);
  }

  let normEvents = $derived.by(() =>
    expanded
      .filter((e) => tagsVisible(e.tags))
      .map((e) => {
        let start = parseLocal(e.start_at);
        let end = parseLocal(e.end_at);
        if (!start || !end) return null;
        if (e.all_day) end = addDays(end, 1); // stored inclusive; use exclusive here
        if (drag && drag.kind === "event" && drag.occKey === e.occKey) {
          if (drag.mode === "allday") {
            const delta = drag.di - drag.origDi;
            start = addDays(start, delta);
            end = addDays(end, delta);
          } else if (drag.newStart) {
            start = drag.newStart;
            end = drag.newEnd;
          }
        }
        return { ...e, start, end, colorValue: eventColor(e, tagColors) };
      })
      .filter(Boolean)
  );

  let allTasks = $derived(extractTasks(notes));

  let normTasks = $derived.by(() => {
    if (!showTasks) return [];
    return allTasks
      .filter((t) => tagsVisible(t.noteTags))
      .map((t) => {
        let dueStr = t.due;
        if (drag && drag.kind === "task" && drag.id === t.key) {
          if (drag.mode === "allday") {
            dueStr = dateKey(addDays(parseLocal(t.due), drag.di - drag.origDi));
          } else if (drag.newStart) {
            dueStr = dateTimeKey(drag.newStart);
          }
        }
        const first = splitTags(t.noteTags)[0];
        return {
          ...t,
          dueStr,
          dueDate: parseLocal(dueStr),
          timed: dueStr.includes("T"),
          colorValue: first ? tagColor(first, tagColors) : null,
        };
      })
      .filter((t) => t.dueDate);
  });

  // Per visible day: the all-day row's chips and the timeline's blocks.
  let columns = $derived.by(() =>
    days.map((day) => {
      const dayStart = day;
      const dayEnd = addDays(day, 1);
      const allday = [];
      const timed = [];

      for (const e of normEvents) {
        if (!(e.start < dayEnd && e.end > dayStart)) continue;
        if (e.all_day) {
          allday.push({ type: "event", key: `e${e.occKey}`, item: e });
        } else {
          const segStart = e.start > dayStart ? e.start : dayStart;
          const segEnd = e.end < dayEnd ? e.end : dayEnd;
          const startMin = (segStart - dayStart) / 60000;
          const endMin = Math.max(startMin + 20, (segEnd - dayStart) / 60000);
          timed.push({ type: "event", key: `e${e.occKey}`, item: e, startMin, endMin });
        }
      }

      for (const t of normTasks) {
        if (!sameDay(t.dueDate, day)) continue;
        if (t.timed) {
          const startMin = minutesOfDay(t.dueDate);
          timed.push({
            type: "task",
            key: `t${t.key}`,
            item: t,
            startMin,
            endMin: Math.min(1440, startMin + TASK_MINUTES),
          });
        } else {
          allday.push({ type: "task", key: `t${t.key}`, item: t });
        }
      }

      return { day, allday, timed: layoutColumns(timed) };
    })
  );

  // ---- Progress ring: tasks due in the visible range ----------------------
  let progress = $derived.by(() => {
    const start = view === "month" ? monthDays[0] : days[0];
    const end = addDays(view === "month" ? monthDays[monthDays.length - 1] : days[days.length - 1], 1);
    const inRange = normTasks.filter((t) => t.dueDate >= start && t.dueDate < end);
    const done = inRange.filter((t) => t.checked).length;
    return { done, total: inRange.length };
  });

  // ---- Mini month ---------------------------------------------------------
  let miniDays = $derived.by(() => {
    const start = startOfWeek(miniMonth);
    return Array.from({ length: 42 }, (_, i) => addDays(start, i));
  });

  // Up to 3 dot colors per day for the mini month.
  let dotsByDay = $derived.by(() => {
    const map = new Map();
    const first = miniDays[0];
    const last = addDays(miniDays[miniDays.length - 1], 1);
    const push = (d, color) => {
      const k = dateKey(d);
      const arr = map.get(k) || [];
      if (arr.length < 3) arr.push(color || "var(--accent)");
      map.set(k, arr);
    };
    for (const e of normEvents) {
      if (!(e.start < last && e.end > first)) continue;
      let d = startOfDay(e.start > first ? e.start : first);
      while (d < e.end && d < last) {
        push(d, e.colorValue);
        d = addDays(d, 1);
      }
    }
    for (const t of normTasks) {
      if (t.checked) continue;
      if (t.dueDate >= first && t.dueDate < last) push(t.dueDate, t.colorValue);
    }
    return map;
  });

  function inFocusRange(d) {
    return d >= days[0] && d < addDays(days[days.length - 1], 1);
  }

  // ---- Upcoming: overdue tasks, then the next 7 days ----------------------
  let upcoming = $derived.by(() => {
    const today = startOfDay(now);
    const horizon = addDays(today, 7);
    const items = [];
    for (const t of normTasks) {
      if (t.checked) continue;
      const overdue = isOverdue(t.dueStr, now);
      if (overdue || (t.dueDate >= today && t.dueDate < horizon)) {
        items.push({ type: "task", key: `t${t.key}`, when: t.dueDate, overdue, item: t });
      }
    }
    for (const e of normEvents) {
      if (e.end <= now || e.start >= horizon) continue;
      items.push({ type: "event", key: `e${e.occKey}`, when: e.start, overdue: false, item: e });
    }
    items.sort((a, b) => (b.overdue - a.overdue) || (a.when - b.when));
    return items.slice(0, 14);
  });

  function upcomingLabel(u) {
    if (u.type === "task") return formatDueLabel(u.item.dueStr, now, dayNumbers);
    const e = u.item;
    if (e.all_day) return formatDueLabel(dateKey(e.start), now, dayNumbers);
    return formatDueLabel(dateTimeKey(e.start), now, dayNumbers);
  }

  // ---- Pointer math -------------------------------------------------------
  function colPos(e) {
    const rect = colsEl.getBoundingClientRect();
    const colW = rect.width / days.length;
    const di = Math.max(0, Math.min(days.length - 1, Math.floor((e.clientX - rect.left) / colW)));
    const min = Math.max(0, Math.min(1440, ((e.clientY - rect.top) / HOUR_PX) * 60));
    return { di, min };
  }

  const snap = (m) => Math.round(m / SNAP) * SNAP;
  const snapFloor = (m) => Math.floor(m / SNAP) * SNAP;

  function atMinute(day, min) {
    return addMinutes(day, min);
  }

  function findEvent(id) {
    return events.find((e) => e.id === id);
  }
  function findTask(key) {
    return allTasks.find((t) => t.key === key);
  }

  function handleColsPointerDown(e) {
    if (e.button !== 0) return;
    if (e.target.closest(".task-check")) return;
    const blockEl = e.target.closest("[data-block]");
    const { di, min } = colPos(e);

    if (blockEl) {
      const kind = blockEl.dataset.kind;
      const id = kind === "event" ? Number(blockEl.dataset.id) : blockEl.dataset.id;
      const occKey = blockEl.dataset.occ || null;
      let origStart;
      let origEnd;
      if (kind === "event") {
        const ev = findOcc(occKey);
        if (!ev) return;
        origStart = parseLocal(ev.start_at);
        origEnd = parseLocal(ev.end_at);
      } else {
        const t = findTask(id);
        if (!t) return;
        origStart = parseLocal(t.due);
        origEnd = addMinutes(origStart, TASK_MINUTES);
      }
      const pointerAt = atMinute(days[di], min);
      const resizing = kind === "event" && !!e.target.closest(".blk-resize");
      drag = {
        mode: resizing ? "resize" : "move",
        kind,
        id,
        occKey,
        origStart,
        origEnd,
        offset: (pointerAt - origStart) / 60000,
        newStart: null,
        newEnd: null,
        moved: false,
        startX: e.clientX,
        startY: e.clientY,
      };
    } else {
      const anchor = snapFloor(min);
      drag = {
        mode: "create",
        di,
        anchor,
        startMin: anchor,
        endMin: anchor + SNAP,
        moved: false,
        startX: e.clientX,
        startY: e.clientY,
      };
    }
    colsEl.setPointerCapture(e.pointerId);
    e.preventDefault();
  }

  function handleColsPointerMove(e) {
    if (!drag || drag.mode === "allday") return;
    if (!drag.moved && Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 5) return;
    const { di, min } = colPos(e);

    if (drag.mode === "create") {
      const cur = snap(min);
      const startMin = Math.min(drag.anchor, cur);
      const endMin = Math.max(drag.anchor + SNAP, cur);
      drag = { ...drag, startMin, endMin, moved: true };
      return;
    }

    const day = days[di];
    if (drag.mode === "move") {
      const raw = addMinutes(atMinute(day, min), -drag.offset);
      const dayOfRaw = startOfDay(raw);
      const newStart = addMinutes(dayOfRaw, snap(minutesOfDay(raw)));
      const duration = (drag.origEnd - drag.origStart) / 60000;
      drag = { ...drag, newStart, newEnd: addMinutes(newStart, duration), moved: true };
    } else if (drag.mode === "resize") {
      let newEnd = atMinute(day, snap(min));
      const minEnd = addMinutes(drag.origStart, SNAP);
      if (newEnd < minEnd) newEnd = minEnd;
      drag = { ...drag, newStart: drag.origStart, newEnd, moved: true };
    }
  }

  async function handleColsPointerUp(e) {
    if (!drag || drag.mode === "allday") return;
    const d = drag;
    try {
      colsEl.releasePointerCapture(e.pointerId);
    } catch {
      // already released
    }

    if (d.mode === "create") {
      drag = null;
      const day = days[d.di];
      let start;
      let end;
      if (d.moved) {
        start = atMinute(day, d.startMin);
        end = atMinute(day, d.endMin);
      } else {
        const s = Math.floor(d.anchor / 30) * 30;
        start = atMinute(day, s);
        end = atMinute(day, Math.min(1440, s + 60));
      }
      openNewEvent(start, end, false);
      return;
    }

    if (!d.moved) {
      drag = null;
      if (d.kind === "event") {
        const occ = findOcc(d.occKey);
        if (occ) openEditEvent(findEvent(d.id) || occ, occ);
      } else {
        const t = findTask(d.id);
        if (t) onOpenNote?.(t.noteId);
      }
      return;
    }

    // Persist the move/resize; keep the preview until the new data lands so
    // the block doesn't flash back to its old spot.
    if (d.kind === "event") {
      const ev = findEvent(d.id);
      if (ev) await onSaveEvent?.(rebaseTimed(ev, d.origStart, d.newStart, d.newEnd));
    } else {
      const t = findTask(d.id);
      if (t) await onMoveTask?.(t, dateTimeKey(d.newStart));
    }
    drag = null;
  }

  // Moving/resizing one occurrence of a repeating event moves the whole
  // series by the same amount (a normal event is its own single "occurrence").
  function rebaseTimed(ev, occStart, newStart, newEnd) {
    if (!ev.recur) {
      return { ...ev, start_at: dateTimeKey(newStart), end_at: dateTimeKey(newEnd) };
    }
    const dd = dayDiff(occStart, newStart);
    const md = minutesOfDay(newStart) - minutesOfDay(occStart);
    const baseNewStart = addMinutes(addDays(parseLocal(ev.start_at), dd), md);
    const durMin = Math.round((newEnd - newStart) / 60000);
    return {
      ...ev,
      start_at: dateTimeKey(baseNewStart),
      end_at: dateTimeKey(addMinutes(baseNewStart, durMin)),
      recur: shiftRecur(ev.recur, dd),
    };
  }

  // Shifts a whole event (and its series) by whole days, keeping times.
  function shiftEventDays(ev, delta) {
    return {
      ...ev,
      start_at: ev.all_day
        ? `${dateKey(addDays(parseLocal(ev.start_at), delta))}T00:00`
        : dateTimeKey(addDays(parseLocal(ev.start_at), delta)),
      end_at: ev.all_day
        ? `${dateKey(addDays(parseLocal(ev.end_at), delta))}T00:00`
        : dateTimeKey(addDays(parseLocal(ev.end_at), delta)),
      recur: shiftRecur(ev.recur, delta),
    };
  }

  // ---- All-day row dragging ----------------------------------------------
  function alldayDi(e) {
    const rect = alldayEl.getBoundingClientRect();
    const colW = rect.width / days.length;
    return Math.max(0, Math.min(days.length - 1, Math.floor((e.clientX - rect.left) / colW)));
  }

  function handleAlldayPointerDown(e) {
    if (e.button !== 0) return;
    if (e.target.closest(".task-check")) return;
    const di = alldayDi(e);
    const chip = e.target.closest("[data-block]");
    if (!chip) {
      // Empty all-day cell: start a new all-day event on that day.
      openNewEvent(days[di], days[di], true);
      return;
    }
    const kind = chip.dataset.kind;
    const id = kind === "event" ? Number(chip.dataset.id) : chip.dataset.id;
    drag = { mode: "allday", kind, id, occKey: chip.dataset.occ || null, origDi: di, di, moved: false, startX: e.clientX };
    alldayEl.setPointerCapture(e.pointerId);
    e.preventDefault();
  }

  function handleAlldayPointerMove(e) {
    if (!drag || drag.mode !== "allday") return;
    if (!drag.moved && Math.abs(e.clientX - drag.startX) < 5) return;
    const di = alldayDi(e);
    if (di !== drag.di || !drag.moved) drag = { ...drag, di, moved: true };
  }

  async function handleAlldayPointerUp(e) {
    if (!drag || drag.mode !== "allday") return;
    const d = drag;
    try {
      alldayEl.releasePointerCapture(e.pointerId);
    } catch {
      // already released
    }
    const delta = d.di - d.origDi;
    if (!d.moved || delta === 0) {
      drag = null;
      if (!d.moved) {
        if (d.kind === "event") {
          const occ = findOcc(d.occKey);
          if (occ) openEditEvent(findEvent(d.id) || occ, occ);
        } else {
          const t = findTask(d.id);
          if (t) onOpenNote?.(t.noteId);
        }
      }
      return;
    }
    if (d.kind === "event") {
      const ev = findEvent(d.id);
      if (ev) await onSaveEvent?.(shiftEventDays(ev, delta));
    } else {
      const t = findTask(d.id);
      if (t) await onMoveTask?.(t, dateKey(addDays(parseLocal(t.due), delta)));
    }
    drag = null;
  }

  // ---- Month view ------------------------------------------------------------
  const MONTH_MAX = 3; // chips shown per day before "+N more"

  let monthCells = $derived.by(() =>
    monthDays.map((day) => {
      const dayEnd = addDays(day, 1);
      const evs = normEvents
        .filter((e) => e.start < dayEnd && e.end > day)
        .sort((a, b) => Number(b.all_day) - Number(a.all_day) || a.start - b.start)
        .map((e) => ({ type: "event", key: `e${e.occKey}`, item: e }));
      const tks = normTasks
        .filter((t) => sameDay(t.dueDate, day))
        .sort((a, b) => a.dueDate - b.dueDate)
        .map((t) => ({ type: "task", key: `t${t.key}`, item: t }));
      return { day, key: dateKey(day), items: [...evs, ...tks] };
    })
  );

  // Dragging a chip to another day moves it (a repeating event moves as a
  // whole series, same as in the week view).
  let mdrag = $state(null); // { kind, id, occKey, from, over, moved, startX, startY }

  function handleMonthPointerDown(e) {
    if (e.button !== 0) return;
    if (e.target.closest(".task-check")) return;
    const chip = e.target.closest("[data-mchip]");
    const cellEl = e.target.closest("[data-day]");
    if (!chip || !cellEl) return;
    e.preventDefault();
    const kind = chip.dataset.kind;
    mdrag = {
      kind,
      id: kind === "event" ? Number(chip.dataset.id) : chip.dataset.id,
      occKey: chip.dataset.occ || null,
      from: cellEl.dataset.day,
      over: cellEl.dataset.day,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
    };
    window.addEventListener("pointermove", onMonthPointerMove);
    window.addEventListener("pointerup", onMonthPointerUp);
    window.addEventListener("pointercancel", cancelMonthDrag);
  }

  function onMonthPointerMove(e) {
    if (!mdrag) return;
    if (!mdrag.moved && Math.hypot(e.clientX - mdrag.startX, e.clientY - mdrag.startY) < 5) return;
    const el = document.elementFromPoint(e.clientX, e.clientY)?.closest?.("[data-day]");
    mdrag = { ...mdrag, moved: true, over: el?.dataset.day || mdrag.over };
  }

  function stopMonthListeners() {
    window.removeEventListener("pointermove", onMonthPointerMove);
    window.removeEventListener("pointerup", onMonthPointerUp);
    window.removeEventListener("pointercancel", cancelMonthDrag);
  }

  function cancelMonthDrag() {
    stopMonthListeners();
    mdrag = null;
  }

  async function onMonthPointerUp() {
    stopMonthListeners();
    const d = mdrag;
    mdrag = null;
    if (!d) return;
    if (!d.moved) {
      if (d.kind === "event") {
        const occ = findOcc(d.occKey);
        if (occ) openEditEvent(findEvent(d.id) || occ, occ);
      } else {
        const t = findTask(d.id);
        if (t) onOpenNote?.(t.noteId);
      }
      return;
    }
    if (d.over === d.from) return;
    const delta = dayDiff(parseLocal(d.from), parseLocal(d.over));
    if (d.kind === "event") {
      const ev = findEvent(d.id);
      if (ev) await onSaveEvent?.(shiftEventDays(ev, delta));
    } else {
      const t = findTask(d.id);
      if (t) {
        const shifted = addDays(parseLocal(t.due), delta);
        await onMoveTask?.(t, t.due.includes("T") ? dateTimeKey(shifted) : dateKey(shifted));
      }
    }
  }

  // A click on an empty part of a day starts a new 9–10am event there.
  function handleMonthCellClick(e, cell) {
    if (e.target.closest("[data-mchip], .m-num, .m-more, .task-check")) return;
    openNewEvent(addMinutes(cell.day, 9 * 60), addMinutes(cell.day, 10 * 60), false);
  }

  // ---- Checking off tasks (with a little pop of feedback) -----------------
  let pops = $state([]);
  let popSeq = 0;

  async function toggleTask(event, task) {
    event.stopPropagation();
    const checked = !task.checked;
    const x = event.clientX;
    const y = event.clientY;
    const earned = (await onToggleTask?.(task, checked)) || 0;
    if (checked) {
      const id = ++popSeq;
      pops = [...pops, { id, x, y, text: earned ? `+${earned} ✨` : "✓" }];
      setTimeout(() => (pops = pops.filter((p) => p.id !== id)), 900);
    }
  }

  // ---- Event editor -------------------------------------------------------
  const EMOJIS = ["", "📌", "💼", "📞", "🍕", "☕", "🎮", "🎨", "🏋️", "🎂", "✈️", "🩺", "📚", "🎬", "🛒", "🎉", "💡", "🔥"];

  let editor = $state(null); // the draft being edited, or null
  let confirmingDelete = $state(false);
  let editorTagInput = $state("");
  let editorTitleEl = $state(null);

  const pad = (n) => String(n).padStart(2, "0");
  const timeStr = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

  function draftFrom({ id = null, title = "", emoji = "", start, end, allDay, tags = [], color = "", description = "", note_id = null, reminders = defaultReminders(), recur = null, skip_dates = [], occStart = null, occDate = null, baseStartAt = null }) {
    return {
      id,
      title,
      emoji,
      all_day: allDay,
      startDate: dateKey(start),
      startTime: timeStr(start),
      endDate: dateKey(end),
      endTime: timeStr(end),
      tags,
      color,
      description,
      note_id,
      reminders,
      // repeating events: the rule, deleted single dates, and which
      // occurrence this editor was opened on (see editorToEvent)
      recur: recur ? { ...recur, days: [...(recur.days || [])] } : null,
      origDays: recur ? [...(recur.days || [])] : [],
      skip_dates,
      occStart,
      occDate,
      baseStartAt,
    };
  }

  function openNewEvent(start, end, allDay) {
    confirmingDelete = false;
    editorTagInput = "";
    editor = draftFrom({ start, end, allDay });
  }

  // `ev` is the stored event; `occ` (optional) is the occurrence that was
  // clicked, so a repeating event opens showing that day's date and time.
  function openEditEvent(ev, occ = null) {
    confirmingDelete = false;
    editorTagInput = "";
    const shown = occ || ev;
    editor = draftFrom({
      id: ev.id,
      title: ev.title,
      emoji: ev.emoji,
      start: parseLocal(shown.start_at),
      end: parseLocal(shown.end_at),
      allDay: ev.all_day,
      tags: splitTags(ev.tags),
      color: ev.color,
      description: ev.description,
      note_id: ev.note_id,
      reminders: ev.reminders,
      recur: ev.recur || null,
      skip_dates: ev.skip_dates || [],
      occStart: parseLocal(shown.start_at),
      occDate: shown.occDate || dateKey(parseLocal(shown.start_at)),
      baseStartAt: ev.start_at,
    });
  }

  // ---- Export to Google Calendar (.ics) -----------------------------------------
  // Writes a calendar file you can import into Google Calendar / Outlook /
  // Apple Calendar. It's a snapshot (not a live sync) — re-export and
  // re-import after big changes. Tasks with due dates are included when
  // "Tasks from notes" is on.
  let exportStatus = $state(""); // "", "saved", "error:<msg>"

  async function exportCalendar() {
    exportStatus = "";
    try {
      const stamp = dateKey(new Date());
      const path = await saveDialog({
        defaultPath: `OverNote calendar ${stamp}.ics`,
        filters: [{ name: "Calendar file", extensions: ["ics"] }],
      });
      if (!path) return; // cancelled
      const noteTitles = {};
      for (const n of notes) noteTitles[n.id] = n.title || "Untitled note";
      const text = buildIcs({
        events,
        tasks: showTasks ? allTasks : [],
        noteTitles,
      });
      await invoke("write_text_file", { path, contents: text });
      exportStatus = "saved";
    } catch (err) {
      exportStatus = `error:${err}`;
    }
  }

  // ---- Reminders in the editor ------------------------------------------------
  let reminderChoices = $derived(
    editor ? REMINDER_OPTIONS.filter((o) => !editor.reminders.includes(o.m)) : []
  );

  function addReminder(e) {
    const el = e.currentTarget;
    if (!editor || el.value === "") return;
    const m = Number(el.value);
    if (!editor.reminders.includes(m)) editor.reminders = [...editor.reminders, m];
    el.value = "";
  }

  function removeReminder(m) {
    if (editor) editor.reminders = editor.reminders.filter((x) => x !== m);
  }

  // A reminder card's "Open" button asks the Planner to jump to that event.
  let lastFocusN = 0;
  $effect(() => {
    const req = focusRequest;
    if (!req || req.n === lastFocusN) return;
    const ev = events.find((e) => e.id === req.id);
    if (!ev) return;
    lastFocusN = req.n;
    const d = req.startMs ? new Date(req.startMs) : parseLocal(ev.start_at);
    if (d) focusDate = startOfDay(d);
    untrack(() => {
      let occ = null;
      if (ev.recur && d) {
        const day = startOfDay(d);
        const list = expandEvent(ev, day, addDays(day, 1));
        occ = list.find((o) => o.occDate === dateKey(day)) || list[0] || null;
      }
      openEditEvent(ev, occ);
    });
  });

  function newEventNow() {
    const base = sameDay(focusDate, now) ? now : addMinutes(focusDate, 9 * 60);
    const start = addMinutes(startOfDay(base), Math.ceil(minutesOfDay(base) / 30) * 30);
    openNewEvent(start, addMinutes(start, 60), false);
  }

  function draftStart(d) {
    return parseLocal(d.all_day ? d.startDate : `${d.startDate}T${d.startTime}`);
  }
  function draftEnd(d) {
    return parseLocal(d.all_day ? d.endDate : `${d.endDate}T${d.endTime}`);
  }

  // Changing the start keeps the event's length, like Google/Outlook do.
  let prevStart = null;
  function rememberStart() {
    if (editor) prevStart = draftStart(editor);
  }
  function handleStartChange() {
    if (!editor) return;
    const newStart = draftStart(editor);
    const oldEnd = draftEnd(editor);
    if (!newStart || !oldEnd || !prevStart) return;
    const newEnd = new Date(newStart.getTime() + (oldEnd - prevStart));
    editor.endDate = dateKey(newEnd);
    if (!editor.all_day) editor.endTime = timeStr(newEnd);
    prevStart = newStart;
  }

  function addEditorTag() {
    const v = editorTagInput.trim().replace(/,/g, "");
    editorTagInput = "";
    if (!v || !editor) return;
    if (!editor.tags.some((t) => t.toLowerCase() === v.toLowerCase())) {
      editor.tags = [...editor.tags, v];
    }
  }

  function handleEditorTagKeydown(e) {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      addEditorTag();
    } else if (e.key === "Backspace" && !editorTagInput && editor?.tags.length) {
      editor.tags = editor.tags.slice(0, -1);
    }
  }

  function editorToEvent() {
    const d = editor;
    let start = draftStart(d);
    let end = draftEnd(d);
    if (!start) start = startOfDay(new Date());
    if (d.all_day) {
      if (!end || end < start) end = start;
    } else if (!end || end <= start) {
      end = addMinutes(start, 60);
    }

    const recur = d.recur ? normalizeRecur(d.recur, start) : null;
    let startAt;
    let endAt;
    let outRecur = recur;

    if (recur && d.occStart && d.baseStartAt) {
      // Editing one occurrence of a series: the edit is applied to the whole
      // series, so work out how far this occurrence was moved and move the
      // series' first occurrence by the same amount.
      const baseStart = parseLocal(d.baseStartAt);
      const dd = dayDiff(d.occStart, start);
      if (d.all_day) {
        const bs = addDays(baseStart, dd);
        const be = addDays(bs, dayDiff(start, end));
        startAt = `${dateKey(bs)}T00:00`;
        endAt = `${dateKey(be)}T00:00`;
      } else {
        const md = minutesOfDay(start) - minutesOfDay(d.occStart);
        const bs = addMinutes(addDays(baseStart, dd), md);
        startAt = dateTimeKey(bs);
        endAt = dateTimeKey(addMinutes(bs, Math.round((end - start) / 60000)));
      }
      if (dd !== 0 && JSON.stringify(recur.days) === JSON.stringify(d.origDays || [])) {
        outRecur = shiftRecur(recur, dd);
      }
    } else {
      startAt = d.all_day ? `${dateKey(start)}T00:00` : dateTimeKey(start);
      endAt = d.all_day ? `${dateKey(end)}T00:00` : dateTimeKey(end);
    }

    return {
      id: d.id,
      title: d.title.trim(),
      emoji: d.emoji,
      all_day: !!d.all_day,
      start_at: startAt,
      end_at: endAt,
      tags: d.tags.join(","),
      color: d.color,
      description: d.description,
      note_id: d.note_id,
      reminders: d.reminders,
      recur: outRecur,
      skip_dates: outRecur ? d.skip_dates || [] : [],
    };
  }

  async function saveEditor() {
    if (!editor) return;
    if (editorTagInput.trim()) addEditorTag();
    const ev = editorToEvent();
    editor = null;
    await onSaveEvent?.(ev);
  }

  function closeEditor() {
    editor = null;
  }

  // For a repeating event, "one" deletes just the occurrence that was opened.
  async function deleteEditorEvent(mode = "all") {
    if (!editor?.id) return;
    const id = editor.id;
    const d = editor;
    editor = null;
    if (mode === "one" && d.recur && d.occDate) {
      const base = findEvent(id);
      if (base) {
        await onSaveEvent?.({ ...base, skip_dates: [...(base.skip_dates || []), d.occDate] });
        return;
      }
    }
    await onDeleteEvent?.(id);
  }

  // ---- Repeat controls in the editor --------------------------------------------
  function repeatEnds(r) {
    return r.until ? "until" : r.count > 0 ? "count" : "never";
  }

  function repeatUnit(r) {
    const unit = RECUR_FREQS.find((f) => f.id === r.freq)?.unit || "day";
    return Number(r.interval) === 1 ? unit : `${unit}s`;
  }

  function setRepeatFreq(e) {
    if (!editor) return;
    const v = e.currentTarget.value;
    if (!v) {
      editor.recur = null;
      return;
    }
    const prev = editor.recur;
    const start = draftStart(editor) || new Date();
    editor.recur = {
      freq: v,
      interval: prev?.interval || 1,
      days: v === "weekly" ? (prev?.days?.length ? [...prev.days] : [start.getDay()]) : [],
      until: prev?.until || "",
      count: prev?.count || 0,
    };
  }

  function toggleRepeatDay(i) {
    if (!editor?.recur) return;
    const cur = editor.recur.days;
    const next = cur.includes(i) ? cur.filter((x) => x !== i) : [...cur, i].sort();
    if (next.length === 0) return; // keep at least one weekday
    editor.recur.days = next;
  }

  function setRepeatEnds(e) {
    const r = editor?.recur;
    if (!r) return;
    const v = e.currentTarget.value;
    if (v === "never") {
      r.until = "";
      r.count = 0;
    } else if (v === "until") {
      r.count = 0;
      r.until = r.until || dateKey(addDays(draftStart(editor) || new Date(), 90));
    } else {
      r.until = "";
      r.count = r.count > 0 ? r.count : 10;
    }
  }

  async function createMeetingNote() {
    if (!editor) return;
    if (editorTagInput.trim()) addEditorTag();
    const ev = editorToEvent();
    editor = null;
    await onCreateNoteForEvent?.(ev);
  }

  function handleEditorKeydown(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      closeEditor();
    } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      saveEditor();
    }
  }

  let editorAutoColor = $derived(
    editor && editor.tags.length ? tagColor(editor.tags[0], tagColors) : null
  );
  let linkedNote = $derived(editor?.note_id ? notes.find((n) => n.id === editor.note_id) : null);

  // Focus the title for a brand-new event (so you can just start typing),
  // or the dialog itself for an existing one (so Esc / Ctrl+Enter work).
  function focusEditor(node) {
    requestAnimationFrame(() => {
      if (editor && !editor.id && editorTitleEl) editorTitleEl.focus();
      else node.focus();
    });
  }

  // ---- Keyboard shortcuts (only when not typing somewhere) ----------------
  function handleWindowKeydown(e) {
    if (editor) {
      if (e.key === "Escape") closeEditor();
      return;
    }
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "t") goToday();
    else if (e.key === "ArrowLeft") step(-1);
    else if (e.key === "ArrowRight") step(1);
    else if (e.key === "d") setView("day");
    else if (e.key === "w") setView("week");
    else if (e.key === "m") setView("month");
    else if (e.key === "n") newEventNow();
    else return;
    e.preventDefault();
  }

  function blockTimeLabel(b) {
    if (b.type === "task") return formatTime(b.item.dueDate);
    return `${formatTime(b.item.start)} – ${formatTime(b.item.end)}`;
  }

  let nowTop = $derived((minutesOfDay(now) / 60) * HOUR_PX);
  const hours = Array.from({ length: 24 }, (_, i) => i);
  const ringR = 15;
  const ringC = 2 * Math.PI * ringR;
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div class="planner" style="grid-template-columns: {sidebarVisible ? '280px' : '0px'} 1fr">
  {#if sidebarVisible}
    <aside class="p-sidebar">
      <div class="p-side-header">
        <h1>(OverNote_)</h1>
        <button class="new-btn" onclick={newEventNow} title="New event (N)">+</button>
      </div>
      <TabSwitch active="planner" onSwitch={onSwitchTab} />

      <div class="p-side-scroll">
        <div class="mini">
          <div class="mini-head">
            <button class="mini-nav" aria-label="Previous month" onclick={() => (miniMonth = new Date(miniMonth.getFullYear(), miniMonth.getMonth() - 1, 1))}>‹</button>
            <span class="mini-title">{MONTHS_LONG[miniMonth.getMonth()]} {miniMonth.getFullYear()}</span>
            <button class="mini-nav" aria-label="Next month" onclick={() => (miniMonth = new Date(miniMonth.getFullYear(), miniMonth.getMonth() + 1, 1))}>›</button>
          </div>
          <div class="mini-grid">
            {#each WEEKDAYS_SHORT as w, i}
              <span class="mini-wd">{dayNumbers ? i + 1 : w[0]}</span>
            {/each}
            {#each miniDays as d (dateKey(d))}
              <button
                type="button"
                class="mini-day"
                class:other={d.getMonth() !== miniMonth.getMonth()}
                class:today={sameDay(d, now)}
                class:in-range={inFocusRange(d)}
                onclick={() => focusOn(d)}
                ondblclick={() => focusOn(d, true)}
              >
                <span class="mini-num">{d.getDate()}</span>
                <span class="mini-dots">
                  {#each dotsByDay.get(dateKey(d)) || [] as c}
                    <i style:background={c}></i>
                  {/each}
                </span>
              </button>
            {/each}
          </div>
        </div>

        <div class="p-section">
          <p class="p-section-label">Show</p>
          <button type="button" class="tag-row" class:off={!showTasks} onclick={toggleShowTasks}>
            <span class="tag-dot task-dot">✓</span>
            <span class="tag-name">Tasks from notes</span>
            <span class="tag-eye">{showTasks ? "●" : "○"}</span>
          </button>
          <button type="button" class="tag-row" onclick={toggleDayNumbers} title="Name days Day 1–7 (Day 1 = Sunday) instead of Sun–Sat">
            <span class="tag-dot task-dot">#</span>
            <span class="tag-name">Day 1–7 names</span>
            <span class="tag-eye">{dayNumbers ? "●" : "○"}</span>
          </button>
          {#each allTags as tag (tag.toLowerCase())}
            <div class="tag-row" class:off={hiddenTags.includes(tag.toLowerCase())}>
              <label class="tag-dot" style:background={tagColor(tag, tagColors)} title="Change {tag}'s color">
                <input
                  type="color"
                  value={tagColor(tag, tagColors)}
                  onchange={(e) => onSetTagColor?.(tag, e.currentTarget.value)}
                />
              </label>
              <button type="button" class="tag-name tag-name-btn" onclick={() => toggleTagVisible(tag)}>
                {tag}
              </button>
              <button type="button" class="tag-eye tag-eye-btn" title="Show/hide" onclick={() => toggleTagVisible(tag)}>
                {hiddenTags.includes(tag.toLowerCase()) ? "○" : "●"}
              </button>
            </div>
          {:else}
            <p class="p-empty">Tags you add to notes and events show up here, each with its own color.</p>
          {/each}
        </div>

        <div class="p-section">
          <p class="p-section-label">Google Calendar</p>
          <button type="button" class="tag-row export-row" onclick={exportCalendar} title="Save a calendar file (.ics) you can import into Google Calendar, Outlook or Apple Calendar">
            <span class="tag-dot task-dot">⇪</span>
            <span class="tag-name">Export calendar (.ics)</span>
          </button>
          {#if exportStatus === "saved"}
            <p class="p-empty export-note">
              Saved! In Google Calendar: ⚙ Settings → Import &amp; export → Import, then pick the file.
              It's a snapshot, not a live sync.
            </p>
          {:else if exportStatus.startsWith("error:")}
            <p class="p-empty export-note">Couldn't save the file — {exportStatus.slice(6)}</p>
          {/if}
        </div>

        <div class="p-section">
          <p class="p-section-label">Coming up</p>
          {#each upcoming as u (u.key)}
            <div class="up-row" class:overdue={u.overdue}>
              {#if u.type === "task"}
                <button
                  type="button"
                  class="task-check up-check"
                  style:--c={u.item.colorValue || "var(--accent)"}
                  title="Mark done"
                  onclick={(e) => toggleTask(e, u.item)}
                ></button>
              {:else}
                <span class="up-dot" style:background={u.item.colorValue || "var(--accent)"}></span>
              {/if}
              <button type="button" class="up-main" onclick={() => focusOn(u.when)}>
                <span class="up-title">
                  {#if u.type === "event" && u.item.emoji}{u.item.emoji} {/if}{u.type === "task" ? u.item.text || "Untitled task" : u.item.title || "(No title)"}
                </span>
                <span class="up-when">{u.overdue ? "Overdue · " : ""}{upcomingLabel(u)}</span>
              </button>
            </div>
          {:else}
            <p class="p-empty">Nothing in the next 7 days. Add an event, or type <code>@fri 3pm</code> at the end of a checklist item.</p>
          {/each}
        </div>
      </div>
    </aside>
  {:else}
    <div class="p-sidebar-placeholder"></div>
  {/if}

  <section class="p-main">
    <header class="p-header" class:sb-hidden={!sidebarVisible}>
      <button class="hdr-btn" onclick={goToday} title="Today (T)">Today</button>
      <div class="hdr-nav">
        <button class="hdr-icon" onclick={() => step(-1)} aria-label="Previous" title="Previous (←)">‹</button>
        <button class="hdr-icon" onclick={() => step(1)} aria-label="Next" title="Next (→)">›</button>
      </div>
      <h2 class="hdr-title">{headerLabel}</h2>

      <div class="hdr-right">
        {#if progress.total > 0}
          <div class="ring" title="{progress.done} of {progress.total} tasks done">
            <svg viewBox="0 0 36 36" width="34" height="34">
              <circle cx="18" cy="18" r={ringR} class="ring-bg" />
              <circle
                cx="18"
                cy="18"
                r={ringR}
                class="ring-fg"
                stroke-dasharray={ringC}
                stroke-dashoffset={ringC * (1 - progress.done / progress.total)}
              />
            </svg>
            <span class="ring-text">{progress.done}/{progress.total}</span>
          </div>
        {/if}
        <div class="seg">
          <button class:active={view === "day"} onclick={() => setView("day")} title="Day (D)">Day</button>
          <button class:active={view === "week"} onclick={() => setView("week")} title="Week (W)">Week</button>
          <button class:active={view === "month"} onclick={() => setView("month")} title="Month (M)">Month</button>
        </div>
        <button class="hdr-icon timer-btn" class:on={$stickerBookOpen} onclick={() => stickerBookOpen.update((v) => !v)} title="Sticker book" aria-label="Sticker book">
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M15.5 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8.5L15.5 3Z" />
            <path d="M15 3v6h6" />
            <path d="M9 14.5c.8 1 2.2 1.5 3.5 1.5" />
          </svg>
        </button>
        <button class="hdr-icon timer-btn" onclick={() => onToggleTimer?.()} title="Timer" aria-label="Timer">
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="13" r="8" />
            <path d="M12 9v4l2.5 2.5M9.5 2h5M12 2v3" />
          </svg>
        </button>
        <button class="hdr-add" onclick={newEventNow} title="New event (N)">+ Event</button>
      </div>
    </header>

    {#if view === "month"}
      <div class="p-month">
        <div class="m-heads">
          {#each monthDays.slice(0, 7) as d (d.getDay())}
            <span class="m-head">{dayName(d)}</span>
          {/each}
        </div>
        <div class="m-grid" role="presentation" bind:this={mgridEl} onpointerdown={handleMonthPointerDown}>
          <StickerLayer
            fill
            refWidth={1000}
            items={monthStickers}
            freshId={$freshPlacementId}
            onResize={resizeSticker}
            onRotate={rotateSticker}
            onRemove={removePlacement}
          />
          {#each monthCells as cell (cell.key)}
            <div
              class="m-cell"
              class:other={cell.day.getMonth() !== focusDate.getMonth()}
              class:today={sameDay(cell.day, now)}
              class:drop={mdrag?.moved && mdrag.over === cell.key}
              data-day={cell.key}
              role="presentation"
              onclick={(e) => handleMonthCellClick(e, cell)}
            >
              <button type="button" class="m-num" onclick={() => focusOn(cell.day, true)} title="Open this day">
                {cell.day.getDate() === 1 ? `${MONTHS_SHORT[cell.day.getMonth()]} 1` : cell.day.getDate()}
              </button>
              {#each cell.items.slice(0, MONTH_MAX) as it (it.key)}
                {#if it.type === "event"}
                  <div
                    class="m-chip"
                    class:allday={it.item.all_day}
                    class:dragging={mdrag?.moved && mdrag.kind === "event" && mdrag.occKey === it.item.occKey}
                    style:--c={it.item.colorValue || "var(--accent)"}
                    data-mchip
                    data-kind="event"
                    data-id={it.item.id}
                    data-occ={it.item.occKey}
                    title={it.item.title}
                  >
                    {#if !it.item.all_day}<span class="m-time">{formatTime(it.item.start)}</span>{/if}
                    {#if it.item.emoji}<span>{it.item.emoji}</span>{/if}
                    <span class="m-text">{it.item.title || "(No title)"}</span>
                    {#if it.item.recur}<span class="m-rep" title="Repeats">🔁</span>{/if}
                  </div>
                {:else}
                  <div
                    class="m-chip m-task"
                    class:done={it.item.checked}
                    class:overdue={!it.item.checked && isOverdue(it.item.dueStr, now)}
                    class:dragging={mdrag?.moved && mdrag.kind === "task" && mdrag.id === it.item.key}
                    style:--c={it.item.colorValue || "var(--accent)"}
                    data-mchip
                    data-kind="task"
                    data-id={it.item.key}
                    title="{it.item.text} — from “{it.item.noteTitle}”"
                  >
                    <button
                      type="button"
                      class="task-check"
                      class:checked={it.item.checked}
                      aria-label="Toggle done"
                      onclick={(e) => toggleTask(e, it.item)}
                    ></button>
                    <span class="m-text">{it.item.text || "Untitled task"}</span>
                  </div>
                {/if}
              {/each}
              {#if cell.items.length > MONTH_MAX}
                <button type="button" class="m-more" onclick={() => focusOn(cell.day, true)}>
                  +{cell.items.length - MONTH_MAX} more
                </button>
              {/if}
            </div>
          {/each}
        </div>
      </div>
    {:else}
    <div class="p-dayheads" style="grid-template-columns: 56px repeat({days.length}, 1fr)">
      <div></div>
      {#each days as d (dateKey(d))}
        <button type="button" class="dayhead" class:today={sameDay(d, now)} onclick={() => focusOn(d, true)}>
          <span class="dh-wd">{dayName(d)}</span>
          <span class="dh-num">{d.getDate()}</span>
        </button>
      {/each}
    </div>

    <div class="p-allday-row" style="grid-template-columns: 56px 1fr">
      <div class="allday-label">all-day</div>
      <div
        class="allday-cells"
        style="grid-template-columns: repeat({days.length}, 1fr)"
        bind:this={alldayEl}
        role="presentation"
        onpointerdown={handleAlldayPointerDown}
        onpointermove={handleAlldayPointerMove}
        onpointerup={handleAlldayPointerUp}
        onpointercancel={() => (drag = null)}
      >
        {#each columns as col (dateKey(col.day))}
          <div class="allday-cell">
            {#each col.allday as a (a.key)}
              {#if a.type === "event"}
                <div
                  class="chip"
                  class:dragging={drag?.mode === "allday" && drag.kind === "event" && drag.occKey === a.item.occKey}
                  style:--c={a.item.colorValue || "var(--accent)"}
                  data-block
                  data-kind="event"
                  data-id={a.item.id}
                  data-occ={a.item.occKey}
                  title={a.item.title}
                >
                  {#if a.item.emoji}<span class="chip-emoji">{a.item.emoji}</span>{/if}
                  <span class="chip-text">{a.item.title || "(No title)"}{a.item.recur ? " 🔁" : ""}</span>
                </div>
              {:else}
                <div
                  class="chip task-chip"
                  class:done={a.item.checked}
                  class:overdue={!a.item.checked && isOverdue(a.item.dueStr, now)}
                  style:--c={a.item.colorValue || "var(--accent)"}
                  data-block
                  data-kind="task"
                  data-id={a.item.key}
                  title="{a.item.text} — from “{a.item.noteTitle}”"
                >
                  <button
                    type="button"
                    class="task-check"
                    class:checked={a.item.checked}
                    aria-label="Toggle done"
                    onclick={(e) => toggleTask(e, a.item)}
                  ></button>
                  <span class="chip-text">{a.item.text || "Untitled task"}</span>
                </div>
              {/if}
            {/each}
          </div>
        {/each}
      </div>
    </div>

    <div class="p-scroll" bind:this={scrollEl}>
      <div class="p-grid" style="height: {24 * HOUR_PX}px; grid-template-columns: 56px 1fr">
        <div class="gutter">
          {#each hours as h}
            {#if h > 0}
              <span class="hour-label" style="top: {h * HOUR_PX}px">{formatHourLabel(h)}</span>
            {/if}
          {/each}
        </div>
        <div
          class="cols"
          style="grid-template-columns: repeat({days.length}, 1fr); --hour: {HOUR_PX}px"
          bind:this={colsEl}
          role="presentation"
          onpointerdown={handleColsPointerDown}
          onpointermove={handleColsPointerMove}
          onpointerup={handleColsPointerUp}
          onpointercancel={() => (drag = null)}
        >
          <StickerLayer
            fill
            refWidth={140 * days.length}
            items={timeStickers}
            freshId={$freshPlacementId}
            onResize={resizeSticker}
            onRotate={rotateSticker}
            onRemove={removePlacement}
          />
          {#each columns as col, di (dateKey(col.day))}
            <div class="col" class:today={sameDay(col.day, now)}>
              {#each col.timed as b (b.key)}
                {@const height = Math.max(18, ((b.endMin - b.startMin) / 60) * HOUR_PX - 2)}
                {#if b.type === "event"}
                  <div
                    class="blk"
                    class:short={height < 40}
                    class:dragging={drag && drag.kind === "event" && drag.occKey === b.item.occKey && drag.moved}
                    style:--c={b.item.colorValue || "var(--accent)"}
                    style="top: {(b.startMin / 60) * HOUR_PX + 1}px; height: {height}px; left: calc({(b.col / b.cols) * 100}% + 2px); width: calc({100 / b.cols}% - 5px);"
                    data-block
                    data-kind="event"
                    data-id={b.item.id}
                    data-occ={b.item.occKey}
                  >
                    <div class="blk-title">
                      {#if b.item.emoji}<span class="blk-emoji">{b.item.emoji}</span>{/if}
                      {b.item.title || "(No title)"}
                      {#if b.item.note_id}<span class="blk-note" title="Has meeting notes">📝</span>{/if}
                      {#if b.item.recur}<span class="blk-note" title="Repeats">🔁</span>{/if}
                    </div>
                    <div class="blk-time">{blockTimeLabel(b)}</div>
                    <div class="blk-resize" title="Drag to change the end time"></div>
                  </div>
                {:else}
                  <div
                    class="blk task-blk"
                    class:done={b.item.checked}
                    class:overdue={!b.item.checked && isOverdue(b.item.dueStr, now)}
                    class:dragging={drag && drag.kind === "task" && drag.id === b.item.key && drag.moved}
                    style:--c={b.item.colorValue || "var(--accent)"}
                    style="top: {(b.startMin / 60) * HOUR_PX + 1}px; height: {height}px; left: calc({(b.col / b.cols) * 100}% + 2px); width: calc({100 / b.cols}% - 5px);"
                    data-block
                    data-kind="task"
                    data-id={b.item.key}
                    title="{b.item.text} — from “{b.item.noteTitle}” (click to open the note)"
                  >
                    <button
                      type="button"
                      class="task-check"
                      class:checked={b.item.checked}
                      aria-label="Toggle done"
                      onclick={(e) => toggleTask(e, b.item)}
                    ></button>
                    <div class="task-body">
                      <div class="blk-title">{b.item.text || "Untitled task"}</div>
                      <div class="blk-time">{formatTime(b.item.dueDate)} · {b.item.noteTitle}</div>
                    </div>
                  </div>
                {/if}
              {/each}

              {#if drag?.mode === "create" && drag.di === di && drag.moved}
                <div
                  class="blk ghost"
                  style="top: {(drag.startMin / 60) * HOUR_PX + 1}px; height: {((drag.endMin - drag.startMin) / 60) * HOUR_PX - 2}px; left: 2px; width: calc(100% - 5px);"
                >
                  <div class="blk-time">
                    {formatTime(addMinutes(col.day, drag.startMin))} – {formatTime(addMinutes(col.day, drag.endMin))}
                  </div>
                </div>
              {/if}

              {#if sameDay(col.day, now)}
                <div class="now-line" style="top: {nowTop}px"><span class="now-dot"></span></div>
              {/if}
            </div>
          {/each}
        </div>
      </div>
    </div>
    {/if}
  </section>
</div>

{#each pops as p (p.id)}
  <span class="pop" style="left: {p.x}px; top: {p.y}px">{p.text}</span>
{/each}

{#if editor}
  <div class="modal-overlay" role="presentation" onclick={closeEditor} onkeydown={handleEditorKeydown}>
    <div
      class="ev-modal"
      role="dialog"
      aria-modal="true"
      tabindex="-1"
      style:--c={editor.color || editorAutoColor || "var(--accent)"}
      use:focusEditor
      onclick={(e) => e.stopPropagation()}
      onkeydown={handleEditorKeydown}
    >
      <div class="ev-stripe"></div>
      <div class="ev-head">
        <span class="ev-emoji-big">{editor.emoji || "🗓️"}</span>
        <input
          class="ev-title"
          placeholder="Add a title"
          bind:value={editor.title}
          bind:this={editorTitleEl}
          onkeydown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              saveEditor();
            }
          }}
        />
      </div>

      <div class="ev-emojis">
        {#each EMOJIS as em}
          <button
            type="button"
            class="ev-emoji"
            class:active={editor.emoji === em}
            title={em ? "" : "No sticker"}
            onclick={() => (editor.emoji = em)}
          >
            {em || "∅"}
          </button>
        {/each}
      </div>

      <div class="ev-field">
        <label class="ev-allday">
          <input type="checkbox" bind:checked={editor.all_day} />
          All day
        </label>
      </div>

      <div class="ev-when">
        <span class="ev-label">Starts</span>
        <input type="date" bind:value={editor.startDate} onfocus={rememberStart} onchange={handleStartChange} />
        {#if !editor.all_day}
          <input type="time" step="900" bind:value={editor.startTime} onfocus={rememberStart} onchange={handleStartChange} />
        {/if}
        <span class="ev-label">Ends</span>
        <input type="date" bind:value={editor.endDate} />
        {#if !editor.all_day}
          <input type="time" step="900" bind:value={editor.endTime} />
        {/if}
      </div>

      <div class="ev-field">
        <span class="ev-label">Tags</span>
        <div class="ev-tags">
          {#each editor.tags as t, i (t)}
            <span class="ev-tag" style:--tc={tagColor(t, tagColors)}>
              <i class="ev-tag-dot"></i>{t}
              <button type="button" aria-label="Remove {t}" onclick={() => (editor.tags = editor.tags.filter((_, j) => j !== i))}>×</button>
            </span>
          {/each}
          <input
            class="ev-tag-input"
            list="planner-tag-options"
            placeholder={editor.tags.length ? "Add tag…" : "Add tags…"}
            bind:value={editorTagInput}
            onkeydown={handleEditorTagKeydown}
            onblur={addEditorTag}
          />
          <datalist id="planner-tag-options">
            {#each allTags as t}
              <option value={t}></option>
            {/each}
          </datalist>
        </div>
      </div>

      <div class="ev-field">
        <span class="ev-label">Color</span>
        <div class="ev-colors">
          <button
            type="button"
            class="ev-swatch auto"
            class:active={!editor.color}
            style:background={editorAutoColor || "var(--accent)"}
            title="Follow the first tag's color"
            onclick={() => (editor.color = "")}
          >A</button>
          {#each TAG_PALETTE as c}
            <button
              type="button"
              class="ev-swatch"
              class:active={editor.color === c}
              style:background={c}
              aria-label="Color {c}"
              onclick={() => (editor.color = c)}
            ></button>
          {/each}
        </div>
      </div>

      <div class="ev-field">
        <span class="ev-label">Repeat</span>
        <div class="ev-repeat">
          <select class="ev-link-select ev-rep-sel" value={editor.recur?.freq || ""} onchange={setRepeatFreq} aria-label="Repeat">
            <option value="">Does not repeat</option>
            {#each RECUR_FREQS as f}
              <option value={f.id}>{f.label}</option>
            {/each}
          </select>
          {#if editor.recur}
            <span class="ev-rep-text">every</span>
            <input class="ev-rep-num" type="number" min="1" max="99" bind:value={editor.recur.interval} aria-label="Repeat every" />
            <span class="ev-rep-text">{repeatUnit(editor.recur)}</span>
            {#if editor.recur.freq === "weekly"}
              <div class="ev-rep-days">
                {#each WEEKDAYS_SHORT as w, i}
                  <button
                    type="button"
                    class="ev-rep-day"
                    class:on={editor.recur.days.includes(i)}
                    title={w}
                    onclick={() => toggleRepeatDay(i)}
                  >{w[0]}</button>
                {/each}
              </div>
            {/if}
            <div class="ev-rep-ends">
              <span class="ev-rep-text">Ends</span>
              <select class="ev-link-select ev-rep-sel" value={repeatEnds(editor.recur)} onchange={setRepeatEnds} aria-label="Repeat ends">
                <option value="never">Never</option>
                <option value="until">On date</option>
                <option value="count">After…</option>
              </select>
              {#if editor.recur.until}
                <input class="ev-rep-date" type="date" bind:value={editor.recur.until} />
              {:else if editor.recur.count > 0}
                <input class="ev-rep-num" type="number" min="1" max="999" bind:value={editor.recur.count} aria-label="Number of times" />
                <span class="ev-rep-text">times</span>
              {/if}
            </div>
            <span class="ev-rem-hint">
              {describeRecur(editor.recur)}.{editor.id ? " Changes apply to every event in the series." : ""}
            </span>
          {/if}
        </div>
      </div>

      <div class="ev-field">
        <span class="ev-label">Remind</span>
        <div class="ev-reminders">
          {#each [...editor.reminders].sort((a, b) => b - a) as m (m)}
            <span class="ev-rem-chip">
              🔔 {reminderLabel(m)}
              <button type="button" class="ev-rem-x" aria-label="Remove reminder" onclick={() => removeReminder(m)}>×</button>
            </span>
          {/each}
          {#if editor.reminders.length === 0}
            <span class="ev-rem-none">No reminder</span>
          {/if}
          {#if reminderChoices.length}
            <select class="ev-link-select ev-rem-add" value="" onchange={addReminder} aria-label="Add a reminder">
              <option value="">+ Add reminder…</option>
              {#each reminderChoices as o}
                <option value={o.m}>{o.m === 0 ? "At start" : `${o.label} before`}</option>
              {/each}
            </select>
          {/if}
        </div>
        {#if editor.all_day && editor.reminders.length}
          <span class="ev-rem-hint">All-day events remind you at 9:00 AM on the first day.</span>
        {/if}
      </div>

      <div class="ev-field">
        <span class="ev-label">Notes</span>
        {#if linkedNote}
          <div class="ev-linked">
            <button type="button" class="ev-note-btn" onclick={() => { const id = linkedNote.id; editor = null; onOpenNote?.(id); }}>
              📝 {linkedNote.title || "Untitled note"}
            </button>
            <button type="button" class="ev-link-x" onclick={() => (editor.note_id = null)} title="Unlink this note">Unlink</button>
          </div>
        {:else}
          <div class="ev-linked">
            <button type="button" class="ev-note-btn new" onclick={createMeetingNote}>+ Meeting notes</button>
            <select
              class="ev-link-select"
              value=""
              onchange={(e) => {
                const v = Number(e.currentTarget.value);
                if (v) editor.note_id = v;
              }}
            >
              <option value="">Link an existing note…</option>
              {#each notes as n (n.id)}
                <option value={n.id}>{n.title || "Untitled note"}</option>
              {/each}
            </select>
          </div>
        {/if}
      </div>

      <textarea class="ev-desc" rows="2" placeholder="Description" bind:value={editor.description}></textarea>

      <div class="ev-actions">
        {#if editor.id}
          {#if confirmingDelete}
            {#if editor.recur}
              <button type="button" class="ev-btn danger" onclick={() => deleteEditorEvent("one")}>Just this one</button>
              <button type="button" class="ev-btn danger" onclick={() => deleteEditorEvent("all")}>Whole series</button>
            {:else}
              <button type="button" class="ev-btn danger" onclick={() => deleteEditorEvent("all")}>Yes, delete</button>
            {/if}
            <button type="button" class="ev-btn" onclick={() => (confirmingDelete = false)}>Keep</button>
          {:else}
            <button type="button" class="ev-btn danger-ghost" onclick={() => (confirmingDelete = true)}>Delete</button>
          {/if}
        {/if}
        <span class="ev-spacer"></span>
        <button type="button" class="ev-btn" onclick={closeEditor}>Cancel</button>
        <button type="button" class="ev-btn primary" onclick={saveEditor}>Save</button>
      </div>
    </div>
  </div>
{/if}

<style>
  .planner {
    display: grid;
    height: 100%;
    min-height: 0;
    color: #e6e6e6;
    user-select: none;
  }

  /* ---- Sidebar ---- */
  .p-sidebar {
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
    border-right: 1px solid #2a2a2a;
    background: var(--surface-sidebar, #171717);
  }

  .p-sidebar-placeholder {
    min-width: 0;
    overflow: hidden;
  }

  .p-side-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 14px 16px 14px 44px;
    border-bottom: 1px solid #2a2a2a;
  }

  .p-side-header h1 {
    font-size: 1.1rem;
    margin: 0;
  }

  .new-btn {
    width: 28px;
    height: 28px;
    border-radius: 6px;
    border: none;
    background: var(--accent);
    color: white;
    font-size: 1.1rem;
    line-height: 1;
    cursor: pointer;
  }

  .new-btn:hover {
    background: var(--accent-hover);
  }

  .p-side-scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 12px 12px 120px;
  }

  .p-side-scroll::-webkit-scrollbar {
    width: 8px;
  }
  .p-side-scroll::-webkit-scrollbar-thumb {
    background: #333;
    border-radius: 4px;
  }

  .mini-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 6px;
  }

  .mini-title {
    font-size: 0.85rem;
    font-weight: 700;
  }

  .mini-nav {
    width: 24px;
    height: 24px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: #999;
    cursor: pointer;
    font-size: 1rem;
  }

  .mini-nav:hover {
    background: #2a2a2a;
    color: #e6e6e6;
  }

  .mini-grid {
    display: grid;
    grid-template-columns: repeat(7, 1fr);
    gap: 2px;
  }

  .mini-wd {
    text-align: center;
    font-size: 0.65rem;
    color: #777;
    padding-bottom: 2px;
  }

  .mini-day {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1px;
    padding: 3px 0 4px;
    border: none;
    border-radius: 7px;
    background: transparent;
    color: #ccc;
    font-size: 0.75rem;
    cursor: pointer;
  }

  .mini-day:hover {
    background: #262626;
  }

  .mini-day.other {
    color: #555;
  }

  .mini-day.in-range {
    background: var(--accent-bg, #232323);
  }

  .mini-num {
    width: 20px;
    height: 20px;
    line-height: 20px;
    border-radius: 50%;
  }

  .mini-day.today .mini-num {
    background: var(--accent);
    color: #fff;
    font-weight: 700;
  }

  .mini-dots {
    display: flex;
    gap: 2px;
    height: 4px;
  }

  .mini-dots i {
    width: 4px;
    height: 4px;
    border-radius: 50%;
  }

  .p-section {
    margin-top: 18px;
  }

  .p-section-label {
    margin: 0 0 6px;
    font-size: 0.7rem;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: #777;
  }

  .p-empty {
    margin: 4px 0;
    font-size: 0.75rem;
    color: #666;
    line-height: 1.4;
  }

  .p-empty code {
    color: var(--accent-text);
  }

  .tag-row {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 4px 6px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: #ddd;
    font-size: 0.82rem;
    text-align: left;
    cursor: pointer;
  }

  .export-note {
    margin: 6px 4px 0;
    line-height: 1.4;
  }

  .tag-row:hover {
    background: #222;
  }

  .tag-row.off {
    opacity: 0.4;
  }

  .tag-dot {
    position: relative;
    flex-shrink: 0;
    width: 12px;
    height: 12px;
    border-radius: 4px;
    cursor: pointer;
    overflow: hidden;
  }

  .tag-dot input {
    position: absolute;
    inset: 0;
    opacity: 0;
    cursor: pointer;
    width: 100%;
    height: 100%;
    border: none;
    padding: 0;
  }

  .task-dot {
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 0.6rem;
    color: var(--accent-text);
    border: 1px solid var(--accent);
    box-sizing: border-box;
  }

  .tag-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .tag-name-btn,
  .tag-eye-btn {
    border: none;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    padding: 0;
    cursor: pointer;
  }

  .tag-eye {
    font-size: 0.65rem;
    color: #888;
  }

  .up-row {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 5px 6px;
    border-radius: 6px;
  }

  .up-row:hover {
    background: #222;
  }

  .up-dot {
    flex-shrink: 0;
    width: 8px;
    height: 8px;
    margin: 5px 3px 0;
    border-radius: 50%;
  }

  .up-main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
    border: none;
    background: none;
    color: inherit;
    text-align: left;
    padding: 0;
    cursor: pointer;
  }

  .up-title {
    font-size: 0.82rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .up-when {
    font-size: 0.7rem;
    color: #888;
  }

  .up-row.overdue .up-when {
    color: #ff6b6b;
  }

  /* ---- Main ---- */
  .p-main {
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    background: var(--surface-main, #1e1e1e);
  }

  .p-header {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 16px;
    min-height: 36px;
    border-bottom: 1px solid #2a2a2a;
  }

  /* With the sidebar collapsed, App's fixed sidebar button sits in this
     header's top-left corner — leave room for it. */
  .p-header.sb-hidden {
    padding-left: 52px;
  }

  .hdr-btn,
  .hdr-add {
    padding: 6px 12px;
    border-radius: 7px;
    border: 1px solid #333;
    background: transparent;
    color: #ddd;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
  }

  .hdr-btn:hover {
    border-color: var(--accent);
  }

  .hdr-add {
    border: none;
    background: var(--accent);
    color: #fff;
  }

  .hdr-add:hover {
    background: var(--accent-hover);
  }

  .hdr-nav {
    display: flex;
  }

  .hdr-icon {
    width: 28px;
    height: 28px;
    border: none;
    border-radius: 50%;
    background: transparent;
    color: #bbb;
    font-size: 1.15rem;
    cursor: pointer;
  }

  .hdr-icon:hover {
    background: #2a2a2a;
    color: #fff;
  }

  .timer-btn.on {
    color: var(--accent, #0f8983);
  }

  .timer-btn {
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .hdr-title {
    margin: 0;
    font-size: 1.15rem;
    font-weight: 700;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .hdr-right {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 10px;
    /* Room for the update banner / nothing overlaps the window's corner. */
  }

  .ring {
    position: relative;
    width: 34px;
    height: 34px;
  }

  .ring svg {
    transform: rotate(-90deg);
  }

  .ring-bg {
    fill: none;
    stroke: #2c2c2c;
    stroke-width: 3.5;
  }

  .ring-fg {
    fill: none;
    stroke: var(--accent);
    stroke-width: 3.5;
    stroke-linecap: round;
    transition: stroke-dashoffset 0.4s ease;
    filter: drop-shadow(0 0 3px color-mix(in srgb, var(--accent) 60%, transparent));
  }

  .ring-text {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 0.58rem;
    font-weight: 700;
    color: var(--accent-text);
  }

  .seg {
    display: flex;
    padding: 2px;
    border-radius: 8px;
    border: 1px solid #333;
  }

  .seg button {
    padding: 5px 10px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: #999;
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
  }

  .seg button.active {
    background: var(--accent-bg, #262626);
    color: var(--accent-text, #fff);
  }

  .p-dayheads {
    display: grid;
    padding-right: 8px; /* matches the timeline's scrollbar */
    border-bottom: 1px solid #262626;
  }

  .dayhead {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2px;
    padding: 6px 0;
    border: none;
    background: transparent;
    color: #aaa;
    cursor: pointer;
  }

  .dh-wd {
    font-size: 0.68rem;
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }

  .dh-num {
    width: 30px;
    height: 30px;
    line-height: 30px;
    border-radius: 50%;
    font-size: 1.05rem;
    font-weight: 600;
    color: #e6e6e6;
  }

  .dayhead:hover .dh-num {
    background: #2a2a2a;
  }

  .dayhead.today .dh-wd {
    color: var(--accent-text);
  }

  .dayhead.today .dh-num {
    background: var(--accent);
    color: #fff;
    box-shadow: 0 0 12px color-mix(in srgb, var(--accent) 55%, transparent);
  }

  .p-allday-row {
    display: grid;
    padding-right: 8px;
    border-bottom: 1px solid #2a2a2a;
  }

  .allday-label {
    padding: 6px 8px 0 0;
    font-size: 0.62rem;
    color: #666;
    text-align: right;
  }

  .allday-cells {
    display: grid;
    min-height: 30px;
    cursor: cell;
  }

  .allday-cell {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 3px 3px 4px;
    border-left: 1px solid #262626;
    min-width: 0;
  }

  .chip {
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 2px 6px;
    border-radius: 5px;
    background: color-mix(in srgb, var(--c) 32%, var(--surface-main, #1e1e1e));
    border-left: 3px solid var(--c);
    font-size: 0.74rem;
    color: #f2f2f2;
    cursor: grab;
    min-width: 0;
  }

  .chip.dragging {
    opacity: 0.6;
  }

  .chip-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .task-chip.done .chip-text {
    text-decoration: line-through;
    opacity: 0.55;
  }

  .task-chip.overdue {
    box-shadow: inset 0 0 0 1px #ff5a5a;
  }

  /* ---- Month view ---- */
  .p-month {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    padding: 0 8px 8px;
  }

  .m-heads {
    display: grid;
    grid-template-columns: repeat(7, 1fr);
    padding: 6px 0 4px;
  }

  .m-head {
    text-align: center;
    font-size: 0.68rem;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #8a8a8a;
  }

  .m-grid {
    position: relative;
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    grid-template-rows: repeat(6, minmax(0, 1fr));
    border-top: 1px solid #2a2a2a;
    border-left: 1px solid #2a2a2a;
  }

  .m-cell {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    padding: 3px 4px;
    border-right: 1px solid #2a2a2a;
    border-bottom: 1px solid #2a2a2a;
    cursor: cell;
  }

  .m-cell.other {
    background: rgba(0, 0, 0, 0.18);
  }

  .m-cell.other .m-num {
    color: #666;
  }

  .m-cell.today {
    background: color-mix(in srgb, var(--accent, #0f8983) 10%, transparent);
  }

  .m-cell.drop {
    box-shadow: inset 0 0 0 2px var(--accent, #0f8983);
    background: color-mix(in srgb, var(--accent, #0f8983) 16%, transparent);
  }

  .m-num {
    align-self: flex-start;
    min-width: 22px;
    height: 22px;
    padding: 0 5px;
    border: none;
    border-radius: 11px;
    background: transparent;
    color: #bbb;
    font-size: 0.74rem;
    font-weight: 600;
    cursor: pointer;
  }

  .m-num:hover {
    background: #2a2a2a;
    color: #fff;
  }

  .m-cell.today .m-num {
    background: var(--accent, #0f8983);
    color: #fff;
  }

  .m-chip {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    flex-shrink: 0;
    padding: 1px 5px;
    border-radius: 4px;
    border-left: 3px solid var(--c);
    background: color-mix(in srgb, var(--c) 22%, var(--surface-main, #1e1e1e));
    color: #f0f0f0;
    font-size: 0.7rem;
    line-height: 1.5;
    cursor: grab;
  }

  .m-chip.allday {
    background: color-mix(in srgb, var(--c) 45%, var(--surface-main, #1e1e1e));
  }

  .m-chip.dragging {
    opacity: 0.45;
  }

  .m-time {
    flex-shrink: 0;
    color: #cfcfcf;
    font-size: 0.66rem;
  }

  .m-text {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .m-rep {
    flex-shrink: 0;
    font-size: 0.6rem;
  }

  .m-task {
    background: transparent;
    border-left-style: dashed;
  }

  .m-task.done .m-text {
    text-decoration: line-through;
    opacity: 0.55;
  }

  .m-task.overdue {
    box-shadow: inset 0 0 0 1px #ff5a5a;
  }

  .m-more {
    align-self: flex-start;
    padding: 0 5px;
    border: none;
    background: transparent;
    color: #9a9a9a;
    font-size: 0.68rem;
    cursor: pointer;
  }

  .m-more:hover {
    color: #fff;
  }

  .p-scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
  }

  .p-scroll::-webkit-scrollbar {
    width: 8px;
  }
  .p-scroll::-webkit-scrollbar-track {
    background: var(--surface-main, #1e1e1e);
  }
  .p-scroll::-webkit-scrollbar-thumb {
    background: #3a3a3a;
    border-radius: 4px;
  }

  .p-grid {
    position: relative;
    display: grid;
  }

  .gutter {
    position: relative;
  }

  .hour-label {
    position: absolute;
    right: 8px;
    transform: translateY(-50%);
    font-size: 0.62rem;
    color: #6d6d6d;
    white-space: nowrap;
  }

  .cols {
    position: relative;
    display: grid;
    cursor: cell;
    background-image: repeating-linear-gradient(
      to bottom,
      #2a2a2a 0,
      #2a2a2a 1px,
      transparent 1px,
      transparent calc(var(--hour) / 2),
      #232323 calc(var(--hour) / 2),
      #232323 calc(var(--hour) / 2 + 1px),
      transparent calc(var(--hour) / 2 + 1px),
      transparent var(--hour)
    );
  }

  .col {
    position: relative;
    border-left: 1px solid #262626;
    min-width: 0;
  }

  .col.today {
    background: color-mix(in srgb, var(--accent) 5%, transparent);
  }

  .blk {
    position: absolute;
    box-sizing: border-box;
    padding: 3px 6px;
    border-radius: 7px;
    background: color-mix(in srgb, var(--c) 30%, var(--surface-main, #1e1e1e));
    border-left: 3px solid var(--c);
    box-shadow: 0 1px 0 rgba(0, 0, 0, 0.25);
    color: #f4f4f4;
    overflow: hidden;
    cursor: grab;
    transition: box-shadow 0.15s, transform 0.15s;
    z-index: 1;
  }

  .blk:hover {
    box-shadow: 0 0 0 1px var(--c), 0 4px 14px color-mix(in srgb, var(--c) 30%, transparent);
    z-index: 3;
  }

  .blk.dragging {
    cursor: grabbing;
    opacity: 0.85;
    transform: scale(1.02);
    z-index: 5;
    box-shadow: 0 8px 22px rgba(0, 0, 0, 0.5), 0 0 0 1px var(--c);
  }

  .blk-title {
    font-size: 0.76rem;
    font-weight: 600;
    line-height: 1.25;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .blk-emoji {
    margin-right: 3px;
  }

  .blk-note {
    margin-left: 3px;
    font-size: 0.7rem;
  }

  .blk-time {
    font-size: 0.68rem;
    opacity: 0.75;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .blk.short {
    display: flex;
    align-items: center;
    gap: 6px;
    padding-top: 1px;
    padding-bottom: 1px;
  }

  .blk.short .blk-title {
    white-space: nowrap;
  }

  .blk-resize {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 7px;
    cursor: ns-resize;
  }

  .blk.ghost {
    background: color-mix(in srgb, var(--accent) 25%, transparent);
    border: 1px dashed var(--accent);
    border-left-width: 3px;
    pointer-events: none;
    z-index: 4;
  }

  .task-blk {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    background: color-mix(in srgb, var(--c) 14%, var(--surface-main, #1e1e1e));
    border: 1px dashed color-mix(in srgb, var(--c) 70%, transparent);
    border-left: 3px solid var(--c);
  }

  .task-blk.done .blk-title {
    text-decoration: line-through;
    opacity: 0.55;
  }

  .task-blk.overdue {
    border-color: #ff5a5a;
  }

  .task-body {
    min-width: 0;
    flex: 1;
  }

  .task-check {
    flex-shrink: 0;
    width: 14px;
    height: 14px;
    margin-top: 1px;
    padding: 0;
    border-radius: 4px;
    border: 1.5px solid var(--c, var(--accent));
    background: transparent;
    cursor: pointer;
    position: relative;
  }

  .task-check:hover {
    background: color-mix(in srgb, var(--c, var(--accent)) 30%, transparent);
  }

  .task-check.checked {
    background: var(--c, var(--accent));
  }

  .task-check.checked::after {
    content: "";
    position: absolute;
    left: 3.5px;
    top: 0.5px;
    width: 4px;
    height: 8px;
    border: solid #fff;
    border-width: 0 2px 2px 0;
    transform: rotate(45deg);
  }

  .up-check {
    margin-top: 2px;
  }

  .now-line {
    position: absolute;
    left: 0;
    right: 0;
    height: 2px;
    background: #ff4d6b;
    box-shadow: 0 0 6px #ff4d6b;
    z-index: 4;
    pointer-events: none;
  }

  .now-dot {
    position: absolute;
    left: -5px;
    top: -4px;
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: #ff4d6b;
    animation: now-pulse 2s ease-in-out infinite;
  }

  @keyframes now-pulse {
    0%, 100% { box-shadow: 0 0 0 0 rgba(255, 77, 107, 0.6); }
    50% { box-shadow: 0 0 0 5px rgba(255, 77, 107, 0); }
  }

  .pop {
    position: fixed;
    z-index: 100;
    transform: translate(-50%, -50%);
    pointer-events: none;
    font-size: 0.85rem;
    font-weight: 800;
    color: #e6c65c;
    text-shadow: 0 0 6px rgba(0, 0, 0, 0.6);
    animation: pop-up 0.9s ease-out forwards;
  }

  @keyframes pop-up {
    0% { opacity: 0; transform: translate(-50%, -30%) scale(0.7); }
    20% { opacity: 1; transform: translate(-50%, -60%) scale(1.15); }
    100% { opacity: 0; transform: translate(-50%, -180%) scale(1); }
  }

  /* ---- Event editor ---- */
  .modal-overlay {
    position: fixed;
    inset: 0;
    z-index: 60;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(0, 0, 0, 0.55);
    user-select: text;
  }

  .ev-modal {
    position: relative;
    width: 460px;
    max-width: calc(100vw - 32px);
    max-height: calc(100vh - 48px);
    overflow-y: auto;
    box-sizing: border-box;
    padding: 20px 20px 16px;
    border-radius: 14px;
    background: #1f1f1f;
    border: 1px solid #333;
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.55), 0 0 0 1px color-mix(in srgb, var(--c) 25%, transparent);
    color: #e6e6e6;
    outline: none;
  }

  .ev-stripe {
    position: absolute;
    left: 0;
    right: 0;
    top: 0;
    height: 5px;
    background: linear-gradient(90deg, var(--c), color-mix(in srgb, var(--c) 30%, transparent));
  }

  .ev-head {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 10px;
  }

  .ev-emoji-big {
    font-size: 1.6rem;
  }

  .ev-title {
    flex: 1;
    min-width: 0;
    border: none;
    border-bottom: 2px solid #333;
    background: none;
    color: #fff;
    font-size: 1.2rem;
    font-weight: 700;
    padding: 4px 0;
    outline: none;
  }

  .ev-title:focus {
    border-bottom-color: var(--c);
  }

  .ev-emojis {
    display: flex;
    flex-wrap: wrap;
    gap: 3px;
    margin-bottom: 12px;
  }

  .ev-emoji {
    width: 30px;
    height: 30px;
    border: 1px solid transparent;
    border-radius: 8px;
    background: #262626;
    color: #888;
    font-size: 1rem;
    cursor: pointer;
    transition: transform 0.1s;
  }

  .ev-emoji:hover {
    transform: scale(1.12);
  }

  .ev-emoji.active {
    border-color: var(--c);
    background: color-mix(in srgb, var(--c) 22%, #262626);
  }

  .ev-field {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    margin-bottom: 12px;
  }

  .ev-label {
    flex-shrink: 0;
    width: 48px;
    padding-top: 5px;
    font-size: 0.72rem;
    font-weight: 700;
    color: #888;
  }

  .ev-allday {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 0.82rem;
    cursor: pointer;
  }

  .ev-allday input {
    accent-color: var(--c);
  }

  .ev-when {
    display: grid;
    grid-template-columns: 48px 1fr auto;
    align-items: center;
    gap: 8px 10px;
    margin-bottom: 12px;
  }

  .ev-when .ev-label {
    padding-top: 0;
  }

  .ev-when input,
  .ev-link-select {
    box-sizing: border-box;
    padding: 6px 8px;
    border-radius: 7px;
    border: 1px solid #333;
    background: #161616;
    color: #e6e6e6;
    font: inherit;
    font-size: 0.82rem;
    color-scheme: dark;
  }

  .ev-when input:focus,
  .ev-link-select:focus {
    outline: none;
    border-color: var(--c);
  }

  .ev-tags {
    flex: 1;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
  }

  .ev-tag {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 4px 3px 8px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--tc) 22%, #222);
    font-size: 0.76rem;
  }

  .ev-tag-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--tc);
  }

  .ev-tag button {
    border: none;
    background: none;
    color: #aaa;
    cursor: pointer;
    padding: 0 3px;
  }

  .ev-tag-input {
    flex: 1;
    min-width: 90px;
    border: none;
    background: none;
    color: #ddd;
    font-size: 0.82rem;
    padding: 4px 0;
    outline: none;
  }

  .ev-colors {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .ev-swatch {
    width: 22px;
    height: 22px;
    border-radius: 50%;
    border: 2px solid transparent;
    cursor: pointer;
    padding: 0;
    transition: transform 0.1s;
  }

  .ev-swatch:hover {
    transform: scale(1.15);
  }

  .ev-swatch.active {
    border-color: #fff;
    box-shadow: 0 0 0 2px var(--c);
  }

  .ev-swatch.auto {
    color: #fff;
    font-size: 0.62rem;
    font-weight: 800;
  }

  .ev-reminders {
    flex: 1;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }

  .ev-rem-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 4px 3px 9px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--c) 55%, #333);
    background: color-mix(in srgb, var(--c) 14%, #1a1a1a);
    color: #e6e6e6;
    font-size: 0.76rem;
  }

  .ev-rem-x {
    width: 18px;
    height: 18px;
    border: none;
    border-radius: 50%;
    background: transparent;
    color: #aaa;
    font-size: 0.95rem;
    line-height: 1;
    cursor: pointer;
    padding: 0;
  }

  .ev-rem-x:hover {
    background: rgba(255, 255, 255, 0.12);
    color: #fff;
  }

  .ev-rem-none {
    font-size: 0.76rem;
    color: #777;
  }

  .ev-repeat {
    flex: 1;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }

  .ev-rep-text {
    font-size: 0.78rem;
    color: #aaa;
  }

  .ev-link-select.ev-rep-sel {
    flex: 0 0 auto;
    min-width: 0;
    padding: 4px 6px;
    font-size: 0.78rem;
  }

  .ev-rep-num {
    width: 46px;
    box-sizing: border-box;
    padding: 4px 6px;
    border-radius: 7px;
    border: 1px solid #333;
    background: #161616;
    color: #e6e6e6;
    font: inherit;
    font-size: 0.8rem;
    color-scheme: dark;
  }

  .ev-rep-date {
    padding: 3px 6px;
    border-radius: 7px;
    border: 1px solid #333;
    background: #161616;
    color: #e6e6e6;
    font: inherit;
    font-size: 0.78rem;
    color-scheme: dark;
  }

  .ev-rep-days {
    flex-basis: 100%;
    display: flex;
    gap: 4px;
  }

  .ev-rep-day {
    width: 26px;
    height: 26px;
    border-radius: 50%;
    border: 1px solid #3a3a3a;
    background: #1c1c1c;
    color: #bbb;
    font-size: 0.72rem;
    font-weight: 700;
    cursor: pointer;
    padding: 0;
  }

  .ev-rep-day.on {
    background: var(--c);
    border-color: var(--c);
    color: #fff;
  }

  .ev-rep-ends {
    flex-basis: 100%;
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .ev-rem-hint {
    flex-basis: 100%;
    font-size: 0.7rem;
    color: #777;
  }

  .ev-linked {
    flex: 1;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  .ev-note-btn {
    padding: 6px 10px;
    border-radius: 7px;
    border: 1px solid color-mix(in srgb, var(--c) 60%, #333);
    background: color-mix(in srgb, var(--c) 15%, #1a1a1a);
    color: #eee;
    font-size: 0.8rem;
    cursor: pointer;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ev-note-btn:hover {
    background: color-mix(in srgb, var(--c) 28%, #1a1a1a);
  }

  .ev-link-x {
    border: none;
    background: none;
    color: #888;
    font-size: 0.75rem;
    cursor: pointer;
  }

  .ev-link-select {
    flex: 1;
    min-width: 140px;
  }

  .ev-link-select.ev-rem-add {
    flex: 0 0 auto;
    min-width: 0;
    padding: 4px 6px;
    font-size: 0.76rem;
  }

  .ev-desc {
    width: 100%;
    box-sizing: border-box;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid #333;
    background: #161616;
    color: #e6e6e6;
    font: inherit;
    font-size: 0.85rem;
    resize: vertical;
    outline: none;
  }

  .ev-desc:focus {
    border-color: var(--c);
  }

  .ev-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 14px;
  }

  .ev-spacer {
    flex: 1;
  }

  .ev-btn {
    padding: 7px 14px;
    border-radius: 8px;
    border: 1px solid #3a3a3a;
    background: #262626;
    color: #ddd;
    font-size: 0.82rem;
    font-weight: 600;
    cursor: pointer;
  }

  .ev-btn:hover {
    border-color: #555;
  }

  .ev-btn.primary {
    border: none;
    background: var(--accent);
    color: #fff;
  }

  .ev-btn.primary:hover {
    background: var(--accent-hover);
  }

  .ev-btn.danger {
    border: none;
    background: #c62828;
    color: #fff;
  }

  .ev-btn.danger-ghost {
    background: transparent;
    border-color: transparent;
    color: #ff7a7a;
  }

  .ev-btn.danger-ghost:hover {
    border-color: #5a2a2a;
  }
</style>
