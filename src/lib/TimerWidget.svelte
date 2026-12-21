<script>
  import { onMount, onDestroy } from "svelte";
  import { getSoundOn, setSoundOn, startRinging, playTone, unlockAudio } from "./sound.js";

  // A floating timer / stopwatch you can drag anywhere. It keeps running
  // when you close the panel (a small pill shows the time left), across tab
  // switches, and even across restarts — everything is stored as
  // timestamps, so nothing drifts. Finishing a countdown chimes, has your
  // Holo-Pet announce it, and pays 1 credit per 5 minutes timed.
  let {
    open = false,
    onSetOpen,
    onEarnCredits,
    onDone,
  } = $props();

  const STATE_KEY = "overnote-timer";
  const POS_KEY = "overnote-timer-pos";
  const PRESETS = [5, 10, 15, 25, 45, 60];

  function load(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v ? { ...fallback, ...JSON.parse(v) } : fallback;
    } catch {
      return fallback;
    }
  }
  function save(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // best-effort
    }
  }

  const saved = load(STATE_KEY, {
    mode: "timer",
    durationMs: 25 * 60000,
    endAt: null,
    remainingMs: 25 * 60000,
    swStartAt: null,
    swElapsedMs: 0,
    laps: [],
  });

  let mode = $state(saved.mode);
  let durationMs = $state(saved.durationMs);
  let endAt = $state(saved.endAt);
  let remainingMs = $state(saved.remainingMs);
  let swStartAt = $state(saved.swStartAt);
  let swElapsedMs = $state(saved.swElapsedMs);
  let laps = $state(saved.laps || []);
  let ringing = $state(false);
  let toast = $state(null);
  let now = $state(Date.now());

  let pos = $state(
    load(POS_KEY, { x: 320, y: Math.max(16, (typeof window !== "undefined" ? window.innerHeight : 700) - 330) })
  );

  function persist() {
    save(STATE_KEY, { mode, durationMs, endAt, remainingMs, swStartAt, swElapsedMs, laps });
  }

  let timerRunning = $derived(endAt !== null);
  let remaining = $derived(timerRunning ? Math.max(0, endAt - now) : remainingMs);
  let swRunning = $derived(swStartAt !== null);
  let elapsed = $derived(swRunning ? swElapsedMs + (now - swStartAt) : swElapsedMs);
  let progress = $derived(durationMs > 0 ? remaining / durationMs : 0);
  let showPill = $derived(!open && (timerRunning || swRunning || ringing));

  let ticker;
  onMount(() => {
    ticker = setInterval(tick, 200);
    tick();
  });
  onDestroy(() => {
    clearInterval(ticker);
    stopChime();
  });

  function tick() {
    now = Date.now();
    if (endAt !== null && now >= endAt) finish();
  }

  // ---- Timer -------------------------------------------------------------
  function setDuration(minutes) {
    durationMs = Math.max(1, Math.min(24 * 60, minutes)) * 60000;
    ringing = false;
    stopChime();
    if (timerRunning) {
      endAt = Date.now() + durationMs;
    } else {
      remainingMs = durationMs;
    }
    persist();
  }

  function adjust(minutes) {
    if (timerRunning) {
      endAt = Math.max(Date.now() + 1000, endAt + minutes * 60000);
      durationMs = Math.max(60000, durationMs + minutes * 60000);
    } else {
      const base = remainingMs > 0 ? remainingMs : durationMs;
      remainingMs = Math.max(60000, base + minutes * 60000);
      durationMs = Math.max(remainingMs, minutes > 0 ? durationMs + minutes * 60000 : remainingMs);
    }
    ringing = false;
    stopChime();
    persist();
  }

  function startTimer() {
    unlockAudio(); // starting is a click, so this is when audio is allowed to wake up
    ringing = false;
    stopChime();
    if (remainingMs <= 0) remainingMs = durationMs;
    endAt = Date.now() + remainingMs;
    persist();
  }

  function pauseTimer() {
    remainingMs = Math.max(0, endAt - Date.now());
    endAt = null;
    persist();
  }

  function resetTimer() {
    endAt = null;
    remainingMs = durationMs;
    ringing = false;
    stopChime();
    persist();
  }

  function finish() {
    endAt = null;
    remainingMs = 0;
    ringing = true;
    persist();
    const minutes = Math.round(durationMs / 60000);
    const earned = Math.floor(minutes / 5);
    if (earned > 0) {
      onEarnCredits?.(earned);
      showToast(`+${earned} credits`);
    }
    onDone?.(`⏰ time's up! (${minutes} min)`);
    playChime();
  }

  function snooze() {
    ringing = false;
    stopChime();
    durationMs = 5 * 60000;
    remainingMs = durationMs;
    startTimer();
  }

  function dismiss() {
    ringing = false;
    stopChime();
    remainingMs = durationMs;
    persist();
  }

  // ---- Stopwatch -----------------------------------------------------------
  function startStopwatch() {
    unlockAudio();
    swStartAt = Date.now();
    persist();
  }
  function pauseStopwatch() {
    swElapsedMs = swElapsedMs + (Date.now() - swStartAt);
    swStartAt = null;
    persist();
  }
  function resetStopwatch() {
    swStartAt = null;
    swElapsedMs = 0;
    laps = [];
    persist();
  }
  function lap() {
    laps = [elapsed, ...laps].slice(0, 20);
    persist();
  }

  function setMode(m) {
    mode = m;
    persist();
  }

  // ---- Formatting ------------------------------------------------------------
  const pad = (n) => String(n).padStart(2, "0");
  function fmt(ms, tenths = false) {
    const total = tenths ? Math.floor(ms / 100) : Math.ceil(ms / 1000);
    const t = tenths ? Math.floor(total / 10) : total;
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const s = t % 60;
    const base = h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
    return tenths ? `${base}.${total % 10}` : base;
  }

  function showToast(text) {
    toast = text;
    setTimeout(() => (toast = null), 2200);
  }

  // ---- Chime (synthesized — see sound.js) ----------------------------------
  let soundOn = $state(getSoundOn());
  let stopRing = null;

  function playChime() {
    stopChime();
    stopRing = startRinging("timer", 4, 1400);
  }

  function stopChime() {
    if (stopRing) stopRing();
    stopRing = null;
  }

  function toggleSound() {
    soundOn = !soundOn;
    setSoundOn(soundOn);
    if (soundOn) playTone("soft", { force: true }); // little preview
    else stopChime();
  }

  // ---- Dragging the panel ------------------------------------------------------
  function clampPos(x, y, w = 260, h = 300) {
    return {
      x: Math.max(8, Math.min(window.innerWidth - w - 8, x)),
      y: Math.max(8, Math.min(window.innerHeight - h - 8, y)),
    };
  }

  function startDrag(e, el) {
    if (e.button !== 0 || e.target.closest("button")) return;
    e.preventDefault();
    const rect = el.getBoundingClientRect();
    const dx = e.clientX - rect.left;
    const dy = e.clientY - rect.top;
    let moved = false;
    const move = (ev) => {
      moved = true;
      pos = clampPos(ev.clientX - dx, ev.clientY - dy, rect.width, rect.height);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      if (moved) save(POS_KEY, pos);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  let panelEl = $state(null);
  let pillEl = $state(null);
  const R = 52;
  const C = 2 * Math.PI * R;
</script>

{#if open}
  <div
    class="timer-panel"
    class:ringing
    bind:this={panelEl}
    style="left: {pos.x}px; top: {pos.y}px"
    role="dialog"
    aria-label="Timer"
  >
    <div class="tp-head" role="presentation" onpointerdown={(e) => startDrag(e, panelEl)}>
      <div class="tp-seg">
        <button class:active={mode === "timer"} onclick={() => setMode("timer")}>Timer</button>
        <button class:active={mode === "stopwatch"} onclick={() => setMode("stopwatch")}>Stopwatch</button>
      </div>
      <div class="tp-head-btns">
        <button
          class="tp-icon"
          class:muted={!soundOn}
          title={soundOn ? "Sound on — click to mute" : "Sound off — click to turn on"}
          aria-pressed={soundOn}
          onclick={toggleSound}
        >{soundOn ? "🔔" : "🔕"}</button>
        <button class="tp-icon" title="Hide (keeps running)" onclick={() => onSetOpen?.(false)}>—</button>
      </div>
    </div>

    {#if mode === "timer"}
      <div class="tp-ring">
        <svg viewBox="0 0 120 120" width="132" height="132">
          <circle cx="60" cy="60" r={R} class="ring-bg" />
          <circle
            cx="60"
            cy="60"
            r={R}
            class="ring-fg"
            class:running={timerRunning}
            stroke-dasharray={C}
            stroke-dashoffset={C * (1 - progress)}
          />
        </svg>
        <div class="tp-time">
          {#if ringing}
            <span class="tp-done">Time's up!</span>
          {:else}
            <span class="tp-digits">{fmt(remaining)}</span>
            <span class="tp-sub">{timerRunning ? "running" : remainingMs < durationMs ? "paused" : `${Math.round(durationMs / 60000)} min`}</span>
          {/if}
        </div>
      </div>

      {#if ringing}
        <div class="tp-actions">
          <button class="tp-btn" onclick={snooze}>+5 min</button>
          <button class="tp-btn primary" onclick={dismiss}>Done 🎉</button>
        </div>
      {:else}
        <div class="tp-presets">
          {#each PRESETS as m}
            <button
              class="tp-chip"
              class:active={durationMs === m * 60000}
              onclick={() => setDuration(m)}
            >{m}m</button>
          {/each}
        </div>
        <div class="tp-adjust">
          <button class="tp-chip" onclick={() => adjust(-1)} title="1 minute less">−1</button>
          <button class="tp-chip" onclick={() => adjust(1)} title="1 minute more">+1</button>
          <button class="tp-chip" onclick={() => adjust(5)} title="5 minutes more">+5</button>
        </div>
        <div class="tp-actions">
          <button class="tp-btn" onclick={resetTimer}>Reset</button>
          {#if timerRunning}
            <button class="tp-btn primary" onclick={pauseTimer}>Pause</button>
          {:else}
            <button class="tp-btn primary" onclick={startTimer}>{remainingMs < durationMs && remainingMs > 0 ? "Resume" : "Start"}</button>
          {/if}
        </div>
      {/if}
    {:else}
      <div class="tp-stopwatch">
        <span class="tp-digits big">{fmt(elapsed, true)}</span>
      </div>
      <div class="tp-actions">
        {#if swRunning}
          <button class="tp-btn" onclick={lap}>Lap</button>
          <button class="tp-btn primary" onclick={pauseStopwatch}>Pause</button>
        {:else}
          <button class="tp-btn" onclick={resetStopwatch}>Reset</button>
          <button class="tp-btn primary" onclick={startStopwatch}>{swElapsedMs > 0 ? "Resume" : "Start"}</button>
        {/if}
      </div>
      {#if laps.length}
        <ol class="tp-laps">
          {#each laps as l, i}
            <li><span>Lap {laps.length - i}</span><span>{fmt(l, true)}</span></li>
          {/each}
        </ol>
      {/if}
    {/if}

    {#if toast}
      <span class="tp-toast">{toast}</span>
    {/if}
  </div>
{:else if showPill}
  <button
    class="timer-pill"
    class:ringing
    bind:this={pillEl}
    style="left: {pos.x}px; top: {pos.y}px"
    title="Open timer"
    onpointerdown={(e) => startDrag(e, pillEl)}
    onclick={() => onSetOpen?.(true)}
  >
    ⏱
    {#if ringing}
      Time's up!
    {:else if timerRunning}
      {fmt(remaining)}
    {:else}
      {fmt(elapsed)}
    {/if}
  </button>
{/if}

<style>
  .timer-panel {
    position: fixed;
    z-index: 40;
    width: 260px;
    box-sizing: border-box;
    padding: 10px 14px 14px;
    border-radius: 16px;
    border: 1px solid color-mix(in srgb, var(--accent, #0f8983) 45%, #333);
    background: #1b1b1b;
    box-shadow: 0 14px 40px rgba(0, 0, 0, 0.55);
    color: #e6e6e6;
    user-select: none;
  }

  .timer-panel.ringing {
    animation: tp-shake 0.6s ease-in-out infinite;
    border-color: var(--accent, #0f8983);
  }

  @keyframes tp-shake {
    0%, 100% { transform: rotate(0deg); }
    25% { transform: rotate(-1.5deg); }
    75% { transform: rotate(1.5deg); }
  }

  .tp-head {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 8px;
    cursor: grab;
  }

  .tp-head:active {
    cursor: grabbing;
  }

  .tp-seg {
    flex: 1;
    display: flex;
    padding: 2px;
    border-radius: 8px;
    background: #252525;
  }

  .tp-seg button {
    flex: 1;
    padding: 4px 0;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: #999;
    font-size: 0.74rem;
    font-weight: 600;
    cursor: pointer;
  }

  .tp-seg button.active {
    background: var(--accent-bg, #2f2f2f);
    color: var(--accent-text, #fff);
  }

  .tp-icon {
    width: 26px;
    height: 26px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: #999;
    cursor: pointer;
  }

  .tp-head-btns {
    display: flex;
    gap: 2px;
    align-items: center;
  }

  .tp-icon.muted {
    opacity: 0.55;
  }

  .tp-icon:hover {
    background: #2a2a2a;
    color: #fff;
  }

  .tp-ring {
    position: relative;
    display: flex;
    justify-content: center;
    margin: 4px 0 10px;
  }

  .tp-ring svg {
    transform: rotate(-90deg);
  }

  .ring-bg {
    fill: none;
    stroke: #2a2a2a;
    stroke-width: 7;
  }

  .ring-fg {
    fill: none;
    stroke: var(--accent, #0f8983);
    stroke-width: 7;
    stroke-linecap: round;
    transition: stroke-dashoffset 0.25s linear;
  }

  .ring-fg.running {
    filter: drop-shadow(0 0 4px color-mix(in srgb, var(--accent, #0f8983) 70%, transparent));
  }

  .tp-time {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
  }

  .tp-digits {
    font-size: 1.7rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    letter-spacing: 0.02em;
  }

  .tp-digits.big {
    font-size: 2.1rem;
  }

  .tp-sub {
    font-size: 0.66rem;
    color: #888;
    text-transform: uppercase;
    letter-spacing: 0.08em;
  }

  .tp-done {
    font-size: 1.05rem;
    font-weight: 800;
    color: var(--accent-text, #fff);
    animation: tp-pop 0.8s ease-in-out infinite alternate;
  }

  @keyframes tp-pop {
    from { transform: scale(1); }
    to { transform: scale(1.12); }
  }

  .tp-presets,
  .tp-adjust {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 4px;
    margin-bottom: 6px;
  }

  .tp-chip {
    min-width: 34px;
    padding: 4px 7px;
    border-radius: 999px;
    border: 1px solid #333;
    background: #232323;
    color: #ccc;
    font-size: 0.72rem;
    font-weight: 600;
    cursor: pointer;
  }

  .tp-chip:hover {
    border-color: var(--accent, #555);
  }

  .tp-chip.active {
    background: var(--accent-bg, #2f2f2f);
    border-color: var(--accent, #555);
    color: var(--accent-text, #fff);
  }

  .tp-actions {
    display: flex;
    gap: 8px;
    margin-top: 8px;
  }

  .tp-btn {
    flex: 1;
    padding: 8px 0;
    border-radius: 9px;
    border: 1px solid #333;
    background: #262626;
    color: #ddd;
    font-size: 0.82rem;
    font-weight: 700;
    cursor: pointer;
  }

  .tp-btn.primary {
    border: none;
    background: var(--accent, #0f8983);
    color: #fff;
  }

  .tp-btn.primary:hover {
    background: var(--accent-hover, #0c6f6a);
  }

  .tp-stopwatch {
    display: flex;
    justify-content: center;
    padding: 26px 0 18px;
  }

  .tp-laps {
    list-style: none;
    margin: 10px 0 0;
    padding: 0;
    max-height: 110px;
    overflow-y: auto;
    font-size: 0.74rem;
    font-variant-numeric: tabular-nums;
  }

  .tp-laps li {
    display: flex;
    justify-content: space-between;
    padding: 3px 2px;
    border-bottom: 1px solid #262626;
    color: #bbb;
  }

  .tp-toast {
    position: absolute;
    top: -12px;
    right: 12px;
    padding: 3px 8px;
    border-radius: 999px;
    background: #e6c65c;
    color: #1a1a1a;
    font-size: 0.72rem;
    font-weight: 800;
    animation: tp-toast 2.2s ease forwards;
  }

  @keyframes tp-toast {
    0% { opacity: 0; transform: translateY(6px); }
    15% { opacity: 1; transform: translateY(0); }
    80% { opacity: 1; }
    100% { opacity: 0; transform: translateY(-8px); }
  }

  .timer-pill {
    position: fixed;
    z-index: 40;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 7px 12px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--accent, #0f8983) 55%, #333);
    background: #1b1b1b;
    color: #eee;
    font-size: 0.85rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45);
    cursor: pointer;
    user-select: none;
  }

  .timer-pill.ringing {
    background: var(--accent, #0f8983);
    color: #fff;
    animation: tp-shake 0.6s ease-in-out infinite;
  }
</style>
