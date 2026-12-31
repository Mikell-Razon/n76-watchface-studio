/**
 * Live In-Browser Wearfit `.bin` Colorizer (`wf_recolor.js`).
 *
 * Recolors compiled 240x288 N76 Pro Max `.bin` watchfaces directly in JavaScript
 * in <10ms (100% offline, zero Python backend) while preserving exact binary layout,
 * offsets, pixel indices, row tables, transparency (`0x0000`), and `screenConfig` trailer.
 *
 * Uses per-component `$token` ownership metadata exported by `web_export.py` so:
 *  - Unmodified theme slots remain bit-for-bit untouched
 *  - Separate components sharing an initial color (e.g. white hands + white numerals)
 *    recolor independently without cross-bleeding
 *  - Anti-aliased text/icon overlays matted against `$bg` re-matte smoothly onto any
 *    new background color with zero halo artifacts
 *  - Smooth `0x1E` rotated hands preserve alpha, specular highlights, and dark outlines
 */

import {
  DARKEST_OPAQUE_565,
  parseWatchface,
  rgb565ToRgb888,
  rgb888ToRgb565,
} from "./wf_format.js";

/** @param {string} hex */
export function normalizeHex(hex) {
  if (typeof hex !== "string") return "";
  const s = hex.trim().toUpperCase();
  return /^#[0-9A-F]{6}$/.test(s) ? s : "";
}

/**
 * Parse `#RRGGBB` into `[r, g, b]` (`0..255`).
 * @param {string} hex
 * @returns {[number, number, number]}
 */
export function hexToRgb(hex) {
  const n = normalizeHex(hex);
  if (!n) return [255, 255, 255];
  return [
    parseInt(n.slice(1, 3), 16),
    parseInt(n.slice(3, 5), 16),
    parseInt(n.slice(5, 7), 16),
  ];
}

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

