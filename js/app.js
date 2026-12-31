/**
 * N76 Studio — Streamlined iPhone 16 & Desktop Controller
 *
 * Manages:
 *  - Simplified Gallery (`All` · `Custom` · `Favorites` + instant Search)
 *  - Concentric curved-glass mini watch bezels & Hero Stage
 *  - Floating Liquid Glass navigation bar (`Gallery` · `Watch` · `Offline`)
 *  - Unified Stage controls (`Live`, `AOD`, `Hotspots`, `Favorite`, Colorways)
 *  - Client-side `wf_format` validation, zero-BLE dry-run, Web Bluetooth flashing,
 *    and Offline Vault Service Worker
 */

import { N76BleClient, detectEnvironment } from "./ble_client.js";
import { buildDryRunPlan } from "./ble_protocol.js";
import {
  extractHotspots,
  parseWatchface,
  renderBinPreviewToCanvas,
  validateWatchface,
} from "./wf_format.js";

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
  filter: "all", // "all" | "custom" | "favorites"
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
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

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
        appendLog("warn", "Use 'Abort Safely' to cancel an active flash.");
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

function showToast(message, durationMs = 3200) {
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
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M18 6 6 18M6 6l12 12"/></svg>';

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
  for (const [btnId, logId] of [
    ["desk-activity-toggle", "desk-activity-log"],
    ["sheet-activity-toggle", "sheet-activity-log"],
  ]) {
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
// APPEARANCE (Two-State Header Toggle + 3-State Settings Control)
// ============================================================================

const metaColorScheme = document.querySelector('meta[name="color-scheme"]');
const metaThemeColor = document.getElementById("meta-theme-color");
const themeSegment = document.getElementById("theme-segment");
const headerThemeBtn = document.getElementById("header-theme-btn");
const mqlDark = window.matchMedia("(prefers-color-scheme: dark)");

const THEME_INDICES = { system: 0, light: 1, dark: 2 };
const FILTER_INDICES = { all: 0, custom: 1, favorites: 2 };
const NAV_INDICES = { gallery: 0, watch: 1, settings: 2 };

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

  const rendered = getRenderedColorScheme();
  // Keep iOS rubber-band overscroll & status-bar theme-color seamlessly locked to canvas
  if (metaThemeColor) {
    metaThemeColor.content = rendered === "dark" ? "#141416" : "#ffffff";
  }
  if (themeSegment) {
    themeSegment.style.setProperty("--seg-index", String(THEME_INDICES[choice] ?? 0));
  }

  document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
    btn.setAttribute(
      "aria-pressed",
      String(btn.getAttribute("data-theme-choice") === choice),
    );
  });

  if (headerThemeBtn) {
    headerThemeBtn.setAttribute(
      "aria-label",
      rendered === "dark" ? "Switch to light mode" : "Switch to dark mode",
    );
  }
}

