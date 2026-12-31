/**
 * Pure, dependency-free Wearfit / N76 Pro Max BLE packet codec & CRC-16/MODBUS.
 *
 * Bit-exact port of `ble_upload.py` and `ble_cmd.py`.
 * Verified against live N76 Pro Max (HS6621 v1.04).
 */

import { toHex } from "./wf_format.js";

export const DEFAULT_WATCH_NAME = "N76 ProMax";

// Verified Nordic UART Service (NUS) UUIDs from docs/gatt_dump.json
export const NUS_SERVICE_UUID = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
export const NUS_TX_CHAR_UUID = "6e400002-b5a3-f393-e0a9-e50e24dcca9e"; // write-without-response ONLY
export const NUS_RX_CHAR_UUID = "6e400003-b5a3-f393-e0a9-e50e24dcca9e"; // notify

// Never touch DFU OTA service
export const BLOCKED_DFU_SERVICE_UUID = "0000fe59-0000-1000-8000-00805f9b34fb";

export const BLOCK_SIZE = 1024;
export const DEFAULT_FRAME_DATA_IOS = 120; // 125B per 0xAF frame — safely under iOS CoreBluetooth 185B MTU
export const DEFAULT_FRAME_DATA_FAST = 168; // 173B per 0xAF frame — matches ble_upload.py on 517B MTU
export const DEFAULT_FRAME_DELAY_IOS_MS = 10;
export const DEFAULT_FRAME_DELAY_FAST_MS = 6;
export const ACK_TIMEOUT_MS = 5000;
export const MAX_BLOCK_RETRIES = 5;

export const CMD_UPLOAD_START = new Uint8Array([
  0xab, 0x00, 0x04, 0xff, 0x87, 0x80, 0x01,
]);
export const CMD_UPLOAD_STOP = new Uint8Array([
  0xab, 0x00, 0x04, 0xff, 0x87, 0x80, 0x00,
]);

export const SCREEN_CONFIG_TABLE = Object.freeze({
  1: "240×240 (square)",
  2: "80×160",
  3: "240×240 (square, switch)",
  4: "80×160 (switch)",
  5: "135×240",
  6: "135×240 (switch)",
  7: "240×240 (screenConfig 0x07)",
  8: "240×240 (round)",
  9: "240×288 (square, native 0x09)",
  10: "240×288 (square, switch 0x0A)",
  11: "240×288 (square, 0x0B)",
  12: "240×288 (square, switch 0x0C)",
  13: "360×360 (round, 0x0D)",
  14: "360×360 (round, switch 0x0E)",
  21: "X8Ultra (0x15 — DO NOT USE)",
});

export const BAT_STATES = Object.freeze({
  0: "Discharging",
  1: "Charging",
  2: "Fully Charged",
});

export const APP_ICONS = Object.freeze({
  message: 0x03,
  whatsapp: 0x0a,
  twitter: 0x0f,
  call: 0x01,
  instagram: 0x12,
  facebook: 0x11,
  messenger: 0x10,
  telegram: 0x18,
});

/**
 * Hard safety check: refuse OTA bootloader (0x25) or factory reset (0x23) opcodes.
 * @param {Uint8Array} pkt
 */
export function assertSafePacket(pkt) {
  if (!(pkt instanceof Uint8Array) || pkt.byteLength === 0) {
    throw new Error("Refusing to send empty BLE packet.");
  }
  if (pkt.byteLength >= 5 && pkt[0] === 0xab && pkt[3] === 0xff) {
    const cmd = pkt[4];
    if (cmd === 0x25) {
      throw new Error(
        "SAFETY BLOCK: Refusing to send OTA bootloader command (0x25).",
      );
    }
    if (cmd === 0x23) {
      throw new Error(
        "SAFETY BLOCK: Refusing to send factory reset command (0x23).",
      );
    }
  }
}

/**
 * Standard CRC-16/MODBUS (init=0xFFFF, reflected poly=0xA001).
 * Verified bit-exact against ble_upload.py & DT78-App-Android CRC16Modbus.kt:
 *   - 1024B 0x07E0 -> 0x379D
 *   - 1024B 0xF800 -> 0xB58C
 *   -  512B 0xF800 -> 0x37DF
 * @param {Uint8Array} data
 * @returns {number}
 */
export function crc16Modbus(data) {
  let crc = 0xffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i];
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
    }
  }
  return crc & 0xffff;
}

/**
 * Number of 1024-byte blocks required for `totalLen`.
 * @param {number} totalLen
 * @param {number} [blockSize]
 */
export function blockCount(totalLen, blockSize = BLOCK_SIZE) {
  return Math.ceil(totalLen / blockSize);
}

