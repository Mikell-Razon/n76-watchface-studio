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
export const DARKEST_OPAQUE_565 = 0x0841;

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
 * Decode 16-bit RGB565 integer to 8-bit RGB tuple (accurate full-range scaling).
 * @param {number} val
 * @returns {[number, number, number]}
 */
export function rgb565ToRgb888(val) {
  const r5 = (val >> 11) & 0x1f;
  const g6 = (val >> 5) & 0x3f;
  const b5 = val & 0x1f;
  return [
    Math.round((r5 * 255) / 31),
    Math.round((g6 * 255) / 63),
    Math.round((b5 * 255) / 31),
  ];
}

/**
 * Encode 8-bit RGB tuple to 16-bit RGB565 integer (matching wf_format.py).
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @returns {number}
 */
export function rgb888ToRgb565(r, g, b) {
  const cr = Math.max(0, Math.min(255, Math.round(r)));
  const cg = Math.max(0, Math.min(255, Math.round(g)));
  const cb = Math.max(0, Math.min(255, Math.round(b)));
  const r5 = Math.round((cr * 31) / 255) & 0x1f;
  const g6 = Math.round((cg * 63) / 255) & 0x3f;
  const b5 = Math.round((cb * 31) / 255) & 0x1f;
  return ((r5 << 11) | (g6 << 5) | b5) & 0xffff;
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
 * Decode a sparse 0x1E ARGB565 hand/hub component into an offscreen HTMLCanvasElement.
 * @param {Uint8Array} raw
 * @param {DataView} view
 * @param {any} comp
 */
function decodeSparse0x1ECanvas(raw, view, comp) {
  const sprite = document.createElement("canvas");
  sprite.width = comp.w;
  sprite.height = comp.h;
  const sctx = sprite.getContext("2d");
  if (!sctx) return sprite;

  const imgData = sctx.createImageData(comp.w, comp.h);
  const out = imgData.data;

  for (let row = 0; row < comp.h; row++) {
    const roff = comp.dat + row * 8;
    if (roff + 8 > raw.byteLength) break;
    const hi = view.getUint16(roff, true);
    const lo = view.getUint16(roff + 2, true);
    const xs = view.getUint16(roff + 4, true);
    const ln = view.getUint16(roff + 6, true);
    if (ln === 0) continue;
    let pOff = comp.clt + (((hi << 16) | lo) >>> 0);
    for (let dx = 0; dx < ln; dx++) {
      if (pOff + 3 > raw.byteLength) break;
      const x = xs + dx;
      if (x < comp.w) {
        const a = raw[pOff];
        const rgb565 = raw[pOff + 1] | (raw[pOff + 2] << 8);
        const [r, g, b] = rgb565ToRgb888(rgb565);
        const di = (row * comp.w + x) * 4;
        out[di] = r;
        out[di + 1] = g;
        out[di + 2] = b;
        out[di + 3] = a;
      }
      pOff += 3;
    }
  }

  sctx.putImageData(imgData, 0, 0);
  return sprite;
}

/**
 * Decode an indexed or direct-RGB565 single frame into an offscreen HTMLCanvasElement.
 */
function decodeBitmapFrameCanvas(raw, view, c, frameIdx = 0, transparentBlack = true) {
  const fh = c.frameHeight;
  const yStart = frameIdx * fh;
  const sprite = document.createElement("canvas");
  sprite.width = c.w;
  sprite.height = fh;
  const sctx = sprite.getContext("2d");
  if (!sctx) return sprite;

  const imgData = sctx.createImageData(c.w, fh);
  const out = imgData.data;

  if (c.isDirectRgb565) {
    for (let py = 0; py < fh; py++) {
      for (let px = 0; px < c.w; px++) {
        const off = c.dat + ((yStart + py) * c.w + px) * 2;
        if (off + 1 >= raw.byteLength) continue;
        const rgb565 = view.getUint16(off, true);
        if (transparentBlack && rgb565 === 0) continue;
        const [r, g, b] = rgb565ToRgb888(rgb565);
        const di = (py * c.w + px) * 4;
        out[di] = r;
        out[di + 1] = g;
        out[di + 2] = b;
        out[di + 3] = 255;
      }
    }
  } else {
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
      for (let px = 0; px < c.w; px++) {
        const idx = raw[c.dat + (yStart + py) * c.w + px];
        if (idx >= palCount) continue;
        const pi = idx * 4;
        if (palRgb[pi + 3] === 0) continue;
        const di = (py * c.w + px) * 4;
        out[di] = palRgb[pi];
        out[di + 1] = palRgb[pi + 1];
        out[di + 2] = palRgb[pi + 2];
        out[di + 3] = 255;
      }
    }
  }

  sctx.putImageData(imgData, 0, 0);
  return sprite;
}

