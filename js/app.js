/**
 * N76 Studio — Unified iPhone 16 & Desktop Web App Controller
 *
 * Mirrors `wf_app.py` (N76 Studio) UX:
 *  - Borderless mini-watch library with `Apple | Custom | All` Apple segmented control
 *  - Desktop (>= 1024px): instant 3-pane Studio Stage + Inspector sync on selection
 *  - iPhone 16 (< 1024px): 3-column borderless Watch Gallery + native bottom-sheet Stage
 *  - Floating Pill Dock (`Live` motion toggle, 350ms `AOD` dim, `0xFB` Hotspots, Favorite)
 *  - Pinned Inspector Footer (`Flash Watch`, `Verify`, `Dry-Run`, collapsible `Activity` drawer)
 *  - Two-state Header Sun/Moon toggle + 3-state Settings System/Light/Dark control
 *  - Full Web Bluetooth flashing (`0xB0`/`0xAF` + CRC-16/MODBUS) & Offline Vault Service Worker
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

const DESKTOP_MQ = window.matchMedia("(min-width: 1024px)");
const env = detectEnvironment();
const ble = new N76BleClient();

const state = {
  catalog: null,
  precacheManifest: null,
  activeView: "gallery",
  category: "all", // "apple" | "custom" | "all" (matches wf_app.py cat_segment)
  kind: "all",     // "all" | "favorites" | "analog" | "digital" | "animated"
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
  aodEnabled: false,
  showHotspots: false,
  activityExpanded: false,
  pendingFlash: null,
  flashAbortController: null,
  importedBin: null,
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
  } catch {}
}

function loadJsonSet(key) {
  const arr = loadJson(key, []);
  return new Set(Array.isArray(arr) ? arr : []);
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

/** Pick most saturated vibrant swatch for dark-mode ambient glow (matches wf_app.py pick_ambient_glow_color). */
function pickAmbientGlowColor(swatches) {
  let best = "#0A84FF";
  let bestScore = -1;
  for (const hex of swatches || []) {
    if (typeof hex !== "string" || !/^#[0-9a-f]{6}$/i.test(hex)) continue;
    const r = parseInt(hex.slice(1, 3), 16) / 255;
    const g = parseInt(hex.slice(3, 5), 16) / 255;
    const b = parseInt(hex.slice(5, 7), 16) / 255;
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    const sat = mx === 0 ? 0 : (mx - mn) / mx;
    const score = sat * 0.75 + mx * 0.25;
    if (sat > 0.22 && mx > 0.3 && score > bestScore) {
      bestScore = score;
      best = hex;
    }
  }
  return best;
}

// ============================================================================
// TOP-LAYER DIALOG ANIMATION & SAFARI closedby FALLBACKS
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
    dialog.addEventListener("close", () => {
      dialog.removeAttribute("data-closing");
      dialog.returnValue = "";
    });

    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      if (dialog.id === "flash-dialog" && ble.isFlashing) {
        appendLog("warn", "Use 'Abort Transfer Safely' to stop an active flash.");
        return;
      }
      closeDialogAnimated(dialog);
    });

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
    } catch {}
  }
  if (srAnnouncer) {
    srAnnouncer.textContent = "";
    requestAnimationFrame(() => {
      srAnnouncer.textContent = message;
    });
  }
}

function showToast(message, durationMs = 3400) {
  if (document.querySelector("dialog[open]")) {
    announceSR(message);
    return;
  }

  announceSR(message);
  if (!toastRegion) return;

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
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M18 6 6 18M6 6l12 12"/></svg>';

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
// UNIFIED ACTIVITY LOG (Synced across Settings + Desktop Inspector + Mobile Sheet)
// ============================================================================

const logElements = [
  document.getElementById("ble-activity-log"),
  document.getElementById("desk-activity-log"),
  document.getElementById("sheet-activity-log"),
];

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
  const text = state.logLines.join("\n");
  for (const el of logElements) {
    if (el) {
      el.textContent = text;
      el.scrollTop = el.scrollHeight;
    }
  }
}