/**
 * Build the 12-byte 0xB0 block header and 0xAF data frames for one 1024-byte block.
 * @param {Uint8Array} data
 * @param {number} blockIndex
 * @param {number} [frameData]
 * @param {number} [blockSize]
 */
export function buildBlockPackets(
  data,
  blockIndex,
  frameData = DEFAULT_FRAME_DATA_IOS,
  blockSize = BLOCK_SIZE,
) {
  const total = data.byteLength;
  const totalBlocks = blockCount(total, blockSize);
  if (blockIndex < 0 || blockIndex >= totalBlocks) {
    throw new RangeError(
      `blockIndex ${blockIndex} out of range 0..${totalBlocks - 1}`,
    );
  }

  const start = blockIndex * blockSize;
  const end = Math.min(start + blockSize, total);
  const chunk = data.subarray(start, end);
  const clen = chunk.byteLength;
  const isLast = blockIndex === totalBlocks - 1 ? 1 : 0;
  const crc = crc16Modbus(chunk);

  const header = new Uint8Array([
    0xb0,
    (clen >>> 8) & 0xff,
    clen & 0xff,
    (blockIndex >>> 8) & 0xff,
    blockIndex & 0xff,
    (crc >>> 8) & 0xff,
    crc & 0xff,
    isLast,
    (total >>> 24) & 0xff,
    (total >>> 16) & 0xff,
    (total >>> 8) & 0xff,
    total & 0xff,
  ]);

  const frames = [];
  let seq = 0;
  for (let off = 0; off < clen; off += frameData) {
    const part = chunk.subarray(off, Math.min(off + frameData, clen));
    const flen = part.byteLength + 5;
    const frame = new Uint8Array(flen);
    frame[0] = 0xaf;
    frame[1] = (flen >>> 8) & 0xff;
    frame[2] = flen & 0xff;
    frame[3] = 0x00;
    frame[4] = seq & 0xff;
    frame.set(part, 5);
    frames.push(frame);
    seq += 1;
  }

  return { header, frames, crc, chunkLen: clen, isLast };
}

/**
 * Produce a zero-BLE dry-run packet & CRC verification plan matching `ble_upload.py --dry-run`.
 * @param {Uint8Array} data
 * @param {number} frameData
 */
export function buildDryRunPlan(data, frameData = DEFAULT_FRAME_DATA_IOS) {
  const total = data.byteLength;
  const nBlocks = blockCount(total);
  let totalFrames = 0;
  for (let idx = 0; idx < nBlocks; idx++) {
    const clen = Math.min(BLOCK_SIZE, total - idx * BLOCK_SIZE);
    totalFrames += Math.ceil(clen / frameData);
  }

  const sampleIndices =
    nBlocks >= 3 ? [0, 1, nBlocks - 1] : Array.from({ length: nBlocks }, (_, i) => i);

  const samples = sampleIndices.map((idx) => {
    const { header, frames, crc, chunkLen, isLast } = buildBlockPackets(
      data,
      idx,
      frameData,
    );
    return {
      blockIndex: idx,
      totalBlocks: nBlocks,
      byteStart: idx * BLOCK_SIZE,
      byteEnd: idx * BLOCK_SIZE + chunkLen,
      chunkLen,
      crcHex: `0x${crc.toString(16).toUpperCase().padStart(4, "0")}`,
      isLast,
      frameCount: frames.length,
      headerHex: toHex(header),
      firstFrameHeadHex: toHex(frames[0].subarray(0, Math.min(13, frames[0].length))),
      firstFrameLen: frames[0].byteLength,
    };
  });

  return {
    payloadBytes: total,
    blockSize: BLOCK_SIZE,
    blockCount: nBlocks,
    lastBlockBytes: total - (nBlocks - 1) * BLOCK_SIZE,
    frameDataBytes: frameData,
    frameWireBytes: frameData + 5,
    totalFrames,
    totalBleWrites: 2 + nBlocks + totalFrames + 1,
    startHex: toHex(CMD_UPLOAD_START),
    stopHex: toHex(CMD_UPLOAD_STOP),
    samples,
  };
}

/** @returns {Uint8Array} */
export function buildBatteryRequest(variant = "dt78") {
  if (variant === "short") {
    return new Uint8Array([0xab, 0x00, 0x03, 0xff, 0x91, 0x80]);
  }
  return new Uint8Array([0xab, 0x00, 0x04, 0xff, 0x91, 0x80, 0x01]);
}

/** @returns {Uint8Array} */
export function buildInfoRequest() {
  return new Uint8Array([0xab, 0x00, 0x03, 0xff, 0x92, 0x80]);
}

