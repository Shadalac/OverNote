<script>
  import { tick } from "svelte";
  import { getVersion } from "@tauri-apps/api/app";
  import { check as checkForUpdate } from "@tauri-apps/plugin-updater";
  import { save as saveDialog, open as openDialog } from "@tauri-apps/plugin-dialog";
  import { invoke } from "@tauri-apps/api/core";
  import { saveImage, getImage } from "./db.js";
  import {
    getReminderPrefs,
    setReminderPref,
    DEFAULT_CHOICES,
  } from "./reminders.js";
  import { playTone } from "./sound.js";
  import StickerLayer from "./StickerLayer.svelte";
  import { registerSurface } from "./stickerDnd.js";
  import {
    placements as stickerPlacements,
    stickerBook,
    bookOpen as stickerBookOpen,
    stickDown,
    changePlacement,
    removePlacement,
    freshPlacementId,
  } from "./stickerStore.js";
  import { sendOsNotification, ensureNotifyPermission, applyCloseToTray } from "./notify.js";
  import findIcon from "../assets/icons/find.png";
  import checklistIcon from "../assets/icons/checklist.png";
  import {
    THEMES_CATALOG,
    PETS_CATALOG,
    CHECKLIST_CREATE_CREDITS,
    ITEM_COMPLETE_CREDITS,
    CUSTOM_PET_COST,
  } from "./gamification.js";
  import {
    tagColor,
    parseDueShorthand,
    parseDueLine,
    formatDueLine,
    formatDueLabel,
    isOverdue,
    dateKey,
    addDays,
    startOfDay,
  } from "./planner.js";

  let {
    note,
    onChange,
    onSaveTemplate,
    notes = [],
    onRenameTag,
    onDeleteTag,
    templates = [],
    onRenameTemplate,
    onDeleteTemplate,
    credits = 0,
    unlockedThemes = ["default"],
    ownedPets = [],
    customPets = [],
    onEarnCredits,
    onBuyTheme,
    onBuyPet,
    onCreateCustomPet,
    onUpdateCustomPet,
    onDeleteCustomPet,
    tagColors = {},
    onSetTagColor,
    onToggleTimer,
  } = $props();

  // ---- Stickers stuck on this note --------------------------------------------
  let scrollAreaEl = $state(null);
  const noteStickers = $derived(
    $stickerPlacements
      .filter((p) => p.kind === "note" && p.scope === String(note?.id))
      .map((p) => {
        const st = $stickerBook.find((b) => b.id === p.sticker_id);
        return st
          ? {
              id: p.id,
              stickerId: st.id,
              data: st.data,
              w: st.w,
              h: st.h,
              size: p.size,
              rot: p.rot,
              left: (Math.abs(p.x) <= 1.1 ? p.x * 700 : p.x) + "px",
              top: p.y + "px",
            }
          : null;
      })
      .filter(Boolean)
  );

  $effect(() => {
    if (!scrollAreaEl) return;
    return registerSurface({
      getEl: () => scrollAreaEl,
      drop: ({ stickerId, clientX, clientY, size, rot, placedId }) => {
        if (!scrollAreaEl || note?.id == null) return false;
        const r = scrollAreaEl.getBoundingClientRect();
        // The editor is zoomed by the UI scale: screen pixels are bigger than
        // the CSS pixels the sticker is positioned in, so convert.
        const zoom = r.width / (scrollAreaEl.offsetWidth || r.width) || 1;
        // Notes keep stickers in plain pixels from the left edge, so they stay
        // put when the window is resized. (Older stickers saved a fraction of
        // the width; those are shown at ~700px wide.) Never store a value that
        // would be read back as an old fraction.
        let x = Math.max(-40, (clientX - r.left) / zoom);
        if (Math.abs(x) <= 1.1) x = x < 0 ? -1.2 : 1.2;
        const y = Math.max(0, (clientY - r.top) / zoom + scrollAreaEl.scrollTop);
        return stickDown(
          { stickerId, placedId, rot },
          { kind: "note", scope: String(note.id), x, y }
        );
      },
    });
  });

  function resizeSticker(id, factor) {
    const p = $stickerPlacements.find((q) => q.id === id);
    if (p) changePlacement(id, { size: Math.max(24, Math.min(360, Math.round(p.size * factor))) });
  }
  function rotateSticker(id, delta) {
    const p = $stickerPlacements.find((q) => q.id === id);
    if (p) changePlacement(id, { rot: Math.round((p.rot + delta) % 360) });
  }

  // ---- Settings: color palette + UI scale ----------------------------------
  //
  // Both are app-wide display preferences, not per-note, so they're kept in
  // localStorage and applied directly to the <html> element (a CSS custom
  // property for scale, a data-theme attribute for palette) rather than
  // scoped to this component — that's what lets the same palette/scale reach
  // the sidebar too, since CSS custom properties and attribute selectors
  // cascade through the whole document regardless of which component reads
  // them. The catalog itself (ids/labels/costs) lives in gamification.js so
  // it stays in sync with the Store, which locks/unlocks these same ids.
  const PALETTES = THEMES_CATALOG;

  // Groups each base theme with its own "+" upgrade (if it has one) so the
  // Settings picker can render them as paired swatches instead of one flat,
  // undifferentiated row of 17 buttons.
  const PALETTE_GROUPS = PALETTES.filter((p) => !p.requires).map((base) => ({
    base,
    plus: PALETTES.find((p) => p.requires === base.id) ?? null,
  }));

  function loadTheme() {
    try {
      const saved = localStorage.getItem("overnote-theme");
      return PALETTES.some((p) => p.id === saved) ? saved : "default";
    } catch {
      return "default";
    }
  }

  function loadScale() {
    try {
      const v = parseFloat(localStorage.getItem("overnote-ui-scale"));
      return Number.isFinite(v) && v >= 0.8 && v <= 1.6 ? v : 1;
    } catch {
      return 1;
    }
  }

  // Holo-Pets dock size — a separate slider/variable from the overall UI
  // scale above, since the user may want a bigger pet without blowing up
  // every other control in the app.
  function loadPetScale() {
    try {
      const v = parseFloat(localStorage.getItem("overnote-pet-scale"));
      return Number.isFinite(v) && v >= 0.8 && v <= 2.2 ? v : 1;
    } catch {
      return 1;
    }
  }

  function applyTheme(theme) {
    try {
      document.documentElement.setAttribute("data-theme", theme);
    } catch {
      // no-op if document isn't reachable for some reason
    }
  }

  function applyScale(scale) {
    try {
      document.documentElement.style.setProperty("--ui-scale", scale);
    } catch {
      // no-op
    }
  }

  function applyPetScale(scale) {
    try {
      document.documentElement.style.setProperty("--pet-scale", scale);
    } catch {
      // no-op
    }
  }

  // Re-measures every auto-sizing textarea (the title, and every checklist
  // item) after a scale change — their heights were fixed in pixels for the
  // old size, and nothing else would notice the text now renders bigger or
  // smaller.
  function remeasureAllTextareas() {
    if (titleInputEl) {
      titleInputEl.style.height = "auto";
      titleInputEl.style.height = titleInputEl.scrollHeight + "px";
    }
    bodyEl?.querySelectorAll(".line-text").forEach(resizeTextarea);
  }

  let committedTheme = loadTheme();
  let committedScale = loadScale();
  let committedPetScale = loadPetScale();
  // Applied on every mount (harmless/idempotent on a note switch) so the
  // whole app reflects the saved preference from the start.
  applyTheme(committedTheme);
  applyScale(committedScale);
  applyPetScale(committedPetScale);

  let settingsOpen = $state(false);
  // Settings now applies and saves every change immediately (theme, UI
  // scale, pet size) — there's nothing to "commit" on a Save click or roll
  // back on Cancel, so these are just plain reactive state rather than a
  // pending/committed pair.
  let selectedTheme = $state(committedTheme);
  let selectedScale = $state(committedScale);
  let selectedPetScale = $state(committedPetScale);

  // Manage tags/templates: renaming is a small inline edit within the list,
  // one row at a time.
  let editingTag = $state(null);
  let editingTagValue = $state("");
  let editingTemplateId = $state(null);
  let editingTemplateValue = $state("");

  let allTags = $derived(
    [...new Set(notes.flatMap((n) => parseTags(n.tags)))].sort((a, b) =>
      a.localeCompare(b)
    )
  );

  // ---- About: app version + a manual "check now" (the app also checks
  // quietly on its own at launch — see App.svelte) -------------------------
  let appVersion = $state(""); // fetched once, lazily, the first time Settings opens
  let aboutCheckStatus = $state(null); // null | "checking" | "current" | "available" | "error"
  let aboutUpdateVersion = $state(null);

  async function checkForUpdateFromAbout() {
    aboutCheckStatus = "checking";
    try {
      const update = await checkForUpdate();
      if (update?.available) {
        aboutCheckStatus = "available";
        aboutUpdateVersion = update.version;
      } else {
        aboutCheckStatus = "current";
      }
    } catch {
      aboutCheckStatus = "error";
    }
  }

  // "Download a backup of your notes" — the whole database (every note,
  // tag, and template) is a single sqlite file, so backing it up is just
  // copying that one file to wherever the user picks in a save dialog.
  let backupStatus = $state(null); // null | "saving" | "done" | "cancelled" | "error"

  async function backupNotes() {
    backupStatus = "saving";
    try {
      const stamp = new Date().toISOString().slice(0, 10);
      const dest = await saveDialog({
        defaultPath: `OverNote-backup-${stamp}.db`,
        filters: [{ name: "OverNote backup", extensions: ["db"] }],
      });
      if (!dest) {
        backupStatus = null;
        return;
      }
      await invoke("backup_notes_db", { dest });
      backupStatus = "done";
    } catch {
      backupStatus = "error";
    }
    setTimeout(() => {
      backupStatus = null;
    }, 3000);
  }

  // Settings has a second, full-size "page" for editing one custom pet
  // (more room than cramming an edit form into its list row) — this is
  // which page is showing, independent of settingsOpen itself.
  let settingsView = $state("main"); // "main" | "manage-pet"

  function openSettings() {
    editingTag = null;
    editingTemplateId = null;
    settingsView = "main";
    settingsOpen = true;
    if (!appVersion) {
      getVersion()
        .then((v) => (appVersion = v))
        .catch(() => {
          // Shouldn't happen inside Tauri, but the About section just omits
          // the version line rather than breaking Settings over it.
        });
    }
  }

  function selectTheme(theme) {
    if (!unlockedThemes.includes(theme)) return; // locked — buy it in the Store first
    selectedTheme = theme;
    committedTheme = theme;
    applyTheme(theme);
    try {
      localStorage.setItem("overnote-theme", committedTheme);
    } catch {
      // Preference just won't survive a restart — the rest of the app still
      // works fine for this session.
    }
  }

  function handleScaleInput(event) {
    selectedScale = parseFloat(event.target.value);
    committedScale = selectedScale;
    applyScale(committedScale);
    remeasureAllTextareas();
    try {
      localStorage.setItem("overnote-ui-scale", String(committedScale));
    } catch {
      // no-op
    }
  }

  function handlePetScaleInput(event) {
    selectedPetScale = parseFloat(event.target.value);
    committedPetScale = selectedPetScale;
    applyPetScale(committedPetScale);
    try {
      localStorage.setItem("overnote-pet-scale", String(committedPetScale));
    } catch {
      // no-op
    }
  }

  // ---- Reminder settings (device-level, saved as you change them) ---------
  let remPrefs = $state(getReminderPrefs());
  let remTestStatus = $state("");

  function setRem(key, value) {
    remPrefs = setReminderPref(key, value);
    if (key === "tray") applyCloseToTray(value);
    if (key === "os" && value) ensureNotifyPermission();
  }

  async function testReminder() {
    remTestStatus = "";
    playTone("reminder", { force: true });
    const ok = await sendOsNotification("OverNote reminder", "This is what a reminder looks like 🔔");
    remTestStatus = ok
      ? "Sent! If you didn't see a Windows notification, check Focus Assist / Do Not Disturb."
      : "Couldn't send a Windows notification (permission may be blocked) — in-app cards still work.";
  }

  function closeSettings() {
    settingsOpen = false;
  }

  function handleSettingsModalKeydown(event) {
    if (event.key === "Escape") closeSettings();
  }

  // ---- Store: spend credits on themes and pets ----------------------------
  //
  // The Store is one modal with its own tiny "pack" navigation inside it:
  // a home screen of pack tiles (Themes / Themes+ / Pets), each opening
  // into that pack's list with a back arrow to return — storeView tracks
  // which screen is showing.
  let storeOpen = $state(false);
  let storeView = $state("home"); // "home" | "themes" | "themes-plus" | "pets"

  function openStore() {
    storeOpen = true;
    storeView = "home";
  }

  function closeStore() {
    storeOpen = false;
  }

  function openStorePack(pack) {
    storeView = pack;
  }

  function storeBack() {
    storeView = "home";
    cancelCreateCustomPet();
  }

  function handleStoreModalKeydown(event) {
    if (event.key === "Escape") closeStore();
  }

  function buyTheme(themeId) {
    const theme = THEMES_CATALOG.find((t) => t.id === themeId);
    if (!theme || unlockedThemes.includes(themeId) || credits < theme.cost) return;
    // A "+" theme is an upgrade — only buyable once its base theme is owned.
    if (theme.requires && !unlockedThemes.includes(theme.requires)) return;
    onBuyTheme?.(themeId);
  }

  function buyPet(petId) {
    const pet = PETS_CATALOG.find((p) => p.id === petId);
    if (!pet || ownedPets.includes(petId) || credits < pet.cost) return;
    onBuyPet?.(petId);
  }

  // ---- Store: "Create a custom pet" (name + your own uploaded images) -----
  let creatingCustomPet = $state(false);
  let customPetName = $state("");
  // Three image categories the pet picks a random frame from (every 2-7s,
  // see PetWindow.svelte) depending on its current mood — each is a list of
  // resized, ready-to-submit data URLs so a mood can have more than one
  // frame to cycle through. "Hungry"/"playful" are optional: left empty,
  // that mood just reuses the idle frames (see App.svelte's
  // handleCreateCustomPet) rather than the pet going blank on that occasion.
  let customPetImagesIdle = $state([]);
  let customPetImagesHungry = $state([]);
  let customPetImagesPlayful = $state([]);
  let customPetPicking = $state(null); // which category's dialog/read is in flight, if any
  let customPetError = $state(null);
  // Four saying groups, each typed as one line per saying — left blank,
  // a group falls back to the built-in generic lines (see App.svelte's
  // handleCreateCustomPet) rather than that pet staying silent on that
  // occasion.
  let customPetSayingsIdle = $state("");
  let customPetSayingsPet = $state("");
  let customPetSayingsFed = $state("");
  let customPetSayingsPlayed = $state("");

  function parseSayingLines(text) {
    return text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  }

  function startCreateCustomPet() {
    creatingCustomPet = true;
    customPetName = "";
    customPetImagesIdle = [];
    customPetImagesHungry = [];
    customPetImagesPlayful = [];
    customPetError = null;
    customPetSayingsIdle = "";
    customPetSayingsPet = "";
    customPetSayingsFed = "";
    customPetSayingsPlayed = "";
  }

  function cancelCreateCustomPet() {
    creatingCustomPet = false;
  }

  // Downscales a data URL to fit within maxSize×maxSize (preserving aspect
  // ratio) via an offscreen canvas — a user's photo straight off their
  // phone can be several megabytes, and this is stored as a plain text
  // column in the database, so keeping it small matters.
  function resizeImageDataUrl(dataUrl, maxSize) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (width > height && width > maxSize) {
          height = Math.round((height * maxSize) / width);
          width = maxSize;
        } else if (height >= width && height > maxSize) {
          width = Math.round((width * maxSize) / height);
          height = maxSize;
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        canvas.getContext("2d").drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL("image/png"));
      };
      img.onerror = () => reject(new Error("image failed to load"));
      img.src = dataUrl;
    });
  }

  function customPetImageListFor(category) {
    if (category === "hungry") return customPetImagesHungry;
    if (category === "playful") return customPetImagesPlayful;
    return customPetImagesIdle;
  }

  function setCustomPetImageListFor(category, list) {
    if (category === "hungry") customPetImagesHungry = list;
    else if (category === "playful") customPetImagesPlayful = list;
    else customPetImagesIdle = list;
  }

  // Lets the user pick several files at once for a category (e.g. a handful
  // of "idle" frames to cycle through) rather than one file at a time.
  async function pickCustomPetImages(category) {
    customPetError = null;
    try {
      const paths = await openDialog({
        multiple: true,
        filters: [{ name: "Image", extensions: ["png", "jpg", "jpeg", "gif", "webp"] }],
      });
      if (!paths || paths.length === 0) return;
      customPetPicking = category;
      const list = Array.isArray(paths) ? paths : [paths];
      const resized = [];
      for (const path of list) {
        const dataUrl = await invoke("read_image_as_data_url", { path });
        resized.push(await resizeImageDataUrl(dataUrl, 256));
      }
      setCustomPetImageListFor(category, [...customPetImageListFor(category), ...resized]);
    } catch {
      customPetError = "Couldn't load that image.";
    } finally {
      customPetPicking = null;
    }
  }

  function removeCustomPetImage(category, index) {
    setCustomPetImageListFor(
      category,
      customPetImageListFor(category).filter((_, i) => i !== index)
    );
  }

  function confirmCreateCustomPet() {
    const name = customPetName.trim();
    if (!name || customPetImagesIdle.length === 0 || credits < CUSTOM_PET_COST) return;
    const images = {
      idle: customPetImagesIdle,
      hungry: customPetImagesHungry,
      playful: customPetImagesPlayful,
    };
    const sayings = {
      idle: parseSayingLines(customPetSayingsIdle),
      pet: parseSayingLines(customPetSayingsPet),
      fed: parseSayingLines(customPetSayingsFed),
      played: parseSayingLines(customPetSayingsPlayed),
    };
    onCreateCustomPet?.(name, images, sayings);
    creatingCustomPet = false;
  }

  // ---- Settings: manage existing custom pets (rename, change art, edit
  // sayings, delete) — a separate draft object from the creation form above,
  // since editing one pet shouldn't disturb an in-progress "create a new
  // pet" flow and vice versa. ----
  let managingPetId = $state(null); // id of the custom pet currently expanded for editing
  let editPetDraft = $state(null); // { name, images: {idle,hungry,playful}, sayings: {...} }
  let editPetPicking = $state(null); // which category's dialog/read is in flight, if any
  let editPetError = $state(null);
  let confirmDeletePet = $state(null); // the custom pet object pending delete confirmation

  function startManagePet(pet) {
    managingPetId = pet.id;
    editPetError = null;
    settingsView = "manage-pet";
    editPetDraft = {
      name: pet.name,
      images: {
        idle: [...(pet.images?.idle ?? [])],
        hungry: [...(pet.images?.hungry ?? [])],
        playful: [...(pet.images?.playful ?? [])],
      },
      sayings: {
        idle: (pet.sayings?.idle ?? []).join("\n"),
        pet: (pet.sayings?.pet ?? []).join("\n"),
        fed: (pet.sayings?.fed ?? []).join("\n"),
        played: (pet.sayings?.played ?? []).join("\n"),
        hungry: (pet.sayings?.hungry ?? []).join("\n"),
        bored: (pet.sayings?.bored ?? []).join("\n"),
      },
    };
  }

  // The manage-pet page's "← Back" — discards any unsaved edits, same as
  // the Store's pack-navigation back button. Saving is its own explicit
  // button (see saveManagePet) so there's no ambiguity between the two —
  // that ambiguity (a single toggling "Manage"/"Close" button) is why
  // sayings edits previously looked like they weren't being saved: closing
  // the panel to "confirm" it was actually discarding it.
  function cancelManagePet() {
    managingPetId = null;
    editPetDraft = null;
    editPetError = null;
    settingsView = "main";
  }

  async function pickEditPetImages(category) {
    if (!editPetDraft) return;
    editPetError = null;
    try {
      const paths = await openDialog({
        multiple: true,
        filters: [{ name: "Image", extensions: ["png", "jpg", "jpeg", "gif", "webp"] }],
      });
      if (!paths || paths.length === 0) return;
      editPetPicking = category;
      const list = Array.isArray(paths) ? paths : [paths];
      const resized = [];
      for (const path of list) {
        const dataUrl = await invoke("read_image_as_data_url", { path });
        resized.push(await resizeImageDataUrl(dataUrl, 256));
      }
      editPetDraft.images[category] = [...editPetDraft.images[category], ...resized];
    } catch {
      editPetError = "Couldn't load that image.";
    } finally {
      editPetPicking = null;
    }
  }

  function removeEditPetImage(category, index) {
    if (!editPetDraft) return;
    editPetDraft.images[category] = editPetDraft.images[category].filter((_, i) => i !== index);
  }

  function saveManagePet() {
    if (!editPetDraft || !managingPetId) return;
    const name = editPetDraft.name.trim();
    if (!name || editPetDraft.images.idle.length === 0) return;
    onUpdateCustomPet?.(managingPetId, {
      name,
      images: {
        idle: editPetDraft.images.idle,
        hungry: editPetDraft.images.hungry,
        playful: editPetDraft.images.playful,
      },
      sayings: {
        idle: parseSayingLines(editPetDraft.sayings.idle),
        pet: parseSayingLines(editPetDraft.sayings.pet),
        fed: parseSayingLines(editPetDraft.sayings.fed),
        played: parseSayingLines(editPetDraft.sayings.played),
        hungry: parseSayingLines(editPetDraft.sayings.hungry),
        bored: parseSayingLines(editPetDraft.sayings.bored),
      },
    });
    managingPetId = null;
    editPetDraft = null;
    settingsView = "main";
  }

  function requestDeletePet(pet) {
    confirmDeletePet = pet;
  }

  function cancelDeletePet() {
    confirmDeletePet = null;
  }

  function confirmDeletePetNow() {
    if (!confirmDeletePet) return;
    onDeleteCustomPet?.(confirmDeletePet.id);
    if (managingPetId === confirmDeletePet.id) {
      managingPetId = null;
      editPetDraft = null;
      settingsView = "main";
    }
    confirmDeletePet = null;
  }

  function handleDeletePetModalKeydown(event) {
    if (event.key === "Escape") cancelDeletePet();
    else if (event.key === "Enter") confirmDeletePetNow();
  }

  function startTagEdit(tag) {
    editingTag = tag;
    editingTagValue = tag;
  }

  function cancelTagEdit() {
    editingTag = null;
    editingTagValue = "";
  }

  async function commitTagRename(oldTag) {
    const newTag = editingTagValue.trim();
    cancelTagEdit();
    if (!newTag || newTag === oldTag) return;
    await onRenameTag?.(oldTag, newTag);
  }

  function handleManageTagKeydown(event, tag) {
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      commitTagRename(tag);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancelTagEdit();
    }
  }

  function startTemplateEdit(tpl) {
    editingTemplateId = tpl.id;
    editingTemplateValue = tpl.name;
  }

  function cancelTemplateEdit() {
    editingTemplateId = null;
    editingTemplateValue = "";
  }

  async function commitTemplateRename(tpl) {
    const name = editingTemplateValue.trim();
    cancelTemplateEdit();
    if (!name || name === tpl.name) return;
    await onRenameTemplate?.(tpl.id, name);
  }

  function handleManageTemplateKeydown(event, tpl) {
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      commitTemplateRename(tpl);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancelTemplateEdit();
    }
  }

  // The parent wraps this component in {#key selectedNote.id}, so a whole
  // new NoteEditor instance is created whenever the selected note changes —
  // these are intentionally only the *initial* values for this instance.
  // svelte-ignore state_referenced_locally
  let title = $state(note.title);

  let saveTimer;
  let titleInputEl;
  let findInputEl;
  let bodyEl;

  // Undo for an accidentally-deleted checklist group: removeChecklistBlock
  // is the one path that deletes a whole group (as opposed to one item
  // within it), so that's the one place that snapshots what it removed.
  // Kept as a single most-recent entry with a toast, not a full history —
  // simple, and matches what was actually asked for.
  let lastDeletedGroup = $state(null); // { title, items, index } | null
  let undoToastTimer;

  // ---- Gamification: earned-item tracking + credit toasts -----------------
  //
  // Which checklist items on THIS note have already paid out their one-time
  // completion credit, ever — loaded once from the note's saved column and
  // never reset just by unchecking/rechecking an item, matching "permanent,
  // ever" so rapid checking/unchecking can't be farmed for credits.
  let earnedItemIds = new Set(
    (note.earned_item_ids || "").split(",").filter(Boolean)
  );

  // A short queue of "+N" toasts floating up near the credits badge. Several
  // can be visible at once (e.g. checking off a few items quickly).
  let creditToasts = $state([]);
  let creditToastSeq = 0;

  function awardCredits(amount) {
    onEarnCredits?.(amount);
    const id = ++creditToastSeq;
    creditToasts = [...creditToasts, { id, amount }];
    setTimeout(() => {
      creditToasts = creditToasts.filter((t) => t.id !== id);
    }, 1100);
  }

  function generateItemId() {
    try {
      return crypto.randomUUID();
    } catch {
      return "id" + Math.random().toString(36).slice(2) + Date.now().toString(36);
    }
  }

  // The body is a sequence of "blocks", each its own DOM element:
  //   - a plain text block: a normal contenteditable <div>, free-flowing —
  //     the browser handles wrapping, multi-line text, selection, and paste
  //     natively, so there's nothing custom to fight with here.
  //   - a checklist block: a distinct, visually grouped list of checkbox
  //     rows, each row a real <input type="checkbox"> next to its own
  //     <textarea>. Checkboxes can only ever be added as a whole block (or
  //     a new row within one) via the toolbar button or Enter inside an
  //     existing checklist — never inserted loose into running text — so a
  //     checkbox can never end up mid-sentence or get knocked out of place.
  // The DOM is built once when the note loads and is the source of truth
  // while editing; it's read back into plain text only when saving.
  let activeBlock = null; // last-focused block (text-block, checklist-block, or bullet-list-block)
  let activeItem = null; // last-focused checklist row, if activeBlock is one
  let activeBulletItem = null; // last-focused bullet row, if activeBlock is one
  // Last-known caret position inside a text-block, kept live via a
  // `selectionchange` listener (see initBody) so the toolbar's checklist
  // button can insert a new group exactly where the cursor is, even though
  // clicking the button itself moves focus off the text-block first.
  let savedTextRange = null;

  // Tracks an in-progress drag gesture started from a drag handle:
  //   { kind: "item", el, container } — reordering a row within its own
  //     checklist block (container = that checklist-block; rows never leave
  //     their group).
  //   { kind: "block", el } — reordering a whole block (text or checklist)
  //     within the body.
  let dragState = null;

  // "Save as template": a two-step modal off the disk icon — first a yes/no
  // confirmation, then (on yes) a name field — that copies this note's
  // current title/body/tags into the templates table.
  let templateModalStep = $state(null); // null | "confirm" | "name"
  let templateNameInput = $state("");
  let templateNameInputEl;

  // "Find in note": search box with match count + prev/next, like a
  // browser's Ctrl+F. Title matches and checklist item matches both use a
  // small canvas-measured overlay (a highlight-layer div drawn behind the
  // textarea, same technique for both), since neither is a place you can
  // drop a <mark> into. Text-block matches are real <mark> elements
  // inserted directly into that block, since the browser positions/wraps
  // those for us. All three are merged into one ordered `matchEls` list
  // (plus titleMatches) so next/prev walks the note top to bottom.
  let findOpen = $state(false);
  let findQuery = $state("");
  let currentMatchIndex = $state(0);
  let bodyMatchCount = $state(0);
  let matchEls = [];

  // Tags are stored as a comma-separated string in the database, parsed here
  // into a plain array for the chip UI below.
  // svelte-ignore state_referenced_locally
  let tags = $state(parseTags(note.tags));
  let tagInput = $state("");

  // Whether the body has no real content, just for showing/hiding the
  // placeholder text (a contenteditable div can't use a native
  // `placeholder` attribute, and this needs to also account for checklist
  // rows, whose text lives in <textarea> values rather than DOM text).
  // svelte-ignore state_referenced_locally
  let bodyEmpty = $state(note.body.trim() === "");

  function parseTags(tagString) {
    if (!tagString) return [];
    return tagString
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
  }

  function addTag() {
    const value = tagInput.trim();
    tagInput = "";
    if (!value) return;
    const exists = tags.some((t) => t.toLowerCase() === value.toLowerCase());
    if (!exists) {
      tags.push(value);
      scheduleSave();
    }
  }

  function handleTagKeydown(event) {
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      addTag();
    } else if (event.key === "Backspace" && tagInput === "" && tags.length > 0) {
      tags.pop();
      scheduleSave();
    }
  }

  function removeTag(index) {
    tags.splice(index, 1);
    scheduleSave();
  }

  function findAllOccurrences(haystack, needle) {
    const positions = [];
    const lower = haystack.toLowerCase();
    let i = 0;
    while ((i = lower.indexOf(needle, i)) !== -1) {
      positions.push(i);
      i += needle.length;
    }
    return positions;
  }

  function computeTitleMatches(query) {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return findAllOccurrences(title, q).map((start, idx) => ({
      idx,
      start,
      end: start + q.length,
    }));
  }

  let titleMatches = $derived(computeTitleMatches(findQuery));
  let totalMatches = $derived(titleMatches.length + bodyMatchCount);

  let measureCanvas;
  function measureTextWidth(el, text) {
    if (!el || !text) return 0;
    if (!measureCanvas) measureCanvas = document.createElement("canvas");
    const ctx = measureCanvas.getContext("2d");
    ctx.font = getComputedStyle(el).font;
    return ctx.measureText(text).width;
  }

  let titleHighlights = $derived(
    titleMatches.map((m) => ({
      idx: m.idx,
      left: measureTextWidth(titleInputEl, title.slice(0, m.start)),
      width: measureTextWidth(titleInputEl, title.slice(m.start, m.end)) || 4,
      isCurrent: m.idx === currentMatchIndex,
    }))
  );

  // Removes every <mark> the previous search inserted into text blocks
  // (merging their text back into the surrounding text nodes) and clears
  // every checklist item's highlight overlay.
  function clearBodyMarks() {
    if (!bodyEl) return;
    bodyEl.querySelectorAll("mark.hl-mark").forEach((mark) => {
      const parent = mark.parentNode;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      parent.removeChild(mark);
      parent.normalize();
    });
    bodyEl.querySelectorAll(".check-item .highlight-layer").forEach((layer) => {
      layer.innerHTML = "";
    });
  }

  // Finds every occurrence of `query` in one text block and wraps each in a
  // <mark>, returning the marks in document order.
  function markTextBlock(block, q) {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    const textNodes = [];
    let node;
    while ((node = walker.nextNode())) textNodes.push(node);
    for (const textNode of textNodes) {
      const lower = textNode.textContent.toLowerCase();
      const ranges = [];
      let i = 0;
      while ((i = lower.indexOf(q, i)) !== -1) {
        ranges.push([i, i + q.length]);
        i += q.length;
      }
      for (let r = ranges.length - 1; r >= 0; r--) {
        const [start, end] = ranges[r];
        const range = document.createRange();
        range.setStart(textNode, start);
        range.setEnd(textNode, end);
        const mark = document.createElement("mark");
        mark.className = "hl-mark";
        range.surroundContents(mark);
      }
    }
    return Array.from(block.querySelectorAll("mark.hl-mark"));
  }

  // Finds every occurrence of `query` in one checklist row's textarea and
  // draws it as a positioned span in that row's highlight-layer overlay
  // (the textarea itself can't hold a <mark>), returning the spans in order.
  function markChecklistItem(row, q) {
    const ta = row.querySelector(".line-text");
    const layer = row.querySelector(".highlight-layer");
    const text = ta.value;
    const lower = text.toLowerCase();
    const spans = [];
    let i = 0;
    while ((i = lower.indexOf(q, i)) !== -1) {
      const span = document.createElement("span");
      span.className = "item-hl-mark";
      span.style.left = measureTextWidth(ta, text.slice(0, i)) + "px";
      span.style.width = (measureTextWidth(ta, text.slice(i, i + q.length)) || 4) + "px";
      layer.appendChild(span);
      spans.push(span);
      i += q.length;
    }
    return spans;
  }

  // Walks the body in document order, highlighting matches in every text
  // block and every checklist item, and merges them into one ordered list
  // so Find's next/prev moves top-to-bottom through the whole note.
  function applyBodyMarks(query) {
    clearBodyMarks();
    matchEls = [];
    const q = query.trim().toLowerCase();
    if (!q || !bodyEl) {
      bodyMatchCount = 0;
      return;
    }
    for (const block of bodyEl.children) {
      if (block.classList.contains("checklist-block")) {
        block.querySelectorAll(".check-item").forEach((row) => {
          matchEls.push(...markChecklistItem(row, q));
        });
      } else if (block.classList.contains("text-block") || block.classList.contains("bullet-list-block")) {
        matchEls.push(...markTextBlock(block, q));
      }
    }
    bodyMatchCount = matchEls.length;
  }

  function markCurrent() {
    bodyEl?.querySelectorAll("mark.hl-mark.current, .item-hl-mark.current").forEach((m) =>
      m.classList.remove("current")
    );
    const bodyIdx = currentMatchIndex - titleMatches.length;
    if (bodyIdx >= 0 && matchEls[bodyIdx]) {
      matchEls[bodyIdx].classList.add("current");
    }
  }

  function scrollToMatch(index) {
    if (index < titleMatches.length) {
      titleInputEl?.scrollIntoView?.({ block: "center" });
    } else {
      matchEls[index - titleMatches.length]?.scrollIntoView?.({ block: "center" });
    }
  }

  function handleFindInput(event) {
    findQuery = event.target.value;
    applyBodyMarks(findQuery);
    currentMatchIndex = 0;
    markCurrent();
    if (totalMatches > 0) scrollToMatch(0);
  }

  function nextMatch() {
    if (totalMatches === 0) return;
    currentMatchIndex = (currentMatchIndex + 1) % totalMatches;
    markCurrent();
    scrollToMatch(currentMatchIndex);
  }

  function prevMatch() {
    if (totalMatches === 0) return;
    currentMatchIndex = (currentMatchIndex - 1 + totalMatches) % totalMatches;
    markCurrent();
    scrollToMatch(currentMatchIndex);
  }

  function handleFindKeydown(event) {
    if (event.key === "Enter") {
      event.preventDefault();
      if (event.shiftKey) {
        prevMatch();
      } else {
        nextMatch();
      }
    } else if (event.key === "Escape") {
      closeFind();
    }
  }

  function openFind() {
    findOpen = true;
    tick().then(() => findInputEl?.focus());
  }

  function closeFind() {
    findOpen = false;
    findQuery = "";
    currentMatchIndex = 0;
    clearBodyMarks();
    bodyMatchCount = 0;
  }

  // The title is a <textarea> (so long titles wrap) but should still behave
  // like a single-field title: Enter moves on to the body instead of
  // inserting a line break.
  function handleTitleKeydown(event) {
    if (event.key === "Enter") {
      event.preventDefault();
      focusBodyStart();
    }
  }

  function focusBodyStart() {
    const first = bodyEl?.firstElementChild;
    if (!first) return;
    if (first.classList.contains("checklist-block")) {
      focusChecklistItem(first.querySelector(".check-item"), 0);
    } else if (first.classList.contains("bullet-list-block")) {
      focusBulletItem(first.querySelector(".bullet-item"), 0);
    } else {
      focusTextBlock(first, false);
    }
  }

  // The title textarea grows to fit its content. This resizes it both when
  // Svelte's own update cycle runs (the `update` hook, fired when the bound
  // `_text` param changes) and directly off the native "input" event (paste
  // included) — the native event always fires after the browser has already
  // applied the new value, whereas waiting only on Svelte's cycle can lag a
  // tick behind a big paste and measure a stale, too-small height.
  function autoResize(node, _text) {
    function resize() {
      node.style.height = "auto";
      node.style.height = node.scrollHeight + "px";
    }
    resize();
    node.addEventListener("input", resize);
    return {
      update: resize,
      destroy() {
        node.removeEventListener("input", resize);
      },
    };
  }

  // ---- Body blocks --------------------------------------------------------

  function resizeTextarea(ta) {
    ta.style.height = "auto";
    ta.style.height = ta.scrollHeight + "px";
  }

  // ---- Highlights ----------------------------------------------------------
  //
  // Highlighted text in a text block is a <span class="text-hl" data-c="y">.
  // In the saved body it's written as "=={y}highlighted words==" (y/g/p/b/a
  // = yellow/green/pink/blue/accent). Plain "==" someone types without the
  // {letter} is left alone.
  const HL_COLORS = [
    { id: "y", label: "Yellow", swatch: "#ffd84d" },
    { id: "g", label: "Green", swatch: "#5fe3a1" },
    { id: "p", label: "Pink", swatch: "#ff8fc7" },
    { id: "b", label: "Blue", swatch: "#7cc4ff" },
    { id: "a", label: "Theme color", swatch: "var(--accent)" },
  ];
  const HL_RE = /==\{([a-z])\}([\s\S]*?)==/g;

  function makeHighlightSpan(color) {
    const span = document.createElement("span");
    span.className = "text-hl";
    span.dataset.c = color;
    return span;
  }

  function makeTextBlock(text) {
    const div = document.createElement("div");
    div.className = "block text-block";
    div.contentEditable = "true";
    if (!text) {
      div.innerHTML = "<br>";
      return div;
    }
    if (!text.includes("=={")) {
      div.textContent = text;
      return div;
    }
    let last = 0;
    for (const m of text.matchAll(HL_RE)) {
      if (m.index > last) div.appendChild(document.createTextNode(text.slice(last, m.index)));
      const span = makeHighlightSpan(m[1]);
      span.textContent = m[2];
      div.appendChild(span);
      last = m.index + m[0].length;
    }
    if (last < text.length) div.appendChild(document.createTextNode(text.slice(last)));
    return div;
  }

  // Reads a text block back to plain text, writing highlights as
  // "=={c}...==". Mirrors how innerText turns contenteditable's <div>/<br>
  // line structure into newlines; only used for blocks that actually have a
  // highlight in them (everything else still uses innerText as before).
  function serializeInline(node) {
    let out = "";
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        out += child.nodeValue;
      } else if (child.nodeName === "BR") {
        out += "\n";
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        if (child.classList.contains("hl-mark")) {
          out += serializeInline(child);
          continue;
        }
        const isBlock = child.nodeName === "DIV" || child.nodeName === "P";
        let inner = serializeInline(child);
        if (child.classList.contains("text-hl") && inner) {
          inner = `=={${child.dataset.c || "y"}}${inner}==`;
        }
        if (isBlock && out !== "" && !out.endsWith("\n")) out += "\n";
        out += inner;
      }
    }
    return out;
  }

  function serializeTextBlock(block) {
    if (!block.querySelector(".text-hl")) return block.innerText.replace(/\n$/, "");
    return serializeInline(block).replace(/\n$/, "");
  }

  let hlMenuOpen = $state(false);

  // Splits the highlight (if any) that contains a range edge, so the edge sits
  // *between* nodes instead of inside a highlight. Returns the position as
  // {parent, index}, or null if the edge wasn't inside a highlight.
  function splitHighlightAt(container, offset) {
    const el = container.nodeType === Node.TEXT_NODE ? container.parentElement : container;
    const span = el?.closest?.(".text-hl");
    if (!span) return null;
    const r = document.createRange();
    r.setStart(container, offset);
    r.setEnd(span, span.childNodes.length);
    const tail = r.extractContents();
    const parent = span.parentNode;
    const idx = Array.prototype.indexOf.call(parent.childNodes, span);
    if (tail.textContent) {
      const rest = makeHighlightSpan(span.dataset.c || "y");
      rest.appendChild(tail);
      parent.insertBefore(rest, span.nextSibling);
    }
    if (!span.textContent) {
      span.remove();
      return { parent, index: idx };
    }
    return { parent, index: idx + 1 };
  }

  // Moves both edges of `range` out of any highlight they're in. Empty text
  // nodes are left as markers (returned) so the range can find its place
  // again; the caller removes them when done.
  function isolateRangeFromHighlights(range) {
    const markers = [];
    const place = (pos) => {
      const m = document.createTextNode("");
      pos.parent.insertBefore(m, pos.parent.childNodes[pos.index] || null);
      markers.push(m);
      return m;
    };
    let endMarker = null;
    let startMarker = null;
    const endPos = splitHighlightAt(range.endContainer, range.endOffset);
    if (endPos) endMarker = place(endPos);
    const startPos = splitHighlightAt(range.startContainer, range.startOffset);
    if (startPos) startMarker = place(startPos);
    if (startMarker) range.setStartAfter(startMarker);
    if (endMarker) range.setEndBefore(endMarker);
    return markers;
  }

  // Highlights the selected text in a text block (or, with color null,
  // removes highlighting from the selection / the highlight under the
  // caret). The toolbar buttons use onmousedown + preventDefault so the
  // selection survives the click.
  function applyHighlight(color) {
    hlMenuOpen = false;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || !bodyEl) return;
    const range = sel.getRangeAt(0);
    const startEl =
      range.startContainer.nodeType === Node.TEXT_NODE
        ? range.startContainer.parentElement
        : range.startContainer;
    const block = startEl?.closest?.(".text-block");
    if (!block || !bodyEl.contains(block) || !block.contains(range.endContainer)) return;

    if (range.collapsed) {
      // Caret inside a highlight: remove it (or recolor it).
      const span = startEl.closest(".text-hl");
      if (!span) return;
      if (color) {
        span.dataset.c = color;
      } else {
        const parent = span.parentNode;
        while (span.firstChild) parent.insertBefore(span.firstChild, span);
        span.remove();
        parent.normalize();
      }
      finishBodyChange();
      return;
    }

    // Picking the color the selection is already fully highlighted in
    // toggles it off.
    const within = startEl.closest(".text-hl");
    if (color && within && within.dataset.c === color && within.contains(range.endContainer)) {
      color = null;
    }

    // If the selection starts or ends *inside* a highlight, split that
    // highlight at the edge first — otherwise the (un)highlighted text would
    // just be put back inside the old highlight and nothing would change.
    const markers = isolateRangeFromHighlights(range);

    const frag = range.extractContents();
    // Any highlight inside the selection is replaced, not nested.
    frag.querySelectorAll(".text-hl").forEach((inner) => {
      const parent = inner.parentNode;
      while (inner.firstChild) parent.insertBefore(inner.firstChild, inner);
      inner.remove();
    });
    let toInsert = frag;
    if (color) {
      const span = makeHighlightSpan(color);
      span.appendChild(frag);
      toInsert = span;
    }
    const firstNode = toInsert.nodeType === Node.DOCUMENT_FRAGMENT_NODE ? toInsert.firstChild : toInsert;
    const lastNode = toInsert.nodeType === Node.DOCUMENT_FRAGMENT_NODE ? toInsert.lastChild : toInsert;
    range.insertNode(toInsert);
    markers.forEach((m) => m.remove());
    // A selection that started/ended inside an existing highlight leaves an
    // empty shell of it behind — tidy those up.
    block.querySelectorAll(".text-hl").forEach((sp) => {
      if (!sp.textContent) sp.remove();
    });
    // Reselect what was just (un)highlighted so a second click recolors it.
    if (firstNode && lastNode && block.contains(firstNode) && block.contains(lastNode)) {
      const r = document.createRange();
      r.setStartBefore(firstNode);
      r.setEndAfter(lastNode);
      sel.removeAllRanges();
      sel.addRange(r);
    }
    finishBodyChange();
  }

  // ---- Indenting (checklist rows and bullet rows) --------------------------
  const MAX_CHECK_LEVEL = 3;

  function applyCheckLevel(row, level) {
    const clamped = Math.max(0, Math.min(level, MAX_CHECK_LEVEL));
    if (clamped) row.dataset.level = clamped;
    else delete row.dataset.level;
    row.style.marginLeft = clamped ? `${clamped * 24}px` : "";
    return clamped;
  }

  function checkLevel(row) {
    return parseInt(row?.dataset.level || "0", 10);
  }

  // A row can only go one level deeper than the row above it — that's what
  // makes it a sub-item of that row.
  function indentCheckItem(row, delta) {
    const level = checkLevel(row);
    if (delta < 0) {
      applyCheckLevel(row, level - 1);
    } else {
      const prev = row.previousElementSibling;
      const prevLevel = prev?.classList.contains("check-item") ? checkLevel(prev) : -1;
      applyCheckLevel(row, Math.min(level + 1, prevLevel + 1));
    }
    finishBodyChange();
  }

  function indentBulletItem(row, delta) {
    const level = parseInt(row.dataset.level || "0", 10);
    if (delta < 0) {
      applyBulletLevel(row, level - 1);
    } else {
      const prev = row.previousElementSibling;
      const prevLevel = prev ? parseInt(prev.dataset.level || "0", 10) : 0;
      applyBulletLevel(row, Math.min(level + 1, prevLevel + 1));
    }
    finishBodyChange();
  }

  // Toolbar indent/outdent: works on whichever checklist or bullet row last
  // had focus.
  function indentActive(delta) {
    if (activeItem && bodyEl?.contains(activeItem)) {
      indentCheckItem(activeItem, delta);
      activeItem.querySelector(".line-text")?.focus();
    } else if (activeBulletItem && bodyEl?.contains(activeBulletItem)) {
      indentBulletItem(activeBulletItem, delta);
      activeBulletItem.querySelector(".line-text")?.focus();
    }
  }

  // ---- Images ---------------------------------------------------------------
  //
  // An image is its own block in the body, saved as "-!IMG <id> <width>"
  // (width in px, or "full"). The picture itself is stored once in the
  // images table and loaded by id.
  const IMAGE_PRESETS = [
    { label: "S", width: 220 },
    { label: "M", width: 400 },
    { label: "L", width: 620 },
    { label: "Fit", width: "full" },
  ];
  const imageCache = new Map(); // id -> data URL, for this editor instance
  let imageError = $state(null);

  function setImageWidth(block, width) {
    block.dataset.width = String(width);
    const frame = block.querySelector(".image-frame");
    if (frame) frame.style.width = width === "full" ? "100%" : `${width}px`;
  }

  function makeImageBlock(id, width = 400) {
    const block = document.createElement("div");
    block.className = "block image-block";
    block.contentEditable = "false";
    block.dataset.imgId = String(id);

    const handle = makeDragHandle("group-handle image-handle");
    const frame = document.createElement("div");
    frame.className = "image-frame";
    const img = document.createElement("img");
    img.className = "note-image";
    img.alt = "";
    img.draggable = false;
    frame.appendChild(img);

    const tools = document.createElement("div");
    tools.className = "image-tools";
    for (const p of IMAGE_PRESETS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "image-tool";
      b.dataset.imgWidth = String(p.width);
      b.textContent = p.label;
      b.title = p.width === "full" ? "Fit to the page width" : `${p.width}px wide`;
      tools.appendChild(b);
    }
    const del = document.createElement("button");
    del.type = "button";
    del.className = "image-tool image-delete";
    del.title = "Remove image";
    del.textContent = "×";
    tools.appendChild(del);
    frame.appendChild(tools);

    const resize = document.createElement("div");
    resize.className = "image-resize";
    resize.title = "Drag to resize";
    frame.appendChild(resize);

    block.appendChild(handle);
    block.appendChild(frame);
    setImageWidth(block, width === "full" ? "full" : parseInt(width, 10) || 400);

    const cached = imageCache.get(String(id));
    if (cached) {
      img.src = cached;
    } else {
      getImage(id)
        .then((data) => {
          if (data) {
            imageCache.set(String(id), data);
            img.src = data;
          } else {
            frame.classList.add("missing");
          }
        })
        .catch(() => frame.classList.add("missing"));
    }
    return block;
  }

  // Shrinks big pictures before storing them (photos can be many MB); GIFs
  // are kept as-is so animated ones still move.
  function prepareImageDataUrl(dataUrl) {
    if (dataUrl.startsWith("data:image/gif")) return Promise.resolve(dataUrl);
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const max = 1600;
        let { width, height } = img;
        if (width > max || height > max) {
          const k = max / Math.max(width, height);
          width = Math.round(width * k);
          height = Math.round(height * k);
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        canvas.getContext("2d").drawImage(img, 0, 0, width, height);
        const isPng = dataUrl.startsWith("data:image/png");
        resolve(isPng ? canvas.toDataURL("image/png") : canvas.toDataURL("image/webp", 0.9));
      };
      img.onerror = () => reject(new Error("image failed to load"));
      img.src = dataUrl;
    });
  }

  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }

  // Puts a new block where the caret is: splits the text block at the caret
  // (like the checklist button does), else goes after `afterBlock`.
  function insertBlockAt(newBlock, afterBlock) {
    const splitBlock =
      afterBlock &&
      afterBlock.classList?.contains("text-block") &&
      savedTextRange &&
      afterBlock.contains(savedTextRange.startContainer)
        ? afterBlock
        : null;
    if (splitBlock) {
      const range = savedTextRange.cloneRange();
      range.setEnd(splitBlock, splitBlock.childNodes.length);
      const afterFragment = range.extractContents();
      splitBlock.after(newBlock);
      const trailing = document.createElement("div");
      trailing.className = "block text-block";
      trailing.contentEditable = "true";
      trailing.appendChild(afterFragment);
      if (!trailing.textContent.trim()) trailing.innerHTML = "<br>";
      newBlock.after(trailing);
      if (!splitBlock.textContent.trim()) splitBlock.innerHTML = "<br>";
      savedTextRange = null;
    } else if (afterBlock && bodyEl.contains(afterBlock)) {
      afterBlock.after(newBlock);
    } else {
      bodyEl.appendChild(newBlock);
    }
  }

  async function insertImagesFromDataUrls(dataUrls, afterBlock = activeBlock) {
    imageError = null;
    let anchor = afterBlock && bodyEl.contains(afterBlock) ? afterBlock : bodyEl.lastElementChild;
    let first = true;
    for (const raw of dataUrls) {
      try {
        const dataUrl = await prepareImageDataUrl(raw);
        const id = await saveImage(dataUrl);
        imageCache.set(String(id), dataUrl);
        const block = makeImageBlock(id, 400);
        if (first) insertBlockAt(block, anchor);
        else anchor.after(block);
        first = false;
        anchor = block;
      } catch {
        imageError = "Couldn't add that image.";
        setTimeout(() => (imageError = null), 3000);
      }
    }
    if (anchor?.classList?.contains("image-block")) {
      focusTextBlock(ensureTextBlockAfter(anchor), false);
    }
    finishBodyChange();
  }

  async function pickNoteImages() {
    const afterBlock = activeBlock;
    try {
      const paths = await openDialog({
        multiple: true,
        filters: [{ name: "Image", extensions: ["png", "jpg", "jpeg", "gif", "webp"] }],
      });
      if (!paths || paths.length === 0) return;
      const list = Array.isArray(paths) ? paths : [paths];
      const urls = [];
      for (const path of list) urls.push(await invoke("read_image_as_data_url", { path }));
      await insertImagesFromDataUrls(urls, afterBlock);
    } catch {
      imageError = "Couldn't add that image.";
      setTimeout(() => (imageError = null), 3000);
    }
  }

  function imageFilesFrom(dataTransfer) {
    return Array.from(dataTransfer?.files || []).filter((f) => f.type.startsWith("image/"));
  }

  // Image tool buttons (S/M/L/Fit, remove) inside an image block.
  function handleImageToolClick(event) {
    const btn = event.target.closest(".image-tool");
    if (!btn) return false;
    const block = btn.closest(".image-block");
    if (!block) return false;
    if (btn.classList.contains("image-delete")) {
      const next = ensureTextBlockAfter(block);
      block.remove();
      focusTextBlock(next, false);
    } else {
      const w = btn.dataset.imgWidth;
      setImageWidth(block, w === "full" ? "full" : parseInt(w, 10));
    }
    finishBodyChange();
    return true;
  }

  // Dragging an image's corner handle resizes it (keeping its shape).
  function handleImageResizeDown(event) {
    const handle = event.target.closest?.(".image-resize");
    if (!handle || event.button !== 0) return;
    event.preventDefault();
    const block = handle.closest(".image-block");
    const frame = block.querySelector(".image-frame");
    const startX = event.clientX;
    const startW = frame.getBoundingClientRect().width;
    const maxW = bodyEl.getBoundingClientRect().width - 40;
    // The editor may be zoomed by UI scale; convert screen px to CSS px.
    const zoom = startW / (frame.offsetWidth || startW) || 1;
    block.classList.add("resizing");
    const move = (e) => {
      const w = Math.round(Math.max(80, Math.min(maxW, startW + (e.clientX - startX))) / zoom);
      setImageWidth(block, w);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      block.classList.remove("resizing");
      finishBodyChange();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  // A small grip handle used to start a drag (item-level or group-level).
  // Only the handle itself is draggable="true" — never the whole row/block —
  // so normal text selection and editing elsewhere in the row is untouched.
  function makeDragHandle(extraClass) {
    const handle = document.createElement("span");
    handle.className = extraClass ? `drag-handle ${extraClass}` : "drag-handle";
    handle.draggable = true;
    handle.setAttribute("aria-hidden", "true");
    handle.innerHTML =
      '<svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor">' +
      '<circle cx="2.5" cy="2.5" r="1.5"/><circle cx="7.5" cy="2.5" r="1.5"/>' +
      '<circle cx="2.5" cy="8" r="1.5"/><circle cx="7.5" cy="8" r="1.5"/>' +
      '<circle cx="2.5" cy="13.5" r="1.5"/><circle cx="7.5" cy="13.5" r="1.5"/>' +
      "</svg>";
    return handle;
  }

  // The little date chip at the end of a checklist row. Empty rows show a
  // faint calendar icon on hover; a row with a due date shows "Fri 3pm"
  // (red once it's overdue and still unchecked). Clicking it opens the due
  // date picker; typing "@fri 3pm" at the end of the item does the same.
  function setRowDue(row, due) {
    if (due) row.dataset.due = due;
    else delete row.dataset.due;
    const chip = row.querySelector(".due-chip");
    if (!chip) return;
    const checked = row.querySelector(".line-checkbox")?.checked;
    chip.classList.toggle("empty", !due);
    chip.classList.toggle("overdue", !!due && !checked && isOverdue(due));
    chip.title = due ? "Change due date (shows in the Planner)" : "Add a due date (or type @fri 3pm)";
    chip.textContent = due ? `📅 ${formatDueLabel(due)}` : "📅";
  }

  function makeCheckItem(text, checked = false, itemId = null, due = null, level = 0) {
    const row = document.createElement("div");
    row.className = "check-item";
    if (checked) row.classList.add("checked");
    // A stable id, kept across saves/reloads (see serializeBody's "-@ID"
    // line), so a completed item can only ever earn its credit once, even
    // across sessions.
    row.dataset.itemId = itemId || generateItemId();

    const handle = makeDragHandle();
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.className = "line-checkbox";
    cb.checked = checked;

    // Wraps the textarea with a highlight-layer overlay, same technique as
    // the title, so Find can draw match highlights over this row's text.
    const wrap = document.createElement("div");
    wrap.className = "text-wrap";
    const layer = document.createElement("div");
    layer.className = "highlight-layer";
    layer.setAttribute("aria-hidden", "true");
    const ta = document.createElement("textarea");
    ta.className = "line-text";
    ta.rows = 1;
    ta.value = text;
    // Same one-click "select all, just start typing" behavior as the title.
    ta.addEventListener("focus", () => ta.select());
    wrap.appendChild(layer);
    wrap.appendChild(ta);

    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "due-chip";
    chip.tabIndex = -1;

    row.appendChild(handle);
    row.appendChild(cb);
    row.appendChild(wrap);
    row.appendChild(chip);
    setRowDue(row, due);
    applyCheckLevel(row, level);
    return row;
  }

  function makeChecklistBlock(items, groupTitle = "") {
    const block = document.createElement("div");
    block.className = "block checklist-block";

    // Header row: a group-level drag handle (moves the whole checklist
    // relative to other blocks) plus an optional title for the group.
    const header = document.createElement("div");
    header.className = "checklist-header";
    const groupHandle = makeDragHandle("group-handle");
    const titleInput = document.createElement("input");
    titleInput.type = "text";
    titleInput.className = "checklist-title";
    titleInput.placeholder = "List name";
    titleInput.value = groupTitle;
    header.appendChild(groupHandle);
    header.appendChild(titleInput);
    block.appendChild(header);

    for (const it of items) {
      const text = typeof it === "string" ? it : it.text;
      const checked = typeof it === "string" ? false : it.checked;
      const id = typeof it === "string" ? null : it.id;
      const due = typeof it === "string" ? null : it.due || null;
      const level = typeof it === "string" ? 0 : it.level || 0;
      block.appendChild(makeCheckItem(text, checked, id, due, level));
    }
    return block;
  }

  // How deep a sub-bullet can nest (Tab stops indenting past this).
  const MAX_BULLET_LEVEL = 5;
  const BULLET_GLYPHS = ["•", "◦", "▪"];

  // Updates a bullet row's indent level: its stored data attribute, the
  // glyph shown (cycling through BULLET_GLYPHS by depth), and the visual
  // indent itself.
  function applyBulletLevel(row, level) {
    const clamped = Math.max(0, Math.min(level, MAX_BULLET_LEVEL));
    row.dataset.level = clamped;
    row.style.paddingLeft = `${clamped * 22}px`;
    const marker = row.querySelector(".bullet-marker");
    if (marker) marker.textContent = BULLET_GLYPHS[clamped % BULLET_GLYPHS.length];
    return clamped;
  }

  function makeBulletItem(text, level = 0) {
    const row = document.createElement("div");
    row.className = "bullet-item";

    const marker = document.createElement("span");
    marker.className = "bullet-marker";
    marker.setAttribute("aria-hidden", "true");

    const ta = document.createElement("textarea");
    ta.className = "line-text bullet-text";
    ta.rows = 1;
    ta.value = text;
    // Same one-click "select all, just start typing" behavior as the title.
    ta.addEventListener("focus", () => ta.select());

    row.appendChild(marker);
    row.appendChild(ta);
    applyBulletLevel(row, level);
    return row;
  }

  function makeBulletListBlock(items) {
    const block = document.createElement("div");
    block.className = "block bullet-list-block";
    for (const it of items) {
      const text = typeof it === "string" ? it : it.text;
      const level = typeof it === "string" ? 0 : it.level || 0;
      block.appendChild(makeBulletItem(text, level));
    }
    return block;
  }

  // Populates the body from the note's saved text, grouping consecutive
  // "- [ ] "/"- [x] " lines into one checklist block and everything else
  // into text blocks. Runs once, when this NoteEditor instance is created
  // (the parent remounts a fresh instance per note via {#key selectedNote.id})
  // — it never re-runs afterward, since the DOM is the source of truth from
  // here on.
  function initBody(node) {
    const rawLines = note.body.length ? note.body.split("\n") : [""];
    let textLines = [];
    let checkItems = [];
    let bulletItems = [];
    let pendingTitle = "";
    let pendingIds = [];
    let pendingDue = {};

    const flushText = () => {
      if (textLines.length === 0) return;
      node.appendChild(makeTextBlock(textLines.join("\n")));
      textLines = [];
    };
    const flushChecklist = () => {
      if (checkItems.length === 0 && !pendingTitle) return;
      // Zip each item with its saved id (by position) so completion credit
      // stays tied to the same item across reloads. A note saved before
      // this feature existed (or with a mismatched count) just gets fresh
      // ids — those items simply haven't earned credit yet, same as new
      // ones.
      const withIds = checkItems.map((it, i) => {
        const id = pendingIds[i] || null;
        return { ...it, id, due: id ? pendingDue[id] || null : null };
      });
      node.appendChild(makeChecklistBlock(withIds, pendingTitle));
      checkItems = [];
      pendingTitle = "";
      pendingIds = [];
      pendingDue = {};
    };
    const flushBulletList = () => {
      if (bulletItems.length === 0) return;
      node.appendChild(makeBulletListBlock(bulletItems));
      bulletItems = [];
    };

    for (const raw of rawLines) {
      const titleMatch = /^-# (.*)$/.exec(raw);
      const idsMatch = /^-@ID (.*)$/.exec(raw);
      // Due dates for this group's items, keyed by item id (written right
      // after the -@ID line — see serializeBody).
      const dueMatch = /^-@DUE (.*)$/.exec(raw);
      // Checklist items may be tab-indented under the item above them.
      const match = /^(\t*)- \[( |x)\] (.*)$/.exec(raw);
      const imgMatch = /^-!IMG (\d+)(?: (\S+))?$/.exec(raw);
      // Bullets are saved as "\t"-indented "- text" lines — tested after
      // the checklist regex above so a "- [ ] "/"- [x] " line is always
      // claimed by the checklist first, never misread as a plain bullet.
      const bulletMatch = /^(\t*)- (.*)$/.exec(raw);
      if (titleMatch) {
        // A group title line always starts a fresh checklist group.
        flushText();
        flushBulletList();
        flushChecklist();
        pendingTitle = titleMatch[1];
      } else if (idsMatch) {
        // The id-list line always immediately precedes a group's items (it
        // follows a title line, if any, with nothing in between) — so only
        // flush if some *other* group's items are still pending, never the
        // title that may have just been set for this same group.
        if (checkItems.length > 0) flushChecklist();
        pendingIds = idsMatch[1].split(",").filter(Boolean);
      } else if (dueMatch) {
        pendingDue = parseDueLine(dueMatch[1]);
      } else if (imgMatch) {
        flushText();
        flushChecklist();
        flushBulletList();
        node.appendChild(makeImageBlock(imgMatch[1], imgMatch[2] || 400));
      } else if (match) {
        flushText();
        flushBulletList();
        checkItems.push({
          text: match[3],
          checked: match[2] === "x",
          level: Math.min(match[1].length, MAX_CHECK_LEVEL),
        });
      } else if (bulletMatch) {
        flushText();
        flushChecklist();
        bulletItems.push({ text: bulletMatch[2], level: bulletMatch[1].length });
      } else {
        flushChecklist();
        flushBulletList();
        textLines.push(raw);
      }
    }
    flushText();
    flushChecklist();
    flushBulletList();

    if (node.children.length === 0) {
      node.appendChild(makeTextBlock(""));
    }
    // Always leave somewhere to type after a trailing image.
    if (node.lastElementChild?.classList.contains("image-block")) {
      node.appendChild(makeTextBlock(""));
    }

    // Now that everything is in the document, size any checklist textarea
    // that was saved with more than one line of text.
    node.querySelectorAll(".line-text").forEach(resizeTextarea);

    // Keep a live copy of the caret's position whenever it's inside one of
    // this note's text-blocks. A click on the toolbar's checklist button
    // moves focus (and can collapse the DOM selection) before its handler
    // ever runs, so by then `window.getSelection()` alone can no longer be
    // trusted to still point at the right spot — this cache is what lets
    // addChecklistGroup() insert the new group exactly at the cursor.
    const handleSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      const container = range.startContainer;
      const el =
        container.nodeType === Node.TEXT_NODE ? container.parentElement : container;
      if (el && node.contains(el) && el.closest(".text-block")) {
        savedTextRange = range.cloneRange();
      }
    };
    document.addEventListener("selectionchange", handleSelectionChange);

    return {
      destroy() {
        document.removeEventListener("selectionchange", handleSelectionChange);
      },
    };
  }

  function serializeBody() {
    if (!bodyEl) return "";
    const out = [];
    for (const block of bodyEl.children) {
      if (block.classList.contains("checklist-block")) {
        const titleVal = block.querySelector(".checklist-title")?.value.trim();
        if (titleVal) out.push(`-# ${titleVal}`);
        const rows = Array.from(block.querySelectorAll(".check-item"));
        if (rows.length > 0) {
          // Written even for a titleless group — this is also the only
          // thing that marks where one checklist group ends and the next
          // begins when neither has a title.
          const ids = rows.map((row) => row.dataset.itemId || generateItemId());
          rows.forEach((row, i) => {
            row.dataset.itemId = ids[i];
          });
          out.push(`-@ID ${ids.join(",")}`);
          const dueMap = {};
          rows.forEach((row) => {
            if (row.dataset.due) dueMap[row.dataset.itemId] = row.dataset.due;
          });
          const dueText = formatDueLine(dueMap);
          if (dueText) out.push(`-@DUE ${dueText}`);
        }
        rows.forEach((row) => {
          const cb = row.querySelector(".line-checkbox");
          const ta = row.querySelector(".line-text");
          out.push(`${"\t".repeat(checkLevel(row))}- [${cb.checked ? "x" : " "}] ${ta.value}`);
        });
      } else if (block.classList.contains("bullet-list-block")) {
        const rows = Array.from(block.querySelectorAll(".bullet-item"));
        rows.forEach((row) => {
          const level = parseInt(row.dataset.level || "0", 10);
          const ta = row.querySelector(".line-text");
          out.push("\t".repeat(level) + "- " + ta.value);
        });
      } else if (block.classList.contains("image-block")) {
        out.push(`-!IMG ${block.dataset.imgId} ${block.dataset.width || 400}`);
      } else {
        out.push(serializeTextBlock(block));
      }
    }
    return out.join("\n");
  }

  function computeBodyEmpty() {
    if (!bodyEl) return true;
    for (const block of bodyEl.children) {
      if (block.classList.contains("checklist-block")) {
        if (block.querySelectorAll(".check-item").length > 0) return false;
        if (block.querySelector(".checklist-title")?.value.trim()) return false;
      } else if (block.classList.contains("bullet-list-block")) {
        if (block.querySelectorAll(".bullet-item").length > 0) return false;
      } else if (block.classList.contains("image-block")) {
        return false;
      } else if (block.textContent.trim() !== "") {
        return false;
      }
    }
    return true;
  }

  function saveNow() {
    // Never save once the body is gone (this editor was torn down) — an
    // empty serializeBody() there would wipe the note.
    if (!bodyEl) return;
    onChange(
      note.id,
      title,
      serializeBody(),
      tags.join(","),
      Array.from(earnedItemIds).join(",")
    );
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveNow();
    }, 400);
  }

  // Called by App right before switching notes or tabs, so the last few
  // keystrokes (still waiting on the 400ms debounce) are saved first.
  export function flushSave() {
    if (!saveTimer) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    saveNow();
  }

  function finishBodyChange() {
    bodyEmpty = computeBodyEmpty();
    scheduleSave();
  }

  function focusChecklistItem(row, pos) {
    if (!row) return;
    const ta = row.querySelector(".line-text");
    ta.focus();
    const p = pos ?? ta.value.length;
    ta.setSelectionRange(p, p);
  }

  function focusBulletItem(row, pos) {
    if (!row) return;
    const ta = row.querySelector(".line-text");
    ta.focus();
    const p = pos ?? ta.value.length;
    ta.setSelectionRange(p, p);
  }

  function focusTextBlock(tb, atEnd) {
    if (!tb) return;
    tb.focus();
    const range = document.createRange();
    range.selectNodeContents(tb);
    range.collapse(!atEnd);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  // Focuses the very start/end of *any* block, whatever type it is — used
  // for arrowing out of a bullet list (or checklist) into whatever sits
  // next to it, since each block type otherwise needs its own way in.
  function focusBlockStart(block) {
    if (!block) return;
    if (block.classList.contains("image-block")) {
      // Arrowing down onto an image skips past it.
      focusBlockStart(ensureTextBlockAfter(block));
      return;
    }
    if (block.classList.contains("checklist-block")) {
      focusChecklistItem(block.querySelector(".check-item"), 0);
    } else if (block.classList.contains("bullet-list-block")) {
      focusBulletItem(block.querySelector(".bullet-item"), 0);
    } else {
      focusTextBlock(block, false);
    }
  }

  function focusBlockEnd(block) {
    if (!block) return;
    if (block.classList.contains("image-block")) {
      // Arrowing up onto an image skips past it (if there's anything above).
      if (block.previousElementSibling) focusBlockEnd(block.previousElementSibling);
      return;
    }
    if (block.classList.contains("checklist-block")) {
      const items = block.querySelectorAll(".check-item");
      const last = items[items.length - 1];
      if (last) focusChecklistItem(last, last.querySelector(".line-text").value.length);
    } else if (block.classList.contains("bullet-list-block")) {
      const items = block.querySelectorAll(".bullet-item");
      const last = items[items.length - 1];
      if (last) focusBulletItem(last, last.querySelector(".line-text").value.length);
    } else {
      focusTextBlock(block, true);
    }
  }

  function ensureTextBlockAfter(block) {
    const next = block.nextElementSibling;
    if (next && next.classList.contains("text-block")) return next;
    const tb = makeTextBlock("");
    block.after(tb);
    return tb;
  }

  function removeChecklistBlock(block) {
    lastDeletedGroup = {
      title: block.querySelector(".checklist-title")?.value || "",
      items: Array.from(block.querySelectorAll(".check-item")).map((row) => ({
        text: row.querySelector(".line-text").value,
        checked: row.querySelector(".line-checkbox").checked,
        id: row.dataset.itemId,
        due: row.dataset.due || null,
        level: checkLevel(row),
      })),
      index: Array.from(bodyEl.children).indexOf(block),
    };
    clearTimeout(undoToastTimer);
    undoToastTimer = setTimeout(() => {
      lastDeletedGroup = null;
    }, 8000);

    const textBlock = ensureTextBlockAfter(block);
    block.remove();
    focusTextBlock(textBlock, false);
  }

  // Restores the most recently deleted checklist group at the same position
  // it was removed from (clamped, in case other edits happened since).
  function undoDeleteGroup() {
    if (!lastDeletedGroup) return;
    clearTimeout(undoToastTimer);
    const { title, items, index } = lastDeletedGroup;
    lastDeletedGroup = null;
    const group = makeChecklistBlock(items.length ? items : [""], title);
    const ref = bodyEl.children[Math.min(index, bodyEl.children.length)] || null;
    bodyEl.insertBefore(group, ref);
    finishBodyChange();
  }

  // A bullet list's equivalent of removeChecklistBlock — no undo toast here
  // (bullets don't carry the checklist's credit/id bookkeeping, so there's
  // nothing precious enough about losing one to warrant it).
  function removeBulletListBlock(block) {
    const textBlock = ensureTextBlockAfter(block);
    block.remove();
    focusTextBlock(textBlock, false);
  }

  // Ends the bullet list right at this row: an empty item is what "exiting"
  // the list looks like, mirroring exitChecklistAt.
  function exitBulletAt(row) {
    const block = row.closest(".bullet-list-block");
    const items = block.querySelectorAll(".bullet-item");
    if (items.length === 1) {
      removeBulletListBlock(block);
    } else {
      row.remove();
      focusTextBlock(ensureTextBlockAfter(block), false);
    }
  }

  // Ends the checklist right at this row: an empty item is what "exiting"
  // a group looks like, matching how starting one requires the toolbar
  // button rather than any ad-hoc text.
  function exitChecklistAt(row) {
    const block = row.closest(".checklist-block");
    const items = block.querySelectorAll(".check-item");
    if (items.length === 1) {
      removeChecklistBlock(block);
    } else {
      row.remove();
      focusTextBlock(ensureTextBlockAfter(block), false);
    }
  }

  // Tracks which block (and, for a checklist, which row) last had focus, so
  // the toolbar's checklist button knows where to add to.
  function handleBodyFocusIn(event) {
    const target = event.target;
    const bulletRow = target.classList?.contains("line-text") && target.closest(".bullet-item");
    if (bulletRow) {
      activeBulletItem = bulletRow;
      activeItem = null;
      activeBlock = target.closest(".bullet-list-block");
    } else if (target.classList?.contains("line-text")) {
      activeItem = target.closest(".check-item");
      activeBulletItem = null;
      activeBlock = target.closest(".checklist-block");
    } else if (target.classList?.contains("text-block")) {
      activeItem = null;
      activeBulletItem = null;
      activeBlock = target;
    }
  }

  // Clicking an image (not its buttons) makes it the place new things are
  // inserted after.
  function handleBodyPointerDown(event) {
    handleImageResizeDown(event);
    const imgBlock = event.target.closest?.(".image-block");
    if (imgBlock) {
      activeItem = null;
      activeBulletItem = null;
      activeBlock = imgBlock;
      savedTextRange = null;
    }
  }

  // The toolbar's checklist button. Checkboxes can only be added this way,
  // as a distinct block (or a new row in the block you're already in) —
  // never inserted loose into the middle of running text.
  function addChecklistGroup() {
    if (activeItem) {
      const newItem = makeCheckItem("");
      activeItem.after(newItem);
      focusChecklistItem(newItem, 0);
    } else {
      const afterBlock = activeBlock || bodyEl.lastElementChild;
      const group = makeChecklistBlock([""]);

      // If the cursor was sitting inside a text-block, split that block's
      // content at the caret so the new group lands exactly there, instead
      // of always after the whole paragraph.
      const splitBlock =
        afterBlock &&
        afterBlock.classList?.contains("text-block") &&
        savedTextRange &&
        afterBlock.contains(savedTextRange.startContainer)
          ? afterBlock
          : null;

      if (splitBlock) {
        const range = savedTextRange.cloneRange();
        range.setEnd(splitBlock, splitBlock.childNodes.length);
        const afterFragment = range.extractContents();

        splitBlock.after(group);
        const trailing = document.createElement("div");
        trailing.className = "block text-block";
        trailing.contentEditable = "true";
        trailing.appendChild(afterFragment);
        if (!trailing.textContent.trim()) {
          trailing.innerHTML = "<br>";
        }
        group.after(trailing);

        // The "before" half can end up empty (cursor was at the very
        // start of the paragraph) — an empty editable div needs a <br>
        // to stay visible/focusable, matching how a plain Enter split
        // would leave it.
        if (!splitBlock.textContent.trim()) {
          splitBlock.innerHTML = "<br>";
        }
      } else if (afterBlock) {
        afterBlock.after(group);
      } else {
        bodyEl.appendChild(group);
      }

      focusChecklistItem(group.querySelector(".check-item"), 0);
      // Credit for creating a new list — not for adding a row to one that
      // already exists (the activeItem branch above), matching "creating a
      // checklist adds credits".
      awardCredits(CHECKLIST_CREATE_CREDITS);
    }
    finishBodyChange();
  }

  // The toolbar's bullet-list button — same cursor-splitting behavior as
  // addChecklistGroup, but no credits (bullets aren't part of the
  // checklist gamification).
  function addBulletList() {
    if (activeBulletItem) {
      const level = parseInt(activeBulletItem.dataset.level || "0", 10);
      const newItem = makeBulletItem("", level);
      activeBulletItem.after(newItem);
      focusBulletItem(newItem, 0);
    } else {
      const afterBlock = activeBlock || bodyEl.lastElementChild;
      const list = makeBulletListBlock([""]);

      const splitBlock =
        afterBlock &&
        afterBlock.classList?.contains("text-block") &&
        savedTextRange &&
        afterBlock.contains(savedTextRange.startContainer)
          ? afterBlock
          : null;

      if (splitBlock) {
        const range = savedTextRange.cloneRange();
        range.setEnd(splitBlock, splitBlock.childNodes.length);
        const afterFragment = range.extractContents();

        splitBlock.after(list);
        const trailing = document.createElement("div");
        trailing.className = "block text-block";
        trailing.contentEditable = "true";
        trailing.appendChild(afterFragment);
        if (!trailing.textContent.trim()) {
          trailing.innerHTML = "<br>";
        }
        list.after(trailing);

        if (!splitBlock.textContent.trim()) {
          splitBlock.innerHTML = "<br>";
        }
      } else if (afterBlock) {
        afterBlock.after(list);
      } else {
        bodyEl.appendChild(list);
      }

      focusBulletItem(list.querySelector(".bullet-item"), 0);
    }
    finishBodyChange();
  }

  // Enter/Backspace inside a checklist row. Typing lives entirely inside
  // the row's own <textarea>, so a checkbox can never be pushed out of
  // place by anything typed or pasted here.
  function handleItemKeydown(event, row) {
    const ta = row.querySelector(".line-text");

    // Tab / Shift+Tab: indent a row under the one above it, or back out.
    if (event.key === "Tab") {
      event.preventDefault();
      indentCheckItem(row, event.shiftKey ? -1 : 1);
      return;
    }

    // Same row-at-a-time Up/Down as bullets (see handleBulletItemKeydown)
    // so a checklist hands off to whatever block sits above/below it too.
    if (event.key === "ArrowUp") {
      event.preventDefault();
      const prev = row.previousElementSibling;
      if (prev && prev.classList.contains("check-item")) {
        const prevTa = prev.querySelector(".line-text");
        focusChecklistItem(prev, Math.min(ta.selectionStart, prevTa.value.length));
      } else {
        const before = row.closest(".checklist-block")?.previousElementSibling;
        if (before) focusBlockEnd(before);
      }
      return;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = row.nextElementSibling;
      if (next && next.classList.contains("check-item")) {
        const nextTa = next.querySelector(".line-text");
        focusChecklistItem(next, Math.min(ta.selectionStart, nextTa.value.length));
      } else {
        const after = row.closest(".checklist-block")?.nextElementSibling;
        if (after) focusBlockStart(after);
      }
      return;
    }

    if (event.key === "Enter") {
      event.preventDefault();
      if (ta.value.trim() === "") {
        // An empty item is how you leave the checklist and go back to
        // writing plain text.
        exitChecklistAt(row);
      } else {
        const pos = ta.selectionStart ?? ta.value.length;
        const before = ta.value.slice(0, pos);
        const after = ta.value.slice(pos);
        ta.value = before;
        resizeTextarea(ta);
        const newItem = makeCheckItem(after, false, null, null, checkLevel(row));
        row.after(newItem);
        focusChecklistItem(newItem, 0);
      }
      finishBodyChange();
      return;
    }

    if (event.key === "Backspace") {
      const atStart = ta.selectionStart === 0 && ta.selectionEnd === 0;
      if (!atStart) return;
      event.preventDefault();
      // A row with text in it stays a checkbox — only an empty row can be
      // removed this way. This is what keeps checklists as clean, atomic
      // groups instead of something that can be picked apart line by line.
      if (ta.value !== "") return;

      const block = row.closest(".checklist-block");
      const items = Array.from(block.querySelectorAll(".check-item"));
      if (items.length === 1) {
        removeChecklistBlock(block);
      } else {
        const idx = items.indexOf(row);
        const prev = items[idx - 1];
        const next = items[idx + 1];
        row.remove();
        if (prev) {
          focusChecklistItem(prev, prev.querySelector(".line-text").value.length);
        } else {
          focusChecklistItem(next, 0);
        }
      }
      finishBodyChange();
    }
  }

  // Tab/Shift+Tab (indent/outdent), Enter, and Backspace inside a bullet
  // row. Enter/Backspace mirror handleItemKeydown's checklist behavior;
  // Tab is the one thing bullets support that checklists don't.
  function handleBulletItemKeydown(event, row) {
    const ta = row.querySelector(".line-text");

    if (event.key === "Tab") {
      event.preventDefault();
      const level = parseInt(row.dataset.level || "0", 10);
      if (event.shiftKey) {
        applyBulletLevel(row, level - 1);
      } else {
        // Can only indent one deeper than the item right above it — that's
        // what makes it a *sub*-bullet of that item, rather than jumping to
        // an arbitrary depth with nothing above it at that level.
        const prev = row.previousElementSibling;
        const prevLevel = prev ? parseInt(prev.dataset.level || "0", 10) : 0;
        applyBulletLevel(row, Math.min(level + 1, prevLevel + 1));
      }
      finishBodyChange();
      return;
    }

    // Up/Down move between bullet rows — each row is its own <textarea>,
    // so the browser has no idea they're part of one list. These always
    // move a row at a time (rather than only jumping at the start/end of
    // the row's text) — a bullet row is effectively always "one line" in
    // practice, and gating on the exact caret offset is what let the
    // caret get stranded on a row whenever it landed anywhere but the
    // very first/last character (e.g. right after arrowing in from a
    // block above/below with a native, position-preserving column).
    if (event.key === "ArrowUp") {
      event.preventDefault();
      const prev = row.previousElementSibling;
      if (prev && prev.classList.contains("bullet-item")) {
        const prevTa = prev.querySelector(".line-text");
        focusBulletItem(prev, Math.min(ta.selectionStart, prevTa.value.length));
      } else {
        // Top of the list — hand off to whatever block comes before it.
        const listBlock = row.closest(".bullet-list-block");
        const before = listBlock?.previousElementSibling;
        if (before) focusBlockEnd(before);
      }
      return;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = row.nextElementSibling;
      if (next && next.classList.contains("bullet-item")) {
        const nextTa = next.querySelector(".line-text");
        focusBulletItem(next, Math.min(ta.selectionStart, nextTa.value.length));
      } else {
        // Bottom of the list — hand off to whatever block comes after it.
        const listBlock = row.closest(".bullet-list-block");
        const after = listBlock?.nextElementSibling;
        if (after) focusBlockStart(after);
      }
      return;
    }

    if (event.key === "Enter") {
      event.preventDefault();
      if (ta.value.trim() === "") {
        // An empty item is how you leave the bullet list and go back to
        // writing plain text.
        exitBulletAt(row);
      } else {
        const pos = ta.selectionStart ?? ta.value.length;
        const before = ta.value.slice(0, pos);
        const after = ta.value.slice(pos);
        ta.value = before;
        resizeTextarea(ta);
        const level = parseInt(row.dataset.level || "0", 10);
        const newItem = makeBulletItem(after, level);
        row.after(newItem);
        focusBulletItem(newItem, 0);
      }
      finishBodyChange();
      return;
    }

    if (event.key === "Backspace") {
      const atStart = ta.selectionStart === 0 && ta.selectionEnd === 0;
      if (!atStart) return;
      event.preventDefault();
      // A row with text in it stays a bullet — only an empty row can be
      // outdented-to-nothing/removed this way.
      if (ta.value !== "") return;

      const level = parseInt(row.dataset.level || "0", 10);
      if (level > 0) {
        // Backspace on an empty sub-bullet outdents it first, same as most
        // editors — only an empty *top-level* bullet gets removed/merged.
        applyBulletLevel(row, level - 1);
        finishBodyChange();
        return;
      }

      const block = row.closest(".bullet-list-block");
      const items = Array.from(block.querySelectorAll(".bullet-item"));
      if (items.length === 1) {
        removeBulletListBlock(block);
      } else {
        const idx = items.indexOf(row);
        const prev = items[idx - 1];
        const next = items[idx + 1];
        row.remove();
        if (prev) {
          focusBulletItem(prev, prev.querySelector(".line-text").value.length);
        } else {
          focusBulletItem(next, 0);
        }
      }
      finishBodyChange();
    }
  }

  // Whether the caret sits on the first/last *visual* (wrapped) line of a
  // contenteditable text-block — needed because Up/Down has to know when
  // it's at the block's true top/bottom edge, not just the start/end of
  // its text, before handing off to whatever block sits next to it.
  function caretAtFirstLine(el) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return true;
    const range = sel.getRangeAt(0).cloneRange();
    range.collapse(true);
    const rect = range.getClientRects()[0] || range.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || 20;
    return rect.top - elRect.top < lineHeight / 2;
  }

  function caretAtLastLine(el) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return true;
    const range = sel.getRangeAt(0).cloneRange();
    range.collapse(true);
    const rects = range.getClientRects();
    const rect = rects[rects.length - 1] || range.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || 20;
    return elRect.bottom - rect.bottom < lineHeight / 2;
  }

  function handleBodyKeydown(event) {
    if (event.target.classList?.contains("line-text")) {
      const bulletRow = event.target.closest(".bullet-item");
      if (bulletRow) {
        handleBulletItemKeydown(event, bulletRow);
      } else {
        handleItemKeydown(event, event.target.closest(".check-item"));
      }
    } else if (event.target.classList?.contains("checklist-title")) {
      if (event.key === "Enter") {
        event.preventDefault();
        event.target.blur();
      }
    } else if (
      event.target.classList?.contains("text-block") &&
      (event.ctrlKey || event.metaKey) &&
      event.shiftKey &&
      event.key.toLowerCase() === "h"
    ) {
      // Ctrl+Shift+H: highlight the selection yellow, or remove the
      // highlight under the caret.
      event.preventDefault();
      const sel = window.getSelection();
      applyHighlight(sel && !sel.isCollapsed ? "y" : null);
    } else if (event.target.classList?.contains("text-block")) {
      // The browser splits/merges paragraphs on Enter/Backspace natively,
      // and moves the caret line-by-line within the block on Up/Down —
      // intercepted only right at the block's own top/bottom edge, to
      // hand off to the checklist/bullet-list/text-block next to it
      // (crossing from one contenteditable root, or a plain <textarea>
      // row, into another isn't something the browser does on its own).
      if (event.key === "ArrowDown" && caretAtLastLine(event.target)) {
        const next = event.target.nextElementSibling;
        if (next) {
          event.preventDefault();
          focusBlockStart(next);
        }
      } else if (event.key === "ArrowUp" && caretAtFirstLine(event.target)) {
        const prev = event.target.previousElementSibling;
        if (prev) {
          event.preventDefault();
          focusBlockEnd(prev);
        }
      }
    }
  }

  function handleBodyChange(event) {
    const target = event.target;
    if (target.classList?.contains("line-checkbox")) {
      const row = target.closest(".check-item");
      row?.classList.toggle("checked", target.checked);
      if (row) setRowDue(row, row.dataset.due || null);

      if (target.checked && row) {
        const id = row.dataset.itemId;
        // The permanent, one-time-ever flag: once an item's id is in this
        // set it never earns credit again, so unchecking and rechecking
        // (or spamming the box) can't be farmed for repeat credits.
        if (id && !earnedItemIds.has(id)) {
          earnedItemIds.add(id);
          awardCredits(ITEM_COMPLETE_CREDITS);
          // Visual feedback right on the row, distinct from the credit
          // toast — a quick glow so checking something off feels good even
          // before you glance at the credits badge.
          row.classList.add("just-completed");
          row.addEventListener(
            "animationend",
            () => row.classList.remove("just-completed"),
            { once: true }
          );
        }
      }

      finishBodyChange();
    }
  }

  function handleBodyInput(event) {
    if (event.target.classList?.contains("line-text")) {
      resizeTextarea(event.target);
    }
    finishBodyChange();
  }

  // Only text blocks need paste handled specially, to strip whatever rich
  // HTML formatting the source put on the clipboard and keep this a plain
  // text note. A <textarea> (checklist rows) already only ever accepts
  // plain text on paste, natively.
  function handleBodyPaste(event) {
    const target = event.target;
    const imageFiles = imageFilesFrom(event.clipboardData);
    if (imageFiles.length > 0) {
      event.preventDefault();
      const afterBlock = target.closest?.(".block") || activeBlock;
      Promise.all(imageFiles.map(fileToDataUrl)).then((urls) =>
        insertImagesFromDataUrls(urls, afterBlock)
      );
      return;
    }
    if (!target.classList?.contains("text-block")) return;
    event.preventDefault();
    const text = (event.clipboardData || window.clipboardData)?.getData("text/plain") ?? "";
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    range.deleteContents();
    const node = document.createTextNode(text);
    range.insertNode(node);
    range.setStartAfter(node);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    finishBodyChange();
  }

  // ---- Due date picker (opened from a checklist row's date chip) ---------
  let duePicker = $state(null); // { row, date, time, left, top } | null

  function openDuePicker(row, chip) {
    if (!row) return;
    const rect = chip.getBoundingClientRect();
    const due = row.dataset.due || "";
    const width = 250;
    const height = 190;
    duePicker = {
      row,
      date: due ? due.slice(0, 10) : dateKey(new Date()),
      time: due.includes("T") ? due.slice(11, 16) : "",
      left: Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)),
      top: rect.bottom + height + 8 > window.innerHeight ? rect.top - height - 6 : rect.bottom + 6,
    };
  }

  function applyDue(due) {
    if (!duePicker) return;
    setRowDue(duePicker.row, due);
    duePicker = null;
    finishBodyChange();
  }

  function applyDuePickerValue() {
    if (!duePicker?.date) return applyDue(null);
    applyDue(duePicker.time ? `${duePicker.date}T${duePicker.time}` : duePicker.date);
  }

  function quickDue(daysAhead) {
    const d = dateKey(addDays(startOfDay(new Date()), daysAhead));
    applyDue(duePicker?.time ? `${d}T${duePicker.time}` : d);
  }

  function handleDuePickerKeydown(event) {
    if (event.key === "Escape") {
      event.preventDefault();
      duePicker = null;
    } else if (event.key === "Enter") {
      event.preventDefault();
      applyDuePickerValue();
    }
  }

  // Leaving a checklist row turns a trailing "@fri 3pm" into a due date.
  function handleBodyFocusOut(event) {
    const ta = event.target;
    if (!ta.classList?.contains("line-text")) return;
    const row = ta.closest(".check-item");
    if (!row) return;
    const parsed = parseDueShorthand(ta.value);
    if (!parsed) return;
    ta.value = parsed.text;
    resizeTextarea(ta);
    setRowDue(row, parsed.due);
    // A little flash on the chip so it's clear where the "@..." went.
    const chip = row.querySelector(".due-chip");
    chip?.classList.add("just-set");
    chip?.addEventListener("animationend", () => chip.classList.remove("just-set"), { once: true });
    finishBodyChange();
  }

  // Clicking below the last block (in the empty space at the bottom of the
  // note) should let you keep typing, like a normal notepad.
  function handleBodyContainerClick(event) {
    hlMenuOpen = false;
    const chip = event.target.closest?.(".due-chip");
    if (chip) {
      openDuePicker(chip.closest(".check-item"), chip);
      return;
    }
    if (handleImageToolClick(event)) return;
    if (event.target !== bodyEl) return;
    let last = bodyEl.lastElementChild;
    if (!last) return;
    if (last.classList.contains("image-block")) last = ensureTextBlockAfter(last);
    if (last.classList.contains("checklist-block")) {
      const items = last.querySelectorAll(".check-item");
      const lastItem = items[items.length - 1];
      if (lastItem) {
        focusChecklistItem(lastItem, lastItem.querySelector(".line-text").value.length);
      }
    } else if (last.classList.contains("bullet-list-block")) {
      const items = last.querySelectorAll(".bullet-item");
      const lastItem = items[items.length - 1];
      if (lastItem) {
        focusBulletItem(lastItem, lastItem.querySelector(".line-text").value.length);
      }
    } else {
      focusTextBlock(last, true);
    }
  }

  // ---- Drag to reorder ----------------------------------------------------
  //
  // Only the small grip handle is draggable (see makeDragHandle), never the
  // whole row/block, so ordinary editing and text selection is untouched.
  // While dragging, the actual DOM node being moved is repositioned live as
  // the cursor passes each sibling's midpoint — a standard vanilla-JS
  // reorder pattern — so the drop itself needs no extra work beyond
  // persisting the new order.

  // Returns the element in `container` (matching `selector`) that the given
  // vertical position should be inserted *before*, or null to mean "at the
  // end" (i.e. after every remaining sibling).
  function getDragAfterElement(container, y, selector) {
    const candidates = [...container.querySelectorAll(selector)];
    return candidates.reduce(
      (closest, child) => {
        const box = child.getBoundingClientRect();
        const offset = y - box.top - box.height / 2;
        if (offset < 0 && offset > closest.offset) {
          return { offset, element: child };
        }
        return closest;
      },
      { offset: Number.NEGATIVE_INFINITY, element: null }
    ).element;
  }

  function handleBodyDragStart(event) {
    const handle = event.target.closest(".drag-handle");
    if (!handle) return;
    const isGroup = handle.classList.contains("group-handle");
    const el = isGroup ? handle.closest(".block") : handle.closest(".check-item");
    if (!el) return;
    dragState = isGroup
      ? { kind: "block", el }
      : { kind: "item", el, container: el.closest(".checklist-block") };
    event.dataTransfer.effectAllowed = "move";
    // Firefox requires data to be set for the drag to start at all.
    event.dataTransfer.setData("text/plain", "");
    // Let the drag image render before we start moving the node around.
    requestAnimationFrame(() => el.classList.add("dragging"));
  }

  // Safari/WebKit (used on macOS and Linux builds) only allows a drop when
  // dragenter is also cancelled, not just dragover — Chromium-based webviews
  // (Windows) accept just dragover, but cancelling both is harmless there.
  function isFileDrag(event) {
    return !dragState && Array.from(event.dataTransfer?.types || []).includes("Files");
  }

  function handleBodyDragEnter(event) {
    if (dragState || isFileDrag(event)) event.preventDefault();
  }

  function handleBodyDragOver(event) {
    if (isFileDrag(event)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      return;
    }
    if (!dragState) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const { kind, el, container } = dragState;
    if (kind === "item") {
      const after = getDragAfterElement(container, event.clientY, ".check-item:not(.dragging)");
      if (after) {
        container.insertBefore(el, after);
      } else {
        container.appendChild(el);
      }
    } else {
      const after = bodyEl
        ? getDragAfterElement(bodyEl, event.clientY, ":scope > .block:not(.dragging)")
        : null;
      if (after) {
        bodyEl.insertBefore(el, after);
      } else {
        bodyEl?.appendChild(el);
      }
    }
  }

  function handleBodyDrop(event) {
    if (!dragState) {
      const files = imageFilesFrom(event.dataTransfer);
      if (files.length === 0) return;
      event.preventDefault();
      // Drop lands after whichever block is under the pointer.
      const under = document.elementFromPoint(event.clientX, event.clientY)?.closest?.(".block");
      const afterBlock = under && bodyEl.contains(under) ? under : bodyEl.lastElementChild;
      savedTextRange = null;
      Promise.all(files.map(fileToDataUrl)).then((urls) => insertImagesFromDataUrls(urls, afterBlock));
      return;
    }
    event.preventDefault();
  }

  function handleBodyDragEnd() {
    if (!dragState) return;
    dragState.el.classList.remove("dragging");
    dragState = null;
    finishBodyChange();
  }

  // ---- Save as template ----------------------------------------------------

  function focusOnMount(node) {
    node.focus();
  }

  function openSaveTemplateModal() {
    templateModalStep = "confirm";
  }

  function cancelTemplateModal() {
    templateModalStep = null;
    templateNameInput = "";
  }

  function proceedToTemplateName() {
    templateNameInput = title.trim();
    templateModalStep = "name";
    tick().then(() => templateNameInputEl?.focus());
  }

  async function saveAsTemplate() {
    const name = templateNameInput.trim();
    if (!name) return;
    await onSaveTemplate?.(name, title, serializeBody(), tags.join(","));
    templateModalStep = null;
    templateNameInput = "";
  }

  function handleTemplateModalKeydown(event) {
    if (event.key === "Escape") {
      cancelTemplateModal();
    } else if (event.key === "Enter" && templateModalStep === "name") {
      event.preventDefault();
      saveAsTemplate();
    }
  }
