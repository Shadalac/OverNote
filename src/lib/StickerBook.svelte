<script>
  import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
  import { invoke } from "@tauri-apps/api/core";
  import {
    stickerBook,
    bookOpen,
    addStickersFromImages,
    removeFromBook,
    buildBookFile,
    importBookFile,
    getOutlinePref,
    setOutlinePref,
  } from "./stickerStore.js";
  import { beginStickerDrag } from "./stickerDnd.js";
  import { getSoundOn, setSoundOn, playStickerSound, unlockAudio } from "./sound.js";

  // The sticker book: a drawer at the bottom of the window. Drag a sticker
  // out of it onto a note, a day, or an hour. Add any picture to make a new
  // sticker, and export / import the whole book to share it.
  let status = $state("");
  let busy = $state(false);
  let outline = $state(getOutlinePref());
  let soundOn = $state(getSoundOn());
  let confirmId = $state(null); // sticker whose "remove from book" is awaiting a second click

  const GHOST_SIZE = 84;

  function setStatus(msg, ms = 4500) {
    status = msg;
    if (msg) setTimeout(() => status === msg && (status = ""), ms);
  }

  async function addFromFiles() {
    unlockAudio();
    try {
      const picked = await openDialog({
        multiple: true,
        filters: [{ name: "Pictures", extensions: ["png", "jpg", "jpeg", "gif", "webp"] }],
      });
      if (!picked) return;
      const paths = Array.isArray(picked) ? picked : [picked];
      busy = true;
      const items = [];
      for (const path of paths) {
        try {
          const dataUrl = await invoke("read_image_as_data_url", { path });
          const name = path.split(/[\\/]/).pop().replace(/\.[^.]+$/, "");
          items.push({ dataUrl, name });
        } catch {
          // skipped below via the count
        }
      }
      const { added, failed } = await addStickersFromImages(items);
      const unread = paths.length - items.length;
      const bad = failed + unread;
      setStatus(
        added
          ? `Made ${added} sticker${added === 1 ? "" : "s"}${bad ? ` (${bad} couldn't be read)` : ""}!`
          : "Couldn't make a sticker from that picture."
      );
    } catch (err) {
      setStatus(`Something went wrong: ${err}`);
    } finally {
      busy = false;
    }
  }

  async function exportBook() {
    if ($stickerBook.length === 0) {
      setStatus("Your book is empty — nothing to export yet.");
      return;
    }
    try {
      const path = await saveDialog({
        defaultPath: "My OverNote stickers.overstickers",
        filters: [{ name: "Sticker book", extensions: ["overstickers"] }],
      });
      if (!path) return;
      await invoke("write_text_file", { path, contents: buildBookFile($stickerBook) });
      setStatus(`Exported ${$stickerBook.length} stickers — send that file to a friend!`);
    } catch (err) {
      setStatus(`Couldn't export: ${err}`);
    }
  }

  async function importBook() {
    try {
      const path = await openDialog({
        multiple: false,
        filters: [{ name: "Sticker book", extensions: ["overstickers", "json"] }],
      });
      if (!path) return;
      busy = true;
      const text = await invoke("read_text_file", { path: Array.isArray(path) ? path[0] : path });
      const { added, skipped, failed } = await importBookFile(text);
      setStatus(
        `Added ${added} new sticker${added === 1 ? "" : "s"}` +
          (skipped ? `, ${skipped} you already had` : "") +
          (failed ? `, ${failed} skipped` : "") +
          "."
      );
    } catch (err) {
      setStatus(err?.message || String(err));
    } finally {
      busy = false;
    }
  }

  function toggleOutline(e) {
    outline = e.currentTarget.checked;
    setOutlinePref(outline);
  }

  function toggleSound() {
    soundOn = !soundOn;
    setSoundOn(soundOn);
    if (soundOn) playStickerSound("stick");
  }

  // Pointer down + a little movement pulls the sticker off the page.
  function handleThumbDown(e, sticker) {
    if (e.button !== 0 || e.target.closest(".thumb-x")) return;
    e.preventDefault();
    unlockAudio();
    const startX = e.clientX;
    const startY = e.clientY;
    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
    };
    const move = (ev) => {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return;
      cleanup();
      beginStickerDrag({ sticker, event: ev, size: GHOST_SIZE, rot: 0, corner: "br" });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  }

  async function removeSticker(id) {
    if (confirmId !== id) {
      confirmId = id;
      setTimeout(() => confirmId === id && (confirmId = null), 2500);
      return;
    }
    confirmId = null;
    await removeFromBook(id);
  }
</script>

{#if $bookOpen}
  <div class="sticker-book" role="region" aria-label="Sticker book">
    <div class="sb-head">
      <span class="sb-title">🎟️ Sticker book <span class="sb-count">{$stickerBook.length}</span></span>
      <span class="sb-spacer"></span>
      <button type="button" class="sb-btn primary" onclick={addFromFiles} disabled={busy} title="Pick pictures to turn into stickers">
        + New sticker
      </button>
      <label class="sb-check" title="Give new stickers a white die-cut border">
        <input type="checkbox" checked={outline} onchange={toggleOutline} />
        <span>White border</span>
      </label>
      <button type="button" class="sb-btn" onclick={importBook} disabled={busy} title="Add a friend's sticker book">Import</button>
      <button type="button" class="sb-btn" onclick={exportBook} disabled={busy} title="Save your book to share">Export</button>
      <button type="button" class="sb-icon" onclick={toggleSound} title={soundOn ? "Sounds on — click to mute" : "Sounds off — click to turn on"}>
        {soundOn ? "🔔" : "🔕"}
      </button>
      <button type="button" class="sb-icon" onclick={() => bookOpen.set(false)} title="Close" aria-label="Close sticker book">×</button>
    </div>

    <div class="sb-body">
      {#if $stickerBook.length === 0}
        <p class="sb-empty">
          Your book is empty. Click <strong>+ New sticker</strong> and pick any picture (PNGs with a
          transparent background look best) — then drag it onto a note, a day, or an hour.
        </p>
      {:else}
        {#each $stickerBook as st (st.id)}
          <div
            class="thumb"
            role="presentation"
            title={st.name || "Sticker"}
            onpointerdown={(e) => handleThumbDown(e, st)}
          >
            <img src={st.data} alt={st.name || "sticker"} draggable="false" />
            <button
              type="button"
              class="thumb-x"
              class:sure={confirmId === st.id}
              title={confirmId === st.id ? "Click again to remove it (and its copies on your pages)" : "Remove from book"}
              onclick={() => removeSticker(st.id)}
            >{confirmId === st.id ? "Sure?" : "×"}</button>
          </div>
        {/each}
      {/if}
    </div>

    {#if status}
      <div class="sb-status">{status}</div>
    {:else if $stickerBook.length > 0}
      <div class="sb-hint">Drag a sticker onto a note, a day, or an hour. Drag one that's stuck to peel it up and move it — or into the trash.</div>
    {/if}
  </div>
{/if}

<style>
  .sticker-book {
    position: fixed;
    left: 50%;
    bottom: 12px;
    transform: translateX(-50%);
    z-index: 120;
    width: min(720px, calc(100vw - 24px));
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px 8px;
    border-radius: 16px;
    border: 1px solid color-mix(in srgb, var(--accent, #0f8983) 45%, #333);
    background: rgba(26, 26, 26, 0.97);
    box-shadow: 0 18px 50px rgba(0, 0, 0, 0.6);
    color: #e6e6e6;
    animation: sb-up 0.24s cubic-bezier(0.2, 1, 0.3, 1);
  }

  @keyframes sb-up {
    from {
      transform: translate(-50%, 40px);
      opacity: 0;
    }
    to {
      transform: translate(-50%, 0);
      opacity: 1;
    }
  }

  .sb-head {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .sb-title {
    font-size: 0.92rem;
    font-weight: 700;
  }

  .sb-count {
    margin-left: 4px;
    padding: 1px 7px;
    border-radius: 999px;
    background: #2a2a2a;
    color: #aaa;
    font-size: 0.7rem;
    font-weight: 600;
  }

  .sb-spacer {
    flex: 1;
  }

  .sb-btn {
    padding: 5px 11px;
    border-radius: 8px;
    border: 1px solid #3a3a3a;
    background: #242424;
    color: #ddd;
    font-size: 0.78rem;
    cursor: pointer;
  }

  .sb-btn:hover:not(:disabled) {
    border-color: var(--accent, #0f8983);
    color: #fff;
  }

  .sb-btn.primary {
    background: var(--accent, #0f8983);
    border-color: var(--accent, #0f8983);
    color: #fff;
    font-weight: 700;
  }

  .sb-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }

  .sb-check {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 0.74rem;
    color: #bbb;
    cursor: pointer;
  }

  .sb-check input {
    accent-color: var(--accent, #0f8983);
  }

  .sb-icon {
    width: 28px;
    height: 28px;
    border: none;
    border-radius: 7px;
    background: transparent;
    color: #aaa;
    font-size: 1rem;
    cursor: pointer;
  }

  .sb-icon:hover {
    background: #2b2b2b;
    color: #fff;
  }

  .sb-body {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    max-height: 168px;
    overflow-y: auto;
    padding: 4px 2px;
    min-height: 74px;
    align-content: flex-start;
  }

  .sb-empty {
    margin: 10px 6px;
    font-size: 0.82rem;
    line-height: 1.5;
    color: #999;
  }

  .thumb {
    position: relative;
    width: 72px;
    height: 72px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 10px;
    background:
      repeating-conic-gradient(#2a2a2a 0 25%, #232323 0 50%) 0 0 / 14px 14px;
    border: 1px solid #333;
    cursor: grab;
    touch-action: none;
    transition: transform 0.12s, border-color 0.12s;
  }

  .thumb:hover {
    transform: translateY(-2px) rotate(-2deg);
    border-color: var(--accent, #0f8983);
  }

  .thumb img {
    max-width: 62px;
    max-height: 62px;
    pointer-events: none;
    user-select: none;
    filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.5));
  }

  .thumb-x {
    position: absolute;
    top: -6px;
    right: -6px;
    min-width: 18px;
    height: 18px;
    padding: 0 4px;
    border: none;
    border-radius: 9px;
    background: #555;
    color: #fff;
    font-size: 0.72rem;
    line-height: 18px;
    cursor: pointer;
    opacity: 0;
    transition: opacity 0.12s;
  }

  .thumb:hover .thumb-x,
  .thumb-x.sure {
    opacity: 1;
  }

  .thumb-x.sure {
    background: #b3261e;
  }

  .sb-status {
    font-size: 0.76rem;
    color: var(--accent-text, #cfe);
    padding: 0 2px;
  }

  .sb-hint {
    font-size: 0.7rem;
    color: #777;
    padding: 0 2px;
  }
</style>
