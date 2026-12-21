// Sticker helpers: turning an image into a die-cut sticker, sizing, and the
// little burst of lines that shoots out when a sticker is stuck down.

const MAX_SIDE = 256; // stored stickers are at most this many px on the long side

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Couldn't read that image"));
    img.src = src;
  });
}

/**
 * Turns any image (PNG with transparency works best) into a sticker:
 * trims the empty border, scales it down, and adds a white die-cut outline.
 * Returns { data, w, h } where data is a PNG data URL.
 */
export async function makeSticker(srcDataUrl, { outline = true } = {}) {
  const img = await loadImage(srcDataUrl);
  let sw = img.naturalWidth;
  let sh = img.naturalHeight;
  if (!sw || !sh) throw new Error("That image is empty");

  // work at a manageable size first (keeps the trim scan fast)
  const pre = Math.min(1, 640 / Math.max(sw, sh));
  const pw = Math.max(1, Math.round(sw * pre));
  const ph = Math.max(1, Math.round(sh * pre));
  const c0 = document.createElement("canvas");
  c0.width = pw;
  c0.height = ph;
  const x0 = c0.getContext("2d", { willReadFrequently: true });
  x0.drawImage(img, 0, 0, pw, ph);

  // bounding box of everything that isn't (nearly) transparent
  const { data } = x0.getImageData(0, 0, pw, ph);
  let minX = pw;
  let minY = ph;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      if (data[(y * pw + x) * 4 + 3] > 12) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) throw new Error("That image looks completely transparent");
  const cw = maxX - minX + 1;
  const ch = maxY - minY + 1;

  const pad = outline ? Math.max(3, Math.round(MAX_SIDE * 0.03)) : 1;
  const fit = (MAX_SIDE - pad * 2) / Math.max(cw, ch);
  const s = Math.min(fit, 2); // shrink big images; never blow small ones up past 2x
  const iw = Math.max(1, Math.round(cw * s));
  const ih = Math.max(1, Math.round(ch * s));
  const W = iw + pad * 2;
  const H = ih + pad * 2;

  // the trimmed image on its own canvas
  const c1 = document.createElement("canvas");
  c1.width = iw;
  c1.height = ih;
  const x1 = c1.getContext("2d");
  x1.imageSmoothingQuality = "high";
  x1.drawImage(c0, minX, minY, cw, ch, 0, 0, iw, ih);

  const out = document.createElement("canvas");
  out.width = W;
  out.height = H;
  const ctx = out.getContext("2d");
  ctx.imageSmoothingQuality = "high";

  if (outline) {
    // white silhouette of the image…
    const sil = document.createElement("canvas");
    sil.width = iw;
    sil.height = ih;
    const sx = sil.getContext("2d");
    sx.drawImage(c1, 0, 0);
    sx.globalCompositeOperation = "source-in";
    sx.fillStyle = "#ffffff";
    sx.fillRect(0, 0, iw, ih);
    // …stamped around in a ring (and a smaller one to fill the gaps) to grow the border
    const r = pad - 1;
    for (const radius of [r, r * 0.66, r * 0.33]) {
      const steps = Math.max(12, Math.round(radius * 8));
      for (let i = 0; i < steps; i++) {
        const a = (i / steps) * Math.PI * 2;
        ctx.drawImage(sil, pad + Math.cos(a) * radius, pad + Math.sin(a) * radius);
      }
    }
  }
  ctx.drawImage(c1, pad, pad);

  return { data: out.toDataURL("image/png"), w: W, h: H };
}

/** Pixel box for a sticker whose longest side is `size`. */
export function boxFor(sticker, size) {
  const w = sticker?.w || 1;
  const h = sticker?.h || 1;
  return w >= h
    ? { w: size, h: Math.max(1, (size * h) / w) }
    : { w: Math.max(1, (size * w) / h), h: size };
}

/** Clip paths for a sticker with one corner peeled back by `f` px. */
export function foldShapes(corner, w, h, f) {
  const F = Math.max(0, Math.min(f, Math.min(w, h) * 0.9));
  const px = (n) => `${n.toFixed(1)}px`;
  const poly = (pts) => `polygon(${pts.map(([x, y]) => `${px(x)} ${px(y)}`).join(", ")})`;
  switch (corner) {
    case "tl":
      return {
        img: poly([[F, 0], [w, 0], [w, h], [0, h], [0, F]]),
        flap: poly([[F, 0], [0, F], [F, F]]),
      };
    case "tr":
      return {
        img: poly([[0, 0], [w - F, 0], [w, F], [w, h], [0, h]]),
        flap: poly([[w - F, 0], [w, F], [w - F, F]]),
      };
    case "bl":
      return {
        img: poly([[0, 0], [w, 0], [w, h], [F, h], [0, h - F]]),
        flap: poly([[F, h], [0, h - F], [F, h - F]]),
      };
    default:
      return {
        img: poly([[0, 0], [w, 0], [w, h - F], [w - F, h], [0, h]]),
        flap: poly([[w - F, h], [w, h - F], [w - F, h - F]]),
      };
  }
}

function cssAccent() {
  try {
    return (
      getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#ffd84d"
    );
  } catch {
    return "#ffd84d";
  }
}

/** The "stuck!" effect: short lines shoot out from (x, y) plus a quick ring. */
export function burst(x, y, { count = 12, dist = 40, quiet = false } = {}) {
  if (typeof document === "undefined") return;
  const accent = cssAccent();
  const colors = quiet ? ["#bbbbbb", "#888888"] : ["#ffffff", accent, "#ffd84d"];
  const layer = document.createElement("div");
  layer.style.cssText =
    "position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;z-index:500;";
  document.body.appendChild(layer);

  const jitter = Math.random() * 360;
  for (let i = 0; i < count; i++) {
    const deg = jitter + (i / count) * 360 + (Math.random() - 0.5) * 10;
    const len = 9 + Math.random() * 9;
    const line = document.createElement("div");
    line.style.cssText = `position:absolute;left:${x}px;top:${y}px;width:3px;height:${len}px;margin:${-len / 2}px 0 0 -1.5px;border-radius:2px;background:${colors[i % colors.length]};opacity:0;`;
    layer.appendChild(line);
    const d0 = 12;
    const d1 = dist * (0.8 + Math.random() * 0.5);
    line.animate(
      [
        { transform: `rotate(${deg}deg) translateY(${-d0}px) scaleY(0.3)`, opacity: 1 },
        { transform: `rotate(${deg}deg) translateY(${-(d0 + d1) / 2}px) scaleY(1.1)`, opacity: 1, offset: 0.45 },
        { transform: `rotate(${deg}deg) translateY(${-d1}px) scaleY(0.2)`, opacity: 0 },
      ],
      { duration: 380 + Math.random() * 120, easing: "cubic-bezier(.15,.8,.3,1)", fill: "forwards" }
    );
  }

  const ring = document.createElement("div");
  ring.style.cssText = `position:absolute;left:${x}px;top:${y}px;width:36px;height:36px;margin:-18px 0 0 -18px;border-radius:50%;border:2px solid ${quiet ? "#aaaaaa" : "#ffffff"};opacity:0;`;
  layer.appendChild(ring);
  ring.animate(
    [
      { transform: "scale(0.3)", opacity: 0.9 },
      { transform: "scale(1.7)", opacity: 0 },
    ],
    { duration: 360, easing: "ease-out", fill: "forwards" }
  );

  setTimeout(() => layer.remove(), 650);
}
