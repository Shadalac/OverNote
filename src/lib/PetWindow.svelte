<script>
  import {
    PET_CREDITS,
    HUNGRY_AFTER_MS,
    BORED_AFTER_MS,
    PET_NEED_BONUS,
    NEED_SAYINGS,
  } from "./gamification.js";
  import { onDestroy, untrack } from "svelte";

  // Renders the "Holo-Pets" square frame pinned to the bottom-right of the
  // app. Lives in App.svelte (not NoteEditor) so it survives note switches
  // and stays visible even with no note selected.
  //
  // Only one pet shows at a time, in its own square frame — left/right
  // arrows switch which owned pet is active when you own more than one.
  // Clicking the pet pets it; the 🍖/🧸 buttons feed it or play with it.
  // All three do the same thing underneath — a little bounce, a sparkle
  // burst, a floating emoji, and a small credit (see interact() below) —
  // just with a different saying category and floating emoji each.
  //
  // Each pet is drawn as a small hand-built CSS/SVG animation by default
  // (fully offline, zero bundled assets). A pet whose catalog entry has a
  // `gifUrl` renders that image instead — so dropping in a real GIF later
  // needs no changes here, just setting `gifUrl` in gamification.js.
  let {
    ownedPets = [],
    activePetId = null,
    windowVisible = true,
    onSetActivePet,
    onToggleWindow,
    onEarnCredits,
    // { [petId]: { fedAt, playedAt } } — when each pet was last fed/played
    // with (persisted by App), which is what makes it hungry or bored.
    petNeeds = {},
    onPetCare,
    // { id, text } — something the pet should say right now (e.g. the
    // timer finishing). A new id makes it speak.
    announcement = null,
  } = $props();

  // ---- Needs: hungry / wants to play --------------------------------------
  let nowTick = $state(Date.now());
  const needTicker = setInterval(() => (nowTick = Date.now()), 20000);

  function needsFor(pet) {
    const entry = pet ? petNeeds?.[pet.id] : null;
    if (!entry) return { hungry: false, bored: false, food: 1, fun: 1 };
    const sinceFed = nowTick - (Date.parse(entry.fedAt) || nowTick);
    const sincePlay = nowTick - (Date.parse(entry.playedAt) || nowTick);
    return {
      hungry: sinceFed >= HUNGRY_AFTER_MS,
      bored: sincePlay >= BORED_AFTER_MS,
      food: Math.max(0, Math.min(1, 1 - sinceFed / HUNGRY_AFTER_MS)),
      fun: Math.max(0, Math.min(1, 1 - sincePlay / BORED_AFTER_MS)),
    };
  }

  let activeIndex = $derived.by(() => {
    const i = ownedPets.findIndex((p) => p.id === activePetId);
    return i === -1 ? 0 : i;
  });
  let currentPet = $derived(ownedPets[activeIndex] ?? null);
  let needs = $derived(needsFor(currentPet));
  // Any owned pet asking for something — shown on the collapsed dock button
  // so you notice even with the pet hidden.
  let anyNeedIcon = $derived.by(() => {
    const all = ownedPets.map(needsFor);
    if (all.some((n) => n.hungry)) return "🍖";
    if (all.some((n) => n.bored)) return "🧸";
    return null;
  });

  function step(delta) {
    if (ownedPets.length === 0) return;
    const next = (activeIndex + delta + ownedPets.length) % ownedPets.length;
    onSetActivePet?.(ownedPets[next].id);
    // The bubble was that pet's line — clear it rather than leave it
    // floating over whichever pet you just switched to.
    clearTimeout(speechTimer);
    speech = "";
  }

  // ---- Petting/feeding/playing: a bounce on the frame, plus floaters +
  // sparkles that spawn and remove themselves once their animation
  // finishes. Spamming any of these is fine on purpose — every single
  // interaction earns its credit, no cooldown. ----
  let petting = $state(false);
  let floaters = $state([]); // {id, emoji, dx, delay} — 💗 when pet, 🍖 when fed, 🧸 when played with
  let sparkles = $state([]);
  let creditPops = $state([]);
  let fxSeq = 0;

  // What the pet is currently saying. `currentPet.sayings` is either a
  // flat array (every built-in pet — the same lines work for any
  // occasion) or, for a custom pet, an object of { idle, pet, fed, played }
  // arrays the user wrote themselves. A category with nothing written for
  // it falls back to that pet's "idle" lines rather than staying silent.
  let speech = $state("");
  let speechTimer;

  function linesFor(category) {
    const s = currentPet?.sayings;
    if (category === "hungry" || category === "bored") {
      if (s && !Array.isArray(s) && s[category]?.length) return s[category];
      if (currentPet?.needSayings?.[category]?.length) return currentPet.needSayings[category];
      return NEED_SAYINGS[category];
    }
    if (!s) return [];
    if (Array.isArray(s)) return s;
    return s[category]?.length ? s[category] : s.idle ?? [];
  }

  // ---- Custom pet images: a mood ("idle"/"hungry"/"playful") plus a random
  // frame within that mood's uploaded set, re-rolled every 2-7s so even a
  // pet sitting there not being interacted with still looks alive. Feeding
  // or playing switches the mood for a few seconds, then it drifts back to
  // idle on its own. ----
  // A short-lived mood from an interaction (playing → "playful" for a few
  // seconds); otherwise the pet shows how it feels: its hungry art while
  // hungry, playful art while it wants to play, idle art when content.
  let transientMood = $state(null);
  let petMood = $derived(
    transientMood ?? (needs.hungry ? "hungry" : needs.bored ? "playful" : "idle")
  );
  let frameIndex = $state(0);
  let frameTimer;
  let moodRevertTimer;

  function imagesFor(mood) {
    const imgs = currentPet?.images;
    if (!imgs) return [];
    return imgs[mood]?.length ? imgs[mood] : imgs.idle ?? [];
  }

  let currentFrame = $derived.by(() => {
    const frames = imagesFor(petMood);
    if (frames.length === 0) return null;
    return frames[frameIndex % frames.length];
  });

  function scheduleFrameChange() {
    clearTimeout(frameTimer);
    const frames = imagesFor(petMood);
    if (frames.length <= 1) return; // nothing to cycle to
    const delay = 2000 + Math.random() * 5000; // 2-7s
    frameTimer = setTimeout(() => {
      // Pick a different frame than the current one when there's a choice,
      // so it reads as "changed" rather than occasionally reappearing as
      // the same picture.
      let next = Math.floor(Math.random() * frames.length);
      if (frames.length > 1 && next === frameIndex % frames.length) {
        next = (next + 1) % frames.length;
      }
      frameIndex = next;
      scheduleFrameChange();
    }, delay);
  }

  function setMood(mood, revertAfterMs = null) {
    transientMood = mood;
    frameIndex = 0;
    clearTimeout(moodRevertTimer);
    if (revertAfterMs) {
      moodRevertTimer = setTimeout(() => {
        transientMood = null;
        frameIndex = 0;
        scheduleFrameChange();
      }, revertAfterMs);
    }
    scheduleFrameChange();
  }

  function sayRandomLine(category = "idle") {
    const lines = linesFor(category);
    if (!lines || lines.length === 0) return;
    say(lines[Math.floor(Math.random() * lines.length)], category === "hungry" || category === "bored" ? 3200 : 1800);
  }

  function say(text, ms = 1800) {
    speech = text;
    clearTimeout(speechTimer);
    speechTimer = setTimeout(() => {
      speech = "";
    }, ms);
  }

  // ---- Idle chatter: pets say something on their own now and then, not
  // just when interacted with, so the frame feels alive even when you're
  // not clicking on it. Re-armed on a new random delay after every line
  // (its own or one triggered by petting/feeding/playing), and restarted
  // whenever the active pet or the frame's visibility changes.
  let idleTimer;

  function scheduleIdleSpeech() {
    clearTimeout(idleTimer);
    if (!currentPet || !windowVisible) return;
    // A pet that wants something asks about it instead of idle chatter.
    // untrack: reading needs here must not make the calling effect re-run
    // (and reset this timer) every time the needs clock ticks.
    const needy = untrack(() => needs.hungry || needs.bored);
    const delay = needy
      ? 30000 + Math.random() * 25000 // ~30-55s
      : 9000 + Math.random() * 14000; // ~9-23s
    idleTimer = setTimeout(() => {
      sayRandomLine(needs.hungry ? "hungry" : needs.bored ? "bored" : "idle");
      scheduleIdleSpeech();
    }, delay);
  }

  $effect(() => {
    // Reading these makes the effect re-run (and reschedule) whenever the
    // active pet or the dock's visibility changes.
    currentPet;
    windowVisible;
    scheduleIdleSpeech();
    return () => clearTimeout(idleTimer);
  });

  $effect(() => {
    // Switching pets (via the arrows, a new purchase, etc.) resets back to
    // the idle mood/frame rather than carrying over whatever the previous
    // pet happened to be showing, and (re)starts frame cycling for
    // whichever pet is now active.
    currentPet;
    // Only a pet switch should re-run this — not a mood change (which would
    // cut a "playful" moment short by resetting it right away).
    untrack(() => {
      clearTimeout(moodRevertTimer);
      transientMood = null;
      frameIndex = 0;
      scheduleFrameChange();
    });
    return () => clearTimeout(frameTimer);
  });

  // When the mood itself changes (getting hungry, playtime, back to idle),
  // restart frame cycling for that mood's own set of pictures.
  $effect(() => {
    petMood;
    untrack(() => {
      frameIndex = 0;
      scheduleFrameChange();
    });
  });

  // The moment a pet becomes hungry or bored, it says so right away (and
  // bounces), rather than waiting for its next chatter slot.
  let prevHungry = false;
  let prevBored = false;
  let prevNeedPetId = null;
  $effect(() => {
    const h = needs.hungry;
    const b = needs.bored;
    const id = currentPet?.id ?? null;
    const switched = id !== prevNeedPetId;
    const becameHungry = h && (!prevHungry || switched);
    const becameBored = b && (!prevBored || switched);
    prevHungry = h;
    prevBored = b;
    prevNeedPetId = id;
    if (!windowVisible || !currentPet) return;
    if (becameHungry || becameBored) {
      sayRandomLine(becameHungry ? "hungry" : "bored");
      bounce();
    }
  });

  // Something the app wants the pet to announce (e.g. "time's up!").
  let lastAnnouncementId = null;
  $effect(() => {
    const a = announcement;
    if (!a || a.id === lastAnnouncementId) return;
    lastAnnouncementId = a.id;
    if (!windowVisible || !currentPet) return;
    say(a.text, 3500);
    bounce();
  });

  onDestroy(() => {
    clearInterval(needTicker);
    clearTimeout(idleTimer);
    clearTimeout(speechTimer);
    clearTimeout(frameTimer);
    clearTimeout(moodRevertTimer);
  });

  // Shared by petting/feeding/playing — only the saying category and the
  // floating emoji differ between them.
  function bounce() {
    petting = false;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        petting = true;
        setTimeout(() => {
          petting = false;
        }, 420);
      });
    });
  }

  function interact(category, emoji, bonus = 0) {
    if (!currentPet) return;

    // Restart the bounce animation even on a rapid re-click: toggling the
    // class off then on within the same tick wouldn't repaint in between
    // (Svelte would just collapse the two updates), so nothing would ever
    // visibly restart. Turning it off, waiting two animation frames (so the
    // browser actually paints the "off" state), then turning it back on
    // forces the animation to play again from the start every time.
    petting = false;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        petting = true;
        setTimeout(() => {
          petting = false;
        }, 420);
      });
    });

    const amount = PET_CREDITS + bonus;
    onEarnCredits?.(amount);
    const popId = ++fxSeq;
    creditPops = [...creditPops, { id: popId, amount }];
    setTimeout(() => {
      creditPops = creditPops.filter((p) => p.id !== popId);
    }, 850);

    sayRandomLine(category);
    // A manual interaction counts as chatter too — push the next idle line
    // back out so it doesn't immediately step on the one just triggered.
    scheduleIdleSpeech();

    for (let i = 0; i < 2; i++) {
      const id = ++fxSeq;
      const floater = { id, emoji, dx: Math.round(Math.random() * 30 - 15), delay: i * 120 };
      floaters = [...floaters, floater];
      setTimeout(() => {
        floaters = floaters.filter((f) => f.id !== id);
      }, 950 + floater.delay);
    }
    for (let i = 0; i < 4; i++) {
      const id = ++fxSeq;
      const angle = i * 90 + Math.round(Math.random() * 30 - 15);
      const sparkle = { id, angle };
      sparkles = [...sparkles, sparkle];
      setTimeout(() => {
        sparkles = sparkles.filter((s) => s.id !== id);
      }, 550);
    }
  }

  function handlePet() {
    // Petting a pet that wants something reminds you what it wants.
    interact(needs.hungry ? "hungry" : needs.bored ? "bored" : "pet", "💗");
  }

  function handleFeed() {
    const wasHungry = needs.hungry;
    interact("fed", "🍖", wasHungry ? PET_NEED_BONUS : 0);
    onPetCare?.(currentPet.id, "fed");
  }

  function handlePlay() {
    const wasBored = needs.bored;
    interact("played", "🧸", wasBored ? PET_NEED_BONUS : 0);
    onPetCare?.(currentPet.id, "played");
    setMood("playful", 4000);
  }
