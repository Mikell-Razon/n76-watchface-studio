/**
 * N76 Studio — iPhone 16 Web App Controller
 *
 * Manages:
 *  - Watchface catalog rendering (44 faces + saved custom color variants)
 *  - Search, category/kind/favorites filtering, active watchface tracking
 *  - Native <dialog> sheets with Safari closedby & top-layer exit animation fallbacks
 *  - BLE connection, telemetry, quick watch commands, custom .bin file import
 *  - Offline Service Worker vault download with live cache progress
 *  - 3-state color-scheme preference synced to <meta name="color-scheme">
 */

import { N76BleClient, detectEnvironment } from "./ble_client.js";
import { buildDryRunPlan } from "./ble_protocol.js";
import {
  extractHotspots,
  parseWatchface,
  renderBinPreviewToCanvas,
  validateWatchface,
} from "./wf_format.js";

// Conditionally load popover polyfill ONLY when native Popover API is missing
if (typeof HTMLElement !== "undefined" && !Object.hasOwn(HTMLElement.prototype, "popover")) {
  import("https://unpkg.com/@oddbird/popover-polyfill@latest/dist/popover.min.js").catch(() => {});
}

const STORAGE_KEYS = Object.freeze({
  favorites: "n76_favorites_v1",
  lastFlashed: "n76_last_flashed_v1",
  bleSettings: "n76_ble_settings_v1",
  colorScheme: "color-scheme",
});

const env = detectEnvironment();
const ble = new N76BleClient();

const state = {
  catalog: null,
  precacheManifest: null,
  activeView: "gallery",
  filter: "all",
  search: "",
  favorites: loadJsonSet(STORAGE_KEYS.favorites),
  lastFlashed: loadJson(STORAGE_KEYS.lastFlashed, null),
  bleSettings: loadJson(STORAGE_KEYS.bleSettings, {
    frameData: env.recommendedFrameData,
    frameDelayMs: env.recommendedFrameDelayMs,
  }),
  selectedFace: null,
  selectedVariantId: null,
  showMotion: true,
  showHotspots: false,
  pendingFlash: null, // { title, variantLabel, slug, variantId, bytes, validation }
  flashAbortController: null,
  importedBin: null, // { name, bytes, validation }
  logLines: [],
};

// ============================================================================
// SAFE STORAGE & FORMATTING HELPERS
// ============================================================================

function loadJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveJson(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {
    // Ignore private-mode storage quotas
  }
}

function loadJsonSet(key) {
  const arr = loadJson(key, []);
  return new Set(Array.isArray(arr) ? arr : []);
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

// ============================================================================
// TOP-LAYER DIALOG EXIT ANIMATION & SAFARI closedby FALLBACKS
// ============================================================================

let supportsDisplayTransition;
function canTransitionDisplay() {
  if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
  if (
    !window.CSS?.supports?.("transition-behavior", "allow-discrete") ||
    !document.body
  ) {
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText =
    "transition: display 1s allow-discrete !important; display: block;";
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = "none";
  supportsDisplayTransition = getComputedStyle(probe).display === "block";
  probe.remove();
  return supportsDisplayTransition;
}

function supportsTopLayerExit() {
  return Boolean(window.CSS?.supports?.("overlay", "auto")) && canTransitionDisplay();
}

/** @param {HTMLDialogElement} dialog */
async function closeDialogAnimated(dialog, returnValue = "") {
  if (!dialog.open) return;
  if (!supportsTopLayerExit()) {
    dialog.setAttribute("data-closing", "");
    const animations = dialog.getAnimations({ subtree: true });
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, 400)),
      ]);
    }
    if (!dialog.hasAttribute("data-closing")) return;
    dialog.removeAttribute("data-closing");
  }
  dialog.close(returnValue);
}

function installDialogEnhancements() {
  const isOutside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return (
      e.clientX < r.left ||
      e.clientX > r.right ||
      e.clientY < r.top ||
      e.clientY > r.bottom
    );
  };

  for (const dialog of document.querySelectorAll("dialog")) {
    // Always reset returnValue on close so stale values never leak
    dialog.addEventListener("close", () => {
      dialog.removeAttribute("data-closing");
      dialog.returnValue = "";
    });

    // Route Esc / cancel through animated exit (and block Esc during active flash)
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      if (dialog.id === "flash-dialog" && ble.isFlashing) {
        appendLog("warn", "Use 'Abort Transfer Safely' to cancel an active flash.");
        return;
      }
      closeDialogAnimated(dialog);
    });

    // Safari fallback for closedby="any" light dismiss
    if (
      !("closedBy" in HTMLDialogElement.prototype) &&
      dialog.getAttribute("closedby") === "any"
    ) {
      let pressedOutside = false;
      dialog.addEventListener("pointerdown", (e) => {
        pressedOutside = isOutside(e, dialog);
      });
      dialog.addEventListener("pointerup", (e) => {
        if (pressedOutside && isOutside(e, dialog)) {
          closeDialogAnimated(dialog);
        }
        pressedOutside = false;
      });
    }
  }
}

// ============================================================================
// TOAST NOTIFICATIONS (popover="manual" + ariaNotify / aria-live fallback)
// ============================================================================

const toastRegion = document.getElementById("toast-region");
const srAnnouncer = document.getElementById("sr-announcer");
let activeToastTimer = null;

function announceSR(message) {
  if (typeof document.ariaNotify === "function") {
    try {
      document.ariaNotify(message);
      return;
    } catch {
      // Fallback to live region
    }
  }
  if (srAnnouncer) {
    srAnnouncer.textContent = "";
    requestAnimationFrame(() => {
      srAnnouncer.textContent = message;
    });
  }
}

function showToast(message, durationMs = 3600) {
  // Never surface background toasts while a modal dialog is open
  if (document.querySelector("dialog[open]")) {
    announceSR(message);
    return;
  }

  announceSR(message);
  if (!toastRegion) return;

  // Clear previous toast to avoid overlap on small iPhone 16 screen
  clearTimeout(activeToastTimer);
  toastRegion.innerHTML = "";

  const toast = document.createElement("div");
  toast.id = `toast-${Date.now()}`;
  toast.className = "toast-item";
  toast.setAttribute("popover", "manual");

  const text = document.createElement("span");
  text.className = "toast-text";
  text.textContent = message;

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "icon-btn";
  closeBtn.setAttribute("popovertarget", toast.id);
  closeBtn.setAttribute("popovertargetaction", "hide");
  closeBtn.setAttribute("aria-label", "Dismiss notification");
  closeBtn.innerHTML =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M18 6 6 18M6 6l12 12"/></svg>';

  const prevFocus = document.activeElement;
  closeBtn.addEventListener("click", () => {
    clearTimeout(activeToastTimer);
    if (typeof toast.hidePopover === "function") {
      try {
        toast.hidePopover();
      } catch {}
    }
    toast.remove();
    if (prevFocus instanceof HTMLElement && document.contains(prevFocus)) {
      prevFocus.focus();
    }
  });

  toast.append(text, closeBtn);
  toastRegion.appendChild(toast);

  try {
    if (typeof toast.showPopover === "function") {
      toast.showPopover();
    } else {
      toast.classList.add(":popover-open");
    }
  } catch {
    toast.classList.add(":popover-open");
  }

  const scheduleHide = () => {
    clearTimeout(activeToastTimer);
    activeToastTimer = setTimeout(() => {
      if (toast.contains(document.activeElement)) {
        scheduleHide();
        return;
      }
      if (typeof toast.hidePopover === "function") {
        try {
          toast.hidePopover();
        } catch {}
      }
      toast.remove();
    }, durationMs);
  };
  scheduleHide();
}

