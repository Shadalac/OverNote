<script>
  import { onMount } from "svelte";
  import { beginStickerDrag, subscribeDnd, getDndState } from "./stickerDnd.js";
  import { boxFor } from "./stickerFx.js";
  import { playStickerSound } from "./sound.js";
  import { burst } from "./stickerFx.js";

  // Draws the stickers stuck onto one surface (the note body, the month grid
  // or the week timeline). The parent decides where each one goes by giving
  // it CSS `left` / `top`; this component handles the peel, the snap, the
  // little size/rotate bar, and throwing away.
  //
  // items: [{ id, stickerId, data, w, h, left, top, size, rot }]
  let {
    items = [],
    freshId = null,
    fill = false, // true: the layer covers its whole parent; false: a zero-height strip at the top
    refWidth = 0, // if set, stickers scale with the layer: size is for a layer this wide
    onResize,
    onRotate,
    onRemove,
  } = $props();

  let dnd = $state(getDndState());
  let selectedId = $state(null);
  let layerEl = $state(null);
  let layerWidth = $state(0);
  let scale = $derived(refWidth && layerWidth ? Math.min(2.5, Math.max(0.4, layerWidth / refWidth)) : 1);

  onMount(() => {
    const off = subscribeDnd((st) => (dnd = st));
    let ro = null;
    if (layerEl && typeof ResizeObserver !== "undefined") {
      layerWidth = layerEl.offsetWidth;
      ro = new ResizeObserver(() => (layerWidth = layerEl.offsetWidth));
      ro.observe(layerEl);
    }
    const onDown = (e) => {
      if (selectedId === null) return;
      if (!e.target.closest?.(".stk-item, .stk-bar")) selectedId = null;
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => {
      ro?.disconnect();
      off();
      window.removeEventListener("pointerdown", onDown, true);
    };
  });

  function handlePointerDown(e, item) {
    if (e.button !== 0) return;
    e.stopPropagation(); // the note / planner underneath shouldn't react
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    const rect = e.currentTarget.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const corner = (e.clientY < cy ? "t" : "b") + (e.clientX < cx ? "l" : "r");
    const offset = { x: e.clientX - cx, y: e.clientY - cy };
    let moved = false;

    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
    const move = (ev) => {
      if (moved || Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
      moved = true;
      cleanup();
      selectedId = null;
      beginStickerDrag({
        sticker: { id: item.stickerId, data: item.data, w: item.w, h: item.h },
        event: ev,
        size: item.size * scale,
        rot: item.rot,
        placedId: item.id,
        corner,
        offset,
        onTrash: (id) => onRemove?.(id),
      });
    };
    const up = () => {
      cleanup();
      if (!moved) selectedId = selectedId === item.id ? null : item.id;
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }

  function discard(item, e) {
    const r = e.currentTarget.getBoundingClientRect();
    playStickerSound("trash");
    burst(r.left + r.width / 2, r.top + r.height / 2, { count: 8, dist: 26, quiet: true });
    selectedId = null;
    onRemove?.(item.id);
  }

  let selected = $derived(items.find((i) => i.id === selectedId) || null);
</script>

<div class="stk-layer" class:fill bind:this={layerEl}>
  {#each items as item (item.id)}
    {@const box = boxFor(item, item.size * scale)}
    <div
      class="stk-item"
      class:fresh={item.id === freshId}
      class:selected={item.id === selectedId}
      class:peeled={dnd.active && dnd.placedId === item.id}
      style="left: {item.left}; top: {item.top}; width: {box.w}px; height: {box.h}px; --rot: {item.rot}deg;"
      role="presentation"
      onpointerdown={(e) => handlePointerDown(e, item)}
    >
      <img src={item.data} alt="" draggable="false" />
    </div>
  {/each}

  {#if selected}
    {@const sb = boxFor(selected, selected.size * scale)}
    <div
      class="stk-bar"
      role="toolbar"
      aria-label="Sticker"
      style="left: {selected.left}; top: {selected.top}; --lift: {sb.h / 2 + 12}px;"
    >
      <button type="button" title="Smaller" onclick={() => onResize?.(selected.id, 0.85)}>−</button>
      <button type="button" title="Bigger" onclick={() => onResize?.(selected.id, 1.18)}>+</button>
      <button type="button" title="Rotate left" onclick={() => onRotate?.(selected.id, -15)}>⟲</button>
      <button type="button" title="Rotate right" onclick={() => onRotate?.(selected.id, 15)}>⟳</button>
      <button type="button" class="stk-del" title="Throw away" onclick={(e) => discard(selected, e)}>🗑</button>
    </div>
  {/if}
</div>

<style>
  .stk-layer {
    position: absolute;
    left: 0;
    top: 0;
    width: 100%;
    height: 0;
    overflow: visible;
    pointer-events: none;
    z-index: 30;
  }

  .stk-layer.fill {
    height: 100%;
  }

  .stk-item {
    position: absolute;
    pointer-events: auto;
    cursor: grab;
    transform: translate(-50%, -50%) rotate(var(--rot, 0deg));
    filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.4));
    touch-action: none;
    user-select: none;
  }

  .stk-item img {
    display: block;
    width: 100%;
    height: 100%;
    pointer-events: none;
  }

  .stk-item:hover {
    filter: drop-shadow(0 2px 4px rgba(0, 0, 0, 0.5)) brightness(1.04);
  }

  .stk-item.selected {
    outline: 2px dashed color-mix(in srgb, var(--accent, #0f8983) 80%, #fff);
    outline-offset: 3px;
    border-radius: 6px;
  }

  /* while it's peeled off and in your hand, the spot it came from is empty */
  .stk-item.peeled {
    opacity: 0;
  }

  /* the "stick" snap: lands a little big, squashes, settles */
  .stk-item.fresh {
    animation: stk-snap 0.34s cubic-bezier(0.2, 0.9, 0.3, 1.2);
  }

  @keyframes stk-snap {
    0% {
      transform: translate(-50%, -50%) rotate(var(--rot, 0deg)) scale(1.35);
      filter: drop-shadow(0 12px 10px rgba(0, 0, 0, 0.5));
    }
    55% {
      transform: translate(-50%, -50%) rotate(var(--rot, 0deg)) scale(0.9);
      filter: drop-shadow(0 0 1px rgba(0, 0, 0, 0.5));
    }
    78% {
      transform: translate(-50%, -50%) rotate(var(--rot, 0deg)) scale(1.05);
    }
    100% {
      transform: translate(-50%, -50%) rotate(var(--rot, 0deg)) scale(1);
    }
  }

  .stk-bar {
    position: absolute;
    pointer-events: auto;
    transform: translate(-50%, calc(-100% - var(--lift, 40px)));
    display: flex;
    gap: 2px;
    padding: 3px;
    border-radius: 9px;
    background: #1d1d1d;
    border: 1px solid #3a3a3a;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.5);
    z-index: 5;
  }

  .stk-bar button {
    width: 26px;
    height: 26px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: #ddd;
    font-size: 0.95rem;
    cursor: pointer;
    padding: 0;
  }

  .stk-bar button:hover {
    background: #2d2d2d;
    color: #fff;
  }

  .stk-bar .stk-del:hover {
    background: #5a1f1f;
  }
</style>
