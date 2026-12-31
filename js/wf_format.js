/**
 * Client-side Wearfit unencrypted .bin watchface parser, safety validator,
 * hotspot extractor, and canvas preview decoder.
 *
 * Bit-exact JavaScript port of `wf_format.py`, matching:
 *  - refs/watch-face-wearfit/tools/imager.jar (ImageKt.class)
 *  - refs/watch-face-wearfit/tools/watchface.jar (ExtractKt.class)
 *  - Verified N76 Pro Max 240x288 (screenConfig 0x09 / 0x0B) hardware rules
 */

export const DEFAULT_TARGET_W = 240;
export const DEFAULT_TARGET_H = 288;
export const DEFAULT_MAX_BIN_SIZE = 480_000;

export const COMPONENT_TYPES = Object.freeze({
  0x00: "Hour no",
  0x01: "Minute no",
  0x02: "Date no",
  0x03: "Month no",
  0x06: "Weekday label",
  0x07: "Year no",
  0x08: "AM/PM label",
  0x09: "Image/Icon",
  0x0a: "Connection label",
  0x0b: "Battery no",
  0x0c: "Sleep label",
  0x0d: "Analog hands",
  0x0e: "Steps no",
  0x0f: "Calories no",
  0x10: "Heart Rate no",
  0x11: "SpO2 no",
  0x13: "Sleep no",
  0x14: "Distance no",
  0x15: "Distance label",
  0x16: "Weather no",
  0x17: "Weather label",
  0x19: "Solid color",
  0x1a: "Analog x5",
  0x1b: "Seconds",
  0x1d: "Unknown(0x1D)",
  0x1e: "Analog x8",
  0xfa: "Weather no+label",
  0xfb: "Click hotspot",
  0xfd: "Animation",
});

export const SCREEN_TRAILER_DESC = Object.freeze({
  0x07: "240x240 (HW21/M16mini — INCOMPATIBLE with 240x288)",
  0x09: "240x288 (native N76 Pro Max screenConfig 0x09)",
  0x0a: "240x288 (screenConfig 0x0A)",
  0x0b: "240x280/288 (D18Max/HW22 — compatible with 240x288)",
  0x0c: "240x283/288 (screenConfig 0x0C)",
  0x0d: "360x360 (X5Pro — INCOMPATIBLE with 240x288)",
  0x15: "X8Ultra (BOOTLOOP HAZARD on 240x288!)",
});

export const ALLOWED_240X288_TRAILERS = new Set([0x09, 0x0a, 0x0b, 0x0c]);

export const HOTSPOT_CODE_TO_NAME = Object.freeze({
  0x00: "heart_rate",
  0x06: "activity",
  0x07: "music",
  0x0a: "sport",
  0x0b: "timer",
  0x0c: "sleep",
  0x0d: "weather",
  0x10: "messages",
  0x12: "alarm",
  0x13: "phone",
});

export const HOTSPOT_LABELS = Object.freeze({
  heart_rate: "Heart Rate",
  activity: "Activity",
  music: "Music",
  sport: "Workout",
  timer: "Timer",
  sleep: "Sleep",
  weather: "Weather",
  messages: "Messages",
  alarm: "Alarm",
  phone: "Phone",
});

const TRAILER_PREFIX = [
  0x73, 0x63, 0x72, 0x65, 0x65, 0x6e, 0x43, 0x6f, 0x6e, 0x66, 0x69, 0x67,
]; // "screenConfig"

/**
 * Decode 16-bit RGB565 integer to 8-bit RGB tuple (matching ImageKt bit shifts).
 * @param {number} val
 * @returns {[number, number, number]}
 */
export function rgb565ToRgb888(val) {
  const r = ((val >> 11) & 0x1f) << 3;
  const g = ((val >> 5) & 0x3f) << 2;
  const b = (val & 0x1f) << 3;
  return [r, g, b];
}

/**
 * Format hex byte string cleanly.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function toHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    if (i > 0) out += " ";
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * Parse a Wearfit unencrypted .bin watchface binary.
 * @param {Uint8Array} raw
 */