function setActivityDrawerOpen(open) {
  state.activityExpanded = open;
  const pairs = [
    ["desk-activity-toggle", "desk-activity-log"],
    ["sheet-activity-toggle", "sheet-activity-log"],
  ];
  for (const [btnId, logId] of pairs) {
    const btn = document.getElementById(btnId);
    const log = document.getElementById(logId);
    if (btn) btn.setAttribute("aria-expanded", String(open));
    if (log) {
      log.hidden = !open;
      if (open) log.scrollTop = log.scrollHeight;
    }
  }
}

// ============================================================================
// APPEARANCE: Two-State Header Sun/Moon + 3-State Settings Control
// ============================================================================

const metaColorScheme = document.querySelector('meta[name="color-scheme"]');
const themeStatusCopy = document.getElementById("theme-status-copy");
const headerThemeBtn = document.getElementById("header-theme-btn");
const mqlDark = window.matchMedia("(prefers-color-scheme: dark)");

function getStoredColorScheme() {
  try {
    const v = localStorage.getItem(STORAGE_KEYS.colorScheme);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

function getRenderedColorScheme() {
  const stored = getStoredColorScheme();
  if (stored === "light" || stored === "dark") return stored;
  return mqlDark.matches ? "dark" : "light";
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

  const rendered = getRenderedColorScheme();
  if (headerThemeBtn) {
    headerThemeBtn.setAttribute(
      "aria-label",
      rendered === "dark" ? "Switch to light mode" : "Switch to dark mode",
    );
  }
  if (themeStatusCopy) {
    const sysLabel = mqlDark.matches ? "Dark" : "Light";
    themeStatusCopy.textContent =
      choice === "system"
        ? `Following system appearance (currently ${sysLabel}).`
        : `Pinned to ${choice === "dark" ? "Dark" : "Light"} mode.`;
  }
}

function initColorSchemeControls() {
  applyColorScheme(getStoredColorScheme());

  // Header two-state toggle: flips opposite of rendered, reverts to system when matching OS
  headerThemeBtn?.addEventListener("click", () => {
    const target = getRenderedColorScheme() === "dark" ? "light" : "dark";
    const sys = mqlDark.matches ? "dark" : "light";
    applyColorScheme(target === sys ? "system" : target);
  });

  document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
    btn.addEventListener("click", () => {
      applyColorScheme(btn.getAttribute("data-theme-choice") || "system");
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
// NAVIGATION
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
// WATCHFACE LIBRARY RENDERING (Borderless Mini-Watch Silhouettes)
// ============================================================================

const faceGrid = document.getElementById("face-grid");
const galleryCountEl = document.getElementById("gallery-count");
const searchInput = document.getElementById("face-search");
const searchClearBtn = document.getElementById("face-search-clear");

function updateCategorySegmentLabels() {
  const faces = state.catalog?.faces || [];
  const appleN = faces.filter((f) => f.category === "Apple watchOS").length;
  const customN = faces.filter((f) => f.hasCustom || f.category !== "Apple watchOS").length;
  const allN = faces.length;

  const labels = {
    apple: `Apple (${appleN})`,
    custom: `Custom (${customN})`,
    all: `All (${allN})`,
  };
  document.querySelectorAll("[data-cat]").forEach((btn) => {
    const key = btn.getAttribute("data-cat");
    if (key && labels[key]) btn.textContent = labels[key];
    btn.setAttribute("aria-pressed", String(key === state.category));
  });
}

function updateKindChips() {
  document.querySelectorAll("[data-kind]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(btn.getAttribute("data-kind") === state.kind));
  });
}

function getFilteredFaces() {
  const faces = state.catalog?.faces || [];
  const q = state.search.trim().toLowerCase();

  return faces.filter((f) => {
    if (state.category === "apple" && f.category !== "Apple watchOS") return false;
    if (state.category === "custom" && !f.hasCustom && f.category === "Apple watchOS") {
      return false;
    }

    if (state.kind === "favorites" && !state.favorites.has(f.slug)) return false;
    if (state.kind === "analog" && f.kind.toLowerCase() !== "analog") return false;
    if (state.kind === "digital" && f.kind.toLowerCase() !== "digital") return false;
    if (state.kind === "animated" && f.kind.toLowerCase() !== "animated") return false;

    if (q) {
      const hay = `${f.name} ${f.slug} ${f.kind} ${f.category} ${f.description}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderGallery() {
  if (!faceGrid) return;
  const faces = getFilteredFaces();
  const total = state.catalog?.faces?.length || 0;

  if (galleryCountEl) {
    galleryCountEl.textContent =
      faces.length === total ? `${total} faces` : `${faces.length} / ${total} faces`;
  }

  faceGrid.innerHTML = "";

  if (faces.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.innerHTML = `<p class="card-title">No matching faces</p>`;
    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "btn btn--secondary";
    resetBtn.textContent = "Show All";
    resetBtn.addEventListener("click", () => {
      state.search = "";
      state.category = "all";
      state.kind = "all";
      if (searchInput) searchInput.value = "";
      if (searchClearBtn) searchClearBtn.hidden = true;
      updateCategorySegmentLabels();
      updateKindChips();
      renderGallery();
    });
    empty.appendChild(resetBtn);
    faceGrid.appendChild(empty);
    return;
  }

  const frag = document.createDocumentFragment();

  faces.forEach((face, idx) => {
    const primaryVariant = face.variants[0];
    const isSelected = state.selectedFace?.slug === face.slug;
    const isOnWatch = state.lastFlashed?.slug === face.slug;

    const tile = document.createElement("button");
    tile.type = "button";
    // Defer rendering strictly below initial iPhone 16 fold (first 3 rows = 9 tiles)
    tile.className = idx >= 9 ? "face-tile face-tile--deferred" : "face-tile";
    tile.setAttribute("aria-current", String(isSelected));
    tile.setAttribute(
      "aria-label",
      `${face.name}${face.hasCustom ? ", saved custom colors" : ""}${isOnWatch ? ", currently on watch" : ""}`,
    );

    if (isOnWatch || face.hasCustom) {
      const dot = document.createElement("span");
      dot.className = isOnWatch
        ? "tile-indicator-dot tile-indicator-dot--onwatch"
        : "tile-indicator-dot";
      dot.setAttribute("aria-hidden", "true");
      tile.appendChild(dot);
    }

    const bezel = document.createElement("span");
    bezel.className = "mini-watch-bezel";

    const screen = document.createElement("span");
    screen.className = "mini-watch-screen";

    const img = document.createElement("img");
    img.src = `./${primaryVariant.preview}`;
    img.alt = "";
    img.width = 240;
    img.height = 288;
    img.decoding = "async";
    if (idx < 2) {
      img.setAttribute("fetchpriority", "high");
    } else if (idx >= 9) {
      img.loading = "lazy";
    }

    screen.appendChild(img);
    bezel.appendChild(screen);

    const title = document.createElement("span");
    title.className = "face-tile-title";
    title.textContent = face.name;

    tile.append(bezel, title);
    tile.addEventListener("click", () => selectFace(face, { openSheetOnMobile: true }));
    frag.appendChild(tile);
  });

  faceGrid.appendChild(frag);
}

// ============================================================================
// UNIFIED STAGE & INSPECTOR RENDERING (Desktop 3-Pane + iPhone 16 Bottom Sheet)
// ============================================================================

const faceSheet = document.getElementById("face-sheet");

function getSelectedVariant() {
  if (!state.selectedFace) return null;
  return (
    state.selectedFace.variants.find((v) => v.id === state.selectedVariantId) ||
    state.selectedFace.variants[0]
  );
}

function renderHotspotBoxes(container, hotspots) {
  if (!container) return;
  container.innerHTML = "";
  for (const hs of hotspots || []) {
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
    container.appendChild(box);
  }
  container.hidden = !state.showHotspots || !(hotspots && hotspots.length > 0);
}

function renderVariantChips(sectionEl, rowEl, face, activeVariant) {
  if (!sectionEl || !rowEl) return;
  if (face.variants.length <= 1) {
    sectionEl.hidden = true;
    return;
  }
  sectionEl.hidden = false;
  rowEl.innerHTML = "";
  for (const v of face.variants) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "preset-chip";
    btn.setAttribute("aria-pressed", String(v.id === activeVariant.id));

    const cluster = document.createElement("span");
    cluster.className = "swatch-cluster";
    cluster.setAttribute("aria-hidden", "true");
    for (const hex of (v.swatches || []).slice(0, 4)) {
      const dot = document.createElement("span");
      dot.className = "swatch-dot";
      dot.style.backgroundColor = hex;
      cluster.appendChild(dot);
    }

    const lbl = document.createElement("span");
    lbl.textContent = v.label;

    btn.append(cluster, lbl);
    btn.addEventListener("click", () => {
      state.selectedVariantId = v.id;
      syncStageAndInspector();
    });
    rowEl.appendChild(btn);
  }
}

function renderSpecPills(container, variant) {
  if (!container) return;
  container.innerHTML = "";
  const items = [
    { cls: "pill pill--ok", text: "240×288 Safe" },
    { cls: "pill", text: `${variant.components} components` },
  ];
  if (variant.screenConfig) {
    items.push({ cls: "pill", text: `screenConfig ${variant.screenConfig}` });
  }
  if (variant.smoothHands) {
    items.push({ cls: "pill pill--accent", text: "Smooth 0x1E" });
  }
  if (variant.gif) {
    items.push({ cls: "pill pill--accent", text: `${variant.animFps} fps` });
  }
  for (const it of items) {
    const el = document.createElement("span");
    el.className = it.cls;
    el.textContent = it.text;
    container.appendChild(el);
  }
}

function syncStageAndInspector() {
  const face = state.selectedFace;
  const variant = getSelectedVariant();
  if (!face || !variant) return;

  const isFav = state.favorites.has(face.slug);
  const useGif = Boolean(variant.gif) && state.showMotion;
  const previewSrc = `./${useGif ? variant.gif : variant.preview}`;
  const previewAlt = `${face.name} (${variant.label}) watchface preview`;
  const glowColor = pickAmbientGlowColor(variant.swatches);
  const statsText = `${formatBytes(variant.size)} · ~${variant.estSeconds}s`;
  const subtitle = `${face.category} · ${face.kind}${
    face.watchosVersion ? ` · watchOS ${face.watchosVersion}` : ""
  }`;
  const flashLabel = ble.connected ? "Flash Watch" : "Connect & Flash";

  // Sync both Desktop 3-pane controls & Mobile bottom sheet controls identically
  const targets = [
    {
      title: document.getElementById("desk-stage-title"),
      subtitle: null,
      glow: document.getElementById("desk-ambient-glow"),
      screen: document.getElementById("desk-watch-screen"),
      img: document.getElementById("desk-preview-img"),
      hotspotsLayer: document.getElementById("desk-hotspot-layer"),
      motionBtn: document.getElementById("desk-motion-btn"),
      aodBtn: document.getElementById("desk-aod-btn"),
      hotspotsBtn: document.getElementById("desk-hotspots-btn"),
      favBtn: document.getElementById("desk-fav-btn"),
      varSec: document.getElementById("desk-variant-section"),
      varRow: document.getElementById("desk-variant-row"),
      specPills: document.getElementById("desk-spec-pills"),
      desc: document.getElementById("desk-description"),
      flashBtn: document.getElementById("desk-flash-btn"),
      statsText: document.getElementById("desk-stats-text"),
    },
    {
      title: document.getElementById("sheet-title"),
      subtitle: document.getElementById("sheet-subtitle"),
      glow: document.getElementById("sheet-ambient-glow"),
      screen: document.getElementById("sheet-watch-screen"),
      img: document.getElementById("sheet-preview-img"),
      hotspotsLayer: document.getElementById("sheet-hotspot-layer"),
      motionBtn: document.getElementById("sheet-motion-btn"),
      aodBtn: document.getElementById("sheet-aod-btn"),
      hotspotsBtn: document.getElementById("sheet-hotspots-btn"),
      favBtn: document.getElementById("sheet-fav-btn"),
      varSec: document.getElementById("sheet-variant-section"),
      varRow: document.getElementById("sheet-variant-row"),
      specPills: document.getElementById("sheet-spec-pills"),
      desc: document.getElementById("sheet-description"),
      flashBtn: document.getElementById("sheet-flash-btn"),
      statsText: document.getElementById("sheet-stats-text"),
    },
  ];

  for (const t of targets) {
    if (t.title) t.title.textContent = face.name;
    if (t.subtitle) t.subtitle.textContent = subtitle;
    if (t.glow) t.glow.style.setProperty("--stage-glow-color", glowColor);
    if (t.screen) t.screen.dataset.aod = String(state.aodEnabled);
    if (t.img) {
      t.img.src = previewSrc;
      t.img.alt = previewAlt;
    }
    renderHotspotBoxes(t.hotspotsLayer, face.hotspots);

    if (t.motionBtn) {
      t.motionBtn.hidden = !variant.gif;
      t.motionBtn.setAttribute("aria-pressed", String(state.showMotion));
      t.motionBtn.textContent = state.showMotion ? "Live" : "Still";
    }
    if (t.aodBtn) {
      t.aodBtn.setAttribute("aria-pressed", String(state.aodEnabled));
    }
    if (t.hotspotsBtn) {
      const n = face.hotspots?.length || 0;
      t.hotspotsBtn.hidden = n === 0;
      t.hotspotsBtn.setAttribute("aria-pressed", String(state.showHotspots));
      t.hotspotsBtn.textContent = n > 0 ? `Hotspots (${n})` : "Hotspots";
    }
    if (t.favBtn) {
      t.favBtn.setAttribute("aria-pressed", String(isFav));
      t.favBtn.textContent = isFav ? "Favorited" : "Favorite";
    }

    renderVariantChips(t.varSec, t.varRow, face, variant);
    renderSpecPills(t.specPills, variant);
    if (t.desc) t.desc.textContent = face.description || "";
    if (t.flashBtn) t.flashBtn.textContent = flashLabel;
    if (t.statsText) t.statsText.textContent = statsText;
  }
}

function selectFace(face, { openSheetOnMobile = false } = {}) {
  state.selectedFace = face;
  state.selectedVariantId = face.variants[0].id;
  state.showMotion = true;
  state.aodEnabled = false;
  state.showHotspots = false;
  syncStageAndInspector();
  renderGallery();

  if (openSheetOnMobile && !DESKTOP_MQ.matches && !faceSheet.open) {
    faceSheet.showModal();
  }
}

function toggleFavoriteCurrent() {
  if (!state.selectedFace) return;
  const slug = state.selectedFace.slug;
  if (state.favorites.has(slug)) {
    state.favorites.delete(slug);
  } else {
    state.favorites.add(slug);
  }
  saveJson(STORAGE_KEYS.favorites, [...state.favorites]);
  syncStageAndInspector();
  renderGallery();
}

async function fetchVariantBytes(variant) {
  const res = await fetch(`./${variant.bin}`);
  if (!res.ok) {
    throw new Error(`Failed to load ${variant.bin} (HTTP ${res.status})`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

function setStatusDots(ok) {
  for (const id of ["desk-stats-dot", "sheet-stats-dot"]) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.className = ok ? "status-dot status-dot--ok" : "status-dot status-dot--err";
  }
}

async function runVerifyCurrent() {
  const face = state.selectedFace;
  const variant = getSelectedVariant();
  if (!face || !variant) return;

  setActivityDrawerOpen(true);
  appendLog("info", `Verifying ${face.name} (${variant.label})…`);
  try {
    const bytes = await fetchVariantBytes(variant);
    const wf = parseWatchface(bytes);
    const check = validateWatchface(wf);
    setStatusDots(check.valid);
    if (check.valid) {
      appendLog(
        "ok",
        `VERIFY PASS: ${check.summary.background} · ${check.summary.components} components · trailer ${
          check.summary.screenConfigHex || "none"
        } · ${bytes.byteLength.toLocaleString()} B`,
      );
      showToast(`Verified ${face.name} — safe for N76 Pro Max`);
    } else {
      appendLog("err", `VERIFY BLOCKED: ${check.errors.join(" ")}`);
      showToast(`Validation blocked: ${check.errors[0]}`, 5000);
    }
  } catch (err) {
    setStatusDots(false);
    appendLog("err", `Verify error: ${err.message}`);
  }
}

async function runDryRunCurrent() {
  const face = state.selectedFace;
  const variant = getSelectedVariant();
  if (!face || !variant) return;

  setActivityDrawerOpen(true);
  appendLog("info", `Dry-run (zero BLE) for ${face.name} (${variant.label})…`);
  try {
    const bytes = await fetchVariantBytes(variant);
    const wf = parseWatchface(bytes);
    const check = validateWatchface(wf);
    setStatusDots(check.valid);
    const plan = buildDryRunPlan(bytes, state.bleSettings.frameData);

    appendLog(
      check.valid ? "ok" : "err",
      `DRY-RUN ${check.valid ? "PASS" : "FAIL"}: ${plan.payloadBytes.toLocaleString()} B · ${
        plan.blockCount
      } blocks · ${plan.totalFrames} frames (${plan.frameDataBytes}B) · ${
        plan.totalBleWrites
      } BLE writes`,
    );
    for (const s of plan.samples) {
      appendLog(
        "info",
        `  Block ${s.blockIndex}/${s.totalBlocks - 1} CRC=${s.crcHex} HDR=${s.headerHex}`,
      );
    }
    showToast(`Dry-run passed (${plan.blockCount} blocks, 0 bytes sent)`);
  } catch (err) {
    setStatusDots(false);
    appendLog("err", `Dry-run error: ${err.message}`);
  }
}

async function startFlashFromCurrent(triggerBtn) {
  const face = state.selectedFace;
  const variant = getSelectedVariant();
  if (!face || !variant) return;
  try {
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = "Validating…";
    }
    const bytes = await fetchVariantBytes(variant);
    if (faceSheet.open) {
      await closeDialogAnimated(faceSheet);
    }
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
    if (triggerBtn) triggerBtn.disabled = false;
    syncStageAndInspector();
  }
}

// ============================================================================
// PRE-FLASH CONFIRMATION & LIVE TRANSFER MODAL (#flash-dialog)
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
      <span>${validation.summary.background} · Trailer ${
        validation.summary.screenConfigHex || "none"
      } · Palette bounds verified.</span>
    `;
    flashStartBtn.disabled = false;
    flashStartBtn.textContent = ble.connected ? "Flash Watch" : "Connect & Flash";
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
          ? "Final ACK received · Sending STOP…"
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
        )}s and exited cleanly via STOP.</span>
      `;
    } else {
      flashResultBox.innerHTML = `
        <strong>Upload Complete (${formatBytes(result.totalBytes)} in ${result.elapsedSec.toFixed(
          1,
        )}s)</strong>
        <span>${result.kbps.toFixed(1)} KB/s (${result.totalRetries} retries). Wait ~15 seconds while your N76 Pro Max applies <strong>${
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
// BLE TELEMETRY & COMMANDS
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
  watchConnBadge.className = connected ? "pill pill--ok" : "pill";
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

  syncStageAndInspector();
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
    if (offlineCountPill) offlineCountPill.textContent = "Cache off";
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
    cachedCount >= total ? "pill pill--ok" : "pill pill--accent";
  offlineProgressFill.style.width = `${pct}%`;
  offlineProgressFill.dataset.complete = String(cachedCount >= total);

  const mb = (state.precacheManifest.totalBytes / (1024 * 1024)).toFixed(1);
  if (cachedCount >= total) {
    offlineStatusText.textContent = `All ${state.catalog.stats.faceCount} watchfaces (${mb} MB) are cached locally on this device.`;
    galleryOfflineBadge.textContent = "100% offline";
  } else {
    offlineStatusText.textContent = `${cachedCount} of ${total} asset files cached (${mb} MB total for full offline vault).`;
    galleryOfflineBadge.textContent = `${pct}% cached`;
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
          if (resp.ok) await cache.put(url, resp);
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
    showToast("All 44 watchfaces cached offline!");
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
  appendLog("info", "Cleared offline watchface cache.");
  showToast("Offline cache cleared.");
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
  // Search, Apple segmented category control, & kind filter chips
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

  document.querySelectorAll("[data-cat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.category = btn.getAttribute("data-cat") || "all";
      updateCategorySegmentLabels();
      renderGallery();
    });
  });

  document.querySelectorAll("[data-kind]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.kind = btn.getAttribute("data-kind") || "all";
      updateKindChips();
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

  // Watch utilities
  watchConnectBtn?.addEventListener("click", () => triggerConnect(false));
  watchConnectAllBtn?.addEventListener("click", () => triggerConnect(true));
  watchDisconnectBtn?.addEventListener("click", () => ble.disconnect());

  document.getElementById("cmd-time-btn")?.addEventListener("click", async () => {
    try {
      await ble.syncTime();
      showToast("Watch time synced.");
    } catch (e) {
      showToast(e.message, 4000);
    }
  });

  document.getElementById("cmd-battery-btn")?.addEventListener("click", async () => {
    try {
      await ble.requestBattery();
      showToast("Battery level requested.");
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

  // Custom .bin import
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

  // Unified Pill Dock & Inspector Footer buttons (Desktop + Mobile Sheet)
  for (const id of ["desk-motion-btn", "sheet-motion-btn"]) {
    document.getElementById(id)?.addEventListener("click", () => {
      state.showMotion = !state.showMotion;
      syncStageAndInspector();
    });
  }
  for (const id of ["desk-aod-btn", "sheet-aod-btn"]) {
    document.getElementById(id)?.addEventListener("click", () => {
      state.aodEnabled = !state.aodEnabled;
      syncStageAndInspector();
    });
  }
  for (const id of ["desk-hotspots-btn", "sheet-hotspots-btn"]) {
    document.getElementById(id)?.addEventListener("click", () => {
      state.showHotspots = !state.showHotspots;
      syncStageAndInspector();
    });
  }
  for (const id of ["desk-fav-btn", "sheet-fav-btn"]) {
    document.getElementById(id)?.addEventListener("click", toggleFavoriteCurrent);
  }
  for (const id of ["desk-verify-btn", "sheet-verify-btn"]) {
    document.getElementById(id)?.addEventListener("click", runVerifyCurrent);
  }
  for (const id of ["desk-dryrun-btn", "sheet-dryrun-btn"]) {
    document.getElementById(id)?.addEventListener("click", runDryRunCurrent);
  }
  for (const id of ["desk-flash-btn", "sheet-flash-btn"]) {
    const btn = document.getElementById(id);
    btn?.addEventListener("click", () => startFlashFromCurrent(btn));
  }
  for (const id of ["desk-activity-toggle", "sheet-activity-toggle"]) {
    document.getElementById(id)?.addEventListener("click", () => {
      setActivityDrawerOpen(!state.activityExpanded);
    });
  }

  document.getElementById("sheet-close-btn")?.addEventListener("click", () => {
    closeDialogAnimated(faceSheet);
  });

  // Flash modal buttons
  flashCloseX?.addEventListener("click", () => {
    if (!ble.isFlashing) closeDialogAnimated(flashDialog);
  });
  flashCancelBtn?.addEventListener("click", () => closeDialogAnimated(flashDialog));
  flashDoneBtn?.addEventListener("click", () => closeDialogAnimated(flashDialog));
  flashStartBtn?.addEventListener("click", executePendingFlash);
  flashAbortBtn?.addEventListener("click", () => state.flashAbortController?.abort());

  // Offline vault & log clear
  cacheAllBtn?.addEventListener("click", downloadAllOffline);
  clearCacheBtn?.addEventListener("click", clearOfflineCache);
  document.getElementById("clear-log-btn")?.addEventListener("click", () => {
    state.logLines = [];
    for (const el of logElements) {
      if (el) el.textContent = "Log cleared.";
    }
  });

  // Close mobile sheet gracefully if user resizes/rotates up to desktop 3-pane
  DESKTOP_MQ.addEventListener("change", (ev) => {
    if (ev.matches && faceSheet.open) {
      faceSheet.close();
    }
  });

  // BLE stream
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
    `Runtime: ${env.isIOS ? "iOS" : "Desktop"} · WebBLE=${env.hasWebBluetooth} · Secure=${env.isSecureContext} · Frame=${state.bleSettings.frameData}B/${state.bleSettings.frameDelayMs}ms`,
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

    updateCategorySegmentLabels();
    updateKindChips();

    // Pre-select first face (preferring California or first saved custom) for instant Desktop 3-pane preview
    const faces = state.catalog.faces || [];
    const initial =
      faces.find((f) => f.slug === state.lastFlashed?.slug) ||
      faces.find((f) => f.slug === "california") ||
      faces[0];
    if (initial) {
      selectFace(initial, { openSheetOnMobile: false });
    } else {
      renderGallery();
    }

    await registerServiceWorker();
    await refreshOfflineStats();
  } catch (err) {
    appendLog("err", `Startup failed: ${err.message}`);
    if (faceGrid) {
      faceGrid.innerHTML = `<div class="empty-state"><p class="card-title">Failed to load watchface catalog</p><p class="muted-note">${err.message}</p></div>`;
    }
  }
}

init();
