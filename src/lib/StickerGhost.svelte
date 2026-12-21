<script>
  import { onMount } from "svelte";
  import { subscribeDnd, getDndState } from "./stickerDnd.js";
  import { boxFor, foldShapes } from "./stickerFx.js";

  // The sticker that follows your pointer while you drag one (with its corner
  // peeled back), and the trash can that slides up — only while you're
  // dragging a sticker that's already stuck somewhere.
  let s = $state(getDndState());
  let fold = $state(0);
  let raf = 0;

  function startFold() {
    cancelAnimationFrame(raf);
    const t0 = performance.now();
    const tick = (t) => {
      const k = Math.min(1, (t - t0) / 200);
      fold = 0.36 * (1 - Math.pow(1 - k, 3));
      if (k < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
  }

  onMount(() => {
    const off = subscribeDnd((st) => {
      const was = s.active;
      s = st;
      if (st.active && !was) startFold();
      if (!st.active) {
        cancelAnimationFrame(raf);
        fold = 0;
      }
    });
    return () => {
      off();
      cancelAnimationFrame(raf);
    };
  });

  let box = $derived(s.sticker ? boxFor(s.sticker, s.size) : { w: 0, h: 0 });
  let shapes = $derived(foldShapes(s.corner, box.w, box.h, fold * Math.min(box.w, box.h)));
  let tilt = $derived(Math.max(-16, Math.min(16, s.vx * 1.3)));
</script>

{#if s.active && s.sticker}
  <div
    class="ghost"
    class:over-trash={s.overTrash}
    style="left: {s.x - s.ox}px; top: {s.y - s.oy}px; width: {box.w}px; height: {box.h}px; transform: translate(-50%, -50%) rotate({s.rot + tilt}deg) scale({s.overTrash ? 0.55 : 1.12});"
  >
    <img src={s.sticker.data} alt="" draggable="false" style="clip-path: {shapes.img}" />
    <div class="flap" style="clip-path: {shapes.flap}"></div>
  </div>

  {#if s.placedId}
    <div id="sticker-trash" class="trash" class:hot={s.overTrash} aria-hidden="true">
      <svg viewBox="0 0 48 48" width="44" height="44" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
        <g class="lid">
          <path d="M9 12h30" />
          <path d="M19 12V8h10v4" />
        </g>
        <path d="M12 16l2 24a3 3 0 0 0 3 3h14a3 3 0 0 0 3-3l2-24" />
        <path d="M20 22v14M28 22v14" />
      </svg>
    </div>
  {/if}
{/if}

<style>
  .ghost {
    position: fixed;
    z-index: 450;
    pointer-events: none;
    filter: drop-shadow(0 10px 8px rgba(0, 0, 0, 0.5));
    transition: transform 70ms linear;
    will-change: transform, left, top;
  }

  .ghost.over-trash {
    transition: transform 140ms ease-out;
  }

  .ghost img {
    display: block;
    width: 100%;
    height: 100%;
    user-select: none;
  }

  /* the back of the peeled-up corner: plain white sticker paper */
  .flap {
    position: absolute;
    inset: 0;
    background: linear-gradient(135deg, #ffffff 0%, #e4e4e4 55%, #c9c9c9 100%);
  }

  .trash {
    position: fixed;
    left: 50%;
    bottom: 26px;
    z-index: 440;
    width: 76px;
    height: 76px;
    margin-left: -38px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    background: rgba(30, 30, 30, 0.92);
    border: 2px solid #5a5a5a;
    color: #cfcfcf;
    pointer-events: none;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
    animation: trash-in 0.22s cubic-bezier(0.2, 1.3, 0.4, 1);
    transition: transform 0.12s, background 0.12s, border-color 0.12s, color 0.12s;
  }

  .trash.hot {
    transform: scale(1.22);
    background: #7a1f1f;
    border-color: #ff6b6b;
    color: #fff;
  }

  .trash .lid {
    transform-origin: 9px 12px;
    transition: transform 0.15s;
  }

  .trash.hot .lid {
    transform: rotate(-24deg) translateY(-2px);
  }

  @keyframes trash-in {
    from {
      transform: translateY(70px) scale(0.6);
      opacity: 0;
    }
    to {
      transform: translateY(0) scale(1);
      opacity: 1;
    }
  }
</style>