export function parseWatchface(raw) {
  if (!(raw instanceof Uint8Array)) {
    throw new TypeError("parseWatchface expects a Uint8Array.");
  }
  if (raw.byteLength < 24) {
    throw new Error(
      `File too small (${raw.byteLength} bytes) to be a Wearfit .bin watchface.`,
    );
  }

  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const count = view.getUint32(0, true);
  if (count < 1 || count > 2000) {
    throw new Error(`Implausible component count: ${count}`);
  }
  const tableEnd = 4 + 20 * count;
  if (tableEnd > raw.byteLength) {
    throw new Error(
      `Component table (${tableEnd} bytes) exceeds file size (${raw.byteLength} bytes).`,
    );
  }

  const components = [];
  let maxDataEnd = tableEnd;

  for (let i = 0; i < count; i++) {
    const off = 4 + 20 * i;
    const cid = view.getUint8(off);
    const groupByte = view.getUint8(off + 1);
    const aoff = view.getUint8(off + 2);
    const multiByte = view.getUint8(off + 3);
    const x = view.getUint16(off + 4, true);
    const y = view.getUint16(off + 6, true);
    const w = view.getUint16(off + 8, true);
    const h = view.getUint16(off + 10, true);
    const clt = view.getUint32(off + 12, true);
    const dat = view.getUint32(off + 16, true);

    const isGroup = (groupByte & 0x80) !== 0;
    const frames = isGroup ? groupByte & 0x7f : 1;
    const frameHeight = frames > 0 ? Math.floor(h / frames) : h;
    const isAnalog0x1E = cid === 0x1e;
    const isAnalog0x1A = cid === 0x1a;
    const isMulti =
      cid === 0x1a || cid === 0x1e ? false : (multiByte & 0x80) !== 0;
    const isSolid =
      cid === 0x19 ||
      ((cid === 0x16 || cid === 0xfa) && dat === 0 && clt <= 0xffff);
    const isClick = cid === 0xfb;
    const hasBitmap = !isSolid && !isClick && w > 0 && h > 0;
    const isDirectRgb565 =
      hasBitmap && !isAnalog0x1E && !isAnalog0x1A && clt === dat;
    const paletteBytes =
      !hasBitmap || isDirectRgb565 || isAnalog0x1E || isAnalog0x1A
        ? 0
        : dat - clt;
    const paletteColors = Math.floor(paletteBytes / 2);
    const pixelBytes = !hasBitmap
      ? 0
      : isAnalog0x1E
        ? h * 8
        : w * h * (isDirectRgb565 ? 2 : 1);
    const dataEnd = hasBitmap ? dat + pixelBytes : 0;

    if (hasBitmap && dataEnd > maxDataEnd) {
      maxDataEnd = dataEnd;
    }

    components.push({
      index: i,
      cid,
      typeName:
        COMPONENT_TYPES[cid] || `0x${cid.toString(16).toUpperCase().padStart(2, "0")}`,
      groupByte,
      aoff,
      multiByte,
      x,
      y,
      w,
      h,
      clt,
      dat,
      isGroup,
      frames,
      frameHeight,
      isAnalog0x1E,
      isAnalog0x1A,
      isMulti,
      isSolid,
      isClick,
      hasBitmap,
      isDirectRgb565,
      paletteBytes,
      paletteColors,
      pixelBytes,
      dataEnd,
    });
  }

  const trailer =
    maxDataEnd <= raw.byteLength ? raw.subarray(maxDataEnd) : new Uint8Array(0);

  let screenConfigCode = null;
  if (trailer.byteLength === TRAILER_PREFIX.length + 1) {
    let matches = true;
    for (let i = 0; i < TRAILER_PREFIX.length; i++) {
      if (trailer[i] !== TRAILER_PREFIX[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      screenConfigCode = trailer[TRAILER_PREFIX.length];
    }
  }

  const background =
    components.length > 0 && components[0].cid === 0x09 ? components[0] : null;

  return {
    raw,
    components,
    maxDataEnd,
    trailer,
    screenConfigCode,
    background,
  };
}

/**
 * Validate structural, palette, bounds, size, and screenConfig safety.
 * Any non-empty `errors` array MUST block flashing.
 * @param {ReturnType<typeof parseWatchface>} wf
 * @param {{ targetW?: number, targetH?: number, maxSize?: number, requireExactBg?: boolean }} [opts]
 */
export function validateWatchface(wf, opts = {}) {
  const targetW = opts.targetW ?? DEFAULT_TARGET_W;
  const targetH = opts.targetH ?? DEFAULT_TARGET_H;
  const maxSize = opts.maxSize ?? DEFAULT_MAX_BIN_SIZE;
  const requireExactBg = opts.requireExactBg ?? true;

  const errors = [];
  const warnings = [];
  const raw = wf.raw;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const nBytes = raw.byteLength;
  const tableEnd = 4 + 20 * wf.components.length;

  if (nBytes > maxSize) {
    errors.push(
      `File size ${nBytes.toLocaleString()} B exceeds safe limit ${maxSize.toLocaleString()} B.`,
    );
  }

  const sc = wf.screenConfigCode;
  if (sc !== null) {
    if (
      targetW === 240 &&
      targetH === 288 &&
      !ALLOWED_240X288_TRAILERS.has(sc)
    ) {
      const hex = `0x${sc.toString(16).toUpperCase().padStart(2, "0")}`;
      const desc = SCREEN_TRAILER_DESC[sc] || `unknown ${hex}`;
      errors.push(`Incompatible screenConfig trailer ${hex}: ${desc}`);
    }
  } else if (wf.trailer.byteLength > 0) {
    warnings.push(
      `Non-standard trailing bytes (${wf.trailer.byteLength} B): ${toHex(wf.trailer.subarray(0, 16))}`,
    );
  } else {
    warnings.push(
      "No screenConfig trailer present (firmware ignores it, but Chronos tag is absent).",
    );
  }

  const bg = wf.background;
  if (requireExactBg) {
    if (!bg) {
      errors.push("Component 0 is not an Image/Icon (0x09) background.");
    } else if (
      bg.x !== 0 ||
      bg.y !== 0 ||
      bg.w !== targetW ||
      bg.h !== targetH
    ) {
      errors.push(
        `Background component 0 is (${bg.x},${bg.y}) ${bg.w}x${bg.h}, expected (0,0) ${targetW}x${targetH}.`,
      );
    }
  }

  const checkedRegions = new Set();
  const valid0x1EGroups = new Set([0x0c, 0x1c, 0x0d, 0x1d, 0x0e, 0x1e]);

  for (const c of wf.components) {
    if (c.isGroup && c.frames > 0 && c.h % c.frames !== 0) {
      warnings.push(
        `Component [${c.index}] (${c.typeName}): height ${c.h} not divisible by ${c.frames} frames.`,
      );
    }

    if (!c.isClick && c.cid !== 0x0d && c.cid !== 0x1a && c.cid !== 0x1e) {
      if (c.x + c.w > targetW || c.y + c.frameHeight > targetH) {
        warnings.push(
          `Component [${c.index}] (${c.typeName}) extends to (${c.x + c.w},${c.y + c.frameHeight}) outside ${targetW}x${targetH}.`,
        );
      }
    }

    if (!c.hasBitmap) continue;

    if (c.clt < tableEnd) {
      errors.push(
        `Component [${c.index}]: clt=${c.clt} overlaps header/table (tableEnd=${tableEnd}).`,
      );
      continue;
    }
    if (c.dat < c.clt) {
      errors.push(`Component [${c.index}]: dat=${c.dat} < clt=${c.clt}.`);
      continue;
    }
    if (c.dataEnd > nBytes) {
      errors.push(
        `Component [${c.index}]: pixel data [${c.dat}..${c.dataEnd}] exceeds file size ${nBytes}.`,
      );
      continue;
    }

    if (c.isAnalog0x1E) {
      if (!valid0x1EGroups.has(c.groupByte)) {
        errors.push(
          `Component [${c.index}] (0x1E): unexpected groupByte 0x${c.groupByte.toString(16).toUpperCase().padStart(2, "0")}.`,
        );
        continue;
      }
      const pxLen = c.dat - c.clt;
      if (pxLen % 3 !== 0) {
        errors.push(
          `Component [${c.index}] (0x1E): sparse ARGB565 length ${pxLen} not divisible by 3.`,
        );
        continue;
      }
      const key = `${c.clt}:${c.dat}`;
      if (!checkedRegions.has(key)) {
        checkedRegions.add(key);
        let running = 0;
        let rowErr = false;
        for (let r = 0; r < c.h; r++) {
          const roff = c.dat + r * 8;
          const hi = view.getUint16(roff, true);
          const lo = view.getUint16(roff + 2, true);
          const xs = view.getUint16(roff + 4, true);
          const ln = view.getUint16(roff + 6, true);
          const off = ((hi << 16) | lo) >>> 0;
          if (off !== running) {
            errors.push(
              `Component [${c.index}] (0x1E): row ${r} offset ${off} != expected ${running}.`,
            );
            rowErr = true;
            break;
          }
          if (ln > 0 && xs + ln > c.w) {
            errors.push(
              `Component [${c.index}] (0x1E): row ${r} span [${xs}..${xs + ln}) exceeds width ${c.w}.`,
            );
            rowErr = true;
            break;
          }
          running += ln * 3;
        }
        if (!rowErr && running !== pxLen) {
          errors.push(
            `Component [${c.index}] (0x1E): row table total ${running} B != sparse payload ${pxLen} B.`,
          );
        }
      }
      continue;
    }

    if (c.isDirectRgb565) {
      warnings.push(
        `Component [${c.index}] uses direct unindexed RGB565 (clt==dat).`,
      );
      continue;
    }

    if ((c.dat - c.clt) % 2 !== 0) {
      errors.push(
        `Component [${c.index}]: odd palette byte length (${c.dat - c.clt}).`,
      );
      continue;
    }

    const palCols = c.paletteColors;
    if (palCols < 1 || palCols > 256) {
      errors.push(
        `Component [${c.index}]: invalid palette color count ${palCols} (must be 1..256).`,
      );
      continue;
    }

    const key = `${c.clt}:${c.dat}`;
    if (!checkedRegions.has(key)) {
      checkedRegions.add(key);
      let maxIdx = 0;
      for (let p = c.dat; p < c.dataEnd; p++) {
        if (raw[p] > maxIdx) maxIdx = raw[p];
      }
      if (maxIdx >= palCols) {
        errors.push(
          `Component [${c.index}]: pixel index ${maxIdx} out of bounds for ${palCols}-color palette.`,
        );
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    summary: summarizeWatchface(wf),
  };
}

/**
 * Summarize parsed watchface properties for UI badges and dry-run reports.
 * @param {ReturnType<typeof parseWatchface>} wf
 */
export function summarizeWatchface(wf) {
  const sc = wf.screenConfigCode;
  const bg = wf.background;
  const scHex =
    sc !== null ? `0x${sc.toString(16).toUpperCase().padStart(2, "0")}` : null;
  return {
    fileSize: wf.raw.byteLength,
    components: wf.components.length,
    background: bg ? `${bg.w}×${bg.h} (${bg.paletteColors} colors)` : null,
    maxDataEnd: wf.maxDataEnd,
    screenConfigHex: scHex,
    screenConfigDesc: sc !== null ? SCREEN_TRAILER_DESC[sc] || "unknown" : null,
    hasSmoothHands: wf.components.some((c) => c.cid === 0x1e),
    hasAnimation: wf.components.some((c) => c.cid === 0xfd),
  };
}

/**
 * Extract 0xFB click hotspots from a parsed watchface binary.
 * @param {ReturnType<typeof parseWatchface>} wf
 */
export function extractHotspots(wf) {
  const zones = [];
  for (const c of wf.components) {
    if (c.cid === 0xfb && c.w > c.x && c.h > c.y) {
      const target =
        HOTSPOT_CODE_TO_NAME[c.groupByte] ||
        `0x${c.groupByte.toString(16).toUpperCase().padStart(2, "0")}`;
      zones.push({
        code: `0x${c.groupByte.toString(16).toUpperCase().padStart(2, "0")}`,
        target,
        label: HOTSPOT_LABELS[target] || target.replace(/_/g, " "),
        x: c.x,
        y: c.y,
        w: c.w - c.x,
        h: c.h - c.y,
      });
    }
  }
  return zones;
}

/**
 * Render a quick static 240x288 preview of any parsed .bin watchface onto an HTMLCanvasElement.
 * Used when importing custom .bin files from the iPhone Files app.
 * @param {ReturnType<typeof parseWatchface>} wf
 * @param {HTMLCanvasElement} canvas
 */
export function renderBinPreviewToCanvas(wf, canvas) {
  const W = DEFAULT_TARGET_W;
  const H = DEFAULT_TARGET_H;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const imgData = ctx.createImageData(W, H);
  const out = imgData.data;
  // Fill opaque black
  for (let i = 3; i < out.length; i += 4) out[i] = 255;

  const raw = wf.raw;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);

  const blitIndexed = (c, frameIdx = 0, transparentBlack = true) => {
    if (!c.hasBitmap || c.isAnalog0x1E || c.isAnalog0x1A) return;
    const fh = c.frameHeight;
    const yStart = frameIdx * fh;
    if (c.isDirectRgb565) {
      for (let py = 0; py < fh; py++) {
        const dy = c.y + py;
        if (dy < 0 || dy >= H) continue;
        for (let px = 0; px < c.w; px++) {
          const dx = c.x + px;
          if (dx < 0 || dx >= W) continue;
          const off = c.dat + ((yStart + py) * c.w + px) * 2;
          if (off + 1 >= raw.byteLength) continue;
          const rgb565 = view.getUint16(off, true);
          if (transparentBlack && rgb565 === 0) continue;
          const [r, g, b] = rgb565ToRgb888(rgb565);
          const di = (dy * W + dx) * 4;
          out[di] = r;
          out[di + 1] = g;
          out[di + 2] = b;
          out[di + 3] = 255;
        }
      }
      return;
    }

    const palCount = c.paletteColors;
    const palRgb = new Uint8Array(palCount * 4);
    for (let k = 0; k < palCount; k++) {
      const rgb565 = view.getUint16(c.clt + k * 2, true);
      const [r, g, b] = rgb565ToRgb888(rgb565);
      palRgb[k * 4] = r;
      palRgb[k * 4 + 1] = g;
      palRgb[k * 4 + 2] = b;
      palRgb[k * 4 + 3] = transparentBlack && rgb565 === 0 ? 0 : 255;
    }

    for (let py = 0; py < fh; py++) {
      const dy = c.y + py;
      if (dy < 0 || dy >= H) continue;
      for (let px = 0; px < c.w; px++) {
        const dx = c.x + px;
        if (dx < 0 || dx >= W) continue;
        const idx = raw[c.dat + (yStart + py) * c.w + px];
        if (idx >= palCount) continue;
        const pi = idx * 4;
        if (palRgb[pi + 3] === 0) continue;
        const di = (dy * W + dx) * 4;
        out[di] = palRgb[pi];
        out[di + 1] = palRgb[pi + 1];
        out[di + 2] = palRgb[pi + 2];
        out[di + 3] = 255;
      }
    }
  };

  // Sample digits for 10:09
  const digitCounts = new Map();
  const sampleDigits = {
    0x00: [0, 1], // 10 -> ones=0, tens=1
    0x01: [9, 0], // 09 -> ones=9, tens=0
    0x02: [4, 2], // 24
    0x03: [2, 1], // 12
    0x0b: [6, 8, 0], // 86
  };

  for (const c of wf.components) {
    if (c.index === 0 && c.cid === 0x09) {
      blitIndexed(c, 0, false);
    } else if (c.cid === 0x09 || c.cid === 0xfd || c.cid === 0x0a) {
      blitIndexed(c, 0, true);
    } else if (c.cid === 0x06 || c.cid === 0x08) {
      // Skip slot 0 if multi-language pair (render English slot)
      blitIndexed(c, 0, true);
    } else if (c.isGroup && c.frames === 10 && sampleDigits[c.cid]) {
      const n = digitCounts.get(c.cid) || 0;
      digitCounts.set(c.cid, n + 1);
      const d = sampleDigits[c.cid][n] ?? 0;
      blitIndexed(c, d, true);
    }
  }

  ctx.putImageData(imgData, 0, 0);
}