function initColorSchemeControls() {
  applyColorScheme(getStoredColorScheme());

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
// NAVIGATION (Floating Liquid Glass Dock + Desktop Header)
// ============================================================================

const liquidNav = document.getElementById("liquid-nav");
const appHeader = document.getElementById("app-header");

function switchView(target) {
  state.activeView = target;
  if (liquidNav) {
    liquidNav.style.setProperty("--active-tab", String(NAV_INDICES[target] ?? 0));
  }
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
  if (appHeader) appHeader.dataset.scrolled = "false";
}

function initNavigation() {
  for (const btn of document.querySelectorAll("[data-nav-target]")) {
    btn.addEventListener("click", () => {
      const target = btn.getAttribute("data-nav-target");
      if (target) switchView(target);
    });
  }

  // Reveal subtle header hairline only once page scrolls (iOS native behavior)
  if (appHeader) {
    const syncHeaderBorder = () => {
      appHeader.dataset.scrolled = String(window.scrollY > 4);
    };
    window.addEventListener("scroll", syncHeaderBorder, { passive: true });
    syncHeaderBorder();
  }
}

// ============================================================================
// GALLERY RENDERING (Concentric Curved-Glass Watch Bezels)
// ============================================================================

const faceGrid = document.getElementById("face-grid");
const filterSegment = document.getElementById("filter-segment");
const searchInput = document.getElementById("face-search");
const searchClearBtn = document.getElementById("face-search-clear");

function updateFilterSegment() {
  if (filterSegment) {
    filterSegment.style.setProperty("--seg-index", String(FILTER_INDICES[state.filter] ?? 0));
  }
  document.querySelectorAll("[data-filter]").forEach((btn) => {
    btn.setAttribute(
      "aria-pressed",
      String(btn.getAttribute("data-filter") === state.filter),
    );
  });
}

function getFilteredFaces() {
  const faces = state.catalog?.faces || [];
  const q = state.search.trim().toLowerCase();

  return faces.filter((f) => {
    if (state.filter === "custom" && !f.hasCustom && f.category === "Apple watchOS") {
      return false;
    }
    if (state.filter === "favorites" && !state.favorites.has(f.slug)) {
      return false;
    }
    if (q) {
      const hay = `${f.name} ${f.slug} ${f.kind} ${f.category}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderGallery({ animate = false } = {}) {
  if (!faceGrid) return;
  const faces = getFilteredFaces();
  faceGrid.innerHTML = "";

  if (faces.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.innerHTML = `<p class="card-title">No watchfaces found</p>`;
    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "btn btn--secondary";
    resetBtn.textContent = "Show All";
    resetBtn.addEventListener("click", () => {
      state.search = "";
      state.filter = "all";
      if (searchInput) searchInput.value = "";
      if (searchClearBtn) searchClearBtn.hidden = true;
      updateFilterSegment();
      renderGallery({ animate: true });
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
    const classes = ["face-tile"];
    if (idx >= 9) classes.push("face-tile--deferred");
    if (animate && idx < 12) {
      classes.push("face-tile--enter");
      tile.style.setProperty("--tile-delay", `${idx * 20}ms`);
    }
    tile.className = classes.join(" ");
    tile.setAttribute("aria-current", String(isSelected));
    tile.setAttribute(
      "aria-label",
      `${face.name}${face.hasCustom ? ", custom colorway" : ""}${isOnWatch ? ", active on watch" : ""}`,
    );

    // Concentric 3-layer hardware-fitted watch bezel (Chassis -> Glass -> Curved Screen)
    const bezel = document.createElement("span");
    bezel.className = "mini-watch-bezel";

    if (isOnWatch || face.hasCustom) {
      const dot = document.createElement("span");
      dot.className = isOnWatch
        ? "tile-indicator-dot tile-indicator-dot--onwatch"
        : "tile-indicator-dot";
      dot.setAttribute("aria-hidden", "true");
      bezel.appendChild(dot);
    }

    const glass = document.createElement("span");
    glass.className = "mini-watch-glass";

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
    glass.appendChild(screen);
    bezel.appendChild(glass);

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
// UNIFIED HERO STAGE & SHEET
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
    // Strip verbose "(Saved)" suffix for clean Apple label
    lbl.textContent = v.label.replace(/\s*\(Saved\)$/i, "").replace("Stock Default", "Default");

    btn.append(cluster, lbl);
    btn.addEventListener("click", () => {
      state.selectedVariantId = v.id;
      syncStageAndInspector();
    });
    rowEl.appendChild(btn);
  }
}

function syncStageAndInspector() {
  const face = state.selectedFace;
  const variant = getSelectedVariant();
  if (!face || !variant) return;

  const isFav = state.favorites.has(face.slug);
  const useGif = Boolean(variant.gif) && state.showMotion;
  const previewSrc = `./${useGif ? variant.gif : variant.preview}`;
  const previewAlt = `${face.name} watchface preview`;
  const glowColor = pickAmbientGlowColor(variant.swatches);
  const cleanMeta = `${face.kind} · ${formatBytes(variant.size)} · ~${variant.estSeconds}s`;
  const flashLabel = ble.connected
    ? "Flash Watch"
    : ble.hasSessionDevice
      ? "Reconnect & Flash"
      : "Connect & Flash";

  const targets = [
    {
      title: document.getElementById("desk-stage-title"),
      meta: document.getElementById("desk-stage-meta"),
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
      desc: document.getElementById("desk-description"),
      flashBtn: document.getElementById("desk-flash-btn"),
    },
    {
      title: document.getElementById("sheet-title"),
      meta: document.getElementById("sheet-meta"),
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
      desc: null,
      flashBtn: document.getElementById("sheet-flash-btn"),
    },
  ];

  for (const t of targets) {
    if (t.title) t.title.textContent = face.name;
    if (t.meta) t.meta.textContent = cleanMeta;
    if (t.glow) t.glow.style.setProperty("--stage-glow-color", glowColor);
    if (t.screen) t.screen.dataset.aod = String(state.aodEnabled);
    if (t.img) {
      const nextSrc = new URL(previewSrc, window.location.href).href;
      if (t.img.src !== nextSrc) {
        t.img.classList.remove("is-swapping");
        void t.img.offsetWidth;
        t.img.classList.add("is-swapping");
        t.img.src = previewSrc;
      }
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
      t.hotspotsBtn.textContent = "Hotspots";
    }
    if (t.favBtn) {
      t.favBtn.setAttribute("aria-pressed", String(isFav));
      t.favBtn.textContent = isFav ? "Favorited" : "Favorite";
    }

    renderVariantChips(t.varSec, t.varRow, face, variant);
    if (t.desc) t.desc.textContent = face.description || "";
    if (t.flashBtn) t.flashBtn.textContent = flashLabel;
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
  appendLog("info", `Verifying ${face.name}…`);
  try {
    const bytes = await fetchVariantBytes(variant);
    const wf = parseWatchface(bytes);
    const check = validateWatchface(wf);
    setStatusDots(check.valid);
    if (check.valid) {
      appendLog(
        "ok",
        `VERIFY PASS: ${check.summary.background} · ${check.summary.components} components · ${bytes.byteLength.toLocaleString()} B`,
      );
      showToast(`Verified ${face.name}`);
    } else {
      appendLog("err", `VERIFY BLOCKED: ${check.errors.join(" ")}`);
      showToast(`Blocked: ${check.errors[0]}`, 4500);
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
  appendLog("info", `Dry-run for ${face.name}…`);
  try {
    const bytes = await fetchVariantBytes(variant);
    const wf = parseWatchface(bytes);
    const check = validateWatchface(wf);
    setStatusDots(check.valid);
    const plan = buildDryRunPlan(bytes, state.bleSettings.frameData);

    appendLog(
      check.valid ? "ok" : "err",
      `DRY-RUN ${check.valid ? "PASS" : "FAIL"}: ${plan.blockCount} blocks · ${plan.totalFrames} frames (${plan.frameDataBytes}B) · ${plan.totalBleWrites} writes`,
    );
    for (const s of plan.samples) {
      appendLog(
        "info",
        `  Block ${s.blockIndex}/${s.totalBlocks - 1} CRC=${s.crcHex} HDR=${s.headerHex}`,
      );
    }
    showToast(`Dry-run passed (${plan.blockCount} blocks)`);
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
      variantLabel: variant.label.replace(/\s*\(Saved\)$/i, ""),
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

  if (phase === "result" && flashDialog.open) {
    requestAnimationFrame(() => flashDoneBtn?.focus());
  }
}

async function prepareFlashFlow({ title, variantLabel, slug, variantId, bytes }) {
  const wf = parseWatchface(bytes);
  const validation = validateWatchface(wf);
  const plan = buildDryRunPlan(bytes, state.bleSettings.frameData);

  state.pendingFlash = { title, variantLabel, slug, variantId, bytes, validation };

  flashTitle.textContent = title;
  flashConfirmSummary.textContent = `${variantLabel} · ${formatBytes(
    bytes.byteLength,
  )} · ${plan.blockCount} blocks`;
  flashProbeOnly.checked = false;

  if (validation.valid) {
    flashValidationBox.dataset.state = "ok";
    flashValidationBox.innerHTML = `
      <strong>Verified for N76 Pro Max</strong>
      <span>${validation.summary.background} · Safe trailer ${
        validation.summary.screenConfigHex || "none"
      }</span>
    `;
    flashStartBtn.disabled = false;
    flashStartBtn.textContent = ble.connected
      ? "Flash Watch"
      : ble.hasSessionDevice
        ? "Reconnect & Flash"
        : "Connect & Flash";
  } else {
    flashValidationBox.dataset.state = "error";
    flashValidationBox.innerHTML = `
      <strong>Safety Check Blocked Flash</strong>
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
      flashStartBtn.textContent = ble.hasSessionDevice ? "Reconnecting…" : "Connecting…";
      await ble.connect();
    }
  } catch (err) {
    flashStartBtn.disabled = false;
    flashStartBtn.textContent = ble.hasSessionDevice
      ? "Reconnect & Flash"
      : "Connect & Flash";
    flashValidationBox.dataset.state = "error";
    flashValidationBox.innerHTML = `
      <strong>Connection Failed</strong>
      <span>${err.message}</span>
    `;
    appendLog("err", err.message);
    return;
  }

  const probeOnly = flashProbeOnly.checked;
  state.flashAbortController = new AbortController();

  flashTitle.textContent = probeOnly ? "Probing Block 0" : `Flashing ${job.title}`;
  flashProgressStatus.textContent = "Starting upload…";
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
          ? "Finishing…"
          : p.etaSec > 0.8
            ? `About ${Math.ceil(p.etaSec)}s remaining`
            : "Almost done…";
      },
    });

    flashTitle.textContent = probeOnly ? "Probe Passed" : "Flashed";
    flashResultBox.dataset.state = "ok";
    if (probeOnly) {
      flashResultBox.innerHTML = `
        <strong>Block-0 ACK Verified</strong>
        <span>Completed in ${result.elapsedSec.toFixed(1)}s. Watchface was not overwritten.</span>
      `;
    } else {
      const rebootNote =
        result.rebootedOnFinish || !ble.connected
          ? "Watch is rebooting to apply it — reconnecting automatically…"
          : "Watch will apply it shortly and reconnect automatically if it reboots.";
      flashResultBox.innerHTML = `
        <strong>${job.title} Sent</strong>
        <span id="flash-reconnect-note" aria-live="polite">${formatBytes(
          result.totalBytes,
        )} in ${result.elapsedSec.toFixed(1)}s. ${rebootNote}</span>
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
    flashTitle.textContent = isAbort ? "Stopped" : "Flash Failed";
    flashResultBox.dataset.state = "error";
    flashResultBox.innerHTML = `
      <strong>${isAbort ? "Transfer Stopped" : "Transfer Interrupted"}</strong>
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
  importTitle.textContent = file.name.replace(/\.bin$/i, "");
  importSubtitle.textContent = formatBytes(bytes.byteLength);

  try {
    const wf = parseWatchface(bytes);
    const validation = validateWatchface(wf);
    extractHotspots(wf);
    renderBinPreviewToCanvas(wf, importCanvas);

    state.importedBin = { name: file.name, bytes, validation };

    if (validation.valid) {
      importValidationBox.dataset.state = "ok";
      importValidationBox.innerHTML = `
        <strong>Valid 240×288 Watchface</strong>
        <span>${validation.summary.components} components · trailer ${
          validation.summary.screenConfigHex || "none"
        }</span>
      `;
      importFlashBtn.disabled = false;
      appendLog("ok", `Imported valid .bin: ${file.name}`);
    } else {
      importValidationBox.dataset.state = "error";
      importValidationBox.innerHTML = `
        <strong>Unsafe .bin — Blocked</strong>
        <span>${validation.errors.join(" ")}</span>
      `;
      importFlashBtn.disabled = true;
      appendLog("err", `Blocked ${file.name}: ${validation.errors.join(" ")}`);
    }
  } catch (err) {
    state.importedBin = null;
    importValidationBox.dataset.state = "error";
    importValidationBox.innerHTML = `
      <strong>Invalid .bin File</strong>
      <span>${err.message}</span>
    `;
    importFlashBtn.disabled = true;
    appendLog("err", `Parse error: ${err.message}`);
  }

  importDialog.showModal();
}

