<script>
  import { onMount, onDestroy } from "svelte";
  import { whenLabel } from "./reminders.js";
  import { formatTime } from "./planner.js";

  // The pop-up cards for event / task reminders (top-right of the window).
  // Cards stay until you snooze or dismiss them. `colorFor(alert)` gives the
  // card's accent (the event's own color, else its first tag's color).
  let { alerts = [], colorFor, offsetTop = 14, onSnooze, onDismiss, onOpen, onDismissAll } = $props();

  const MAX_VISIBLE = 4;
  const SNOOZES = [
    { m: 5, label: "5 min" },
    { m: 15, label: "15 min" },
    { m: 60, label: "1 hr" },
  ];

  let now = $state(Date.now());
  let ticker;
  onMount(() => {
    ticker = setInterval(() => (now = Date.now()), 15000);
  });
  onDestroy(() => clearInterval(ticker));

  let visible = $derived(alerts.slice(-MAX_VISIBLE).reverse());
  let hiddenCount = $derived(Math.max(0, alerts.length - MAX_VISIBLE));

  function clock(a) {
    return a.allDay ? "All day" : formatTime(new Date(a.startMs));
  }
</script>

{#if alerts.length}
  <div class="rt-stack" role="region" aria-label="Reminders" style:top="{offsetTop}px">
    {#each visible as a (a.key + ":" + a.firedAt)}
      <div class="rt-card" style:--c={colorFor?.(a) || "var(--accent, #0f8983)"}>
        <div class="rt-bar"></div>
        <div class="rt-body">
          <div class="rt-top">
            <span class="rt-emoji">{a.emoji || (a.kind === "task" ? "✅" : "🔔")}</span>
            <div class="rt-text">
              <div class="rt-title" title={a.title}>{a.title}</div>
              <div class="rt-when">
                <strong>{whenLabel(a, now)}</strong> · {clock(a)}{a.kind === "task" ? " · task" : ""}
              </div>
            </div>
            <button class="rt-x" title="Dismiss" aria-label="Dismiss" onclick={() => onDismiss?.(a)}>×</button>
          </div>
          <div class="rt-actions">
            <span class="rt-snooze-label">Snooze</span>
            {#each SNOOZES as s}
              <button class="rt-chip" onclick={() => onSnooze?.(a, s.m)}>{s.label}</button>
            {/each}
            <span class="rt-spacer"></span>
            <button class="rt-open" onclick={() => onOpen?.(a)}>
              {a.kind === "task" ? "Open note" : "Open"}
            </button>
          </div>
        </div>
      </div>
    {/each}
    {#if hiddenCount > 0}
      <div class="rt-more">+{hiddenCount} more waiting</div>
    {/if}
    {#if alerts.length > 1}
      <button class="rt-clear" onclick={() => onDismissAll?.()}>Dismiss all</button>
    {/if}
  </div>
{/if}

<style>
  .rt-stack {
    position: fixed;
    top: 14px;
    right: 14px;
    z-index: 70;
    width: 320px;
    max-width: calc(100vw - 28px);
    display: flex;
    flex-direction: column;
    gap: 8px;
    pointer-events: none;
  }

  .rt-card {
    pointer-events: auto;
    display: flex;
    overflow: hidden;
    border-radius: 12px;
    border: 1px solid color-mix(in srgb, var(--c) 55%, #333);
    background: #1b1b1b;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(0, 0, 0, 0.3);
    color: #e6e6e6;
    animation: rt-in 0.28s cubic-bezier(0.2, 1.2, 0.4, 1);
  }

  @keyframes rt-in {
    from {
      transform: translateX(40px);
      opacity: 0;
    }
    to {
      transform: translateX(0);
      opacity: 1;
    }
  }

  .rt-bar {
    width: 6px;
    flex-shrink: 0;
    background: var(--c);
  }

  .rt-body {
    flex: 1;
    min-width: 0;
    padding: 10px 10px 9px 12px;
    background: linear-gradient(90deg, color-mix(in srgb, var(--c) 14%, transparent), transparent 70%);
  }

  .rt-top {
    display: flex;
    align-items: flex-start;
    gap: 9px;
  }

  .rt-emoji {
    font-size: 1.5rem;
    line-height: 1.1;
    animation: rt-wiggle 0.9s ease-in-out 0.3s 2;
  }

  @keyframes rt-wiggle {
    0%,
    100% {
      transform: rotate(0);
    }
    25% {
      transform: rotate(-14deg);
    }
    75% {
      transform: rotate(14deg);
    }
  }

  .rt-text {
    flex: 1;
    min-width: 0;
  }

  .rt-title {
    font-size: 0.92rem;
    font-weight: 700;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .rt-when {
    font-size: 0.74rem;
    color: #a8a8a8;
    margin-top: 2px;
  }

  .rt-when strong {
    color: var(--c);
    font-weight: 700;
  }

  .rt-x {
    border: none;
    background: transparent;
    color: #888;
    font-size: 1.2rem;
    line-height: 1;
    cursor: pointer;
    padding: 0 2px;
  }

  .rt-x:hover {
    color: #fff;
  }

  .rt-actions {
    display: flex;
    align-items: center;
    gap: 5px;
    margin-top: 9px;
  }

  .rt-snooze-label {
    font-size: 0.68rem;
    color: #888;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    margin-right: 2px;
  }

  .rt-chip {
    padding: 3px 8px;
    border-radius: 999px;
    border: 1px solid #3a3a3a;
    background: #242424;
    color: #ccc;
    font-size: 0.72rem;
    cursor: pointer;
  }

  .rt-chip:hover {
    border-color: var(--c);
    color: #fff;
  }

  .rt-spacer {
    flex: 1;
  }

  .rt-open {
    padding: 4px 11px;
    border-radius: 7px;
    border: none;
    background: var(--c);
    color: #fff;
    font-size: 0.76rem;
    font-weight: 700;
    cursor: pointer;
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.35);
  }

  .rt-open:hover {
    filter: brightness(1.12);
  }

  .rt-more {
    pointer-events: auto;
    align-self: flex-end;
    padding: 3px 10px;
    border-radius: 999px;
    background: #242424;
    border: 1px solid #333;
    color: #aaa;
    font-size: 0.72rem;
  }

  .rt-clear {
    pointer-events: auto;
    align-self: flex-end;
    padding: 4px 11px;
    border-radius: 7px;
    border: 1px solid #3a3a3a;
    background: #1f1f1f;
    color: #bbb;
    font-size: 0.74rem;
    cursor: pointer;
  }

  .rt-clear:hover {
    color: #fff;
    border-color: #666;
  }
</style>