</script>

{#if ownedPets.length > 0}
  <div class="pet-dock">
    <button
      type="button"
      class="pet-dock-toggle"
      title={windowVisible ? "Hide Holo-Pets" : "Show Holo-Pets"}
      onclick={onToggleWindow}
    >
      {windowVisible ? "▾" : "▸"} Holo-Pets
      {#if anyNeedIcon && (!windowVisible || !(needs.hungry || needs.bored))}
        <span class="toggle-need" title="A pet wants something">{anyNeedIcon}!</span>
      {/if}
    </button>

    {#if windowVisible && currentPet}
      <div class="pet-stage-wrap">
        {#if speech}
          <div class="pet-speech">{speech}</div>
        {/if}
        <div class="pet-frame-row">
        {#if ownedPets.length > 1}
          <button
            type="button"
            class="pet-arrow"
            onclick={() => step(-1)}
            aria-label="Previous Holo-Pet"
          >
            ‹
          </button>
        {/if}

        <div class="pet-frame-stack">
        <button
          type="button"
          class="pet-frame"
          class:petting
          onclick={handlePet}
          title={`Pet ${currentPet.name}`}
        >
          {#if currentPet.gifUrl}
            <img class="pet-gif" src={currentPet.gifUrl} alt={currentPet.name} />
          {:else if currentPet.images}
            <div class="custom-pet-frame-bob">
              {#if currentFrame}
                <img class="custom-pet-img" src={currentFrame} alt={currentPet.name} />
              {/if}
            </div>
          {:else if currentPet.kind === "orb"}
            <div class="pet-anim pet-orb pet-holo">
              <div class="orb-core"></div>
              <div class="orb-ring"></div>
              <div class="orb-ring orb-ring-2"></div>
            </div>
          {:else if currentPet.kind === "fox"}
            <svg class="pet-anim pet-fox pet-holo" viewBox="0 0 40 40">
              <g class="fox-body">
                <polygon
                  points="8,30 20,12 32,30"
                  fill="var(--accent)"
                  fill-opacity="0.28"
                  stroke="var(--accent-text)"
                  stroke-width="1.1"
                  stroke-linejoin="round"
                />
                <polygon
                  points="14,30 20,20 26,30"
                  fill="var(--accent-text)"
                  fill-opacity="0.18"
                  stroke="var(--accent-text)"
                  stroke-width="0.8"
                  stroke-linejoin="round"
                />
                <circle class="fox-eye" cx="16" cy="22" r="1.6" fill="var(--accent-text)" />
                <circle class="fox-eye" cx="24" cy="22" r="1.6" fill="var(--accent-text)" />
              </g>
            </svg>
          {:else if currentPet.kind === "moth"}
            <svg class="pet-anim pet-moth pet-holo" viewBox="0 0 40 40">
              <g class="moth-wings">
                <ellipse
                  cx="14" cy="18" rx="9" ry="6"
                  fill="var(--accent)"
                  fill-opacity="0.3"
                  stroke="var(--accent-text)"
                  stroke-width="0.9"
                />
                <ellipse
                  cx="26" cy="18" rx="9" ry="6"
                  fill="var(--accent)"
                  fill-opacity="0.3"
                  stroke="var(--accent-text)"
                  stroke-width="0.9"
                />
              </g>
              <rect
                x="18.5" y="14" width="3" height="14" rx="1.5"
                fill="var(--accent-text)"
                fill-opacity="0.6"
              />
            </svg>
          {:else}
            <svg class="pet-anim pet-bot pet-holo" viewBox="0 0 40 40">
              <rect
                x="10" y="14" width="20" height="16" rx="4"
                fill="var(--accent)"
                fill-opacity="0.25"
                stroke="var(--accent-text)"
                stroke-width="1.1"
              />
              <circle class="bot-eye" cx="16" cy="22" r="2" fill="var(--accent-text)" />
              <circle class="bot-eye" cx="24" cy="22" r="2" fill="var(--accent-text)" />
              <rect x="18" y="6" width="4" height="8" fill="var(--accent)" fill-opacity="0.5" />
              <circle class="bot-light" cx="20" cy="6" r="2.5" fill="var(--accent-text)" />
            </svg>
          {/if}

          {#each sparkles as s (s.id)}
            <span
              class="pet-sparkle"
              style="--angle: {s.angle}deg;"
              aria-hidden="true">✦</span
            >
          {/each}
          {#each floaters as f (f.id)}
            <span
              class="pet-floater"
              style="--dx: {f.dx}px; animation-delay: {f.delay}ms;"
              aria-hidden="true">{f.emoji}</span
            >
          {/each}
          {#each creditPops as p (p.id)}
            <span class="pet-credit-pop" aria-hidden="true">+{p.amount}</span>
          {/each}
          {#if needs.hungry || needs.bored}
            <span class="need-badge" title={needs.hungry ? "Hungry — feed me!" : "Bored — play with me!"}>
              {needs.hungry ? "🍖" : "🧸"}
            </span>
          {/if}
        </button>

        <button
          type="button"
          class="pet-action-btn pet-action-feed"
          class:needed={needs.hungry}
          title={needs.hungry ? `${currentPet.name} is hungry!` : `Feed ${currentPet.name}`}
          onclick={handleFeed}
        >
          <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
            <path
              d="M4 10h16a1 1 0 0 1 1 1c0 5-4 9-9 9s-9-4-9-9a1 1 0 0 1 1-1z"
              fill="var(--accent)"
              fill-opacity="0.35"
              stroke="var(--accent-text)"
              stroke-width="1.2"
            />
            <ellipse
              cx="12" cy="10" rx="8" ry="2.4"
              fill="var(--accent-text)"
              fill-opacity="0.25"
              stroke="var(--accent-text)"
              stroke-width="1"
            />
          </svg>
        </button>
        <button
          type="button"
          class="pet-action-btn pet-action-play"
          class:needed={needs.bored}
          title={needs.bored ? `${currentPet.name} wants to play!` : `Play with ${currentPet.name}`}
          onclick={handlePlay}
        >
          <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
            <circle
              cx="12" cy="12" r="9"
              fill="var(--accent)"
              fill-opacity="0.3"
              stroke="var(--accent-text)"
              stroke-width="1.2"
            />
            <path
              d="M4 9c4 3 12 3 16 0M4 15c4-3 12-3 16 0"
              stroke="var(--accent-text)"
              stroke-width="1"
              fill="none"
            />
          </svg>
        </button>
        </div>

        {#if ownedPets.length > 1}
          <button
            type="button"
            class="pet-arrow"
            onclick={() => step(1)}
            aria-label="Next Holo-Pet"
          >
            ›
          </button>
        {/if}
        </div>
      </div>
      <p class="pet-name">{currentPet.name}</p>
      <div class="pet-meters" title="Food and fun — feed and play to fill them back up">
        <span class="meter" class:low={needs.hungry}>
          <span class="meter-icon">🍖</span>
          <span class="meter-bar"><span class="meter-fill" style="width: {Math.round(needs.food * 100)}%"></span></span>
        </span>
        <span class="meter" class:low={needs.bored}>
          <span class="meter-icon">🧸</span>
          <span class="meter-bar"><span class="meter-fill" style="width: {Math.round(needs.fun * 100)}%"></span></span>
        </span>
      </div>
    {/if}
  </div>
{/if}

<style>
  .pet-dock {
    position: fixed;
    right: 16px;
    bottom: 16px;
    z-index: 15;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    /* Scales the whole dock — toggle, frame, arrows, speech bubble, and
       feed/play buttons together — anchored to the bottom-right corner it's
       pinned to, so growing it expands up and to the left instead of
       spilling off the window edge. Set from Settings' "Holo-Pet size"
       slider via the --pet-scale custom property on <html>. */
    transform: scale(var(--pet-scale, 1));
    transform-origin: bottom right;
  }

  .pet-dock-toggle {
    align-self: flex-end;
    background: #1e1e1e;
    border: 1px solid #333;
    color: #999;
    border-radius: 6px;
    padding: 4px 10px;
    font-size: 0.75rem;
    cursor: pointer;
  }

  .pet-dock-toggle:hover {
    color: #e6e6e6;
    border-color: #444;
  }

  .pet-stage-wrap {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
  }

  .pet-frame-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .pet-speech {
    position: absolute;
    bottom: 100%;
    left: 50%;
    transform: translateX(-50%);
    margin-bottom: 10px;
    max-width: 160px;
    padding: 6px 10px;
    border-radius: 10px;
    background: #262626;
    border: 1px solid var(--accent, #333);
    color: #e6e6e6;
    font-size: 0.72rem;
    text-align: center;
    white-space: normal;
    word-break: break-word;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
    animation: pet-speech-in 0.18s ease-out;
    z-index: 1;
  }

  /* The tail is two stacked triangles: a slightly bigger accent-colored one
     behind (::before) and the bubble-colored fill on top (::after), shifted
     up 1px so a sliver of the one behind still shows around its edges —
     that sliver is what reads as the tail's outline, since a single CSS
     border-triangle can't have its own separate border stroke. */
  .pet-speech::before,
  .pet-speech::after {
    content: "";
    position: absolute;
    top: 100%;
    left: 50%;
    transform: translateX(-50%);
    border-style: solid;
    border-color: transparent;
  }

  .pet-speech::before {
    border-width: 7px;
    border-top-color: var(--accent, #333);
  }

  .pet-speech::after {
    border-width: 6px;
    margin-top: -1px;
    border-top-color: #262626;
  }

  @keyframes pet-speech-in {
    0% {
      opacity: 0;
      transform: translate(-50%, 4px) scale(0.9);
    }
    100% {
      opacity: 1;
      transform: translate(-50%, 0) scale(1);
    }
  }

  .pet-arrow {
    width: 26px;
    height: 26px;
    flex-shrink: 0;
    border-radius: 50%;
    border: 1px solid #333;
    background: #1e1e1e;
    color: #999;
    font-size: 1rem;
    line-height: 1;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .pet-arrow:hover {
    color: #e6e6e6;
    border-color: #444;
  }

  /* The square frame itself. */
  .pet-frame {
    position: relative;
    width: 96px;
    height: 96px;
    flex-shrink: 0;
    border-radius: 14px;
    border: 1px solid var(--accent, #2a2a2a);
    background: #1e1e1e;
    box-shadow:
      0 6px 20px rgba(0, 0, 0, 0.4),
      0 0 5px -3px var(--accent, transparent) inset;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    padding: 0;
    overflow: visible;
  }

  .pet-frame.petting {
    animation: pet-frame-bounce 0.42s ease;
  }

  @keyframes pet-frame-bounce {
    0% {
      transform: scale(1);
    }
    30% {
      transform: scale(1.14) translateY(-4px);
    }
    60% {
      transform: scale(0.96) translateY(1px);
    }
    100% {
      transform: scale(1);
    }
  }

  .pet-name {
    margin: 0;
    font-size: 0.72rem;
    color: #999;
    text-align: center;
  }

  .pet-anim {
    width: 48px;
    height: 48px;
  }

  /* The "holographic" look shared by every pet: a neon glow projected from
     its (mostly transparent) shape, in whichever accent color the current
     palette sets — so Cyberpunk pets glow pink/cyan, Neo Tokyo pets glow
     pink/gold, etc., with zero per-pet color logic needed. */
  .pet-holo {
    filter: drop-shadow(0 0 1.5px var(--accent-text)) drop-shadow(0 0 3px var(--accent));
  }

  .pet-gif {
    width: 48px;
    height: 48px;
    object-fit: contain;
  }

  /* Custom pets (user-uploaded images) don't get the holo glow filter —
     it looks wrong on a real photo — but they still bob gently like every
     other pet, so the frame reads as alive rather than a static picture. */
  .custom-pet-frame-bob {
    width: 60px;
    height: 60px;
    display: flex;
    align-items: center;
    justify-content: center;
    animation: bot-bob 2s ease-in-out infinite;
  }

  .custom-pet-img {
    max-width: 60px;
    max-height: 60px;
    width: 100%;
    height: 100%;
    object-fit: contain;
    border-radius: 8px;
  }

  .pet-sparkle {
    position: absolute;
    top: 50%;
    left: 50%;
    color: var(--accent-text, #ffe27a);
    text-shadow: 0 0 2px var(--accent, currentColor);
    font-size: 0.85rem;
    transform: translate(-50%, -50%);
    animation: pet-sparkle-burst 0.5s ease-out forwards;
  }

  @keyframes pet-sparkle-burst {
    0% {
      opacity: 1;
      transform: translate(-50%, -50%) rotate(var(--angle)) translateY(0) scale(0.6);
    }
    100% {
      opacity: 0;
      transform: translate(-50%, -50%) rotate(var(--angle)) translateY(-28px) scale(1.1);
    }
  }

  /* Wraps the frame button so the feed/play circles can be pinned to its
     top-right/bottom-right corners (slightly overlapping the edge) instead
     of sitting in their own column — matches the Holo-Pets layout mockup. */
  .pet-frame-stack {
    position: relative;
    display: flex;
    flex-shrink: 0;
  }

  .pet-action-btn {
    position: absolute;
    right: -9px;
    width: 26px;
    height: 26px;
    flex-shrink: 0;
    border-radius: 50%;
    border: 1px solid #333;
    background: #1e1e1e;
    line-height: 1;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
  }

  .pet-action-feed {
    top: 2px;
  }

  .pet-action-play {
    bottom: 2px;
  }

  .pet-action-btn:hover {
    border-color: var(--accent, #444);
    background: #262626;
  }

  .pet-floater {
    position: absolute;
    top: 50%;
    left: 50%;
    font-size: 0.9rem;
    transform: translate(-50%, -50%);
    animation: pet-heart-rise 0.95s ease-out forwards;
  }

  @keyframes pet-heart-rise {
    0% {
      opacity: 0;
      transform: translate(calc(-50% + var(--dx)), -50%) scale(0.7);
    }
    20% {
      opacity: 1;
    }
    100% {
      opacity: 0;
      transform: translate(calc(-50% + var(--dx)), -140%) scale(1.1);
    }
  }

  .pet-credit-pop {
    position: absolute;
    top: -6px;
    right: -4px;
    color: #e6c65c;
    font-size: 0.78rem;
    font-weight: 700;
    animation: pet-credit-pop-float 0.85s ease-out forwards;
  }

  @keyframes pet-credit-pop-float {
    0% {
      opacity: 0;
      transform: translateY(4px) scale(0.8);
    }
    20% {
      opacity: 1;
      transform: translateY(0) scale(1);
    }
    100% {
      opacity: 0;
      transform: translateY(-18px) scale(1.05);
    }
  }

  /* ---- Glowbit: a softly pulsing, drifting orb ---- */
  .pet-orb {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    animation: orb-drift 3.2s ease-in-out infinite;
  }
  .orb-core {
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: var(--accent-text, #7dd8cd);
    opacity: 0.55;
    box-shadow:
      0 0 4px 1px var(--accent-text, #7dd8cd),
      0 0 9px 3px var(--accent, #0f8983);
    animation: orb-pulse 1.8s ease-in-out infinite;
  }
  .orb-ring {
    position: absolute;
    width: 36px;
    height: 36px;
    border-radius: 50%;
    border: 1px solid var(--accent-text, #7dd8cd);
    opacity: 0.45;
  }
  .orb-ring-2 {
    width: 26px;
    height: 26px;
    border-color: var(--accent, #0f8983);
    opacity: 0.6;
  }
  @keyframes orb-drift {
    0%, 100% { transform: translateY(0); }
    50% { transform: translateY(-6px); }
  }
  @keyframes orb-pulse {
    0%, 100% { opacity: 0.8; transform: scale(1); }
    50% { opacity: 1; transform: scale(1.15); }
  }

  /* ---- Pixelfox: a little wiggle/hop ---- */
  .pet-fox {
    animation: fox-hop 1.4s ease-in-out infinite;
  }
  .fox-eye {
    animation: fox-blink 3.4s steps(1) infinite;
  }
  @keyframes fox-hop {
    0%, 100% { transform: translateY(0) rotate(0deg); }
    50% { transform: translateY(-4px) rotate(-2deg); }
  }
  @keyframes fox-blink {
    0%, 92%, 100% { opacity: 1; }
    95% { opacity: 0; }
  }

  /* ---- Blipmoth: flickering, fluttering wings ---- */
  .pet-moth {
    animation: moth-flit 2.6s ease-in-out infinite;
  }
  .moth-wings {
    transform-origin: 20px 18px;
    animation: moth-flutter 0.28s ease-in-out infinite alternate;
  }
  @keyframes moth-flit {
    0%, 100% { transform: translate(0, 0); }
    25% { transform: translate(4px, -5px); }
    50% { transform: translate(-3px, 3px); }
    75% { transform: translate(3px, 4px); }
  }
  @keyframes moth-flutter {
    from { transform: scaleX(1); }
    to { transform: scaleX(0.7); }
  }

  /* ---- Sprocket: idle bob with a blinking indicator light ---- */
  .pet-bot {
    animation: bot-bob 2s ease-in-out infinite;
  }
  .bot-light {
    animation: bot-blink 1.2s steps(1) infinite;
  }
  @keyframes bot-bob {
    0%, 100% { transform: translateY(0); }
    50% { transform: translateY(-3px); }
  }
  @keyframes bot-blink {
    0%, 49% { opacity: 1; }
    50%, 100% { opacity: 0.25; }
  }
  /* ---- Needs ---- */
  .toggle-need {
    margin-left: 4px;
    display: inline-block;
    animation: need-wiggle 1.2s ease-in-out infinite;
  }

  .need-badge {
    position: absolute;
    top: -10px;
    left: -10px;
    width: 26px;
    height: 26px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    background: #262626;
    border: 1px solid var(--accent, #444);
    font-size: 0.8rem;
    box-shadow: 0 0 10px color-mix(in srgb, var(--accent, #fff) 50%, transparent);
    animation: need-wiggle 1.2s ease-in-out infinite;
    pointer-events: none;
  }

  @keyframes need-wiggle {
    0%, 100% { transform: translateY(0) rotate(0deg); }
    25% { transform: translateY(-3px) rotate(-10deg); }
    75% { transform: translateY(-3px) rotate(10deg); }
  }

  .pet-action-btn.needed {
    border-color: var(--accent, #ffb100);
    animation: need-pulse 1.1s ease-in-out infinite;
  }

  .pet-action-btn.needed::after {
    content: "!";
    position: absolute;
    top: -6px;
    right: -4px;
    width: 13px;
    height: 13px;
    border-radius: 50%;
    background: #ff4d6b;
    color: #fff;
    font-size: 0.6rem;
    font-weight: 800;
    line-height: 13px;
    text-align: center;
  }

  @keyframes need-pulse {
    0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--accent, #ffb100) 70%, transparent); }
    50% { box-shadow: 0 0 0 6px transparent; }
  }

  .pet-meters {
    display: flex;
    gap: 8px;
    margin-top: -2px;
  }

  .meter {
    display: flex;
    align-items: center;
    gap: 3px;
  }

  .meter-icon {
    font-size: 0.6rem;
  }

  .meter-bar {
    width: 30px;
    height: 4px;
    border-radius: 2px;
    background: #2a2a2a;
    overflow: hidden;
  }

  .meter-fill {
    display: block;
    height: 100%;
    border-radius: 2px;
    background: var(--accent, #0f8983);
    transition: width 0.6s ease;
  }

  .meter.low .meter-fill {
    background: #ff4d6b;
  }

  .meter.low .meter-bar {
    animation: need-pulse 1.1s ease-in-out infinite;
  }
</style>