// ============================================================================
// BLE TELEMETRY & COMMANDS
// ============================================================================

const headerBleBtn = document.getElementById("header-ble-btn");
const headerBleLabel = document.getElementById("header-ble-label");
const watchConnBadge = document.getElementById("watch-conn-badge");
const metricBattery = document.getElementById("metric-battery");
const metricFirmware = document.getElementById("metric-firmware");
const metricLastFace = document.getElementById("metric-last-face");
const watchConnectBtn = document.getElementById("watch-connect-btn");
const watchConnectAltRow = document.getElementById("watch-connect-alt-row");
const watchConnectNusBtn = document.getElementById("watch-connect-nus-btn");
const watchScanNewBtn = document.getElementById("watch-scan-new-btn");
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
  const reconnecting = ble.isReconnecting;
  const hasSession = ble.hasSessionDevice;

  if (ble.isFlashing) {
    headerBleBtn.dataset.state = "flashing";
    headerBleLabel.textContent = "Flashing";
  } else if (connected) {
    headerBleBtn.dataset.state = "connected";
    headerBleLabel.textContent =
      t.batteryPercent !== null ? `${t.batteryPercent}%` : "Connected";
  } else if (reconnecting) {
    headerBleBtn.dataset.state = "reconnecting";
    headerBleLabel.textContent = "Reconnecting…";
  } else {
    headerBleBtn.dataset.state = "disconnected";
    headerBleLabel.textContent = hasSession ? "Reconnect" : "Connect";
  }

  watchConnBadge.textContent = connected
    ? "Connected"
    : reconnecting
      ? "Reconnecting…"
      : "Offline";
  watchConnBadge.dataset.ok = String(connected);
  watchConnBadge.dataset.state = connected
    ? "connected"
    : reconnecting
      ? "reconnecting"
      : "offline";

  metricBattery.textContent =
    t.batteryPercent !== null
      ? `${t.batteryPercent}%${t.batteryState === "Charging" ? " ⚡" : ""}`
      : "—";
  metricFirmware.textContent = t.firmware || "—";
  metricLastFace.textContent = state.lastFlashed?.name || "None";

  watchConnectBtn.hidden = connected;
  watchConnectBtn.disabled = reconnecting || ble.isFlashing;
  watchConnectBtn.textContent = reconnecting
    ? "Reconnecting…"
    : hasSession
      ? "Reconnect Watch"
      : "Connect Watch";

  if (watchConnectAltRow) {
    watchConnectAltRow.hidden = connected;
  }
  if (watchConnectNusBtn) {
    watchConnectNusBtn.hidden = connected || reconnecting;
  }
  if (watchScanNewBtn) {
    watchScanNewBtn.hidden = connected || !hasSession;
  }

  watchDisconnectBtn.hidden = !connected && !reconnecting;
  watchDisconnectBtn.textContent = reconnecting ? "Stop Reconnecting" : "Disconnect";

  for (const btn of cmdButtons) {
    if (btn) btn.disabled = !connected || ble.isFlashing;
  }

  syncStageAndInspector();
}

