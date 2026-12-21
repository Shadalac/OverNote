// Shared sticker state (the book, where stickers are stuck, whether the book
// is open) plus the actions that change it. Components read the stores with
// the usual $store syntax; nothing here needs props threaded through App.
import { writable, get } from "svelte/store";
import {
  listStickers,
  addSticker,
  deleteSticker,
  listPlacements,
  addPlacement,
  updatePlacement,
  deletePlacement,
} from "./db.js";
import { makeSticker } from "./stickerFx.js";

export const stickerBook = writable([]); // [{ id, name, data, w, h }]
export const placements = writable([]); // [{ id, sticker_id, kind, scope, x, y, size, rot }]
export const bookOpen = writable(false);
export const freshPlacementId = writable(null); // the one that just snapped on (plays its snap animation)

export const DEFAULT_SIZE = { note: 96, month: 52, time: 56 };

const OUTLINE_KEY = "overnote-sticker-outline";
export function getOutlinePref() {
  try {
    return localStorage.getItem(OUTLINE_KEY) !== "0";
  } catch {
    return true;
  }
}
export function setOutlinePref(on) {
  try {
    localStorage.setItem(OUTLINE_KEY, on ? "1" : "0");
  } catch {
    // best-effort
  }
}

export async function loadStickers() {
  try {
    const [book, places] = await Promise.all([listStickers(), listPlacements()]);
    stickerBook.set(book);
    placements.set(places);
  } catch {
    // the book is a nice-to-have; the app works without it
  }
}

export function toggleBook() {
  bookOpen.update((v) => !v);
}

// Turns image data URLs into stickers and adds them to the book.
// Returns { added, failed }.
export async function addStickersFromImages(items) {
  let added = 0;
  let failed = 0;
  const outline = getOutlinePref();
  for (const { dataUrl, name } of items) {
    try {
      const made = await makeSticker(dataUrl, { outline });
      await addSticker({ name, data: made.data, w: made.w, h: made.h });
      added++;
    } catch {
      failed++;
    }
  }
  await loadStickers();
  return { added, failed };
}

export async function removeFromBook(stickerId) {
  await deleteSticker(stickerId);
  await loadStickers();
}

// A fresh little tilt (up to 8 degrees either way) every time a sticker is stuck down.
function randomTilt() {
  return Math.round((Math.random() * 2 - 1) * 8 * 10) / 10;
}

function nextTempId() {
  return -Date.now() - Math.floor(Math.random() * 1000);
}

// A sticker was stuck down (new from the book, or a placed one moved).
// `where` = { kind, scope, x, y }. Updates the screen right away, then saves.
export function stickDown(info, where) {
  if (info.placedId) {
    const existing = get(placements).find((p) => p.id === info.placedId);
    if (!existing) return false;
    const moved = { ...existing, ...where, rot: randomTilt() };
    placements.update((list) => list.map((p) => (p.id === info.placedId ? moved : p)));
    freshPlacementId.set(info.placedId);
    updatePlacement(info.placedId, moved).catch(() => loadStickers());
    return true;
  }
  const size = DEFAULT_SIZE[where.kind] || 72;
  const temp = {
    id: nextTempId(),
    sticker_id: info.stickerId,
    kind: where.kind,
    scope: String(where.scope),
    x: where.x,
    y: where.y,
    size,
    rot: randomTilt(),
  };
  placements.update((list) => [...list, temp]);
  freshPlacementId.set(temp.id);
  addPlacement(temp)
    .then((realId) => {
      placements.update((list) => list.map((p) => (p.id === temp.id ? { ...p, id: realId } : p)));
      if (get(freshPlacementId) === temp.id) freshPlacementId.set(realId);
    })
    .catch(() => loadStickers());
  return true;
}

export function changePlacement(id, patch) {
  const existing = get(placements).find((p) => p.id === id);
  if (!existing) return;
  const next = { ...existing, ...patch };
  placements.update((list) => list.map((p) => (p.id === id ? next : p)));
  if (id > 0) updatePlacement(id, next).catch(() => loadStickers());
}

export function removePlacement(id) {
  placements.update((list) => list.filter((p) => p.id !== id));
  if (id > 0) deletePlacement(id).catch(() => loadStickers());
}

// ---- Sharing a book -----------------------------------------------------------
export function buildBookFile(stickers) {
  return JSON.stringify(
    {
      app: "OverNote",
      type: "sticker-book",
      version: 1,
      stickers: stickers.map((s) => ({ name: s.name || "", data: s.data, w: s.w, h: s.h })),
    },
    null,
    0
  );
}

const IMAGE_URL_RE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;

// Reads a shared book. Returns { added, skipped, failed }; stickers already in
// your book (same picture) are skipped, so importing twice is harmless.
export async function importBookFile(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("That doesn't look like a sticker book file.");
  }
  if (!parsed || parsed.type !== "sticker-book" || !Array.isArray(parsed.stickers)) {
    throw new Error("That doesn't look like a sticker book file.");
  }
  const have = new Set(get(stickerBook).map((s) => s.data));
  let added = 0;
  let skipped = 0;
  let failed = 0;
  for (const item of parsed.stickers.slice(0, 500)) {
    const data = item?.data;
    if (typeof data !== "string" || !IMAGE_URL_RE.test(data) || data.length > 6_000_000) {
      failed++;
      continue;
    }
    if (have.has(data)) {
      skipped++;
      continue;
    }
    try {
      const dims = await measure(data);
      await addSticker({ name: String(item.name || "").slice(0, 80), data, w: dims.w, h: dims.h });
      have.add(data);
      added++;
    } catch {
      failed++;
    }
  }
  await loadStickers();
  return { added, skipped, failed };
}

function measure(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
    img.onerror = () => reject(new Error("bad image"));
    img.src = src;
  });
}