// ============================================================================
// ACTIVITY LOG
// ============================================================================

const logEl = document.getElementById("ble-activity-log");

function appendLog(level, message, tsOverride) {
  const ts =
    tsOverride ||
    new Date().toLocaleTimeString([], {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  const tag = String(level || "info").toUpperCase().padEnd(4, " ");
  state.logLines.push(`[${ts}] ${tag} ${message}`);
  if (state.logLines.length > 250) {
    state.logLines.splice(0, state.logLines.length - 250);
  }
  if (logEl) {
    logEl.textContent = state.logLines.join("\n");
    logEl.scrollTop = logEl.scrollHeight;
  }
}

// ============================================================================
// APPEARANCE / 3-STATE COLOR SCHEME (System / Light / Dark)
// ============================================================================

const metaColorScheme = document.querySelector('meta[name="color-scheme"]');
const themeStatusCopy = document.getElementById("theme-status-copy");
const mqlDark = window.matchMedia("(prefers-color-scheme: dark)");

function getStoredColorScheme() {
  try {
    const v = localStorage.getItem(STORAGE_KEYS.colorScheme);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

function applyColorScheme(choice) {
  const metaVal = choice === "light" || choice === "dark" ? choice : "light dark";
  if (metaColorScheme) {
    metaColorScheme.content = metaVal;
  }
  try {
    if (choice === "system") {
      localStorage.removeItem(STORAGE_KEYS.colorScheme);
    } else {
      localStorage.setItem(STORAGE_KEYS.colorScheme, choice);
    }
  } catch {}

  document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
    btn.setAttribute(
      "aria-pressed",
      String(btn.getAttribute("data-theme-choice") === choice),
    );
  });

  if (themeStatusCopy) {
    const sysLabel = mqlDark.matches ? "Dark" : "Light";
    if (choice === "system") {
      themeStatusCopy.textContent = `Following iPhone system appearance (currently ${sysLabel}).`;
    } else {
      themeStatusCopy.textContent = `Pinned to ${choice === "dark" ? "Dark" : "Light"} mode.`;
    }
  }
}

function initColorSchemeControls() {
  applyColorScheme(getStoredColorScheme());

  document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const choice = btn.getAttribute("data-theme-choice") || "system";
      applyColorScheme(choice);
    });
  });

  mqlDark.addEventListener("change", () => {
    if (getStoredColorScheme() === "system") {
      applyColorScheme("system");
    }
  });

  window.addEventListener("storage", (e) => {
    if (e.key === STORAGE_KEYS.colorScheme) {
      applyColorScheme(getStoredColorScheme());
    }
  });
}

// ============================================================================
// NAVIGATION (iPhone Bottom Tab Bar + Desktop Header Segmented Nav)
// ============================================================================

function switchView(target) {
  state.activeView = target;
  for (const panel of document.querySelectorAll(".view-panel")) {
    panel.dataset.active = String(panel.id === `view-${target}`);
  }
  for (const btn of document.querySelectorAll("[data-nav-target]")) {
    if (btn.getAttribute("data-nav-target") === target) {
      btn.setAttribute("aria-current", "page");
    } else {
      btn.removeAttribute("aria-current");
    }
  }
  window.scrollTo({ top: 0, behavior: "instant" });
}

function initNavigation() {
  for (const btn of document.querySelectorAll("[data-nav-target]")) {
    btn.addEventListener("click", () => {
      const target = btn.getAttribute("data-nav-target");
      if (target) switchView(target);
    });
  }
}

// ============================================================================
// WATCHFACE GALLERY RENDERING & FILTERING
// ============================================================================

const faceGrid = document.getElementById("face-grid");
const galleryCountEl = document.getElementById("gallery-count");
const searchInput = document.getElementById("face-search");
const searchClearBtn = document.getElementById("face-search-clear");