async function triggerConnect(mode = "auto", { forcePicker = false } = {}) {
  try {
    watchConnectBtn.disabled = true;
    if (watchConnectNusBtn) watchConnectNusBtn.disabled = true;
    if (watchScanNewBtn) watchScanNewBtn.disabled = true;
    await ble.connect({ mode, forcePicker });
    showToast(`Connected to ${ble.telemetry.deviceName || "N76 ProMax"}`);
  } catch (err) {
    if (err?.name !== "NotFoundError" && err?.name !== "AbortError") {
      appendLog("err", err.message);
      showToast(err.message, 4500);
    }
  } finally {
    if (watchConnectNusBtn) watchConnectNusBtn.disabled = false;
    if (watchScanNewBtn) watchScanNewBtn.disabled = false;
    updateTelemetryUI();
  }
}

// ============================================================================
// OFFLINE SERVICE WORKER VAULT
// ============================================================================

const offlineCountPill = document.getElementById("offline-count-pill");
const offlineStatusText = document.getElementById("offline-status-text");
const offlineProgressFill = document.getElementById("offline-progress-fill");
const cacheAllBtn = document.getElementById("cache-all-btn");
const clearCacheBtn = document.getElementById("clear-cache-btn");

function getAssetCacheName() {
  const ver = state.catalog?.version || "v1";
  return `n76-studio-assets-${ver}`;
}

