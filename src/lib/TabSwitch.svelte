<script>
  // The Notes | Planner switch shown at the top of each tab's sidebar.
  // Ctrl+1 / Ctrl+2 do the same thing from anywhere (see App.svelte), which
  // is how you switch while the sidebar is collapsed.
  let { active = "notes", onSwitch } = $props();
</script>

<div class="tab-switch" role="tablist">
  <button
    type="button"
    role="tab"
    class="tab"
    class:active={active === "notes"}
    aria-selected={active === "notes"}
    title="Notes (Ctrl+1)"
    onclick={() => onSwitch?.("notes")}
  >
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" />
      <path d="M14 3v6h6" />
      <path d="M8 13h8M8 17h5" />
    </svg>
    Notes
  </button>
  <button
    type="button"
    role="tab"
    class="tab"
    class:active={active === "planner"}
    aria-selected={active === "planner"}
    title="Planner (Ctrl+2)"
    onclick={() => onSwitch?.("planner")}
  >
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="3" y="4.5" width="18" height="16.5" rx="2.5" />
      <path d="M3 9.5h18M8 2.5v4M16 2.5v4" />
      <circle cx="8.5" cy="14" r="1" fill="currentColor" stroke="none" />
      <circle cx="12" cy="14" r="1" fill="currentColor" stroke="none" />
      <circle cx="15.5" cy="14" r="1" fill="currentColor" stroke="none" />
    </svg>
    Planner
  </button>
</div>

<style>
  .tab-switch {
    display: flex;
    gap: 4px;
    padding: 3px;
    margin: 10px 12px 0;
    border-radius: 9px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid #2a2a2a;
  }

  .tab {
    flex: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 6px 8px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: #9a9a9a;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.15s, color 0.15s;
  }

  .tab:hover {
    color: #e6e6e6;
  }

  .tab.active {
    background: var(--accent-bg, #232323);
    color: var(--accent-text, #e6e6e6);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent, #0f8983) 45%, transparent);
  }
</style>