/**
 * Render a full-fidelity 240x288 preview of any parsed .bin watchface onto an HTMLCanvasElement.
 * Mirrors `wf_build.py:render_watchface_preview` including smooth 0x1E rotated hands,
 * legacy 0x0D hands, 0x19 solid fills, digits, weekdays, battery gauges, weather, and animations.
 *
 * @param {ReturnType<typeof parseWatchface>} wf
 * @param {HTMLCanvasElement} canvas
 * @param {{
 *   hour?: number, minute?: number, second?: number,
 *   day?: number, month?: number, year?: number, weekday?: number,
 *   battery?: number, steps?: number, calories?: number, heartRate?: number,
 *   spo2?: number, distanceTenths?: number, tempC?: number, animFrame?: number
 * }} [previewState]
 */
export function renderBinPreviewToCanvas(wf, canvas, previewState = {}) {
  const W = DEFAULT_TARGET_W;
  const H = DEFAULT_TARGET_H;
  if (canvas.width !== W) canvas.width = W;
  if (canvas.height !== H) canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const st = {
    hour: previewState.hour ?? 10,
    minute: previewState.minute ?? 9,
    second: previewState.second ?? 30,
    day: previewState.day ?? 24,
    month: previewState.month ?? 12,
    year: previewState.year ?? 2026,
    weekday: previewState.weekday ?? 3, // THU
    battery: previewState.battery ?? 86,
    steps: previewState.steps ?? 7420,
    calories: previewState.calories ?? 342,
    heartRate: previewState.heartRate ?? 72,
    spo2: previewState.spo2 ?? 98,
    distanceTenths: previewState.distanceTenths ?? 52, // 5.2 km
    sleepHours: previewState.sleepHours ?? 7,
    sleepMins: previewState.sleepMins ?? 35,
    tempC: previewState.tempC ?? 24,
    animFrame: previewState.animFrame ?? 0,
  };

  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, W, H);

  const raw = wf.raw;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);

  const digitPlace = new Map();
  const multiSeen = new Map();
  let weatherIconIdx = 0;
  let weatherUnitSeen = 0;

  const hand0x0D = wf.components.filter((c) => c.cid === 0x0d);
  let drawn0x0D = false;
  const hand0x1E = wf.components.filter((c) => c.cid === 0x1e);
  let drawn0x1E = false;

  const digitAt = (val, place) => Math.floor(Math.abs(val) / 10 ** place) % 10;
  const suppressLeadingZero = (val, place, aoff) => {
    if ((aoff & 0x80) !== 0 || place === 0) return false;
    return Math.abs(val) < 10 ** place;
  };

  const draw0x0DHand = (comps16, angleDeg) => {
    if (comps16.length !== 16) return;
    const theta = ((angleDeg % 360) + 360) % 360;
    let fi = 0;
    let flipH = false;
    let flipV = false;
    if (theta <= 90) {
      fi = Math.min(15, Math.round(theta / 6));
    } else if (theta <= 180) {
      fi = Math.min(15, Math.round((180 - theta) / 6));
      flipV = true;
    } else if (theta <= 270) {
      fi = Math.min(15, Math.round((theta - 180) / 6));
      flipH = true;
      flipV = true;
    } else {
      fi = Math.min(15, Math.round((360 - theta) / 6));
      flipH = true;
    }
    const c = comps16[fi];
    const sprite = decodeBitmapFrameCanvas(raw, view, c, 0, true);
    const pivX = flipH ? c.w - c.aoff : c.aoff;
    const pivY = flipV ? c.aoff : c.h - c.aoff;

    ctx.save();
    ctx.translate(c.x - pivX + (flipH ? c.w : 0), c.y - pivY + (flipV ? c.h : 0));
    ctx.scale(flipH ? -1 : 1, flipV ? -1 : 1);
    ctx.drawImage(sprite, 0, 0);
    ctx.restore();
  };

  const draw0x1EHand = (comp, angleDeg) => {
    const sprite = decodeSparse0x1ECanvas(raw, view, comp);
    const pivX = comp.aoff;
    const pivY = comp.multiByte;
    const isHub =
      comp.groupByte === 0x1c ||
      comp.groupByte === 0x1d ||
      comp.groupByte === 0x1e;
    ctx.save();
    ctx.translate(comp.x, comp.y);
    if (!isHub && Math.abs(angleDeg) > 1e-4) {
      ctx.rotate((angleDeg * Math.PI) / 180);
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(sprite, -pivX, -pivY);
    ctx.restore();
  };

  const valMap = {
    0x00: st.hour,
    0x01: st.minute,
    0x1b: st.second,
    0x02: st.day,
    0x03: st.month,
    0x07: st.year,
    0x0b: st.battery,
    0x0e: st.steps,
    0x0f: st.calories,
    0x10: st.heartRate,
    0x11: st.spo2,
    0x14: st.distanceTenths,
  };

  for (const c of wf.components) {
    if (c.cid === 0xfb) continue;

    if (c.cid === 0x0d) {
      if (!drawn0x0D && hand0x0D.length >= 48) {
        const hrAng = ((st.hour % 12) + st.minute / 60) * 30;
        const mnAng = (st.minute + st.second / 60) * 6;
        const scAng = st.second * 6;
        draw0x0DHand(hand0x0D.slice(0, 16), hrAng);
        draw0x0DHand(hand0x0D.slice(16, 32), mnAng);
        draw0x0DHand(hand0x0D.slice(32, 48), scAng);
        drawn0x0D = true;
      }
      continue;
    }

    if (c.cid === 0x1e) {
      if (!drawn0x1E && hand0x1E.length > 0) {
        const hrAng = ((st.hour % 12) + (st.minute + st.second / 60) / 60) * 30;
        const mnAng = (st.minute + st.second / 60) * 6;
        const scAng = st.second * 6;
        const angByGrp = {
          0x0c: hrAng,
          0x1c: 0,
          0x0d: mnAng,
          0x1d: 0,
          0x0e: scAng,
          0x1e: 0,
        };
        for (const hc of hand0x1E) {
          draw0x1EHand(hc, angByGrp[hc.groupByte] ?? 0);
        }
        drawn0x1E = true;
      }
      continue;
    }

    if (c.isSolid) {
      if (c.cid === 0x16 || c.cid === 0xfa) {
        if (c.aoff === 0x20 && st.tempC < 0) {
          const [r, g, b] = rgb565ToRgb888(c.clt & 0xffff);
          ctx.fillStyle = `rgb(${r},${g},${b})`;
          ctx.fillRect(c.x, c.y, c.w, c.h);
        }
        continue;
      }
      const [r, g, b] = rgb565ToRgb888(c.clt & 0xffff);
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      ctx.fillRect(c.x, c.y, c.w, c.h);
      continue;
    }

    if (!c.hasBitmap) continue;

    const isBg = c.index === 0 && c.cid === 0x09 && c.x === 0 && c.y === 0;
    if (isBg) {
      const bgCanvas = decodeBitmapFrameCanvas(raw, view, c, 0, false);
      ctx.drawImage(bgCanvas, c.x, c.y);
      continue;
    }

    // Multi-language pair handling (draw slot 1 = English)
    const multiCount = c.isMulti ? c.multiByte & 0x7f : 1;
    if (c.isMulti && multiCount >= 2) {
      const seen = (multiSeen.get(c.cid) || 0) + 1;
      multiSeen.set(c.cid, seen);
      if (seen < multiCount) continue;
      multiSeen.set(c.cid, 0);
    }

    let frameIdx = 0;
    if (c.cid === 0x09 || c.cid === 0x0a) {
      frameIdx = 0;
    } else if (c.cid === 0xfd) {
      frameIdx = st.animFrame % Math.max(1, c.frames);
    } else if (c.cid === 0x17) {
      weatherIconIdx += 1;
      if (weatherIconIdx !== 2) continue; // sunny
      frameIdx = 0;
    } else if (c.cid === 0x06) {
      frameIdx = st.weekday % Math.max(1, c.frames);
    } else if (c.cid === 0x08) {
      frameIdx = st.hour < 12 ? 0 : 1;
    } else if (c.cid === 0x03 && c.frames === 12) {
      frameIdx = (st.month - 1) % 12;
    } else if (c.cid === 0x0b && c.frames !== 10) {
      frameIdx = Math.round((Math.max(0, Math.min(100, st.battery)) / 100) * Math.max(0, c.frames - 1));
    } else if (c.cid === 0x16 || c.cid === 0xfa) {
      const tempAbs = Math.abs(st.tempC);
      if (c.frames === 10) {
        const pl = digitPlace.get(c.cid) || 0;
        digitPlace.set(c.cid, pl + 1);
        if (pl >= 2 && tempAbs < 100) continue;
        if (pl === 1 && tempAbs < 10) continue;
        frameIdx = digitAt(tempAbs, pl);
      } else if (c.aoff === 0x80) {
        if (c.cid === 0xfa) {
          const idx = weatherUnitSeen++;
          if (idx !== 0) continue; // °C
        }
        frameIdx = 0;
      } else if (c.aoff === 0x20) {
        if (st.tempC >= 0) continue;
        frameIdx = 0;
      }
    } else if (c.cid === 0x13 && c.frames === 10) {
      const pl = digitPlace.get(c.cid) || 0;
      digitPlace.set(c.cid, pl + 1);
      const val = pl < 2 ? st.sleepHours : st.sleepMins;
      frameIdx = digitAt(val, pl % 2);
    } else if (c.frames === 10 && Object.hasOwn(valMap, c.cid)) {
      const pl = digitPlace.get(c.cid) || 0;
      digitPlace.set(c.cid, pl + 1);
      const val = valMap[c.cid];
      if (suppressLeadingZero(val, pl, c.aoff)) continue;
      frameIdx = digitAt(val, pl);
    }

    const sprite = decodeBitmapFrameCanvas(raw, view, c, Math.min(frameIdx, Math.max(0, c.frames - 1)), true);
    ctx.drawImage(sprite, c.x, c.y);
  }
}