async function refreshOfflineStats() {
  if (!("caches" in window) || !state.precacheManifest) {
    if (offlineCountPill) offlineCountPill.textContent = "Unavailable";
    return;
  }
  const cache = await caches.open(getAssetCacheName());
  const keys = await cache.keys();
  const total = state.precacheManifest.totalCount;
  const cachedCount = keys.length;
  const pct = total > 0 ? Math.min(100, Math.round((cachedCount / total) * 100)) : 0;

  offlineCountPill.textContent =
    cachedCount >= total ? "Ready Offline" : `${pct}% cached`;
  offlineCountPill.dataset.ok = String(cachedCount >= total);
  offlineProgressFill.style.width = `${pct}%`;
  offlineProgressFill.dataset.complete = String(cachedCount >= total);

  const mb = (state.precacheManifest.totalBytes / (1024 * 1024)).toFixed(1);
  offlineStatusText.textContent =
    cachedCount >= total
      ? `All ${state.catalog.stats.faceCount} watchfaces (${mb} MB) saved on your iPhone.`
      : `Save all ${state.catalog.stats.faceCount} watchfaces (${mb} MB) to switch anywhere without signal.`;
}

async function downloadAllOffline() {
  if (!("caches" in window) || !state.precacheManifest) {
    showToast("Offline caching requires HTTPS.");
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
          offlineCountPill.textContent = `${pct}%`;
          cacheAllBtn.textContent = `Downloading ${pct}%`;
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    await refreshOfflineStats();
    appendLog("ok", `Cached all ${assets.length} files offline.`);
    showToast("All watchfaces saved offline");
  } catch (err) {
    appendLog("err", `Offline cache error: ${err.message}`);
    showToast(err.message, 4000);
  } finally {
    cacheAllBtn.disabled = false;
    clearCacheBtn.disabled = false;
    cacheAllBtn.textContent = "Download All";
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
  showToast("Offline cache cleared");
}

async function registerServiceWorker() {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  try {
    await navigator.serviceWorker.register("./sw.js");
  } catch {}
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
    });
  }
  if (delaySel) {
    delaySel.value = String(state.bleSettings.frameDelayMs);
    delaySel.addEventListener("change", () => {
      state.bleSettings.frameDelayMs = Number(delaySel.value);
      saveJson(STORAGE_KEYS.bleSettings, state.bleSettings);
    });
  }
}