function luma(rgb) {
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

function distSq(a, b) {
  const dr = a[0] - b[0];
  const dg = a[1] - b[1];
  const db = a[2] - b[2];
  return dr * dr + dg * dg + db * db;
}

/**
 * Deduplicate anchors that share nearly identical `oldRgb` on the same component.
 * Prefers changed anchors so editing a slot still takes effect cleanly.
 */
function buildResourceAnchors(
  tokens,
  baseColors,
  targetColors,
  { addBlackMatte = false, protectUnanchoredNeutrals = false } = {},
) {
  /** @type {Array<{key: string, oldRgb: [number,number,number], newRgb: [number,number,number], changed: boolean}>} */
  const raw = [];
  for (const key of tokens) {
    const oldHex = normalizeHex(baseColors[key]);
    const newHex = normalizeHex(targetColors[key] || oldHex);
    if (!oldHex || !newHex) continue;
    raw.push({
      key,
      oldRgb: hexToRgb(oldHex),
      newRgb: hexToRgb(newHex),
      changed: oldHex !== newHex,
    });
  }

  /** @type {typeof raw} */
  const merged = [];
  for (const a of raw) {
    const existing = merged.find((m) => distSq(m.oldRgb, a.oldRgb) <= 12);
    if (!existing) {
      merged.push({ ...a });
    } else if (!existing.changed && a.changed) {
      existing.newRgb = a.newRgb;
      existing.changed = true;
      existing.key = a.key;
    } else if (existing.changed && a.changed) {
      existing.newRgb = [
        (existing.newRgb[0] + a.newRgb[0]) * 0.5,
        (existing.newRgb[1] + a.newRgb[1]) * 0.5,
        (existing.newRgb[2] + a.newRgb[2]) * 0.5,
      ];
    }
  }

  // For single-anchor overlays matted onto black, add a virtual black matte anchor
  // so anti-aliased edge fringes scale smoothly to the new foreground color.
  if (addBlackMatte && merged.length === 1 && luma(merged[0].oldRgb) > 28) {
    merged.push({
      key: "__matte_black__",
      oldRgb: [0, 0, 0],
      newRgb: [0, 0, 0],
      changed: false,
    });
  }

  // On illustrated backgrounds (e.g. Snoopy), protect un-themed pure white / pure black
  // illustration pixels when no theme anchor is close to them.
  if (protectUnanchoredNeutrals && merged.length > 0) {
    const white = [255, 255, 255];
    const black = [0, 0, 0];
    if (merged.every((a) => distSq(a.oldRgb, white) > 24 * 24)) {
      merged.push({
        key: "__fixed_white__",
        oldRgb: white,
        newRgb: white,
        changed: false,
        fixedNeutral: true,
      });
    }
    if (merged.every((a) => distSq(a.oldRgb, black) > 24 * 24)) {
      merged.push({
        key: "__fixed_black__",
        oldRgb: black,
        newRgb: black,
        changed: false,
        fixedNeutral: true,
      });
    }
  }

  return merged;
}

/**
 * Map a single RGB pixel against a resource's active theme anchors via closest
 * single-anchor or 2-anchor segment projection with smooth distance falloff.
 *
 * @param {[number, number, number]} p
 * @param {Array<{oldRgb: [number,number,number], newRgb: [number,number,number], changed: boolean}>} anchors
 * @param {{ isBg?: boolean }} [opts]
 * @returns {[number, number, number]}
 */
function mapColorMultiAnchor(p, anchors, opts = {}) {
  const n = anchors.length;
  if (n === 0) return p;

  let bestScore = Infinity;
  let bestDist = Infinity;
  let bestMapped = p;
  let bestProj = p;
  let bestTouched = false;

  // 1. Evaluate every single anchor (slight 1.5px tie-break preference over segments)
  for (let i = 0; i < n; i++) {
    const a = anchors[i];
    const d = Math.sqrt(distSq(p, a.oldRgb));
    const score = d - 1.5;
    if (score < bestScore) {
      bestScore = score;
      bestDist = d;
      bestProj = a.oldRgb;
      bestMapped = a.newRgb;
      bestTouched = a.changed;
    }
  }

  // 2. Evaluate every 2-anchor line segment [old_i, old_j] (captures anti-aliasing & gradients!)
  for (let i = 0; i < n; i++) {
    const ai = anchors[i];
    if (ai.fixedNeutral) continue;
    for (let j = i + 1; j < n; j++) {
      const aj = anchors[j];
      if (aj.fixedNeutral) continue;
      const vx = aj.oldRgb[0] - ai.oldRgb[0];
      const vy = aj.oldRgb[1] - ai.oldRgb[1];
      const vz = aj.oldRgb[2] - ai.oldRgb[2];
      const len2 = vx * vx + vy * vy + vz * vz;
      if (len2 < 9) continue;

      const wx = p[0] - ai.oldRgb[0];
      const wy = p[1] - ai.oldRgb[1];
      const wz = p[2] - ai.oldRgb[2];
      let t = (wx * vx + wy * vy + wz * vz) / len2;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;

      const px = ai.oldRgb[0] + t * vx;
      const py = ai.oldRgb[1] + t * vy;
      const pz = ai.oldRgb[2] + t * vz;
      const d = Math.sqrt((p[0] - px) ** 2 + (p[1] - py) ** 2 + (p[2] - pz) ** 2);

      if (d < bestScore) {
        bestScore = d;
        bestDist = d;
        bestProj = [px, py, pz];
        bestMapped = [
          ai.newRgb[0] + t * (aj.newRgb[0] - ai.newRgb[0]),
          ai.newRgb[1] + t * (aj.newRgb[1] - ai.newRgb[1]),
          ai.newRgb[2] + t * (aj.newRgb[2] - ai.newRgb[2]),
        ];
        bestTouched =
          (ai.changed && t < 0.995) || (aj.changed && t > 0.005);
      }
    }
  }

  // Unmodified anchor/segment -> leave pixel bit-for-bit untouched
  if (!bestTouched) {
    return p;
  }

  // Pure anchor or anti-aliased edge / 2-color gradient -> exact linear re-blend (zero stale halo)
  const exactThreshold = opts.isBg ? 16 : 22;
  if (bestDist <= exactThreshold) {
    return [
      clampByte(bestMapped[0]),
      clampByte(bestMapped[1]),
      clampByte(bestMapped[2]),
    ];
  }

  // Shaded/lit surface near an anchor -> preserve residual with smooth Gaussian falloff
  // so subtle bevel shading shifts naturally while unrelated fixed art stays untouched.
  const falloff = opts.isBg ? 34 : 58;
  const weight = Math.exp(-((bestDist - exactThreshold) / falloff));
  const resR = p[0] - bestProj[0];
  const resG = p[1] - bestProj[1];
  const resB = p[2] - bestProj[2];

  const shiftedR = clampByte(bestMapped[0] + resR * 0.72);
  const shiftedG = clampByte(bestMapped[1] + resG * 0.72);
  const shiftedB = clampByte(bestMapped[2] + resB * 0.72);

  return [
    clampByte(p[0] + (shiftedR - p[0]) * weight),
    clampByte(p[1] + (shiftedG - p[1]) * weight),
    clampByte(p[2] + (shiftedB - p[2]) * weight),
  ];
}

/**
 * Remap one sparse pixel inside a `0x1E` smooth analog hand/hub sprite.
 * Preserves bevel/specular shading and keeps crisp dark outlines intact.
 */
function mapAnalog0x1EPixel(p, alpha, anchors) {
  if (anchors.length === 0) return p;
  if (anchors.length >= 2) {
    return mapColorMultiAnchor(p, anchors, { isBg: false });
  }

  const a = anchors[0];
  if (!a.changed) return p;

  const oldLuma = luma(a.oldRgb);
  const pLuma = luma(p);
  const d = Math.sqrt(distSq(p, a.oldRgb));

  // Preserve intentional dark outline/shadow around a bright hand fill
  if (oldLuma > 125 && pLuma < 44 && d > 110 && alpha >= 200) {
    return p;
  }

  // Preserve crisp bright hub/specular highlight on a dark hand if far from old fill
  if (oldLuma < 50 && pLuma > 215 && d > 170) {
    return p;
  }

  // Luminance-preserving tint shift for smooth 3D bevels/anti-aliased hand edges
  if (oldLuma > 24) {
    const ratio = Math.max(0.35, Math.min(1.28, pLuma / oldLuma));
    const shaded = [
      clampByte(a.newRgb[0] * ratio),
      clampByte(a.newRgb[1] * ratio),
      clampByte(a.newRgb[2] * ratio),
    ];
    if (d <= 65 || alpha < 235) {
      return shaded;
    }
    const w = Math.exp(-((d - 65) / 55));
    return [
      clampByte(p[0] + (shaded[0] - p[0]) * w),
      clampByte(p[1] + (shaded[1] - p[1]) * w),
      clampByte(p[2] + (shaded[2] - p[2]) * w),
    ];
  }

  // Dark base fill -> direct delta shift onto new color
  const w = d <= 75 ? 1 : Math.exp(-((d - 75) / 55));
  const resR = (p[0] - a.oldRgb[0]) * 0.45;
  const resG = (p[1] - a.oldRgb[1]) * 0.45;
  const resB = (p[2] - a.oldRgb[2]) * 0.45;
  const target = [
    clampByte(a.newRgb[0] + resR),
    clampByte(a.newRgb[1] + resG),
    clampByte(a.newRgb[2] + resB),
  ];
  return [
    clampByte(p[0] + (target[0] - p[0]) * w),
    clampByte(p[1] + (target[1] - p[1]) * w),
    clampByte(p[2] + (target[2] - p[2]) * w),
  ];
}

/**
 * Recolor a compiled 240x288 Wearfit `.bin` binary according to `baseColors -> targetColors`.
 *
 * Returns a brand-new `Uint8Array` with identical file size, component offsets,
 * pixel indices, row tables, and `screenConfig` trailer.
 *
 * @param {Uint8Array} baseBytes
 * @param {Record<string, string>} baseColors
 * @param {Record<string, string>} targetColors
 * @param {Array<{c: number[], t: string[]}>} [compTokens]
 * @returns {Uint8Array}
 */
export function recolorWatchfaceBin(baseBytes, baseColors, targetColors, compTokens = []) {
  const out = new Uint8Array(baseBytes);
  if (!baseColors || !targetColors) return out;

  const allKeys = Object.keys(baseColors);
  const changedKeys = new Set();
  for (const k of allKeys) {
    const o = normalizeHex(baseColors[k]);
    const n = normalizeHex(targetColors[k] || o);
    if (o && n && o !== n) changedKeys.add(k);
  }
  if (changedKeys.size === 0) return out;

  const wf = parseWatchface(out);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  /** @type {Map<number, string[]>} */
  const compToTokens = new Map();
  if (Array.isArray(compTokens) && compTokens.length > 0) {
    for (const grp of compTokens) {
      if (!grp || !Array.isArray(grp.c) || !Array.isArray(grp.t)) continue;
      for (const ci of grp.c) {
        compToTokens.set(ci, grp.t);
      }
    }
  }

  const getTokensForComp = (ci) => {
    if (compToTokens.size === 0) return allKeys;
    return compToTokens.get(ci) || [];
  };

  // Deduplicate bitmap resources by (clt, dat) so shared digit sheets are recolored once
  /** @type {Map<string, { comp: any, isBg: boolean, tokens: Set<string> }>} */
  const resourceMap = new Map();

  for (const c of wf.components) {
    if (c.isClick) continue;

    // Inline 0x19 solid fill (or solid weather dash)
    if (c.isSolid) {
      const toks = getTokensForComp(c.index);
      if (toks.length === 0 || !toks.some((k) => changedKeys.has(k))) continue;
      const anchors = buildResourceAnchors(toks, baseColors, targetColors);
      const oldRgb = rgb565ToRgb888(c.clt & 0xffff);
      const newRgb = mapColorMultiAnchor(oldRgb, anchors, { isBg: false });
      const new565 = rgb888ToRgb565(newRgb[0], newRgb[1], newRgb[2]);
      view.setUint16(4 + 20 * c.index + 12, new565, true);
      continue;
    }

    if (!c.hasBitmap) continue;

    const rkey = `${c.clt}:${c.dat}`;
    let entry = resourceMap.get(rkey);
    if (!entry) {
      entry = {
        comp: c,
        isBg: c.index === 0 && c.cid === 0x09 && c.x === 0 && c.y === 0,
        tokens: new Set(),
      };
      resourceMap.set(rkey, entry);
    }
    for (const k of getTokensForComp(c.index)) {
      entry.tokens.add(k);
    }
  }

  // Recolor each unique resource whose referenced tokens actually changed
  for (const entry of resourceMap.values()) {
    const tokens = [...entry.tokens];
    if (tokens.length === 0 || !tokens.some((k) => changedKeys.has(k))) {
      continue;
    }

    const c = entry.comp;

    if (c.isAnalog0x1E) {
      const anchors = buildResourceAnchors(tokens, baseColors, targetColors);
      for (let off = c.clt; off + 3 <= c.dat; off += 3) {
        const alpha = out[off];
        if (alpha === 0) continue;
        const rgb565 = out[off + 1] | (out[off + 2] << 8);
        const oldRgb = rgb565ToRgb888(rgb565);
        const newRgb = mapAnalog0x1EPixel(oldRgb, alpha, anchors);
        const new565 = rgb888ToRgb565(newRgb[0], newRgb[1], newRgb[2]);
        out[off + 1] = new565 & 0xff;
        out[off + 2] = (new565 >>> 8) & 0xff;
      }
      continue;
    }

    const anchors = buildResourceAnchors(tokens, baseColors, targetColors, {
      addBlackMatte: !entry.isBg,
      protectUnanchoredNeutrals: entry.isBg,
    });

    if (c.isDirectRgb565) {
      const nPx = c.w * c.h;
      for (let i = 0; i < nPx; i++) {
        const off = c.dat + i * 2;
        const rgb565 = view.getUint16(off, true);
        if (!entry.isBg && rgb565 === 0) continue;
        const oldRgb = rgb565ToRgb888(rgb565);
        const newRgb = mapColorMultiAnchor(oldRgb, anchors, { isBg: entry.isBg });
        let new565 = rgb888ToRgb565(newRgb[0], newRgb[1], newRgb[2]);
        if (!entry.isBg && new565 === 0) new565 = DARKEST_OPAQUE_565;
        view.setUint16(off, new565, true);
      }
      continue;
    }

    // Standard indexed 8-bit palette (2 bytes per RGB565 LE color)
    const palCount = c.paletteColors;
    for (let k = 0; k < palCount; k++) {
      const off = c.clt + k * 2;
      const rgb565 = view.getUint16(off, true);
      if (!entry.isBg && rgb565 === 0) continue; // Strictly preserve 0x0000 transparency!
      const oldRgb = rgb565ToRgb888(rgb565);
      const newRgb = mapColorMultiAnchor(oldRgb, anchors, { isBg: entry.isBg });
      let new565 = rgb888ToRgb565(newRgb[0], newRgb[1], newRgb[2]);
      if (!entry.isBg && new565 === 0) new565 = DARKEST_OPAQUE_565;
      view.setUint16(off, new565, true);
    }
  }

  return out;
}