/** @returns {Uint8Array} */
export function buildFindWatch() {
  return new Uint8Array([0xab, 0x00, 0x03, 0xff, 0x71, 0x80]);
}

/**
 * Sync watch clock to current iPhone local time.
 * @param {Date} [date]
 * @returns {Uint8Array}
 */
export function buildSetTime(date = new Date()) {
  const year = date.getFullYear();
  return new Uint8Array([
    0xab,
    0x00,
    0x0b,
    0xff,
    0x93,
    0x80,
    0x00,
    Math.floor(year / 256) & 0xff,
    year % 256,
    date.getMonth() + 1,
    date.getDate(),
    date.getHours(),
    date.getMinutes(),
    date.getSeconds(),
  ]);
}

/**
 * Build single- or multi-packet watch notification frames (max 125 UTF-8 bytes).
 * @param {string} text
 * @param {string} [iconName]
 * @returns {Uint8Array[]}
 */
export function buildNotificationPackets(text, iconName = "message") {
  const icon = APP_ICONS[String(iconName || "message").toLowerCase()] ?? 0x03;
  const enc = new TextEncoder();
  let raw = enc.encode(String(text || ""));
  if (raw.byteLength > 125) {
    const truncated = new Uint8Array(125);
    truncated.set(raw.subarray(0, 124), 0);
    truncated[124] = 0x5f; // '_'
    raw = truncated;
  }

  const hdr = new Uint8Array([
    0xab,
    0x00,
    raw.byteLength + 5,
    0xff,
    0x72,
    0x80,
    icon,
    0x02,
  ]);

  if (raw.byteLength <= 12) {
    const pkt = new Uint8Array(hdr.byteLength + raw.byteLength);
    pkt.set(hdr, 0);
    pkt.set(raw, hdr.byteLength);
    return [pkt];
  }

  const packets = [];
  const first = new Uint8Array(hdr.byteLength + 12);
  first.set(hdr, 0);
  first.set(raw.subarray(0, 12), hdr.byteLength);
  packets.push(first);

  const rem = raw.subarray(12);
  let seq = 0;
  for (let i = 0; i < rem.byteLength; i += 19) {
    const slice = rem.subarray(i, Math.min(i + 19, rem.byteLength));
    const cont = new Uint8Array(1 + slice.byteLength);
    cont[0] = seq & 0xff;
    cont.set(slice, 1);
    packets.push(cont);
    seq += 1;
  }
  return packets;
}

/**
 * Decode an incoming notification packet from NUS RX characteristic `6e400003`.
 * @param {Uint8Array} data
 */
export function decodeRxPacket(data) {
  const info = {
    rawHex: toHex(data),
    len: data.byteLength,
    type: "raw",
    decoded: null,
  };

  // Watchface block ACK: b0 02 <next_hi> <next_lo> <done>
  if (data.byteLength >= 5 && data[0] === 0xb0 && data[1] === 0x02) {
    info.type = "upload_ack";
    info.decoded = {
      nextIndex: (data[2] << 8) | data[3],
      doneFlag: data[4],
    };
    return info;
  }

  if (data.byteLength >= 6 && data[0] === 0xab && data[3] === 0xff) {
    const cmd = data[4];
    const sub = data[5];

    // Battery: ab 00 05 ff 91 80 <state> <pct>
    if (cmd === 0x91 && data.byteLength >= 8) {
      info.type = "battery";
      info.decoded = {
        stateCode: data[6],
        state: BAT_STATES[data[6]] || `State(${data[6]})`,
        percent: data[7],
      };
      return info;
    }

    // Watch Info: ab 00 11 ff 92 c0 <maj> <min> ... <byte18=screenConfig>
    if (cmd === 0x92 && data.byteLength >= 19) {
      const maj = data[6];
      const min = data[7];
      const screenCode = data[18];
      info.type = "watch_info";
      info.decoded = {
        firmware: `v${maj}.${String(min).padStart(2, "0")}`,
        hwByte: `0x${data[17].toString(16).toUpperCase().padStart(2, "0")}`,
        screenConfigCode: screenCode,
        screenConfigHex: `0x${screenCode.toString(16).toUpperCase().padStart(2, "0")}`,
        screenDesc:
          SCREEN_CONFIG_TABLE[screenCode] ||
          `Unknown (0x${screenCode.toString(16).toUpperCase().padStart(2, "0")})`,
        sub: `0x${sub.toString(16).toUpperCase().padStart(2, "0")}`,
      };
      return info;
    }

    info.type = `cmd_0x${cmd.toString(16).toUpperCase().padStart(2, "0")}`;
  }

  return info;
}