function wireEvents() {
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

  document.querySelectorAll("[data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.filter = btn.getAttribute("data-filter") || "all";
      updateFilterSegment();
      renderGallery({ animate: true });
    });
  });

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
      showToast("Link copied — paste into Bluefy");
    } catch {
      showToast("Copy the URL and open in Bluefy");
    }
  });

  headerBleBtn?.addEventListener("click", () => {
    if (ble.connected || ble.isReconnecting) {
      switchView("watch");
    } else if (env.isSafariWithoutBle) {
      switchView("watch");
      showToast("Open in Bluefy for Bluetooth");
    } else {
      triggerConnect("auto");
    }
  });

  watchConnectBtn?.addEventListener("click", () => triggerConnect("auto"));
  watchConnectNusBtn?.addEventListener("click", () =>
    triggerConnect("nus", { forcePicker: true }),
  );
  watchScanNewBtn?.addEventListener("click", () =>
    triggerConnect("all", { forcePicker: true }),
  );
  watchDisconnectBtn?.addEventListener("click", () => {
    if (ble.isReconnecting && !ble.connected) {
      ble.stopAutoReconnect();
      showToast("Auto-reconnect paused");
    } else {
      ble.disconnect();
    }
  });

  // Gently reconnect when returning to the browser tab if we still hold the watch handle
  document.addEventListener("visibilitychange", () => {
    if (
      document.visibilityState === "visible" &&
      !ble.connected &&
      !ble.isFlashing &&
      !ble.isReconnecting &&
      ble.hasSessionDevice
    ) {
      ble.startAutoReconnect({
        initialDelayMs: 400,
        retryDelayMs: 2500,
        maxAttempts: 3,
        reason: "resume",
      });
    }
  });

  document.getElementById("cmd-time-btn")?.addEventListener("click", async () => {
    try {
      await ble.syncTime();
      showToast("Time synced");
    } catch (e) {
      showToast(e.message, 4000);
    }
  });

  document.getElementById("cmd-battery-btn")?.addEventListener("click", async () => {
    try {
      await ble.requestBattery();
      showToast("Checking battery…");
    } catch (e) {
      showToast(e.message, 4000);
    }
  });

  document.getElementById("cmd-find-btn")?.addEventListener("click", async () => {
    try {
      await ble.findWatch();
      showToast("Pinging watch");
    } catch (e) {
      showToast(e.message, 4000);
    }
  });

  document.getElementById("cmd-info-btn")?.addEventListener("click", async () => {
    try {
      await ble.requestInfo();
      showToast("Checking watch info…");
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
      showToast("Alert sent");
    } catch (err) {
      showToast(err.message, 4000);
    }
  });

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

  flashCloseX?.addEventListener("click", () => {
    if (!ble.isFlashing) closeDialogAnimated(flashDialog);
  });
  flashCancelBtn?.addEventListener("click", () => closeDialogAnimated(flashDialog));
  flashDoneBtn?.addEventListener("click", () => closeDialogAnimated(flashDialog));
  flashStartBtn?.addEventListener("click", executePendingFlash);
  flashAbortBtn?.addEventListener("click", () => state.flashAbortController?.abort());

  cacheAllBtn?.addEventListener("click", downloadAllOffline);
  clearCacheBtn?.addEventListener("click", clearOfflineCache);
  document.getElementById("clear-log-btn")?.addEventListener("click", () => {
    state.logLines = [];
    for (const el of logElements) {
      if (el) el.textContent = "Log cleared.";
    }
  });

  DESKTOP_MQ.addEventListener("change", (ev) => {
    if (ev.matches && faceSheet.open) {
      faceSheet.close();
    }
  });

  ble.subscribe((ev) => {
    if (ev.type === "log") {
      appendLog(ev.detail.level, ev.detail.message, ev.detail.ts);
    } else if (ev.type === "reconnected") {
      updateTelemetryUI();
      const note = document.getElementById("flash-reconnect-note");
      if (note && flashDialog.open && !flashPhaseResult.hidden) {
        note.textContent = "Watch applied the face and reconnected — ready to flash another.";
      } else {
        showToast("Watch reconnected");
      }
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
    `${env.isIOS ? "iOS" : "Desktop"} · WebBLE=${env.hasWebBluetooth} · Frame=${state.bleSettings.frameData}B/${state.bleSettings.frameDelayMs}ms`,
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

    updateFilterSegment();

    const faces = state.catalog.faces || [];
    const initial =
      faces.find((f) => f.slug === state.lastFlashed?.slug) ||
      faces.find((f) => f.slug === "california") ||
      faces[0];
    if (initial) {
      state.selectedFace = initial;
      state.selectedVariantId = initial.variants[0].id;
      syncStageAndInspector();
      renderGallery({ animate: true });
    } else {
      renderGallery({ animate: true });
    }

    await registerServiceWorker();
    await refreshOfflineStats();

    // Silently restore previously authorized watch on browsers supporting getDevices()
    if (env.supportsGetDevices) {
      ble.tryRestoreAuthorizedDevice({ silent: true }).catch(() => {});
    }
  } catch (err) {
    appendLog("err", `Startup failed: ${err.message}`);
    if (faceGrid) {
      faceGrid.innerHTML = `<div class="empty-state"><p class="card-title">Could not load watchfaces</p><p class="muted-note">${err.message}</p></div>`;
    }
  }
}

init();
