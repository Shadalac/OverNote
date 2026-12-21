// Drag-and-drop for stickers (from the sticker book, or peeled off a page).
//
// Plain JS on purpose: components subscribe to the drag state to draw the
// ghost and the trash, and register "surfaces" (the note body, the month
// grid, the week timeline) that stickers can be stuck onto.
//
// A surface is { getEl(): HTMLElement | null, drop(info): boolean } where
// info = { stickerId, clientX, clientY, size, rot, placedId }. Returning
// true means the sticker was stuck down.

import { playStickerSound } from "./sound.js";
import { burst } from "./stickerFx.js";

const listeners = new Set();
let state = {
  active: false,
  sticker: null, // { id, data, w, h }
  x: 0, // pointer position
  y: 0,
  ox: 0, // where the pointer grabbed the sticker (offset from its center)
  oy: 0,
  size: 72,
  rot: 0,
  placedId: null, // set when peeling an already-placed sticker
  corner: "br",
  overTrash: false,
  vx: 0, // smoothed horizontal speed, used to tilt the ghost
};

export function getDndState() {
  return state;
}

export function subscribeDnd(fn) {
  listeners.add(fn);
  fn(state);
  return () => listeners.delete(fn);
}

function set(patch) {
  state = { ...state, ...patch };
  listeners.forEach((f) => f(state));
}

const surfaces = new Set();
export function registerSurface(surface) {
  surfaces.add(surface);
  return () => surfaces.delete(surface);
}

function findSurface(x, y) {
  // never stick through the sticker book / a dialog
  const top = document.elementFromPoint(x, y);
  if (top?.closest?.(".sticker-book, .modal-overlay, .ev-modal, .settings-modal")) return null;
  let best = null;
  let bestArea = Infinity;
  for (const s of surfaces) {
    const el = s.getEl?.();
    if (!el) continue;
    const r = el.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
      const area = r.width * r.height;
      if (area < bestArea) {
        best = s;
        bestArea = area;
      }
    }
  }
  return best;
}

function trashRect() {
  const el = document.getElementById("sticker-trash");
  return el ? el.getBoundingClientRect() : null;
}

function overTrash(x, y) {
  const r = trashRect();
  if (!r) return false;
  const m = 18;
  return x >= r.left - m && x <= r.right + m && y >= r.top - m && y <= r.bottom + m;
}

let session = null;

export function beginStickerDrag({
  sticker,
  event,
  size,
  rot = 0,
  placedId = null,
  corner = "br",
  offset = { x: 0, y: 0 },
  onTrash,
}) {
  if (state.active || !sticker) return;
  session = { sticker, size, rot, placedId, onTrash, lastX: event.clientX, lastT: performance.now() };
  playStickerSound("peel");
  set({
    active: true,
    sticker,
    x: event.clientX,
    y: event.clientY,
    ox: offset.x,
    oy: offset.y,
    size,
    rot,
    placedId,
    corner,
    overTrash: false,
    vx: 0,
  });
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", cancel);
  window.addEventListener("keydown", onKey, true);
}

function onMove(e) {
  if (!session) return;
  const now = performance.now();
  const dt = Math.max(1, now - session.lastT);
  const vx = ((e.clientX - session.lastX) / dt) * 16;
  session.lastX = e.clientX;
  session.lastT = now;
  set({
    x: e.clientX,
    y: e.clientY,
    vx: state.vx * 0.7 + vx * 0.3,
    overTrash: !!session.placedId && overTrash(e.clientX, e.clientY),
  });
}

function finish() {
  window.removeEventListener("pointermove", onMove);
  window.removeEventListener("pointerup", onUp);
  window.removeEventListener("pointercancel", cancel);
  window.removeEventListener("keydown", onKey, true);
  session = null;
  set({ active: false, sticker: null, placedId: null, overTrash: false, vx: 0 });
}

function cancel() {
  finish();
}

function onKey(e) {
  if (e.key === "Escape") {
    e.stopPropagation();
    finish();
  }
}

function onUp(e) {
  const s = session;
  if (!s) return;
  // Peeled sticker released over the trash → throw it away.
  if (s.placedId && overTrash(e.clientX, e.clientY)) {
    const r = trashRect();
    playStickerSound("trash");
    if (r) burst(r.left + r.width / 2, r.top + r.height / 2, { count: 8, dist: 26, quiet: true });
    s.onTrash?.(s.placedId);
    finish();
    return;
  }
  // The sticker's center is where it will land (the pointer grabbed it off-center).
  let cx = e.clientX - state.ox;
  let cy = e.clientY - state.oy;
  let surface = findSurface(cx, cy);
  if (!surface) {
    // the middle is off the page (sticker hanging over an edge) -- use the pointer instead
    surface = findSurface(e.clientX, e.clientY);
    if (surface) {
      cx = e.clientX;
      cy = e.clientY;
    }
  }
  let stuck = false;
  if (surface) {
    stuck = !!surface.drop({
      stickerId: s.sticker.id,
      clientX: cx,
      clientY: cy,
      size: s.size,
      rot: s.rot,
      placedId: s.placedId,
    });
  }
  if (stuck) {
    playStickerSound("stick");
    burst(cx, cy);
  }
  finish();
}