</script>

<div class="editor">
  <div class="toolbar">
      <button
        type="button"
        class="icon-btn"
        title="Settings"
        onclick={openSettings}
      >
        <svg
          class="icon-svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <circle cx="12" cy="12" r="3" />
          <path
            d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"
          />
        </svg>
      </button>

      <div class="find-row">
        {#if findOpen}
          <div class="find-bar">
            <input
              type="text"
              class="find-input"
              placeholder="Find in note…"
              bind:value={findQuery}
              bind:this={findInputEl}
              oninput={handleFindInput}
              onkeydown={handleFindKeydown}
            />
            <span class="find-count">
              {totalMatches > 0 ? `${currentMatchIndex + 1}/${totalMatches}` : "0/0"}
            </span>
            <button type="button" class="find-btn" title="Previous match" onclick={prevMatch}>
              ↑
            </button>
            <button type="button" class="find-btn" title="Next match" onclick={nextMatch}>
              ↓
            </button>
            <button type="button" class="find-btn find-close" title="Close" onclick={closeFind}>
              ×
            </button>
          </div>
        {/if}

        <button
          type="button"
          class="icon-btn"
          class:active={findOpen}
          title="Find in note"
          onclick={findOpen ? closeFind : openFind}
        >
          <img src={findIcon} class="icon-img" alt="" />
        </button>
      </div>

      <button
        type="button"
        class="icon-btn"
        title="Save as template"
        onclick={openSaveTemplateModal}
      >
        <svg
          class="icon-svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" />
          <polyline points="17 21 17 13 7 13 7 21" />
          <polyline points="7 3 7 8 15 8" />
        </svg>
      </button>

      <button
        type="button"
        class="icon-btn"
        title="Add checklist"
        onclick={addChecklistGroup}
      >
        <img src={checklistIcon} class="icon-img" alt="" />
      </button>

      <button
        type="button"
        class="icon-btn"
        title="Add bullet list"
        onclick={addBulletList}
      >
        <svg
          class="icon-svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <circle cx="4" cy="6" r="1.4" fill="currentColor" stroke="none" />
          <circle cx="4" cy="12" r="1.4" fill="currentColor" stroke="none" />
          <circle cx="4" cy="18" r="1.4" fill="currentColor" stroke="none" />
          <line x1="9" y1="6" x2="20" y2="6" />
          <line x1="9" y1="12" x2="20" y2="12" />
          <line x1="9" y1="18" x2="20" y2="18" />
        </svg>
      </button>

      <span class="toolbar-sep" aria-hidden="true"></span>

      <!-- Indent / outdent the focused checklist or bullet row (Tab / Shift+Tab). -->
      <button
        type="button"
        class="icon-btn"
        title="Outdent (Shift+Tab)"
        onmousedown={(e) => e.preventDefault()}
        onclick={() => indentActive(-1)}
      >
        <svg class="icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <line x1="11" y1="6" x2="21" y2="6" />
          <line x1="11" y1="12" x2="21" y2="12" />
          <line x1="11" y1="18" x2="21" y2="18" />
          <polyline points="7 8 3 12 7 16" />
        </svg>
      </button>
      <button
        type="button"
        class="icon-btn"
        title="Indent (Tab)"
        onmousedown={(e) => e.preventDefault()}
        onclick={() => indentActive(1)}
      >
        <svg class="icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <line x1="11" y1="6" x2="21" y2="6" />
          <line x1="11" y1="12" x2="21" y2="12" />
          <line x1="11" y1="18" x2="21" y2="18" />
          <polyline points="3 8 7 12 3 16" />
        </svg>
      </button>

      <!-- Highlighter: select text, pick a color. -->
      <div class="hl-wrap">
        <button
          type="button"
          class="icon-btn"
          class:active={hlMenuOpen}
          title="Highlight (Ctrl+Shift+H)"
          onmousedown={(e) => e.preventDefault()}
          onclick={() => (hlMenuOpen = !hlMenuOpen)}
        >
          <svg class="icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="m9 11-6 6v3h9l3-3" />
            <path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4" />
          </svg>
          <span class="hl-underline" aria-hidden="true"></span>
        </button>
        {#if hlMenuOpen}
          <div class="hl-menu" role="menu">
            {#each HL_COLORS as c (c.id)}
              <button
                type="button"
                class="hl-swatch"
                style:background={c.swatch}
                title={c.label}
                onmousedown={(e) => e.preventDefault()}
                onclick={() => applyHighlight(c.id)}
              ></button>
            {/each}
            <button
              type="button"
              class="hl-swatch hl-none"
              title="Remove highlight"
              onmousedown={(e) => e.preventDefault()}
              onclick={() => applyHighlight(null)}
            >None</button>
          </div>
        {/if}
      </div>

      <button
        type="button"
        class="icon-btn"
        title="Add image (or paste / drop one in)"
        onmousedown={(e) => e.preventDefault()}
        onclick={pickNoteImages}
      >
        <svg class="icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <rect x="3" y="3" width="18" height="18" rx="2.5" />
          <circle cx="8.5" cy="8.5" r="1.6" />
          <path d="m21 15-5-5L5 21" />
        </svg>
      </button>

      <button
        type="button"
        class="icon-btn"
        title="Timer"
        onclick={() => onToggleTimer?.()}
      >
        <svg class="icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="13" r="8" />
          <path d="M12 9v4l2.5 2.5M9.5 2h5M12 2v3" />
        </svg>
      </button>

      {#if imageError}
        <span class="toolbar-error">{imageError}</span>
      {/if}

      <div class="toolbar-right">
        <button
          type="button"
          class="icon-btn"
          class:active={$stickerBookOpen}
          title="Sticker book"
          onclick={() => stickerBookOpen.update((v) => !v)}
        >
          <svg class="icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M15.5 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8.5L15.5 3Z" />
            <path d="M15 3v6h6" />
            <path d="M9 14.5c.8 1 2.2 1.5 3.5 1.5" />
            <circle cx="9" cy="11" r="0.6" fill="currentColor" />
            <circle cx="13" cy="11" r="0.6" fill="currentColor" />
          </svg>
        </button>

        <button
          type="button"
          class="icon-btn"
          title="Store"
          onclick={openStore}
        >
          <svg
            class="icon-svg"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M6 2 3 7v13a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V7l-3-5Z" />
            <path d="M3 7h18" />
            <path d="M16 11a4 4 0 0 1-8 0" />
          </svg>
        </button>

        <div class="credits-badge" title="Credits — earned by creating checklists and completing items">
          <span class="credits-coin">⬡</span>{credits}
          <div class="credit-toasts" aria-hidden="true">
            {#each creditToasts as t (t.id)}
              <span class="credit-toast">+{t.amount}</span>
            {/each}
          </div>
        </div>
      </div>
  </div>

  <div class="scroll-area" bind:this={scrollAreaEl}>
  <StickerLayer
    items={noteStickers}
    freshId={$freshPlacementId}
    onResize={resizeSticker}
    onRotate={rotateSticker}
    onRemove={removePlacement}
  />
  <div class="title-wrap">
    <div class="highlight-layer" aria-hidden="true">
      {#each titleHighlights as hl (hl.idx)}
        <span
          class="hl-mark"
          class:current={hl.isCurrent}
          style="left: {hl.left}px; width: {hl.width}px;"
        ></span>
      {/each}
    </div>
    <textarea
      class="title-input"
      rows="1"
      placeholder="Title"
      bind:value={title}
      bind:this={titleInputEl}
      use:autoResize={title}
      oninput={scheduleSave}
      onkeydown={handleTitleKeydown}
      onfocus={(e) => e.target.select()}
    ></textarea>
  </div>

  <div class="tags-row">
    {#each tags as tag, index}
      <span class="tag-chip">
        <i class="tag-color-dot" style:background={tagColor(tag, tagColors)}></i>
        {tag}
        <button
          type="button"
          class="tag-remove"
          title="Remove tag"
          onclick={() => removeTag(index)}
        >
          ×
        </button>
      </span>
    {/each}
    <input
      type="text"
      class="tag-input"
      placeholder={tags.length === 0 ? "Add tags…" : "Add tag…"}
      bind:value={tagInput}
      onkeydown={handleTagKeydown}
      onblur={addTag}
    />
  </div>

  <div class="body-editor-wrap">
    {#if bodyEmpty}
      <span class="body-placeholder">Start writing…</span>
    {/if}
    <div
      class="body-editor"
      bind:this={bodyEl}
      use:initBody
      oninput={handleBodyInput}
      onkeydown={handleBodyKeydown}
      onpaste={handleBodyPaste}
      onchange={handleBodyChange}
      onfocusin={handleBodyFocusIn}
      onfocusout={handleBodyFocusOut}
      onclick={handleBodyContainerClick}
      onpointerdown={handleBodyPointerDown}
      ondragstart={handleBodyDragStart}
      ondragenter={handleBodyDragEnter}
      ondragover={handleBodyDragOver}
      ondrop={handleBodyDrop}
      ondragend={handleBodyDragEnd}
    ></div>
  </div>
  </div>

  {#if lastDeletedGroup}
    <div class="undo-toast">
      <span>Checklist group deleted</span>
      <button type="button" class="undo-btn" onclick={undoDeleteGroup}>Undo</button>
    </div>
  {/if}
</div>

{#if duePicker}
  <div class="due-backdrop" role="presentation" onclick={() => (duePicker = null)}></div>
  <div
    class="due-picker"
    role="dialog"
    tabindex="-1"
    style="left: {duePicker.left}px; top: {duePicker.top}px"
    onkeydown={handleDuePickerKeydown}
  >
    <p class="due-picker-title">Due date</p>
    <div class="due-quick">
      <button type="button" onclick={() => quickDue(0)}>Today</button>
      <button type="button" onclick={() => quickDue(1)}>Tomorrow</button>
      <button type="button" onclick={() => quickDue(7)}>Next week</button>
    </div>
    <div class="due-inputs">
      <input type="date" bind:value={duePicker.date} />
      <input type="time" step="900" bind:value={duePicker.time} />
    </div>
    <p class="due-hint">Leave the time empty for an all-day task. Tip: type <code>@fri 3pm</code> at the end of an item.</p>
    <div class="due-actions">
      {#if duePicker.row.dataset.due}
        <button type="button" class="due-clear" onclick={() => applyDue(null)}>Remove</button>
      {/if}
      <span class="due-spacer"></span>
      <button type="button" class="due-done" onclick={applyDuePickerValue}>Set</button>
    </div>
  </div>
{/if}

{#if templateModalStep === "confirm"}
  <div
    class="modal-overlay"
    role="button"
    tabindex="-1"
    onclick={cancelTemplateModal}
    onkeydown={handleTemplateModalKeydown}
  >
    <div
      class="modal"
      role="dialog"
      aria-modal="true"
      tabindex="-1"
      use:focusOnMount
      onclick={(e) => e.stopPropagation()}
      onkeydown={handleTemplateModalKeydown}
    >
      <p class="modal-title">Save as template?</p>
      <p class="modal-body">
        This note's title and checklist groups will be saved as a reusable
        template you can start new notes from.
      </p>
      <div class="modal-actions">
        <button type="button" class="modal-btn modal-cancel" onclick={cancelTemplateModal}>
          No
        </button>
        <button type="button" class="modal-btn modal-confirm" onclick={proceedToTemplateName}>
          Yes, save as template
        </button>
      </div>
    </div>
  </div>
{:else if templateModalStep === "name"}
  <div
    class="modal-overlay"
    role="button"
    tabindex="-1"
    onclick={cancelTemplateModal}
    onkeydown={handleTemplateModalKeydown}
  >
    <div
      class="modal"
      role="dialog"
      aria-modal="true"
      tabindex="-1"
      onclick={(e) => e.stopPropagation()}
      onkeydown={handleTemplateModalKeydown}
    >
      <p class="modal-title">Name this template</p>
      <input
        type="text"
        class="modal-input"
        placeholder="e.g. Weekly grocery list"
        bind:value={templateNameInput}
        bind:this={templateNameInputEl}
      />
      <div class="modal-actions">
        <button type="button" class="modal-btn modal-cancel" onclick={cancelTemplateModal}>
          Cancel
        </button>
        <button
          type="button"
          class="modal-btn modal-confirm"
          disabled={!templateNameInput.trim()}
          onclick={saveAsTemplate}
        >
          Save
        </button>
      </div>
    </div>
  </div>
{/if}

{#if settingsOpen}
  <div
    class="modal-overlay"
    role="button"
    tabindex="-1"
    onclick={closeSettings}
    onkeydown={handleSettingsModalKeydown}
  >
    <div
      class="modal settings-modal"
      class:manage-pet-view={settingsView === "manage-pet"}
      role="dialog"
      aria-modal="true"
      tabindex="-1"
      use:focusOnMount
      onclick={(e) => e.stopPropagation()}
      onkeydown={handleSettingsModalKeydown}
    >
      {#if settingsView === "main"}
      <p class="modal-title">Settings</p>

      <div class="settings-section">
        <p class="settings-label">Color palette</p>
        <div class="palette-groups">
          {#each PALETTE_GROUPS as group (group.base.id)}
            <div class="palette-group">
              <p class="palette-group-label">{group.base.label}</p>
              <div class="palette-group-swatches">
                <button
                  type="button"
                  class="palette-swatch"
                  class:active={selectedTheme === group.base.id}
                  class:locked={!unlockedThemes.includes(group.base.id)}
                  title={unlockedThemes.includes(group.base.id) ? "" : `Locked — ${group.base.cost} credits in the Store`}
                  onclick={() => selectTheme(group.base.id)}
                >
                  <span class="swatch-dot" style="background: {group.base.preview};"></span>
                  {#if !unlockedThemes.includes(group.base.id)}
                    <span class="swatch-lock" aria-hidden="true">🔒</span>
                  {/if}
                </button>
                {#if group.plus}
                  <button
                    type="button"
                    class="palette-swatch plus"
                    class:active={selectedTheme === group.plus.id}
                    class:locked={!unlockedThemes.includes(group.plus.id)}
                    title={unlockedThemes.includes(group.plus.id) ? "" : `Locked — ${group.plus.cost} credits in the Store`}
                    onclick={() => selectTheme(group.plus.id)}
                  >
                    <span class="swatch-dot" style="background: {group.plus.preview};"></span>
                    <span class="swatch-plus-badge" aria-hidden="true">+</span>
                    {#if !unlockedThemes.includes(group.plus.id)}
                      <span class="swatch-lock" aria-hidden="true">🔒</span>
                    {/if}
                  </button>
                {/if}
              </div>
            </div>
          {/each}
        </div>
        {#if PALETTES.some((p) => !unlockedThemes.includes(p.id))}
          <p class="settings-hint">
            🔒 Locked palettes can be unlocked in the
            <button type="button" class="settings-hint-link" onclick={() => { closeSettings(); openStore(); }}>
              Store
            </button>.
          </p>
        {/if}
      </div>

      <div class="settings-section">
        <p class="settings-label">UI scale — {Math.round(selectedScale * 100)}%</p>
        <input
          type="range"
          class="scale-slider"
          min="0.8"
          max="1.6"
          step="0.05"
          value={selectedScale}
          oninput={handleScaleInput}
        />
      </div>

      <div class="settings-section">
        <p class="settings-label">Holo-Pet size — {Math.round(selectedPetScale * 100)}%</p>
        <input
          type="range"
          class="scale-slider"
          min="0.8"
          max="2.2"
          step="0.05"
          value={selectedPetScale}
          oninput={handlePetScaleInput}
        />
        <p class="settings-hint">Resizes the Holo-Pets dock in the corner — frame, arrows, and feed/play buttons together.</p>
      </div>

      <div class="settings-section">
        <p class="settings-label">Reminders</p>
        <label class="settings-check">
          <input type="checkbox" checked={remPrefs.on} onchange={(e) => setRem("on", e.currentTarget.checked)} />
          <span>Remind me about events and timed tasks</span>
        </label>
        <div class="settings-row-inline">
          <span class="settings-sub">Default for new events</span>
          <select
            class="settings-select"
            value={String(remPrefs.defaultMin)}
            onchange={(e) => setRem("defaultMin", Number(e.currentTarget.value))}
            disabled={!remPrefs.on}
          >
            {#each DEFAULT_CHOICES as o}
              <option value={String(o.m)}>{o.m < 0 ? "No reminder" : o.m === 0 ? "At start" : `${o.label} before`}</option>
            {/each}
          </select>
        </div>
        <label class="settings-check">
          <input type="checkbox" checked={remPrefs.sound} disabled={!remPrefs.on} onchange={(e) => setRem("sound", e.currentTarget.checked)} />
          <span>Play a chime</span>
        </label>
        <label class="settings-check">
          <input type="checkbox" checked={remPrefs.os} disabled={!remPrefs.on} onchange={(e) => setRem("os", e.currentTarget.checked)} />
          <span>Windows notification when OverNote isn't in front</span>
        </label>
        <label class="settings-check">
          <input type="checkbox" checked={remPrefs.pet} disabled={!remPrefs.on} onchange={(e) => setRem("pet", e.currentTarget.checked)} />
          <span>Let my Holo-Pet announce them</span>
        </label>
        <label class="settings-check">
          <input type="checkbox" checked={remPrefs.tray} onchange={(e) => setRem("tray", e.currentTarget.checked)} />
          <span>Keep running in the system tray when I close the window</span>
        </label>
        <button type="button" class="settings-btn" onclick={testReminder}>Test a reminder</button>
        {#if remTestStatus}
          <p class="settings-hint">{remTestStatus}</p>
        {/if}
        <p class="settings-hint">
          Reminders only fire while OverNote is running. With the tray option on, closing the window hides it
          instead of quitting — use the tray icon's Quit to exit for real.
        </p>
      </div>

      <div class="settings-section">
        <p class="settings-label">Manage tags</p>
        {#if allTags.length === 0}
          <p class="settings-empty">No tags yet.</p>
        {:else}
          <ul class="manage-list">
            {#each allTags as tag (tag)}
              <li class="manage-row">
                {#if editingTag === tag}
                  <input
                    type="text"
                    class="manage-input"
                    bind:value={editingTagValue}
                    use:focusOnMount
                    onkeydown={(e) => handleManageTagKeydown(e, tag)}
                  />
                  <button type="button" class="manage-btn" onclick={() => commitTagRename(tag)}>
                    Save
                  </button>
                  <button type="button" class="manage-btn" onclick={cancelTagEdit}>
                    Cancel
                  </button>
                {:else}
                  <label class="manage-tag-color" style:background={tagColor(tag, tagColors)} title="Tag color (used in notes and the Planner)">
                    <input
                      type="color"
                      value={tagColor(tag, tagColors)}
                      onchange={(e) => onSetTagColor?.(tag, e.currentTarget.value)}
                    />
                  </label>
                  <span class="manage-name">{tag}</span>
                  <button type="button" class="manage-btn" onclick={() => startTagEdit(tag)}>
                    Rename
                  </button>
                  <button
                    type="button"
                    class="manage-btn manage-btn-danger"
                    onclick={() => onDeleteTag?.(tag)}
                  >
                    Delete
                  </button>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      </div>

      <div class="settings-section">
        <p class="settings-label">Manage templates</p>
        {#if templates.length === 0}
          <p class="settings-empty">No templates saved yet.</p>
        {:else}
          <ul class="manage-list">
            {#each templates as tpl (tpl.id)}
              <li class="manage-row">
                {#if editingTemplateId === tpl.id}
                  <input
                    type="text"
                    class="manage-input"
                    bind:value={editingTemplateValue}
                    use:focusOnMount
                    onkeydown={(e) => handleManageTemplateKeydown(e, tpl)}
                  />
                  <button
                    type="button"
                    class="manage-btn"
                    onclick={() => commitTemplateRename(tpl)}
                  >
                    Save
                  </button>
                  <button type="button" class="manage-btn" onclick={cancelTemplateEdit}>
                    Cancel
                  </button>
                {:else}
                  <span class="manage-name">{tpl.name}</span>
                  <button
                    type="button"
                    class="manage-btn"
                    onclick={() => startTemplateEdit(tpl)}
                  >
                    Rename
                  </button>
                  <button
                    type="button"
                    class="manage-btn manage-btn-danger"
                    onclick={() => onDeleteTemplate?.(tpl.id)}
                  >
                    Delete
                  </button>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      </div>

      {#if customPets.length > 0}
        <div class="settings-section">
          <p class="settings-label">Manage custom pets</p>
          <ul class="manage-list">
            {#each customPets as pet (pet.id)}
              <li class="manage-row">
                <span class="manage-name">{pet.name}</span>
                <button type="button" class="manage-btn" onclick={() => startManagePet(pet)}>
                  Manage
                </button>
                <button
                  type="button"
                  class="manage-btn manage-btn-danger"
                  onclick={() => requestDeletePet(pet)}
                >
                  Delete
                </button>
              </li>
            {/each}
          </ul>
        </div>
      {/if}

      <div class="settings-section">
        <p class="settings-label">About</p>
        <div class="about-box">
          <p class="about-name">(OverNote_)</p>
          <p class="about-version">{appVersion ? `Version ${appVersion}` : "Version —"}</p>
          <div class="about-update-row">
            {#if aboutCheckStatus === "checking"}
              <span class="about-update-status">Checking…</span>
            {:else if aboutCheckStatus === "current"}
              <span class="about-update-status">You're up to date.</span>
            {:else if aboutCheckStatus === "available"}
              <span class="about-update-status">
                Update {aboutUpdateVersion} is available — it'll install next time it's ready, or
                close and reopen the app.
              </span>
            {:else if aboutCheckStatus === "error"}
              <span class="about-update-status">
                Couldn't check right now — check your connection.
              </span>
            {:else}
              <button type="button" class="settings-hint-link" onclick={checkForUpdateFromAbout}>
                Check for updates
              </button>
            {/if}
          </div>
        </div>
      </div>

      <div class="settings-section">
        <p class="settings-label">Backup</p>
        <button type="button" class="settings-btn" onclick={backupNotes} disabled={backupStatus === "saving"}>
          {backupStatus === "saving" ? "Saving…" : "Download a backup of your notes"}
        </button>
        {#if backupStatus === "done"}
          <p class="settings-hint">Backup saved.</p>
        {:else if backupStatus === "error"}
          <p class="settings-hint">Couldn't save the backup — try again.</p>
        {/if}
      </div>

      <div class="modal-actions">
        <button type="button" class="modal-btn modal-confirm" onclick={closeSettings}>
          Done
        </button>
      </div>
      {:else if settingsView === "manage-pet" && editPetDraft}
        <div class="manage-pet-page-header">
          <button type="button" class="manage-pet-back" onclick={cancelManagePet}>
            ← Back
          </button>
          <p class="modal-title manage-pet-page-title">Manage {editPetDraft.name || "pet"}</p>
        </div>

        <div class="settings-section">
          <input
            type="text"
            class="manage-input"
            placeholder="Pet name"
            bind:value={editPetDraft.name}
            maxlength="24"
          />
        </div>

        <div class="settings-section">
          <p class="settings-label">Art</p>
          {#each [{ key: "idle", label: "Idle (required)" }, { key: "hungry", label: "Hungry" }, { key: "playful", label: "Playful" }] as group (group.key)}
            <div class="custom-pet-image-group">
              <p class="custom-pet-image-group-label">{group.label}</p>
              <div class="custom-pet-image-row">
                <button
                  type="button"
                  class="manage-btn"
                  onclick={() => pickEditPetImages(group.key)}
                  disabled={editPetPicking !== null}
                >
                  {editPetPicking === group.key ? "Loading…" : "Add images…"}
                </button>
                {#each editPetDraft.images[group.key] as img, i (i)}
                  <div class="custom-pet-thumb-wrap">
                    <img class="custom-pet-preview" src={img} alt="" />
                    <button
                      type="button"
                      class="custom-pet-thumb-remove"
                      title="Remove"
                      onclick={() => removeEditPetImage(group.key, i)}
                    >
                      ×
                    </button>
                  </div>
                {/each}
              </div>
            </div>
          {/each}
          {#if editPetError}
            <p class="settings-hint">{editPetError}</p>
          {/if}
        </div>

        <div class="settings-section">
          <p class="settings-label">Sayings</p>
          <p class="settings-hint custom-pet-sayings-hint">
            Optional — one line each. Left blank, a group just uses generic lines.
          </p>
          <label class="custom-pet-saying-label">
            When idle
            <textarea
              class="manage-input custom-pet-saying-input"
              rows="3"
              bind:value={editPetDraft.sayings.idle}
            ></textarea>
          </label>
          <label class="custom-pet-saying-label">
            When pet
            <textarea
              class="manage-input custom-pet-saying-input"
              rows="3"
              bind:value={editPetDraft.sayings.pet}
            ></textarea>
          </label>
          <label class="custom-pet-saying-label">
            When fed
            <textarea
              class="manage-input custom-pet-saying-input"
              rows="3"
              bind:value={editPetDraft.sayings.fed}
            ></textarea>
          </label>
          <label class="custom-pet-saying-label">
            When played with
            <textarea
              class="manage-input custom-pet-saying-input"
              rows="3"
              bind:value={editPetDraft.sayings.played}
            ></textarea>
          </label>
          <label class="custom-pet-saying-label">
            When hungry (asking to be fed)
            <textarea
              class="manage-input custom-pet-saying-input"
              rows="3"
              bind:value={editPetDraft.sayings.hungry}
            ></textarea>
          </label>
          <label class="custom-pet-saying-label">
            When bored (asking to play)
            <textarea
              class="manage-input custom-pet-saying-input"
              rows="3"
              bind:value={editPetDraft.sayings.bored}
            ></textarea>
          </label>
        </div>

        <div class="modal-actions">
          <button
            type="button"
            class="modal-btn modal-delete manage-pet-delete"
            onclick={() => requestDeletePet({ id: managingPetId, name: editPetDraft.name })}
          >
            Delete pet
          </button>
          <button type="button" class="modal-btn modal-cancel" onclick={cancelManagePet}>
            Cancel
          </button>
          <button
            type="button"
            class="modal-btn modal-confirm"
            disabled={!editPetDraft.name.trim() || editPetDraft.images.idle.length === 0}
            onclick={saveManagePet}
          >
            Save
          </button>
        </div>
      {/if}
    </div>
  </div>
{/if}

{#if confirmDeletePet}
  <div
    class="modal-overlay"
    role="button"
    tabindex="-1"
    onclick={cancelDeletePet}
    onkeydown={handleDeletePetModalKeydown}
  >
    <div
      class="modal"
      role="dialog"
      aria-modal="true"
      tabindex="-1"
      use:focusOnMount
      onclick={(e) => e.stopPropagation()}
      onkeydown={handleDeletePetModalKeydown}
    >
      <p class="modal-title">Delete {confirmDeletePet.name}?</p>
      <p class="modal-body">
        This pet and everything about it — its art and sayings — will be deleted permanently.
        This can't be undone.
      </p>
      <div class="modal-actions">
        <button type="button" class="modal-btn modal-cancel" onclick={cancelDeletePet}>
          Cancel
        </button>
        <button type="button" class="modal-btn modal-delete" onclick={confirmDeletePetNow}>
          Delete
        </button>
      </div>
    </div>
  </div>
{/if}

{#if storeOpen}
  <div
    class="modal-overlay"
    role="button"
    tabindex="-1"
    onclick={closeStore}
    onkeydown={handleStoreModalKeydown}
  >
    <div
      class="modal store-modal"
      role="dialog"
      tabindex="-1"
      use:focusOnMount
      onclick={(e) => e.stopPropagation()}
      onkeydown={handleStoreModalKeydown}
    >
      <p class="modal-title">Store</p>
      <p class="store-credits">
        <span class="credits-coin">⬡</span>
        {credits} credits
        <!-- Debug "+1000 credits" button lived here for testing purchases —
             hidden per request. To bring it back, restore:
             <button type="button" class="manage-btn store-debug-btn"
               title="Debug: add 1000 credits for testing"
               onclick={() => onEarnCredits?.(1000)}>+1000 (debug)</button> -->
      </p>

      {#if storeView === "home"}
        <div class="store-packs">
          <button type="button" class="store-pack-tile" onclick={() => openStorePack("themes")}>
            <span class="store-pack-label">Themes</span>
            <span class="store-pack-sub">
              {unlockedThemes.filter((id) => !id.endsWith("-plus") && id !== "default").length}/{THEMES_CATALOG.filter(
                (t) => t.cost > 0 && !t.requires
              ).length} unlocked
            </span>
          </button>
          <button type="button" class="store-pack-tile" onclick={() => openStorePack("themes-plus")}>
            <span class="store-pack-label">Themes+</span>
            <span class="store-pack-sub">Upgrades for themes you own</span>
          </button>
          <button type="button" class="store-pack-tile" onclick={() => openStorePack("pets")}>
            <span class="store-pack-label">Pets</span>
            <span class="store-pack-sub">{ownedPets.length + customPets.length} owned</span>
          </button>
        </div>
      {:else}
        <div class="store-pack-header">
          <button type="button" class="store-back-btn" title="Back" onclick={storeBack}>←</button>
          <p class="settings-label store-pack-title">
            {storeView === "themes" ? "Themes" : storeView === "themes-plus" ? "Themes+" : "Pets"}
          </p>
        </div>

        {#if storeView === "themes"}
          <ul class="store-list">
            {#each THEMES_CATALOG.filter((t) => t.cost > 0 && !t.requires) as t (t.id)}
              <li class="store-row">
                <span class="swatch-dot" style="background: {t.preview};"></span>
                <span class="manage-name">{t.label}</span>
                {#if unlockedThemes.includes(t.id)}
                  <span class="store-owned">Unlocked</span>
                {:else}
                  <button
                    type="button"
                    class="manage-btn store-buy"
                    disabled={credits < t.cost}
                    onclick={() => buyTheme(t.id)}
                  >
                    Buy — {t.cost}
                  </button>
                {/if}
              </li>
            {/each}
          </ul>
        {:else if storeView === "themes-plus"}
          <ul class="store-list">
            {#each THEMES_CATALOG.filter((t) => t.requires) as t (t.id)}
              <li class="store-row">
                <span class="swatch-dot" style="background: {t.preview};"></span>
                <span class="manage-name">{t.label}</span>
                {#if unlockedThemes.includes(t.id)}
                  <span class="store-owned">Unlocked</span>
                {:else if !unlockedThemes.includes(t.requires)}
                  <span class="store-locked-hint">
                    Owns {THEMES_CATALOG.find((b) => b.id === t.requires)?.label} first
                  </span>
                {:else}
                  <button
                    type="button"
                    class="manage-btn store-buy"
                    disabled={credits < t.cost}
                    onclick={() => buyTheme(t.id)}
                  >
                    Buy — {t.cost}
                  </button>
                {/if}
              </li>
            {/each}
          </ul>
        {:else if storeView === "pets"}
          <ul class="store-list">
            {#each PETS_CATALOG as p (p.id)}
              <li class="store-row">
                <span class="manage-name">{p.name} <span class="store-blurb">— {p.blurb}</span></span>
                {#if ownedPets.includes(p.id)}
                  <span class="store-owned">Owned</span>
                {:else}
                  <button
                    type="button"
                    class="manage-btn store-buy"
                    disabled={credits < p.cost}
                    onclick={() => buyPet(p.id)}
                  >
                    Buy — {p.cost}
                  </button>
                {/if}
              </li>
            {/each}
            {#each customPets as p (p.id)}
              <li class="store-row">
                <span class="manage-name">{p.name} <span class="store-blurb">— your custom pet</span></span>
                <span class="store-owned">Owned</span>
              </li>
            {/each}
          </ul>

          <div class="store-custom-pet">
            {#if !creatingCustomPet}
              <button
                type="button"
                class="manage-btn store-buy store-custom-pet-start"
                disabled={credits < CUSTOM_PET_COST}
                onclick={startCreateCustomPet}
              >
                Create a custom pet — {CUSTOM_PET_COST}
              </button>
            {:else}
              <div class="custom-pet-form">
                <input
                  type="text"
                  class="manage-input"
                  placeholder="Pet name"
                  bind:value={customPetName}
                  maxlength="24"
                />

                <p class="settings-hint custom-pet-sayings-hint">
                  Upload one or more images per mood — the pet picks a random
                  frame from whichever mood is active, every few seconds.
                  Idle is required; Hungry/Playful fall back to Idle's images
                  if you skip them.
                </p>

                {#each [{ key: "idle", label: "Idle (required)" }, { key: "hungry", label: "Hungry" }, { key: "playful", label: "Playful" }] as group (group.key)}
                  <div class="custom-pet-image-group">
                    <p class="custom-pet-image-group-label">{group.label}</p>
                    <div class="custom-pet-image-row">
                      <button
                        type="button"
                        class="manage-btn"
                        onclick={() => pickCustomPetImages(group.key)}
                        disabled={customPetPicking !== null}
                      >
                        {customPetPicking === group.key ? "Loading…" : "Add images…"}
                      </button>
                      {#each customPetImageListFor(group.key) as img, i (i)}
                        <div class="custom-pet-thumb-wrap">
                          <img class="custom-pet-preview" src={img} alt="" />
                          <button
                            type="button"
                            class="custom-pet-thumb-remove"
                            title="Remove"
                            onclick={() => removeCustomPetImage(group.key, i)}
                          >
                            ×
                          </button>
                        </div>
                      {/each}
                    </div>
                  </div>
                {/each}
                {#if customPetError}
                  <p class="settings-hint">{customPetError}</p>
                {/if}

                <p class="settings-hint custom-pet-sayings-hint">
                  Optional — one line each. Left blank, a group just uses generic lines.
                </p>
                <label class="custom-pet-saying-label">
                  When idle
                  <textarea
                    class="manage-input custom-pet-saying-input"
                    rows="2"
                    placeholder="zzz...&#10;*stares*"
                    bind:value={customPetSayingsIdle}
                  ></textarea>
                </label>
                <label class="custom-pet-saying-label">
                  When pet
                  <textarea
                    class="manage-input custom-pet-saying-input"
                    rows="2"
                    placeholder="hehe~&#10;that's the spot"
                    bind:value={customPetSayingsPet}
                  ></textarea>
                </label>
                <label class="custom-pet-saying-label">
                  When fed
                  <textarea
                    class="manage-input custom-pet-saying-input"
                    rows="2"
                    placeholder="yum!&#10;more please?"
                    bind:value={customPetSayingsFed}
                  ></textarea>
                </label>
                <label class="custom-pet-saying-label">
                  When played with
                  <textarea
                    class="manage-input custom-pet-saying-input"
                    rows="2"
                    placeholder="wheee!&#10;again again!"
                    bind:value={customPetSayingsPlayed}
                  ></textarea>
                </label>

                <div class="custom-pet-actions">
                  <button type="button" class="manage-btn" onclick={cancelCreateCustomPet}>Cancel</button>
                  <button
                    type="button"
                    class="manage-btn store-buy"
                    disabled={!customPetName.trim() || customPetImagesIdle.length === 0 || credits < CUSTOM_PET_COST}
                    onclick={confirmCreateCustomPet}
                  >
                    Create — {CUSTOM_PET_COST}
                  </button>
                </div>
              </div>
            {/if}
          </div>
        {/if}
      {/if}

      <div class="modal-actions">
        <button type="button" class="modal-btn modal-confirm" onclick={closeStore}>
          Done
        </button>
      </div>
    </div>
  </div>
{/if}

<style>
  .editor {
    position: relative;
    display: flex;
    flex-direction: column;
    height: 100%;
    /* No right padding here — the scrollable area (.scroll-area, which now
       holds the whole note: header, title, tags, and body) spans all the
       way to the pane's right edge so its scrollbar sits flush against it,
       rather than floating with a gap of dead space past it. The header,
       title and tags rows inside it add their own right padding so they
       still line up the same as before, clear of the scrollbar. */
    padding: 12px 0 24px 32px;
    background: var(--surface-main, #1e1e1e);
    color: #e6e6e6;
    box-sizing: border-box;
    /* UI scale (Settings panel slider): scoped to just this note-editing
       surface rather than the whole document — the Settings dialog and
       everything outside .editor render at normal size regardless of this,
       which also means the dialog is never at risk of getting clipped or
       pushed off-screen by a high scale value. */
    zoom: var(--ui-scale, 1);
  }

  /* A normal horizontal row — Credits, Settings, Store, Find,
     Save-as-template, Checklist, Bullet list, left to right — sitting
     above the scrollable note instead of floating over its top-right
     corner, so there's room to grow (the Stage 2 formatting buttons) and
     nothing ever overlaps the title/body text. */
  .toolbar {
    display: flex;
    flex-direction: row;
    flex-wrap: wrap;
    align-items: center;
    flex-shrink: 0;
    gap: 8px;
    padding: 0 16px 16px 0;
    margin-bottom: 8px;
    border-bottom: 1px solid #2a2a2a;
  }

  .find-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  /* Pushed to the toolbar's far right (everything else stays left-aligned)
     — Store, then Credits, hugging the pane's right edge. */
  .toolbar-right {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-left: auto;
  }

  .credits-badge {
    position: relative;
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid #333;
    background: #262626;
    color: #e6c65c;
    font-size: 0.78rem;
    font-weight: 600;
    white-space: nowrap;
  }

  .credits-coin {
    color: #e6c65c;
  }

  .credit-toasts {
    position: absolute;
    top: -4px;
    left: 50%;
    width: 0;
    height: 0;
    pointer-events: none;
  }

  .credit-toast {
    position: absolute;
    left: 0;
    transform: translateX(-50%);
    color: #7dd8cd;
    color: var(--accent-text);
    font-size: 0.78rem;
    font-weight: 700;
    white-space: nowrap;
    animation: credit-toast-float 1.1s ease-out forwards;
  }

  @keyframes credit-toast-float {
    0% {
      opacity: 0;
      transform: translate(-50%, 4px);
    }
    15% {
      opacity: 1;
      transform: translate(-50%, 0);
    }
    100% {
      opacity: 0;
      transform: translate(-50%, -22px);
    }
  }

  .icon-btn {
    width: 32px;
    height: 32px;
    flex-shrink: 0;
    border-radius: 8px;
    border: 1px solid #333;
    background: #262626;
    color: #ccc;
    font-size: 1rem;
    line-height: 1;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .icon-img {
    width: 18px;
    height: 18px;
    pointer-events: none;
  }

  .icon-svg {
    width: 18px;
    height: 18px;
    pointer-events: none;
  }

  .icon-btn:hover {
    background: #2f2f2f;
    color: #fff;
  }

  .icon-btn.active {
    background: var(--accent-bg);
    border-color: var(--accent);
    color: var(--accent-text);
  }

  .title-wrap {
    position: relative;
    box-sizing: border-box;
    padding-right: 32px;
    margin-bottom: 8px;
  }

  .title-input {
    position: relative;
    display: block;
    width: 100%;
    box-sizing: border-box;
    font-size: 1.5rem;
    font-weight: 700;
    font-family: inherit;
    line-height: 1.3;
    border: none;
    background: none;
    color: var(--title-color, inherit);
    outline: none;
    padding: 0;
    margin: 0;
    resize: none;
    overflow: hidden;
    white-space: pre-wrap;
    word-wrap: break-word;
  }

  .highlight-layer {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }

  .hl-mark {
    position: absolute;
    top: 0;
    bottom: 0;
    background: rgba(255, 215, 0, 0.35);
    border-radius: 2px;
  }

  .hl-mark.current {
    background: rgba(255, 165, 0, 0.75);
    outline: 1px solid #ffb100;
  }

  .tags-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    box-sizing: border-box;
    padding-right: 32px;
    margin-bottom: 12px;
  }

  .tag-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 6px 3px 10px;
    border-radius: 999px;
    background: var(--accent-bg);
    color: var(--accent-text);
    font-size: 0.78rem;
    white-space: nowrap;
  }

  .tag-remove {
    border: none;
    background: none;
    color: inherit;
    cursor: pointer;
    font-size: 0.9rem;
    line-height: 1;
    padding: 0 2px;
    opacity: 0.7;
  }

  .tag-remove:hover {
    opacity: 1;
  }

  .tag-input {
    border: none;
    background: none;
    color: #ccc;
    outline: none;
    font-size: 0.82rem;
    min-width: 90px;
    flex: 1;
    padding: 3px 2px;
  }

  .find-bar {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 8px;
    border-radius: 6px;
    border: 1px solid #333;
    background: #161616;
    flex: 1;
    min-width: 0;
  }

  .find-input {
    flex: 1;
    min-width: 0;
    border: none;
    background: none;
    color: #e6e6e6;
    outline: none;
    font-size: 0.85rem;
    padding: 2px 4px;
  }

  .find-count {
    font-size: 0.75rem;
    color: #888;
    min-width: 34px;
    text-align: center;
  }

  .find-btn {
    border: none;
    background: none;
    color: #aaa;
    cursor: pointer;
    font-size: 0.95rem;
    padding: 2px 6px;
    border-radius: 4px;
  }

  .find-btn:hover {
    background: #2a2a2a;
    color: #fff;
  }

  .find-close {
    font-size: 1.05rem;
  }

  /* The single scroll container for the whole note — header row, title,
     tags, and body all scroll together as one; nothing stays pinned. */
  .scroll-area {
    position: relative;
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    /* Lets a touchscreen swipe up/down to scroll the note — momentum
       scrolling on WebKit, and telling the browser this element only pans
       vertically so it doesn't hesitate waiting to see if a gesture is
       something else. */
    -webkit-overflow-scrolling: touch;
    touch-action: pan-y;
  }

  /* Dark scrollbar, scoped to this area so it sits right at the note's own
     right edge instead of a default light/system-colored one. */
  .scroll-area::-webkit-scrollbar {
    width: 10px;
  }

  .scroll-area::-webkit-scrollbar-track {
    background: #1e1e1e;
  }

  .scroll-area::-webkit-scrollbar-thumb {
    background: #444;
    border-radius: 6px;
  }

  .scroll-area::-webkit-scrollbar-thumb:hover {
    background: #555;
  }

  .body-editor-wrap {
    position: relative;
  }

  .body-placeholder {
    position: absolute;
    top: 0;
    left: 0;
    color: #666;
    pointer-events: none;
  }

  .body-editor {
    display: flex;
    flex-direction: column;
    min-height: 100%;
    box-sizing: border-box;
    padding-right: 32px;
  }

  :global(.body-editor .text-block) {
    outline: none;
    min-height: 1.5em;
    line-height: 1.5;
    white-space: pre-wrap;
    word-wrap: break-word;
  }

  :global(.body-editor .checklist-block) {
    display: flex;
    flex-direction: column;
    margin: 6px 0;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid var(--checklist-border, transparent);
    background: var(--surface-checklist, var(--accent-bg, #262626));
  }

  :global(.body-editor .checklist-block.dragging) {
    opacity: 0.4;
  }

  :global(.body-editor .checklist-header) {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 4px;
  }

  :global(.body-editor .checklist-title) {
    flex: 1;
    min-width: 0;
    border: none;
    border-bottom: 1px solid transparent;
    background: none;
    color: var(--accent-text);
    font-weight: 700;
    font-size: 1.15rem;
    font-family: inherit;
    outline: none;
    padding: 3px 2px 4px;
  }

  :global(.body-editor .checklist-title::placeholder) {
    color: #666;
    font-weight: 400;
  }

  :global(.body-editor .checklist-title:focus) {
    border-bottom-color: var(--accent);
  }

  :global(.body-editor .drag-handle) {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 14px;
    height: 16px;
    color: #666;
    cursor: grab;
    -webkit-user-drag: element;
  }

  /* The grip glyph must never be the drag/pointer target itself — otherwise
     a browser's native "drag this image" behavior for <svg>/<img> content
     can hijack the gesture instead of the handle's own dragstart, which is
     what produced the "no-drop" cursor. */
  :global(.body-editor .drag-handle svg) {
    pointer-events: none;
    -webkit-user-drag: none;
  }

  :global(.body-editor .drag-handle:hover) {
    color: #999;
  }

  :global(.body-editor .drag-handle:active) {
    cursor: grabbing;
  }

  :global(.body-editor .check-item > .drag-handle) {
    margin-top: 6px;
  }

  :global(.body-editor .check-item) {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    min-height: 28px;
  }

  :global(.body-editor .check-item.dragging) {
    opacity: 0.4;
  }

  :global(.body-editor .line-checkbox) {
    width: 16px;
    height: 16px;
    margin-top: 4px;
    flex-shrink: 0;
    accent-color: var(--accent);
    cursor: pointer;
  }

  :global(.body-editor .check-item .text-wrap) {
    position: relative;
    flex: 1;
    min-width: 0;
  }

  :global(.body-editor .check-item .highlight-layer) {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }

  :global(.body-editor .line-text) {
    position: relative;
    display: block;
    width: 100%;
    box-sizing: border-box;
    border: none;
    background: none;
    color: inherit;
    outline: none;
    font-size: 1rem;
    line-height: 1.5;
    font-family: inherit;
    padding: 0;
    margin: 0;
    resize: none;
    overflow: hidden;
    white-space: pre-wrap;
    word-wrap: break-word;
  }

  :global(.body-editor .check-item.checked .line-text) {
    text-decoration: line-through;
    color: #777;
  }

  /* Brief glow when an item earns its one-time completion credit — this
     class is added in handleBodyChange and removed once the animation
     ends, so it can replay the next time a *different* item is checked. */
  :global(.body-editor .check-item.just-completed) {
    animation: item-complete-pulse 0.6s ease;
    border-radius: 6px;
  }

  @keyframes item-complete-pulse {
    0% {
      background: var(--accent-bg);
    }
    100% {
      background: transparent;
    }
  }

  :global(.body-editor .bullet-list-block) {
    display: flex;
    flex-direction: column;
    margin: 6px 0;
  }

  :global(.body-editor .bullet-item) {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    min-height: 28px;
  }

  :global(.body-editor .bullet-marker) {
    flex-shrink: 0;
    width: 16px;
    margin-top: 4px;
    text-align: center;
    color: #888;
    user-select: none;
  }

  :global(.body-editor .bullet-text) {
    flex: 1;
  }

  :global(.body-editor mark.hl-mark) {
    background: rgba(255, 215, 0, 0.35);
    border-radius: 2px;
    color: inherit;
  }

  :global(.body-editor mark.hl-mark.current) {
    background: rgba(255, 165, 0, 0.75);
    outline: 1px solid #ffb100;
  }

  :global(.body-editor .item-hl-mark) {
    position: absolute;
    top: 0;
    bottom: 0;
    background: rgba(255, 215, 0, 0.35);
    border-radius: 2px;
  }

  :global(.body-editor .item-hl-mark.current) {
    background: rgba(255, 165, 0, 0.75);
    outline: 1px solid #ffb100;
  }

  ::placeholder {
    color: #666;
  }

  .modal-overlay {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.55);
    display: flex;
    justify-content: center;
    /* flex-start (not center) + the overlay itself scrolling means a modal
       taller than the window is never dead-centered into being partly
       clipped above and below with no way to reach the rest — it just
       starts below the top padding and the overlay scrolls to the rest. */
    align-items: flex-start;
    overflow-y: auto;
    padding: 40px 16px;
    box-sizing: border-box;
    z-index: 100;
  }

  .modal {
    width: 340px;
    max-width: calc(100vw - 48px);
    background: #262626;
    border: 1px solid #3a3a3a;
    border-radius: 10px;
    padding: 18px 20px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
    outline: none;
  }

  .modal-title {
    margin: 0 0 8px;
    font-size: 1rem;
    font-weight: 700;
    color: #e6e6e6;
  }

  .modal-body {
    margin: 0 0 18px;
    font-size: 0.85rem;
    line-height: 1.4;
    color: #aaa;
  }

  .modal-input {
    display: block;
    width: 100%;
    box-sizing: border-box;
    margin-bottom: 18px;
    padding: 7px 10px;
    border-radius: 6px;
    border: 1px solid #3a3a3a;
    background: #1f1f1f;
    color: #e6e6e6;
    font-size: 0.88rem;
    font-family: inherit;
    outline: none;
  }

  .modal-input:focus {
    border-color: var(--accent);
  }

  .modal-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }

  .modal-btn {
    border: none;
    border-radius: 6px;
    padding: 7px 14px;
    font-size: 0.85rem;
    cursor: pointer;
  }

  .modal-cancel {
    background: #333;
    color: #ccc;
  }

  .modal-cancel:hover {
    background: #3d3d3d;
  }

  .modal-confirm {
    background: var(--accent);
    color: white;
    font-weight: 600;
  }

  .modal-confirm:hover {
    background: var(--accent-hover);
  }

  .modal-confirm:disabled {
    background: #3a3a3a;
    color: #777;
    cursor: default;
  }

  .modal-delete {
    background: #ef4444;
    color: white;
    font-weight: 600;
  }

  .modal-delete:hover {
    background: #dc2626;
  }

  .settings-modal {
    width: 420px;
    max-height: min(640px, calc(100vh - 64px));
    overflow-y: auto;
  }

  /* The "Manage [pet]" page swaps in place of the rest of Settings, so it
     gets noticeably more width/height to work with than cramming the same
     form into a collapsed list row did. */
  .settings-modal.manage-pet-view {
    width: 520px;
    max-height: min(720px, calc(100vh - 48px));
  }

  .manage-pet-page-header {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 16px;
  }

  .manage-pet-back {
    flex-shrink: 0;
    border: 1px solid #3a3a3a;
    border-radius: 6px;
    background: #1f1f1f;
    color: #ccc;
    font-size: 0.8rem;
    padding: 6px 10px;
    cursor: pointer;
  }

  .manage-pet-back:hover {
    border-color: #555;
    color: #e6e6e6;
  }

  .manage-pet-page-title {
    margin: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .manage-pet-delete {
    margin-right: auto;
  }

  .settings-section {
    margin-bottom: 20px;
  }

  .settings-label {
    margin: 0 0 8px;
    font-size: 0.78rem;
    font-weight: 700;
    color: #999;
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }

  .settings-empty {
    margin: 0;
    font-size: 0.82rem;
    color: #777;
  }

  .palette-groups {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(96px, 1fr));
    gap: 10px;
  }

  .palette-group {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 8px 6px 10px;
    border-radius: 10px;
    border: 1px solid #2c2c2c;
    background: #181818;
  }

  .palette-group-label {
    margin: 0;
    font-size: 0.68rem;
    color: #999;
    text-align: center;
    line-height: 1.2;
  }

  .palette-group-swatches {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .palette-swatch {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 6px;
    border-radius: 8px;
    border: 1px solid #3a3a3a;
    background: #1f1f1f;
    cursor: pointer;
  }

  .palette-swatch:hover {
    border-color: #555;
  }

  .palette-swatch.active {
    border-color: var(--accent);
    background: var(--accent-bg);
  }

  .palette-swatch.locked {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .palette-swatch.locked:hover {
    border-color: #3a3a3a;
  }

  .swatch-lock {
    position: absolute;
    bottom: -4px;
    right: -4px;
    font-size: 0.65rem;
    line-height: 1;
  }

  .swatch-plus-badge {
    position: absolute;
    top: -5px;
    right: -5px;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: #2a2a2a;
    border: 1px solid #555;
    color: #ddd;
    font-size: 0.6rem;
    font-weight: 700;
    line-height: 1;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .palette-swatch.plus.active .swatch-plus-badge {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-bg);
  }

  .swatch-dot {
    width: 20px;
    height: 20px;
    border-radius: 50%;
    border: 1px solid rgba(255, 255, 255, 0.25);
  }

  .settings-check {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 7px 0;
    font-size: 0.84rem;
    color: #d6d6d6;
    cursor: pointer;
  }

  .settings-check input {
    accent-color: var(--accent, #0f8983);
    cursor: pointer;
  }

  .settings-row-inline {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 7px 0;
  }

  .settings-sub {
    font-size: 0.84rem;
    color: #d6d6d6;
  }

  .settings-select {
    padding: 4px 8px;
    border-radius: 7px;
    border: 1px solid #333;
    background: #161616;
    color: #e6e6e6;
    font: inherit;
    font-size: 0.82rem;
    color-scheme: dark;
  }

  .settings-hint {
    margin: 8px 0 0;
    font-size: 0.72rem;
    color: #888;
  }

  .settings-hint-link {
    background: none;
    border: none;
    padding: 0;
    color: var(--accent-text);
    text-decoration: underline;
    cursor: pointer;
    font-size: inherit;
  }

  .settings-btn {
    width: 100%;
    border: 1px solid #333;
    border-radius: 8px;
    padding: 9px 12px;
    background: #262626;
    color: #e6e6e6;
    font-size: 0.85rem;
    font-family: inherit;
    cursor: pointer;
  }

  .settings-btn:hover {
    background: #2f2f2f;
  }

  .settings-btn:disabled {
    opacity: 0.6;
    cursor: default;
  }

  .about-box {
    border: 1px solid #2a2a2a;
    border-radius: 8px;
    padding: 12px 14px;
    background: #1b1b1b;
  }

  .about-name {
    margin: 0;
    font-size: 0.95rem;
    font-weight: 700;
    color: #e6e6e6;
  }

  .about-version {
    margin: 2px 0 0;
    font-size: 0.78rem;
    color: #888;
  }

  .about-update-row {
    margin-top: 10px;
  }

  .about-update-status {
    font-size: 0.78rem;
    color: #999;
  }

  .scale-slider {
    width: 100%;
    accent-color: var(--accent);
  }

  .manage-list {
    list-style: none;
    margin: 0;
    padding: 0;
    max-height: 160px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .manage-row {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .manage-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.85rem;
    color: var(--accent-text);
  }

  .manage-input {
    flex: 1;
    min-width: 0;
    padding: 5px 8px;
    border-radius: 6px;
    border: 1px solid #3a3a3a;
    background: #1f1f1f;
    color: #e6e6e6;
    font-size: 0.85rem;
    font-family: inherit;
    outline: none;
  }

  .manage-input:focus {
    border-color: var(--accent);
  }

  .manage-btn {
    flex-shrink: 0;
    border: none;
    border-radius: 6px;
    padding: 5px 10px;
    font-size: 0.75rem;
    background: #333;
    color: #ccc;
    cursor: pointer;
  }

  .manage-btn:hover {
    background: #3d3d3d;
  }

  .manage-btn-danger:hover {
    background: #4a2323;
    color: #ff8080;
  }

  .store-modal {
    width: 380px;
  }

  .store-credits {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: -4px 0 16px;
    color: #e6c65c;
    font-size: 0.85rem;
    font-weight: 600;
  }

  .store-debug-btn {
    margin-left: auto;
    font-size: 0.68rem;
    font-weight: 400;
    color: #888;
  }

  .store-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .store-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .store-blurb {
    color: #888;
    font-weight: 400;
    font-size: 0.78rem;
  }

  .store-owned {
    font-size: 0.72rem;
    color: var(--accent-text);
  }

  .store-buy {
    white-space: nowrap;
  }

  .store-buy:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .store-packs {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .store-pack-tile {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    width: 100%;
    border: 1px solid #333;
    border-radius: 8px;
    padding: 10px 14px;
    background: #262626;
    color: #e6e6e6;
    text-align: left;
    cursor: pointer;
  }

  .store-pack-tile:hover {
    background: #2f2f2f;
  }

  .store-pack-label {
    font-size: 0.9rem;
    font-weight: 700;
  }

  .store-pack-sub {
    font-size: 0.75rem;
    color: #999;
  }

  .store-pack-header {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 8px;
  }

  .store-back-btn {
    width: 28px;
    height: 28px;
    flex-shrink: 0;
    border: 1px solid #333;
    border-radius: 6px;
    background: #262626;
    color: #ccc;
    font-size: 1rem;
    line-height: 1;
    cursor: pointer;
  }

  .store-back-btn:hover {
    background: #2f2f2f;
    color: #fff;
  }

  .store-pack-title {
    margin: 0;
  }

  .store-locked-hint {
    font-size: 0.72rem;
    color: #777;
    white-space: nowrap;
  }

  .store-custom-pet {
    margin-top: 12px;
    padding-top: 12px;
    border-top: 1px solid #2a2a2a;
  }

  .store-custom-pet-start {
    width: 100%;
  }

  .custom-pet-form {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .custom-pet-image-group {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .custom-pet-image-group-label {
    margin: 0;
    font-size: 0.72rem;
    color: #999;
  }

  .custom-pet-image-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .custom-pet-thumb-wrap {
    position: relative;
    display: flex;
  }

  .custom-pet-thumb-remove {
    position: absolute;
    top: -6px;
    right: -6px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    border: 1px solid #444;
    background: #1e1e1e;
    color: #ccc;
    font-size: 0.7rem;
    line-height: 1;
    padding: 0;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .custom-pet-thumb-remove:hover {
    background: #c0392b;
    border-color: #c0392b;
    color: #fff;
  }

  .custom-pet-sayings-hint {
    margin: 4px 0 0;
  }

  .custom-pet-saying-label {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 0.75rem;
    color: #999;
  }

  .custom-pet-saying-input {
    width: 100%;
    box-sizing: border-box;
    resize: vertical;
    font-family: inherit;
  }

  .custom-pet-preview {
    width: 36px;
    height: 36px;
    border-radius: 6px;
    object-fit: cover;
    border: 1px solid #3a3a3a;
  }

  .custom-pet-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }

  .undo-toast {
    position: absolute;
    left: 50%;
    bottom: 20px;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 16px;
    border-radius: 8px;
    background: #262626;
    border: 1px solid #3a3a3a;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
    color: #e6e6e6;
    font-size: 0.85rem;
    z-index: 20;
  }

  .undo-btn {
    border: none;
    border-radius: 6px;
    padding: 4px 10px;
    background: var(--accent);
    color: white;
    font-weight: 600;
    font-size: 0.8rem;
    cursor: pointer;
  }

  .undo-btn:hover {
    background: var(--accent-hover);
  }
  /* ---- Tag colors ---- */
  .tag-color-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex-shrink: 0;
  }

  .manage-tag-color {
    position: relative;
    flex-shrink: 0;
    width: 14px;
    height: 14px;
    border-radius: 4px;
    overflow: hidden;
    cursor: pointer;
  }

  .manage-tag-color input {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0;
    border: none;
    padding: 0;
    cursor: pointer;
  }

  /* ---- Checklist due dates ---- */
  :global(.body-editor .due-chip) {
    flex-shrink: 0;
    align-self: flex-start;
    margin-top: 2px;
    padding: 2px 7px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    color: var(--accent-text);
    font-size: 0.72rem;
    font-family: inherit;
    white-space: nowrap;
    cursor: pointer;
    transition: opacity 0.15s, background 0.15s;
  }

  :global(.body-editor .due-chip:hover) {
    background: color-mix(in srgb, var(--accent) 28%, transparent);
  }

  :global(.body-editor .due-chip.empty) {
    opacity: 0;
    border-color: transparent;
    background: transparent;
    filter: grayscale(1);
  }

  :global(.body-editor .check-item:hover .due-chip.empty),
  :global(.body-editor .check-item:focus-within .due-chip.empty) {
    opacity: 0.55;
  }

  :global(.body-editor .due-chip.overdue) {
    border-color: #ff5a5a;
    background: rgba(255, 90, 90, 0.14);
    color: #ff8a8a;
  }

  :global(.body-editor .check-item.checked .due-chip) {
    opacity: 0.5;
  }

  :global(.body-editor .due-chip.just-set) {
    animation: due-chip-pop 0.5s ease;
  }

  @keyframes due-chip-pop {
    0% { transform: scale(0.7); }
    60% { transform: scale(1.15); }
    100% { transform: scale(1); }
  }

  .due-backdrop {
    position: fixed;
    inset: 0;
    z-index: 70;
  }

  .due-picker {
    position: fixed;
    z-index: 71;
    width: 250px;
    box-sizing: border-box;
    padding: 12px;
    border-radius: 12px;
    border: 1px solid #333;
    background: #1f1f1f;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
    color: #e6e6e6;
    outline: none;
  }

  .due-picker-title {
    margin: 0 0 8px;
    font-size: 0.75rem;
    font-weight: 700;
    color: #999;
  }

  .due-quick {
    display: flex;
    gap: 4px;
    margin-bottom: 8px;
  }

  .due-quick button {
    flex: 1;
    padding: 5px 0;
    border-radius: 6px;
    border: 1px solid #333;
    background: #262626;
    color: #ddd;
    font-size: 0.74rem;
    cursor: pointer;
  }

  .due-quick button:hover {
    border-color: var(--accent);
  }

  .due-inputs {
    display: flex;
    gap: 6px;
  }

  .due-inputs input {
    flex: 1;
    min-width: 0;
    box-sizing: border-box;
    padding: 5px 6px;
    border-radius: 6px;
    border: 1px solid #333;
    background: #161616;
    color: #e6e6e6;
    font: inherit;
    font-size: 0.78rem;
    color-scheme: dark;
  }

  .due-hint {
    margin: 8px 0 0;
    font-size: 0.68rem;
    color: #777;
    line-height: 1.35;
  }

  .due-hint code {
    color: var(--accent-text);
  }

  .due-actions {
    display: flex;
    align-items: center;
    margin-top: 10px;
  }

  .due-spacer {
    flex: 1;
  }

  .due-clear {
    border: none;
    background: none;
    color: #ff7a7a;
    font-size: 0.78rem;
    cursor: pointer;
  }

  .due-done {
    padding: 5px 14px;
    border: none;
    border-radius: 6px;
    background: var(--accent);
    color: #fff;
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
  }
  /* ---- Toolbar additions ---- */
  .toolbar-sep {
    width: 1px;
    height: 18px;
    margin: 0 4px;
    background: #333;
    align-self: center;
  }

  .toolbar-error {
    align-self: center;
    font-size: 0.75rem;
    color: #ff8a8a;
  }

  .hl-wrap {
    position: relative;
    display: inline-flex;
  }

  .hl-underline {
    position: absolute;
    left: 7px;
    right: 7px;
    bottom: 4px;
    height: 3px;
    border-radius: 2px;
    background: #ffd84d;
    pointer-events: none;
  }

  .hl-menu {
    position: absolute;
    top: calc(100% + 6px);
    left: 50%;
    transform: translateX(-50%);
    z-index: 30;
    display: flex;
    gap: 6px;
    padding: 7px 8px;
    border-radius: 10px;
    border: 1px solid #333;
    background: #1f1f1f;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
  }

  .hl-swatch {
    width: 20px;
    height: 20px;
    padding: 0;
    border-radius: 50%;
    border: 2px solid transparent;
    cursor: pointer;
    transition: transform 0.1s;
  }

  .hl-swatch:hover {
    transform: scale(1.18);
    border-color: #fff;
  }

  .hl-none {
    width: auto;
    padding: 0 8px;
    border-radius: 10px;
    background: #2a2a2a;
    color: #aaa;
    font-size: 0.7rem;
    line-height: 1;
  }

  /* ---- Highlighted text ---- */
  :global(.body-editor .text-hl) {
    --hl: #ffd84d;
    background: color-mix(in srgb, var(--hl) 42%, transparent);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--hl) 25%, transparent);
    border-radius: 3px;
    padding: 0 1px;
  }
  :global(.body-editor .text-hl[data-c="g"]) { --hl: #5fe3a1; }
  :global(.body-editor .text-hl[data-c="p"]) { --hl: #ff8fc7; }
  :global(.body-editor .text-hl[data-c="b"]) { --hl: #7cc4ff; }
  :global(.body-editor .text-hl[data-c="a"]) { --hl: var(--accent); }

  /* ---- Image blocks ---- */
  :global(.body-editor .image-block) {
    position: relative;
    display: flex;
    align-items: flex-start;
    gap: 4px;
    margin: 8px 0 8px -18px;
  }

  :global(.body-editor .image-block > .drag-handle) {
    margin-top: 6px;
    opacity: 0;
    transition: opacity 0.15s;
  }

  :global(.body-editor .image-block:hover > .drag-handle) {
    opacity: 1;
  }

  :global(.body-editor .image-frame) {
    position: relative;
    flex: 0 1 auto;
    max-width: calc(100% - 16px);
    min-width: 60px;
    min-height: 40px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.03);
  }

  :global(.body-editor .image-frame.missing)::after {
    content: "Image missing";
    display: block;
    padding: 14px;
    font-size: 0.8rem;
    color: #777;
  }

  :global(.body-editor .note-image) {
    display: block;
    width: 100%;
    height: auto;
    border-radius: 10px;
    user-select: none;
  }

  :global(.body-editor .image-block:hover .note-image),
  :global(.body-editor .image-block.resizing .note-image) {
    outline: 2px solid color-mix(in srgb, var(--accent) 70%, transparent);
    outline-offset: 2px;
  }

  :global(.body-editor .image-tools) {
    position: absolute;
    top: 8px;
    right: 8px;
    display: flex;
    gap: 3px;
    padding: 3px;
    border-radius: 8px;
    background: rgba(15, 15, 15, 0.82);
    backdrop-filter: blur(4px);
    opacity: 0;
    transition: opacity 0.15s;
  }

  :global(.body-editor .image-block:hover .image-tools) {
    opacity: 1;
  }

  :global(.body-editor .image-tool) {
    min-width: 26px;
    height: 24px;
    padding: 0 6px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: #ddd;
    font-size: 0.72rem;
    font-weight: 700;
    cursor: pointer;
  }

  :global(.body-editor .image-tool:hover) {
    background: var(--accent);
    color: #fff;
  }

  :global(.body-editor .image-delete:hover) {
    background: #c62828;
  }

  :global(.body-editor .image-resize) {
    position: absolute;
    right: -6px;
    bottom: -6px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: var(--accent);
    border: 2px solid var(--surface-main, #1e1e1e);
    cursor: nwse-resize;
    opacity: 0;
    transition: opacity 0.15s;
  }

  :global(.body-editor .image-block:hover .image-resize),
  :global(.body-editor .image-block.resizing .image-resize) {
    opacity: 1;
  }
</style>
