import Database from "@tauri-apps/plugin-sql";
import { normalizeRecur, parseRecurJson, parseSkipDates } from "./recurrence.js";

// The schema is created here (rather than only in the Rust-side migration)
// so the app works the same in `tauri dev` and after a fresh install, and
// so it's easy to see the shape of the data in one place.
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- pinned/pin_order are on the notes table (not a separate table) since
  -- every note has at most one pin state and this keeps ORDER BY simple.

  CREATE TABLE IF NOT EXISTS templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );

  -- Small key/value store for app-wide gamification state (credits,
  -- unlocked themes, owned/visible pets) — global, not per-note, so it
  -- doesn't belong as columns on the notes table.
  CREATE TABLE IF NOT EXISTS app_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- Planner events. start_at/end_at are LOCAL wall-clock strings
  -- ("YYYY-MM-DDTHH:MM"), not UTC, so a 3pm event stays at 3pm. An all-day
  -- event uses T00:00 on its first and last day (end_at is inclusive).
  -- tags uses the same comma-separated format as notes, so the two share
  -- one tag list and one set of tag colors. color is '' to follow the
  -- first tag's color. reminders is a JSON array of "minutes before".
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL DEFAULT '',
    start_at TEXT NOT NULL,
    end_at TEXT NOT NULL,
    all_day INTEGER NOT NULL DEFAULT 0,
    color TEXT NOT NULL DEFAULT '',
    emoji TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    note_id INTEGER,
    reminders TEXT NOT NULL DEFAULT '[15]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- The sticker book: each sticker is a processed PNG data URL (die-cut
  -- outline already baked in), w/h are its pixel size so layouts know its
  -- shape. sticker_placements are where stickers are stuck down: kind is
  -- "note" (scope = note id, x = fraction of the note's width, y = pixels
  -- from the top of the note), "month" (scope = day, x/y = fractions of
  -- that day's cell) or "time" (scope = day, x = fraction of the column,
  -- y = fraction of the 24 hours).
  CREATE TABLE IF NOT EXISTS stickers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL DEFAULT '',
    data TEXT NOT NULL,
    w INTEGER NOT NULL DEFAULT 0,
    h INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sticker_placements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sticker_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    scope TEXT NOT NULL,
    x REAL NOT NULL,
    y REAL NOT NULL,
    size REAL NOT NULL DEFAULT 72,
    rot REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  -- Images placed in notes. The note body only stores a short
  -- "-!IMG <id> <width>" line, so bodies (and search, previews, templates)
  -- stay small; the picture itself lives here as a data URL.
  CREATE TABLE IF NOT EXISTS images (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`;

let dbPromise = null;

// Lazily opens (and migrates) the sqlite file. Tauri resolves "sqlite:notes.db"
// to a file inside the OS's per-app data directory, so this works unchanged
// on Windows and on Linux/the Pi.
function getDb() {
  if (!dbPromise) {
    dbPromise = Database.load("sqlite:notes.db").then(async (db) => {
      await db.execute(SCHEMA);
      await addTagsColumnIfMissing(db);
      await addEarnedItemIdsColumnIfMissing(db);
      await addPinColumnsIfMissing(db);
      await addEventRecurColumnsIfMissing(db);
      return db;
    });
  }
  return dbPromise;
}

// CREATE TABLE IF NOT EXISTS only helps on a brand-new database. Anyone who
// already had notes before this feature existed has a `notes` table with no
// `tags` column, so add it in place without touching their existing rows.
async function addTagsColumnIfMissing(db) {
  const columns = await db.select("PRAGMA table_info(notes)");
  const hasTags = columns.some((c) => c.name === "tags");
  if (!hasTags) {
    await db.execute("ALTER TABLE notes ADD COLUMN tags TEXT NOT NULL DEFAULT ''");
  }
}

// Same idea, for the gamification feature: a comma-separated list of
// checklist-item ids that have already earned their one-time credit on
// this note, so a checkbox never pays out twice.
async function addEarnedItemIdsColumnIfMissing(db) {
  const columns = await db.select("PRAGMA table_info(notes)");
  const hasCol = columns.some((c) => c.name === "earned_item_ids");
  if (!hasCol) {
    await db.execute(
      "ALTER TABLE notes ADD COLUMN earned_item_ids TEXT NOT NULL DEFAULT ''"
    );
  }
}

// Same idea, for pinning: which notes are pinned to the top of the sidebar,
// and what order they appear in within that pinned group (lower = earlier).
// Unpinned notes keep pin_order at 0 — it's meaningless for them since the
// ORDER BY below only uses it to break ties among pinned rows.
async function addPinColumnsIfMissing(db) {
  const columns = await db.select("PRAGMA table_info(notes)");
  if (!columns.some((c) => c.name === "pinned")) {
    await db.execute("ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.some((c) => c.name === "pin_order")) {
    await db.execute("ALTER TABLE notes ADD COLUMN pin_order INTEGER NOT NULL DEFAULT 0");
  }
}

// Repeating events: `recur` is a JSON rule ('' = does not repeat) and
// `skip_dates` lists single occurrences deleted from a series
// (comma-separated YYYY-MM-DD). See recurrence.js.
async function addEventRecurColumnsIfMissing(db) {
  const columns = await db.select("PRAGMA table_info(events)");
  if (!columns.some((c) => c.name === "recur")) {
    await db.execute("ALTER TABLE events ADD COLUMN recur TEXT NOT NULL DEFAULT ''");
  }
  if (!columns.some((c) => c.name === "skip_dates")) {
    await db.execute("ALTER TABLE events ADD COLUMN skip_dates TEXT NOT NULL DEFAULT ''");
  }
}

export async function listNotes() {
  const db = await getDb();
  return db.select(
    "SELECT id, title, body, tags, earned_item_ids, pinned, pin_order, created_at, updated_at FROM notes ORDER BY pinned DESC, pin_order ASC, updated_at DESC"
  );
}

export async function createNote() {
  const db = await getDb();
  const now = new Date().toISOString();
  const result = await db.execute(
    "INSERT INTO notes (title, body, tags, earned_item_ids, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)",
    ["Untitled note", "", "", "", now, now]
  );
  return result.lastInsertId;
}

export async function updateNote(id, title, body, tags, earnedItemIds = "") {
  const db = await getDb();
  const now = new Date().toISOString();
  await db.execute(
    "UPDATE notes SET title = $1, body = $2, tags = $3, earned_item_ids = $4, updated_at = $5 WHERE id = $6",
    [title, body, tags, earnedItemIds, now, id]
  );
}

// Creates a note with content already filled in (used by the Planner's
// "Meeting notes" button, which starts the note titled after the event).
export async function createNoteWith(title, body, tags) {
  const db = await getDb();
  const now = new Date().toISOString();
  const result = await db.execute(
    "INSERT INTO notes (title, body, tags, earned_item_ids, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)",
    [title || "Untitled note", body || "", tags || "", "", now, now]
  );
  return result.lastInsertId;
}

export async function deleteNote(id) {
  const db = await getDb();
  await db.execute("DELETE FROM notes WHERE id = $1", [id]);
  // An event linked to this note just loses the link, not the event.
  await db.execute("UPDATE events SET note_id = NULL WHERE note_id = $1", [id]);
  // Stickers stuck on the note go with it.
  await db.execute("DELETE FROM sticker_placements WHERE kind = 'note' AND scope = $1", [String(id)]);
}

// ---- Note images ----------------------------------------------------------

export async function saveImage(dataUrl) {
  const db = await getDb();
  const result = await db.execute(
    "INSERT INTO images (data, created_at) VALUES ($1, $2)",
    [dataUrl, new Date().toISOString()]
  );
  return result.lastInsertId;
}

export async function getImage(id) {
  const db = await getDb();
  const rows = await db.select("SELECT data FROM images WHERE id = $1", [id]);
  return rows[0]?.data ?? null;
}

// Deletes images no note or template points at anymore (an image block
// that was removed, or a deleted note). Run once at startup, when every
// edit has already been saved.
export async function cleanupOrphanImages() {
  const db = await getDb();
  const used = new Set();
  for (const table of ["notes", "templates"]) {
    const rows = await db.select(`SELECT body FROM ${table} WHERE body LIKE '%-!IMG %'`);
    for (const row of rows) {
      for (const m of row.body.matchAll(/^-!IMG (\d+)/gm)) used.add(Number(m[1]));
    }
  }
  const all = await db.select("SELECT id FROM images");
  for (const { id } of all) {
    if (!used.has(Number(id))) await db.execute("DELETE FROM images WHERE id = $1", [id]);
  }
}

// ---- Planner events -------------------------------------------------------

function eventFromRow(row) {
  let reminders = [15];
  try {
    const parsed = JSON.parse(row.reminders);
    if (Array.isArray(parsed)) reminders = parsed;
  } catch {
    // keep the default
  }
  return {
    ...row,
    all_day: !!row.all_day,
    reminders,
    recur: parseRecurJson(row.recur),
    skip_dates: parseSkipDates(row.skip_dates),
  };
}

export async function listEvents() {
  const db = await getDb();
  const rows = await db.select("SELECT * FROM events ORDER BY start_at ASC");
  return rows.map(eventFromRow);
}

// Inserts a new event (no id) or updates an existing one; returns its id.
export async function saveEvent(ev) {
  const db = await getDb();
  const now = new Date().toISOString();
  const recurRule = ev.recur ? normalizeRecur(ev.recur) : null;
  const recurJson = recurRule ? JSON.stringify(recurRule) : "";
  const params = [
    ev.title || "",
    ev.start_at,
    ev.end_at,
    ev.all_day ? 1 : 0,
    ev.color || "",
    ev.emoji || "",
    ev.tags || "",
    ev.description || "",
    ev.note_id ?? null,
    JSON.stringify(Array.isArray(ev.reminders) ? ev.reminders : [15]),
    recurJson,
    (ev.skip_dates || []).join(","),
  ];
  if (ev.id) {
    await db.execute(
      "UPDATE events SET title = $1, start_at = $2, end_at = $3, all_day = $4, color = $5, emoji = $6, tags = $7, description = $8, note_id = $9, reminders = $10, recur = $11, skip_dates = $12, updated_at = $13 WHERE id = $14",
      [...params, now, ev.id]
    );
    return ev.id;
  }
  const result = await db.execute(
    "INSERT INTO events (title, start_at, end_at, all_day, color, emoji, tags, description, note_id, reminders, recur, skip_dates, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)",
    [...params, now, now]
  );
  return result.lastInsertId;
}

export async function deleteEvent(id) {
  const db = await getDb();
  await db.execute("DELETE FROM events WHERE id = $1", [id]);
}

// ---- Pinning ------------------------------------------------------------

// Pinning puts a note at the end of the pinned group (highest pin_order so
// far + 1) rather than the front, so newly-pinned notes don't jump ahead of
// ones the user already arranged by hand. Unpinning just clears both fields.
export async function setNotePinned(id, pinned) {
  const db = await getDb();
  if (pinned) {
    const rows = await db.select(
      "SELECT COALESCE(MAX(pin_order), 0) as maxOrder FROM notes WHERE pinned = 1"
    );
    const nextOrder = (rows[0]?.maxOrder ?? 0) + 1;
    await db.execute("UPDATE notes SET pinned = 1, pin_order = $1 WHERE id = $2", [
      nextOrder,
      id,
    ]);
  } else {
    await db.execute("UPDATE notes SET pinned = 0, pin_order = 0 WHERE id = $1", [id]);
  }
}

// Persists a full drag-and-drop reorder of the pinned group: `orderedIds` is
// every currently-pinned note's id, top to bottom, exactly as the user left
// it in the sidebar.
export async function reorderPinnedNotes(orderedIds) {
  const db = await getDb();
  for (let i = 0; i < orderedIds.length; i++) {
    await db.execute("UPDATE notes SET pin_order = $1 WHERE id = $2", [i + 1, orderedIds[i]]);
  }
}

// ---- Templates ------------------------------------------------------------
//
// A template is just a saved (title, body, tags) triple under a name the
// user picks, used to stamp out new notes that already have the same
// checklist groups/structure filled in.

export async function listTemplates() {
  const db = await getDb();
  return db.select(
    "SELECT id, name, title, body, tags, created_at FROM templates ORDER BY name COLLATE NOCASE ASC"
  );
}

export async function createTemplate(name, title, body, tags) {
  const db = await getDb();
  const now = new Date().toISOString();
  await db.execute(
    "INSERT INTO templates (name, title, body, tags, created_at) VALUES ($1, $2, $3, $4, $5)",
    [name, title, body, tags, now]
  );
}

export async function deleteTemplate(id) {
  const db = await getDb();
  await db.execute("DELETE FROM templates WHERE id = $1", [id]);
}

export async function renameTemplate(id, name) {
  const db = await getDb();
  await db.execute("UPDATE templates SET name = $1 WHERE id = $2", [name, id]);
}

// Creates a brand-new note by copying a template's saved content.
export async function createNoteFromTemplate(templateId) {
  const db = await getDb();
  const rows = await db.select(
    "SELECT title, body, tags FROM templates WHERE id = $1",
    [templateId]
  );
  const tpl = rows[0];
  const now = new Date().toISOString();
  const result = await db.execute(
    "INSERT INTO notes (title, body, tags, earned_item_ids, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)",
    [tpl?.title ?? "Untitled note", tpl?.body ?? "", tpl?.tags ?? "", "", now, now]
  );
  return result.lastInsertId;
}

// ---- Gamification: credits, unlocked themes, owned/visible pets -------
//
// A tiny key/value store. Each key's value is JSON-encoded so callers get
// back real numbers/arrays/booleans, not strings to parse themselves.

const APP_STATE_DEFAULTS = {
  credits: 0,
  unlockedThemes: ["default"],
  ownedPets: [],
  // Only one Holo-Pet shows at a time, in its own frame — this is that
  // pet's id (null once you own pets but haven't picked one, in which case
  // the UI just falls back to the first owned pet).
  activePetId: null,
  petsWindowVisible: true,
  // User-created pets (name + their own uploaded image), bought via the
  // Store's "Create a custom pet" flow — each entry is a full pet object
  // (id, name, gifUrl, kind, sayings), not just a bare id like ownedPets,
  // since there's no static catalog entry for App/NoteEditor to look one
  // up in.
  customPets: [],
  // One color per tag, app-wide (lowercased tag -> "#rrggbb"). A tag with
  // no entry here uses a stable default from planner.js's TAG_PALETTE.
  tagColors: {},
  // Holo-Pet needs, per pet id: { fedAt, playedAt } (ISO times). A pet gets
  // hungry / wants to play once enough time has passed since the last one.
  petNeeds: {},
};

export async function getAppState() {
  const db = await getDb();
  const rows = await db.select("SELECT key, value FROM app_state");
  const state = { ...APP_STATE_DEFAULTS };
  for (const row of rows) {
    try {
      state[row.key] = JSON.parse(row.value);
    } catch {
      // Ignore a corrupted row rather than let it break the whole app —
      // that key just falls back to its default.
    }
  }
  return state;
}

// Merges `partial` into the stored state, one row per key. Callers pass
// only the keys that changed (e.g. { credits: 260 }).
export async function setAppState(partial) {
  const db = await getDb();
  for (const [key, value] of Object.entries(partial)) {
    await db.execute(
      "INSERT INTO app_state (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [key, JSON.stringify(value)]
    );
  }
}

// ---- Tags -------------------------------------------------------------
//
// Tags aren't a separate table — they're just a comma-separated string on
// each note — so renaming or deleting one everywhere means walking every
// note that has it and rewriting that note's tags field.

function splitTags(tagString) {
  return (tagString || "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

// Notes and Planner events share one tag list, so renaming or deleting a
// tag rewrites both tables.
const TAGGED_TABLES = ["notes", "events"];

export async function renameTagEverywhere(oldTag, newTag) {
  const db = await getDb();
  for (const table of TAGGED_TABLES) {
    const rows = await db.select(`SELECT id, tags FROM ${table} WHERE tags != ''`);
    for (const row of rows) {
      const tags = splitTags(row.tags);
      if (!tags.some((t) => t.toLowerCase() === oldTag.toLowerCase())) continue;
      const renamed = tags.map((t) => (t.toLowerCase() === oldTag.toLowerCase() ? newTag : t));
      // De-dupe in case the new name collides with a tag already on this row.
      const deduped = [...new Set(renamed)];
      await db.execute(`UPDATE ${table} SET tags = $1 WHERE id = $2`, [deduped.join(","), row.id]);
    }
  }
}

export async function deleteTagEverywhere(tag) {
  const db = await getDb();
  for (const table of TAGGED_TABLES) {
    const rows = await db.select(`SELECT id, tags FROM ${table} WHERE tags != ''`);
    for (const row of rows) {
      const tags = splitTags(row.tags);
      if (!tags.some((t) => t.toLowerCase() === tag.toLowerCase())) continue;
      const remaining = tags.filter((t) => t.toLowerCase() !== tag.toLowerCase());
      await db.execute(`UPDATE ${table} SET tags = $1 WHERE id = $2`, [remaining.join(","), row.id]);
    }
  }
}


// ---- Stickers ---------------------------------------------------------------

export async function listStickers() {
  const db = await getDb();
  return db.select("SELECT id, name, data, w, h FROM stickers ORDER BY id ASC");
}

export async function addSticker({ name, data, w, h }) {
  const db = await getDb();
  const result = await db.execute(
    "INSERT INTO stickers (name, data, w, h, created_at) VALUES ($1, $2, $3, $4, $5)",
    [name || "", data, Math.round(w || 0), Math.round(h || 0), new Date().toISOString()]
  );
  return result.lastInsertId;
}

// Deleting a sticker from the book also peels every copy of it off the pages.
export async function deleteSticker(id) {
  const db = await getDb();
  await db.execute("DELETE FROM sticker_placements WHERE sticker_id = $1", [id]);
  await db.execute("DELETE FROM stickers WHERE id = $1", [id]);
}

export async function listPlacements() {
  const db = await getDb();
  return db.select(
    "SELECT id, sticker_id, kind, scope, x, y, size, rot FROM sticker_placements ORDER BY id ASC"
  );
}

export async function addPlacement(p) {
  const db = await getDb();
  const result = await db.execute(
    "INSERT INTO sticker_placements (sticker_id, kind, scope, x, y, size, rot, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    [p.sticker_id, p.kind, String(p.scope), p.x, p.y, p.size ?? 72, p.rot ?? 0, new Date().toISOString()]
  );
  return result.lastInsertId;
}

export async function updatePlacement(id, p) {
  const db = await getDb();
  await db.execute(
    "UPDATE sticker_placements SET kind = $1, scope = $2, x = $3, y = $4, size = $5, rot = $6 WHERE id = $7",
    [p.kind, String(p.scope), p.x, p.y, p.size, p.rot, id]
  );
}

export async function deletePlacement(id) {
  const db = await getDb();
  await db.execute("DELETE FROM sticker_placements WHERE id = $1", [id]);
}