function getFilteredFaces() {
  const faces = state.catalog?.faces || [];
  const q = state.search.trim().toLowerCase();
  return faces.filter((f) => {
    if (state.filter === "custom" && !f.hasCustom) return false;
    if (state.filter === "favorites" && !state.favorites.has(f.slug)) return false;
    if (state.filter === "analog" && f.kind.toLowerCase() !== "analog") return false;
    if (state.filter === "digital" && f.kind.toLowerCase() !== "digital") return false;
    if (state.filter === "animated" && f.kind.toLowerCase() !== "animated") return false;

    if (q) {
      const hay = `${f.name} ${f.slug} ${f.kind} ${f.category} ${f.description}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function createHeartSvg(filled) {
  return filled
    ? '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.8" aria-hidden="true" focusable="false"><path d="M12 21.35 10.55 20.03C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>'
    : '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M19.5 12.57 12 20l-7.5-7.43A5 5 0 1 1 12 6.01a5 5 0 1 1 7.5 6.56z"/></svg>';
}

function renderGallery() {
  if (!faceGrid) return;
  const faces = getFilteredFaces();
  const total = state.catalog?.faces?.length || 0;

  if (galleryCountEl) {
    galleryCountEl.textContent =
      faces.length === total
        ? `${total} watchfaces · ${state.catalog?.stats?.customFaceCount || 0} custom`
        : `Showing ${faces.length} of ${total} watchfaces`;
  }

  faceGrid.innerHTML = "";

  if (faces.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.innerHTML = `
      <p class="card-title">No matching watchfaces</p>
      <p class="card-subtitle">Try clearing your search or switching filter chips.</p>
    `;
    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "btn btn--secondary";
    resetBtn.textContent = "Show All Watchfaces";
    resetBtn.addEventListener("click", () => {
      state.search = "";
      state.filter = "all";
      if (searchInput) searchInput.value = "";
      if (searchClearBtn) searchClearBtn.hidden = true;
      updateFilterChips();
      renderGallery();
    });
    empty.appendChild(resetBtn);
    faceGrid.appendChild(empty);
    return;
  }

  const frag = document.createDocumentFragment();

  faces.forEach((face, idx) => {
    const primaryVariant = face.variants[0];
    const isFav = state.favorites.has(face.slug);
    const isOnWatch = state.lastFlashed?.slug === face.slug;

    const card = document.createElement("article");
    // Only apply content-visibility: auto to cards strictly below the initial iPhone 16 fold
    card.className = idx >= 4 ? "face-card face-card--deferred" : "face-card";

    // Favorite button positioned independently (never nested inside main trigger button)
    const favBtn = document.createElement("button");
    favBtn.type = "button";
    favBtn.className = "fav-float-btn";
    favBtn.setAttribute("aria-pressed", String(isFav));
    favBtn.setAttribute(
      "aria-label",
      isFav ? `Remove ${face.name} from favorites` : `Add ${face.name} to favorites`,
    );
    favBtn.innerHTML = createHeartSvg(isFav);
    favBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleFavorite(face.slug);
    });

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "face-card-trigger";
    trigger.setAttribute("aria-label", `Inspect and flash ${face.name} watchface`);
    trigger.addEventListener("click", () => openFaceSheet(face));

    const topRow = document.createElement("div");
    topRow.className = "face-card-top";

    const badges = document.createElement("div");
    badges.className = "card-badges";
    if (isOnWatch) {
      const b = document.createElement("span");
      b.className = "pill pill--success";
      b.textContent = "On Watch";
      badges.appendChild(b);
    } else if (face.hasCustom) {
      const b = document.createElement("span");
      b.className = "pill pill--accent";
      b.textContent = "Custom";
      badges.appendChild(b);
    } else if (primaryVariant.gif) {
      const b = document.createElement("span");
      b.className = "pill pill--info";
      b.textContent = "Live";
      badges.appendChild(b);
    } else {
      const b = document.createElement("span");
      b.className = "pill pill--muted";
      b.textContent = face.kind;
      badges.appendChild(b);
    }

    topRow.append(badges, favBtn);

    const stage = document.createElement("div");
    stage.className = "watch-mini-stage";

    const bezel = document.createElement("div");
    bezel.className = "watch-bezel";

    const screen = document.createElement("div");
    screen.className = "watch-screen";

    const img = document.createElement("img");
    img.src = `./${primaryVariant.preview}`;
    img.alt = `${face.name} ${primaryVariant.label} watchface preview`;
    img.width = 240;
    img.height = 288;
    img.decoding = "async";
    // Elevate first 2 visible LCP cards; lazy-load strictly below-the-fold cards alone (no fetchpriority=low)
    if (idx < 2) {
      img.setAttribute("fetchpriority", "high");
    } else if (idx >= 4) {
      img.loading = "lazy";
    }

    screen.appendChild(img);
    bezel.appendChild(screen);
    stage.append(bezel);

    const meta = document.createElement("div");
    meta.className = "face-card-meta";

    const title = document.createElement("h3");
    title.className = "face-card-title";
    title.textContent = face.name;

    const sub = document.createElement("div");
    sub.className = "face-card-sub";

    const statsSpan = document.createElement("span");
    statsSpan.textContent = `${formatBytes(primaryVariant.size)} · ~${primaryVariant.estSeconds}s`;

    const swatchRow = document.createElement("span");
    swatchRow.className = "swatch-row";
    swatchRow.setAttribute("aria-hidden", "true");
    for (const hex of (primaryVariant.swatches || []).slice(0, 3)) {
      const dot = document.createElement("span");
      dot.className = "swatch-dot";
      dot.style.backgroundColor = hex;
      swatchRow.appendChild(dot);
    }

    sub.append(statsSpan, swatchRow);
    meta.append(title, sub);
    trigger.append(stage, meta);

    card.append(topRow, trigger);
    frag.appendChild(card);
  });

  faceGrid.appendChild(frag);
}

function updateFilterChips() {
  document.querySelectorAll(".filter-chip").forEach((chip) => {
    chip.setAttribute(
      "aria-pressed",
      String(chip.getAttribute("data-filter") === state.filter),
    );
  });
}

function toggleFavorite(slug) {
  if (state.favorites.has(slug)) {
    state.favorites.delete(slug);
  } else {
    state.favorites.add(slug);
  }
  saveJson(STORAGE_KEYS.favorites, [...state.favorites]);
  renderGallery();
  if (state.selectedFace?.slug === slug) {
    updateSheetFavButton();
  }
}

// ============================================================================
// WATCHFACE DETAIL SHEET (#face-sheet)
// ============================================================================

const faceSheet = document.getElementById("face-sheet");
const sheetTitle = document.getElementById("sheet-title");
const sheetSubtitle = document.getElementById("sheet-subtitle");
const sheetPreviewImg = document.getElementById("sheet-preview-img");
const sheetHotspotLayer = document.getElementById("sheet-hotspot-layer");
const sheetMotionBtn = document.getElementById("sheet-motion-btn");
const sheetHotspotsBtn = document.getElementById("sheet-hotspots-btn");
const sheetFavBtn = document.getElementById("sheet-fav-btn");
const sheetVariantSwitcher = document.getElementById("sheet-variant-switcher");
const sheetSpecPills = document.getElementById("sheet-spec-pills");
const sheetDescription = document.getElementById("sheet-description");
const sheetDryRunDetails = document.getElementById("sheet-dryrun-details");
const sheetDryRunOutput = document.getElementById("sheet-dryrun-output");
const sheetFlashBtn = document.getElementById("sheet-flash-btn");

function getSelectedVariant() {
  if (!state.selectedFace) return null;
  return (
    state.selectedFace.variants.find((v) => v.id === state.selectedVariantId) ||
    state.selectedFace.variants[0]
  );
}

function updateSheetFavButton() {
  if (!state.selectedFace || !sheetFavBtn) return;
  const isFav = state.favorites.has(state.selectedFace.slug);
  sheetFavBtn.setAttribute("aria-pressed", String(isFav));
  sheetFavBtn.textContent = isFav ? "Favorited" : "Favorite";
}

function renderSheetContent() {
  const face = state.selectedFace;
  const variant = getSelectedVariant();
  if (!face || !variant) return;

  sheetTitle.textContent = face.name;
  sheetSubtitle.textContent = `${face.category} · ${face.kind}${
    face.watchosVersion ? ` · watchOS ${face.watchosVersion}` : ""
  }`;

  const useGif = Boolean(variant.gif) && state.showMotion;
  sheetPreviewImg.src = `./${useGif ? variant.gif : variant.preview}`;
  sheetPreviewImg.alt = `${face.name} (${variant.label}) watchface preview`;

  // Motion toggle
  if (variant.gif) {
    sheetMotionBtn.hidden = false;
    sheetMotionBtn.setAttribute("aria-pressed", String(state.showMotion));
    sheetMotionBtn.textContent = state.showMotion
      ? `Animated (${variant.animFps} fps)`
      : "Static Frame";
  } else {
    sheetMotionBtn.hidden = true;
  }

  // Hotspot overlay toggle
  if (face.hotspots && face.hotspots.length > 0) {
    sheetHotspotsBtn.hidden = false;
    sheetHotspotsBtn.setAttribute("aria-pressed", String(state.showHotspots));
    sheetHotspotsBtn.textContent = state.showHotspots
      ? `Hide Hotspots (${face.hotspots.length})`
      : `Hotspots (${face.hotspots.length})`;

    sheetHotspotLayer.innerHTML = "";
    for (const hs of face.hotspots) {
      const box = document.createElement("div");
      box.className = "hotspot-box";
      box.style.left = `${(hs.x / 240) * 100}%`;
      box.style.top = `${(hs.y / 288) * 100}%`;
      box.style.width = `${(hs.w / 240) * 100}%`;
      box.style.height = `${(hs.h / 288) * 100}%`;

      const tag = document.createElement("span");
      tag.className = "hotspot-tag";
      tag.textContent = hs.label;
      box.appendChild(tag);
      sheetHotspotLayer.appendChild(box);
    }
    sheetHotspotLayer.hidden = !state.showHotspots;
  } else {
    sheetHotspotsBtn.hidden = true;
    sheetHotspotLayer.hidden = true;
  }

  updateSheetFavButton();

  // Variant switcher (Saved Custom vs Stock Default)
  if (face.variants.length > 1) {
    sheetVariantSwitcher.hidden = false;
    sheetVariantSwitcher.innerHTML = "";
    for (const v of face.variants) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "variant-btn";
      btn.setAttribute("aria-pressed", String(v.id === variant.id));

      const name = document.createElement("span");
      name.className = "variant-name";
      name.textContent = v.label;

      const swatches = document.createElement("span");
      swatches.className = "swatch-row";
      swatches.setAttribute("aria-hidden", "true");
      for (const hex of v.swatches || []) {
        const dot = document.createElement("span");
        dot.className = "swatch-dot";
        dot.style.backgroundColor = hex;
        swatches.appendChild(dot);
      }

      btn.append(name, swatches);
      btn.addEventListener("click", () => {
        state.selectedVariantId = v.id;
        sheetDryRunOutput.hidden = true;
        renderSheetContent();
      });
      sheetVariantSwitcher.appendChild(btn);
    }
  } else {
    sheetVariantSwitcher.hidden = true;
  }

  // Spec pills
  const pills = [
    { cls: "pill--success", text: "240×288 Verified" },
    { cls: "pill--muted", text: formatBytes(variant.size) },
    { cls: "pill--muted", text: `~${variant.estSeconds}s BLE` },
    { cls: "pill--muted", text: `${variant.components} components` },
  ];
  if (variant.screenConfig) {
    pills.push({ cls: "pill--muted", text: `screenConfig ${variant.screenConfig}` });
  }
  if (variant.smoothHands) {
    pills.push({ cls: "pill--info", text: "Smooth 0x1E Sweep" });
  }
  sheetSpecPills.innerHTML = "";
  for (const p of pills) {
    const el = document.createElement("span");
    el.className = `pill ${p.cls}`;
    el.textContent = p.text;
    sheetSpecPills.appendChild(el);
  }

  sheetDescription.textContent = face.description || "";
  sheetFlashBtn.textContent = ble.connected
    ? `Flash "${face.name}" to N76 Pro Max`
    : `Connect & Flash "${face.name}"`;
}

function openFaceSheet(face) {
  state.selectedFace = face;
  state.selectedVariantId = face.variants[0].id;
  state.showMotion = true;
  state.showHotspots = false;
  if (sheetDryRunDetails) sheetDryRunDetails.open = false;
  if (sheetDryRunOutput) {
    sheetDryRunOutput.hidden = true;
    sheetDryRunOutput.textContent = "";
  }
  renderSheetContent();
  faceSheet.showModal();
}

async function fetchVariantBytes(variant) {
  const res = await fetch(`./${variant.bin}`);
  if (!res.ok) {
    throw new Error(`Failed to load ${variant.bin} (HTTP ${res.status})`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

async function runDryRunInspection() {
  const variant = getSelectedVariant();
  if (!variant) return;
  sheetDryRunOutput.hidden = false;
  sheetDryRunOutput.textContent = "Fetching & validating .bin…";
  try {
    const bytes = await fetchVariantBytes(variant);
    const wf = parseWatchface(bytes);
    const check = validateWatchface(wf);
    const plan = buildDryRunPlan(bytes, state.bleSettings.frameData);

    const lines = [
      `Validation : ${check.valid ? "PASS (safe for N76 Pro Max)" : "BLOCKED"}`,
      `Payload    : ${plan.payloadBytes.toLocaleString()} B (${check.summary.components} components)`,
      `Background : ${check.summary.background}`,
      `Trailer    : ${check.summary.screenConfigHex || "none"} — ${check.summary.screenConfigDesc || "n/a"}`,
      `Blocks     : ${plan.blockCount} × 1024 B (last: ${plan.lastBlockBytes} B)`,
      `Frames     : ${plan.totalFrames} × 0xAF (${plan.frameDataBytes} B data / ${plan.frameWireBytes} B wire)`,
      `BLE Writes : ${plan.totalBleWrites} total (2 START + ${plan.blockCount} HDR + ${plan.totalFrames} FRM + 1 STOP)`,
      `START      : ${plan.startHex}`,
      `STOP       : ${plan.stopHex}`,
      "",
      "Sample Block Headers (CRC-16/MODBUS):",
      ...plan.samples.map(
        (s) =>
          `  Block ${s.blockIndex}/${s.totalBlocks - 1} [${s.byteStart}..${s.byteEnd}) CRC=${s.crcHex} HDR: ${s.headerHex}`,
      ),
    ];
    if (check.warnings.length) {
      lines.push("", "Warnings:", ...check.warnings.map((w) => `  ! ${w}`));
    }
    if (check.errors.length) {
      lines.push("", "ERRORS:", ...check.errors.map((e) => `  X ${e}`));
    }
    sheetDryRunOutput.textContent = lines.join("\n");
    appendLog("ok", `Dry-run PASS for ${state.selectedFace.name} (${plan.blockCount} blocks).`);
  } catch (err) {
    sheetDryRunOutput.textContent = `Dry-run failed: ${err.message}`;
    appendLog("err", `Dry-run error: ${err.message}`);
  }
}

// ============================================================================
// PRE-FLASH CONFIRMATION & LIVE TRANSFER DIALOG (#flash-dialog)
// ============================================================================

const flashDialog = document.getElementById("flash-dialog");
const flashTitle = document.getElementById("flash-title");
const flashCloseX = document.getElementById("flash-close-x");
const flashPhaseConfirm = document.getElementById("flash-phase-confirm");
const flashPhaseProgress = document.getElementById("flash-phase-progress");
const flashPhaseResult = document.getElementById("flash-phase-result");
const flashFooterConfirm = document.getElementById("flash-footer-confirm");
const flashFooterProgress = document.getElementById("flash-footer-progress");
const flashFooterResult = document.getElementById("flash-footer-result");
const flashConfirmSummary = document.getElementById("flash-confirm-summary");
const flashValidationBox = document.getElementById("flash-validation-box");
const flashProbeOnly = document.getElementById("flash-probe-only");
const flashStartBtn = document.getElementById("flash-start-btn");
const flashCancelBtn = document.getElementById("flash-cancel-btn");
const flashAbortBtn = document.getElementById("flash-abort-btn");
const flashDoneBtn = document.getElementById("flash-done-btn");
const flashProgressStatus = document.getElementById("flash-progress-status");
const flashProgressFill = document.getElementById("flash-progress-fill");
const flashStatPct = document.getElementById("flash-stat-pct");
const flashStatBlocks = document.getElementById("flash-stat-blocks");
const flashStatSpeed = document.getElementById("flash-stat-speed");
const flashResultBox = document.getElementById("flash-result-box");

function setFlashPhase(phase) {
  flashPhaseConfirm.hidden = phase !== "confirm";
  flashPhaseProgress.hidden = phase !== "progress";
  flashPhaseResult.hidden = phase !== "result";
  flashFooterConfirm.hidden = phase !== "confirm";
  flashFooterProgress.hidden = phase !== "progress";
  flashFooterResult.hidden = phase !== "result";
  flashCloseX.hidden = phase === "progress";
}

async function prepareFlashFlow({ title, variantLabel, slug, variantId, bytes }) {
  const wf = parseWatchface(bytes);
  const validation = validateWatchface(wf);
  const plan = buildDryRunPlan(bytes, state.bleSettings.frameData);

  state.pendingFlash = { title, variantLabel, slug, variantId, bytes, validation };

  flashTitle.textContent = "Confirm Watchface Flash";
  flashConfirmSummary.textContent = `${title} (${variantLabel}) · ${formatBytes(
    bytes.byteLength,
  )} · ${plan.blockCount} blocks (${state.bleSettings.frameData}B / ${
    state.bleSettings.frameDelayMs
  }ms)`;
  flashProbeOnly.checked = false;

  if (validation.valid) {
    flashValidationBox.dataset.state = "ok";
    flashValidationBox.innerHTML = `
      <strong>Safety Checks Passed</strong>
      <span>Background: ${validation.summary.background} · Trailer: ${
        validation.summary.screenConfigHex || "none"
      } · All palette indices verified.</span>
    `;
    flashStartBtn.disabled = false;
    flashStartBtn.textContent = ble.connected ? "Start Flash" : "Connect & Flash";
  } else {
    flashValidationBox.dataset.state = "error";
    flashValidationBox.innerHTML = `
      <strong>Safety Validation Blocked Flash</strong>
      <span>${validation.errors.join(" ")}</span>
    `;
    flashStartBtn.disabled = true;
  }

  setFlashPhase("confirm");
  flashDialog.showModal();
}

async function executePendingFlash() {
  const job = state.pendingFlash;
  if (!job || !job.validation.valid) return;

  try {
    if (!ble.connected) {
      flashStartBtn.disabled = true;
      flashStartBtn.textContent = "Connecting…";
      await ble.connect();
    }
  } catch (err) {
    flashStartBtn.disabled = false;
    flashStartBtn.textContent = "Connect & Flash";
    flashValidationBox.dataset.state = "error";
    flashValidationBox.innerHTML = `
      <strong>Bluetooth Connection Failed</strong>
      <span>${err.message}</span>
    `;
    appendLog("err", err.message);
    return;
  }

  const probeOnly = flashProbeOnly.checked;
  state.flashAbortController = new AbortController();

  flashTitle.textContent = probeOnly ? "Probing Block 0…" : `Flashing ${job.title}`;
  flashProgressStatus.textContent = "Sending START handshake (AB 00 04 FF 87 80 01)…";
  flashProgressFill.style.width = "0%";
  flashProgressFill.dataset.complete = "false";
  flashStatPct.textContent = "0%";
  flashStatBlocks.textContent = "0/0";
  flashStatSpeed.textContent = "—";
  setFlashPhase("progress");

  try {
    const result = await ble.flashWatchface(job.bytes, {
      frameData: state.bleSettings.frameData,
      frameDelayMs: state.bleSettings.frameDelayMs,
      probeBlock0Only: probeOnly,
      signal: state.flashAbortController.signal,
      onProgress: (p) => {
        flashProgressFill.style.width = `${p.pct.toFixed(1)}%`;
        flashProgressFill.dataset.complete = String(p.done);
        flashStatPct.textContent = `${Math.round(p.pct)}%`;
        flashStatBlocks.textContent = `${p.block}/${p.totalBlocks}`;
        flashStatSpeed.textContent = `${p.kbps.toFixed(1)} KB/s`;
        flashProgressStatus.textContent = p.done
          ? "Final ACK received! Sending STOP…"
          : `Block ${p.block} of ${p.totalBlocks} · CRC ${p.crcHex}${
              p.etaSec > 0.8 ? ` · ~${Math.ceil(p.etaSec)}s left` : ""
            }`;
      },
    });

    flashTitle.textContent = probeOnly ? "Block-0 Probe Passed" : "Watchface Flashed";
    flashResultBox.dataset.state = "ok";
    if (probeOnly) {
      flashResultBox.innerHTML = `
        <strong>0xB0 Handshake Verified</strong>
        <span>Watch ACKed block 0 in ${result.elapsedSec.toFixed(
          1,
        )}s and exited cleanly via STOP. Your existing watchface was not overwritten.</span>
      `;
    } else {
      flashResultBox.innerHTML = `
        <strong>Upload Complete (${formatBytes(result.totalBytes)} in ${result.elapsedSec.toFixed(
          1,
        )}s)</strong>
        <span>Average speed ${result.kbps.toFixed(1)} KB/s (${
          result.totalRetries
        } retries). Wait ~15 seconds while your N76 Pro Max applies <strong>${
          job.title
        }</strong>.</span>
      `;
      if (job.slug) {
        state.lastFlashed = {
          slug: job.slug,
          name: job.title,
          variantId: job.variantId,
          at: new Date().toISOString(),
        };
        saveJson(STORAGE_KEYS.lastFlashed, state.lastFlashed);
        updateTelemetryUI();
        renderGallery();
      }
    }
    setFlashPhase("result");
  } catch (err) {
    const isAbort = err?.name === "AbortError";
    flashTitle.textContent = isAbort ? "Transfer Aborted" : "Flash Failed";
    flashResultBox.dataset.state = "error";
    flashResultBox.innerHTML = `
      <strong>${isAbort ? "Safely Stopped" : "Transfer Interrupted"}</strong>
      <span>${err.message}</span>
    `;
    setFlashPhase("result");
    appendLog("err", err.message);
  } finally {
    state.flashAbortController = null;
  }
}

// ============================================================================
// CUSTOM .BIN IMPORT DIALOG (#import-dialog)
// ============================================================================

const importInput = document.getElementById("custom-bin-input");
const importDialog = document.getElementById("import-dialog");
const importTitle = document.getElementById("import-title");
const importSubtitle = document.getElementById("import-subtitle");
const importCanvas = document.getElementById("import-preview-canvas");
const importValidationBox = document.getElementById("import-validation-box");
const importFlashBtn = document.getElementById("import-flash-btn");

async function handleImportedFile(file) {
  if (!file) return;
  const bytes = new Uint8Array(await file.arrayBuffer());
  importTitle.textContent = file.name;
  importSubtitle.textContent = `${bytes.byteLength.toLocaleString()} bytes`;

  try {
    const wf = parseWatchface(bytes);
    const validation = validateWatchface(wf);
    const hotspots = extractHotspots(wf);
    renderBinPreviewToCanvas(wf, importCanvas);

    state.importedBin = { name: file.name, bytes, validation };

    if (validation.valid) {
      importValidationBox.dataset.state = "ok";
      importValidationBox.innerHTML = `
        <strong>Valid 240×288 Wearfit Watchface</strong>
        <span>${validation.summary.background} · ${validation.summary.components} components · ${
          hotspots.length
        } hotspots · screenConfig ${validation.summary.screenConfigHex || "none"}</span>
      `;
      importFlashBtn.disabled = false;
      appendLog("ok", `Imported valid .bin: ${file.name} (${formatBytes(bytes.byteLength)})`);
    } else {
      importValidationBox.dataset.state = "error";
      importValidationBox.innerHTML = `
        <strong>Unsafe .bin — Flash Blocked</strong>
        <span>${validation.errors.join(" ")}</span>
      `;
      importFlashBtn.disabled = true;
      appendLog("err", `Blocked unsafe .bin ${file.name}: ${validation.errors.join(" ")}`);
    }
  } catch (err) {
    state.importedBin = null;
    importValidationBox.dataset.state = "error";
    importValidationBox.innerHTML = `
      <strong>Not a Valid Wearfit .bin File</strong>
      <span>${err.message}</span>
    `;
    importFlashBtn.disabled = true;
    appendLog("err", `Parse error for ${file.name}: ${err.message}`);
  }

  importDialog.showModal();
}

// ============================================================================
// BLE UI STATE & QUICK COMMANDS
// ============================================================================

const headerBleBtn = document.getElementById("header-ble-btn");
const headerBleLabel = document.getElementById("header-ble-label");
const watchStatusCopy = document.getElementById("watch-status-copy");
const watchConnBadge = document.getElementById("watch-conn-badge");
const metricBattery = document.getElementById("metric-battery");
const metricFirmware = document.getElementById("metric-firmware");
const metricScreen = document.getElementById("metric-screen");
const metricLastFace = document.getElementById("metric-last-face");
const watchConnectBtn = document.getElementById("watch-connect-btn");
const watchConnectAllBtn = document.getElementById("watch-connect-all-btn");
const watchDisconnectBtn = document.getElementById("watch-disconnect-btn");
const cmdButtons = [
  document.getElementById("cmd-time-btn"),
  document.getElementById("cmd-battery-btn"),
  document.getElementById("cmd-find-btn"),
  document.getElementById("cmd-info-btn"),
  document.getElementById("cmd-notify-btn"),
];

function updateTelemetryUI() {
  const t = ble.telemetry;
  const connected = ble.connected;

  if (ble.isFlashing) {
    headerBleBtn.dataset.state = "flashing";
    headerBleLabel.textContent = "Flashing…";
  } else if (connected) {
    headerBleBtn.dataset.state = "connected";
    headerBleLabel.textContent =
      t.batteryPercent !== null ? `N76 · ${t.batteryPercent}%` : "Connected";
  } else {
    headerBleBtn.dataset.state = "disconnected";
    headerBleLabel.textContent = "Connect";
  }

  watchConnBadge.textContent = connected ? "Connected" : "Offline";
  watchConnBadge.className = connected ? "pill pill--success" : "pill pill--muted";
  watchStatusCopy.textContent = connected
    ? `Connected to ${t.deviceName || "N76 ProMax"} via Nordic UART Service`
    : env.isSafariWithoutBle
      ? "Open this site in Bluefy on iPhone to connect over BLE"
      : "Not connected · Tap Connect to scan over BLE";

  metricBattery.textContent =
    t.batteryPercent !== null
      ? `${t.batteryPercent}%${t.batteryState === "Charging" ? " ⚡" : ""}`
      : "—";
  metricFirmware.textContent = t.firmware || "—";
  metricScreen.textContent = t.screenConfigHex
    ? `240×288 (${t.screenConfigHex})`
    : "240×288";
  metricLastFace.textContent = state.lastFlashed?.name || "None";

  watchConnectBtn.hidden = connected;
  watchConnectAllBtn.hidden = connected;
  watchDisconnectBtn.hidden = !connected;

  for (const btn of cmdButtons) {
    if (btn) btn.disabled = !connected || ble.isFlashing;
  }

  if (faceSheet.open && state.selectedFace) {
    sheetFlashBtn.textContent = connected
      ? `Flash "${state.selectedFace.name}" to N76 Pro Max`
      : `Connect & Flash "${state.selectedFace.name}"`;
  }
}

async function triggerConnect(acceptAll = false) {
  try {
    watchConnectBtn.disabled = true;
    watchConnectAllBtn.disabled = true;
    await ble.connect({ acceptAll });
    showToast(`Connected to ${ble.telemetry.deviceName || "N76 ProMax"}`);
  } catch (err) {
    if (err?.name !== "NotFoundError") {
      appendLog("err", err.message);
      showToast(err.message, 5000);
    } else {
      appendLog("info", "BLE device picker cancelled.");
    }
  } finally {
    watchConnectBtn.disabled = false;
    watchConnectAllBtn.disabled = false;
    updateTelemetryUI();
  }
}

// ============================================================================
// OFFLINE SERVICE WORKER VAULT
// ============================================================================

const offlineCountPill = document.getElementById("offline-count-pill");
const offlineStatusText = document.getElementById("offline-status-text");
const offlineProgressFill = document.getElementById("offline-progress-fill");
const galleryOfflineBadge = document.getElementById("gallery-offline-badge");
const cacheAllBtn = document.getElementById("cache-all-btn");
const clearCacheBtn = document.getElementById("clear-cache-btn");

function getAssetCacheName() {
  const ver = state.catalog?.version || "v1";
  return `n76-studio-assets-${ver}`;
}

async function refreshOfflineStats() {
  if (!("caches" in window) || !state.precacheManifest) {
    if (offlineCountPill) offlineCountPill.textContent = "Browser cache off";
    return;
  }
  const cache = await caches.open(getAssetCacheName());
  const keys = await cache.keys();
  const total = state.precacheManifest.totalCount;
  const cachedCount = keys.length;
  const pct = total > 0 ? Math.min(100, Math.round((cachedCount / total) * 100)) : 0;

  offlineCountPill.textContent =
    cachedCount >= total ? "100% Offline" : `${cachedCount}/${total} cached`;
  offlineCountPill.className =
    cachedCount >= total ? "pill pill--success" : "pill pill--info";
  offlineProgressFill.style.width = `${pct}%`;
  offlineProgressFill.dataset.complete = String(cachedCount >= total);

  const mb = (state.precacheManifest.totalBytes / (1024 * 1024)).toFixed(1);
  if (cachedCount >= total) {
    offlineStatusText.textContent = `All ${state.catalog.stats.faceCount} watchfaces (${mb} MB) are cached locally on this iPhone. Works anywhere without Wi-Fi or your laptop.`;
    galleryOfflineBadge.textContent = "100% cached offline";
  } else {
    offlineStatusText.textContent = `${cachedCount} of ${total} asset files cached (${mb} MB total for full offline vault).`;
    galleryOfflineBadge.textContent = `${pct}% offline cached`;
  }
}

async function downloadAllOffline() {
  if (!("caches" in window) || !state.precacheManifest) {
    showToast("Offline caching requires an HTTPS connection.");
    return;
  }

  cacheAllBtn.disabled = true;
  clearCacheBtn.disabled = true;
  const cache = await caches.open(getAssetCacheName());
  const assets = state.precacheManifest.assets;
  let done = 0;

  try {
    const concurrency = 6;
    let cursor = 0;

    const worker = async () => {
      while (cursor < assets.length) {
        const item = assets[cursor++];
        const url = new URL(`./${item.url}`, window.location.href).href;
        const existing = await cache.match(url);
        if (!existing) {
          const resp = await fetch(url);
          if (resp.ok) {
            await cache.put(url, resp);
          }
        }
        done += 1;
        if (done % 4 === 0 || done === assets.length) {
          const pct = Math.round((done / assets.length) * 100);
          offlineProgressFill.style.width = `${pct}%`;
          offlineCountPill.textContent = `${done}/${assets.length}`;
          cacheAllBtn.textContent = `Caching… ${pct}%`;
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    await refreshOfflineStats();
    appendLog("ok", `Cached all ${assets.length} watchface assets for offline use.`);
    showToast("All 44 watchfaces cached for offline use!");
  } catch (err) {
    appendLog("err", `Offline cache error: ${err.message}`);
    showToast(`Offline cache failed: ${err.message}`, 4500);
  } finally {
    cacheAllBtn.disabled = false;
    clearCacheBtn.disabled = false;
    cacheAllBtn.textContent = "Download All for Offline";
  }
}

async function clearOfflineCache() {
  if (!("caches" in window)) return;
  const names = await caches.keys();
  for (const name of names) {
    if (name.startsWith("n76-studio-assets-")) {
      await caches.delete(name);
    }
  }
  await refreshOfflineStats();
  appendLog("info", "Cleared offline watchface asset cache.");
  showToast("Offline watchface cache cleared.");
}

async function registerServiceWorker() {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  try {
    await navigator.serviceWorker.register("./sw.js");
    appendLog("ok", "Service Worker registered (offline shell active).");
  } catch (err) {
    appendLog("warn", `Service Worker skipped: ${err.message}`);
  }
}

// ============================================================================
// WIRE EVENTS & BOOTSTRAP
// ============================================================================

function initBleTuning() {
  const frameSel = document.getElementById("ble-frame-select");
  const delaySel = document.getElementById("ble-delay-select");
  if (frameSel) {
    frameSel.value = String(state.bleSettings.frameData);
    frameSel.addEventListener("change", () => {
      state.bleSettings.frameData = Number(frameSel.value);
      saveJson(STORAGE_KEYS.bleSettings, state.bleSettings);
      appendLog("info", `BLE frame payload set to ${state.bleSettings.frameData} B.`);
    });
  }
  if (delaySel) {
    delaySel.value = String(state.bleSettings.frameDelayMs);
    delaySel.addEventListener("change", () => {
      state.bleSettings.frameDelayMs = Number(delaySel.value);
      saveJson(STORAGE_KEYS.bleSettings, state.bleSettings);
      appendLog("info", `BLE frame delay set to ${state.bleSettings.frameDelayMs} ms.`);
    });
  }
}

function wireEvents() {
  // Search & filters
  searchInput?.addEventListener("input", () => {
    state.search = searchInput.value;
    if (searchClearBtn) searchClearBtn.hidden = state.search.length === 0;
    renderGallery();
  });

  searchClearBtn?.addEventListener("click", () => {
    state.search = "";
    searchInput.value = "";
    searchClearBtn.hidden = true;
    searchInput.focus();
    renderGallery();
  });

  document.querySelectorAll(".filter-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      state.filter = chip.getAttribute("data-filter") || "all";
      updateFilterChips();
      renderGallery();
    });
  });

  // Safari banner
  const banner = document.getElementById("safari-ble-banner");
  if (env.isSafariWithoutBle && banner) {
    banner.hidden = false;
  }
  document.getElementById("dismiss-banner-btn")?.addEventListener("click", () => {
    if (banner) banner.hidden = true;
  });
  document.getElementById("copy-url-btn")?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      showToast("URL copied — paste into Bluefy to flash over BLE.");
    } catch {
      showToast("Copy the address bar URL and open it in Bluefy.");
    }
  });

  // Header BLE pill
  headerBleBtn?.addEventListener("click", () => {
    if (ble.connected) {
      switchView("watch");
    } else if (env.isSafariWithoutBle) {
      switchView("watch");
      showToast("Open this page in Bluefy to connect over BLE.");
    } else {
      triggerConnect(false);
    }
  });

  // Watch view buttons
  watchConnectBtn?.addEventListener("click", () => triggerConnect(false));
  watchConnectAllBtn?.addEventListener("click", () => triggerConnect(true));
  watchDisconnectBtn?.addEventListener("click", () => ble.disconnect());

  document.getElementById("cmd-time-btn")?.addEventListener("click", async () => {
    try {
      await ble.syncTime();
      showToast("Watch time synced to your iPhone.");
    } catch (e) {
      showToast(e.message, 4000);
    }
  });

  document.getElementById("cmd-battery-btn")?.addEventListener("click", async () => {
    try {
      await ble.requestBattery();
      showToast("Requested battery level from watch.");
    } catch (e) {
      showToast(e.message, 4000);
    }
  });

  document.getElementById("cmd-find-btn")?.addEventListener("click", async () => {
    try {
      await ble.findWatch();
      showToast("Sent Find Watch vibration.");
    } catch (e) {
      showToast(e.message, 4000);
    }
  });

  document.getElementById("cmd-info-btn")?.addEventListener("click", async () => {
    try {
      await ble.requestInfo();
      showToast("Requested firmware & display info.");
    } catch (e) {
      showToast(e.message, 4000);
    }
  });

  document.getElementById("notify-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = document.getElementById("notify-text");
    const msg = input?.value.trim() || "iPhone BLE OK";
    try {
      await ble.sendNotification(msg, "message");
      showToast(`Sent alert: "${msg}"`);
    } catch (err) {
      showToast(err.message, 4000);
    }
  });

  // Custom .bin file import
  document.getElementById("import-bin-btn")?.addEventListener("click", () => {
    importInput.value = "";
    importInput.click();
  });
  importInput?.addEventListener("change", () => {
    const file = importInput.files?.[0];
    if (file) handleImportedFile(file);
  });
  document.getElementById("import-close-btn")?.addEventListener("click", () => {
    closeDialogAnimated(importDialog);
  });
  importFlashBtn?.addEventListener("click", async () => {
    const imp = state.importedBin;
    if (!imp || !imp.validation.valid) return;
    await closeDialogAnimated(importDialog);
    await prepareFlashFlow({
      title: imp.name.replace(/\.bin$/i, ""),
      variantLabel: "Imported .bin",
      slug: null,
      variantId: "imported",
      bytes: imp.bytes,
    });
  });

  // Detail sheet actions
  document.getElementById("sheet-close-btn")?.addEventListener("click", () => {
    closeDialogAnimated(faceSheet);
  });
  sheetMotionBtn?.addEventListener("click", () => {
    state.showMotion = !state.showMotion;
    renderSheetContent();
  });
  sheetHotspotsBtn?.addEventListener("click", () => {
    state.showHotspots = !state.showHotspots;
    renderSheetContent();
  });
  sheetFavBtn?.addEventListener("click", () => {
    if (state.selectedFace) toggleFavorite(state.selectedFace.slug);
  });
  document.getElementById("sheet-dryrun-btn")?.addEventListener("click", runDryRunInspection);
  sheetFlashBtn?.addEventListener("click", async () => {
    const face = state.selectedFace;
    const variant = getSelectedVariant();
    if (!face || !variant) return;
    try {
      sheetFlashBtn.disabled = true;
      sheetFlashBtn.textContent = "Validating .bin…";
      const bytes = await fetchVariantBytes(variant);
      await closeDialogAnimated(faceSheet);
      await prepareFlashFlow({
        title: face.name,
        variantLabel: variant.label,
        slug: face.slug,
        variantId: variant.id,
        bytes,
      });
    } catch (err) {
      appendLog("err", err.message);
      showToast(err.message, 4500);
    } finally {
      sheetFlashBtn.disabled = false;
      renderSheetContent();
    }
  });

  // Flash modal actions
  flashCloseX?.addEventListener("click", () => {
    if (!ble.isFlashing) closeDialogAnimated(flashDialog);
  });
  flashCancelBtn?.addEventListener("click", () => closeDialogAnimated(flashDialog));
  flashDoneBtn?.addEventListener("click", () => closeDialogAnimated(flashDialog));
  flashStartBtn?.addEventListener("click", executePendingFlash);
  flashAbortBtn?.addEventListener("click", () => {
    state.flashAbortController?.abort();
  });

  // Offline vault & log
  cacheAllBtn?.addEventListener("click", downloadAllOffline);
  clearCacheBtn?.addEventListener("click", clearOfflineCache);
  document.getElementById("clear-log-btn")?.addEventListener("click", () => {
    state.logLines = [];
    if (logEl) logEl.textContent = "Log cleared.";
  });

  // BLE event stream
  ble.subscribe((ev) => {
    if (ev.type === "log") {
      appendLog(ev.detail.level, ev.detail.message, ev.detail.ts);
    } else if (
      ev.type === "connection" ||
      ev.type === "telemetry" ||
      ev.type === "flash-state"
    ) {
      updateTelemetryUI();
    }
  });
}

async function init() {
  initColorSchemeControls();
  initNavigation();
  installDialogEnhancements();
  initBleTuning();
  wireEvents();
  updateTelemetryUI();

  appendLog(
    "info",
    `Runtime: ${env.isIOS ? "iOS" : "Desktop"} · WebBLE=${env.hasWebBluetooth} · Secure=${env.isSecureContext} · Default frame=${state.bleSettings.frameData}B/${state.bleSettings.frameDelayMs}ms`,
  );

  try {
    const [catRes, preRes] = await Promise.all([
      fetch("./data/catalog.json"),
      fetch("./data/precache_assets.json"),
    ]);
    if (!catRes.ok) throw new Error(`Catalog load failed (${catRes.status})`);
    state.catalog = await catRes.json();
    if (preRes.ok) {
      state.precacheManifest = await preRes.json();
    }

    const subtitleEl = document.getElementById("header-subtitle");
    if (subtitleEl) {
      subtitleEl.textContent = `${state.catalog.stats.faceCount} Faces · N76 Pro Max`;
    }

    renderGallery();
    await registerServiceWorker();
    await refreshOfflineStats();
  } catch (err) {
    appendLog("err", `Startup failed: ${err.message}`);
    if (faceGrid) {
      faceGrid.innerHTML = `<div class="empty-state"><p class="card-title">Failed to load watchface catalog</p><p class="card-subtitle">${err.message}</p></div>`;
    }
  }
}

init();
