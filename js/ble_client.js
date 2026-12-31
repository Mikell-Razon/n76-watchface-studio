/**
 * Web Bluetooth client for N76 Pro Max (iOS Bluefy / WebBLE / Desktop Chrome).
 *
 * Implements:
 *  - Safe NUS GATT session (`6e400001` / TX `6e400002` WWR / RX `6e400003` notify)
 *  - Full 0xB0/0xAF block-by-block uploader with CRC-16/MODBUS, ACK retries & AbortSignal
 *  - Screen Wake Lock during flashing so iPhone 16 doesn't sleep mid-transfer
 *  - Mandatory pre-flash `wf_format` validation guard + guaranteed STOP packet in finally
 */

import {
  ACK_TIMEOUT_MS,
  BLOCK_SIZE,
  CMD_UPLOAD_START,
  CMD_UPLOAD_STOP,
  DEFAULT_FRAME_DATA_FAST,
  DEFAULT_FRAME_DATA_IOS,
  DEFAULT_FRAME_DELAY_FAST_MS,
  DEFAULT_FRAME_DELAY_IOS_MS,
  MAX_BLOCK_RETRIES,
  NUS_RX_CHAR_UUID,
  NUS_SERVICE_UUID,
  NUS_TX_CHAR_UUID,
  assertSafePacket,
  blockCount,
  buildBatteryRequest,
  buildBlockPackets,
  buildFindWatch,
  buildInfoRequest,
  buildNotificationPackets,
  buildSetTime,
  decodeRxPacket,
} from "./ble_protocol.js";
import { parseWatchface, toHex, validateWatchface } from "./wf_format.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Inspect browser runtime for iOS / Bluefy / Web Bluetooth capabilities.
 */
export function detectEnvironment() {
  const ua = navigator.userAgent || "";
  const isIOS =
    /iPhone|iPad|iPod/i.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const isBluefy = /Bluefy/i.test(ua);
  const isWebBLE = /WebBLE/i.test(ua);
  const hasWebBluetooth =
    typeof navigator !== "undefined" &&
    typeof navigator.bluetooth !== "undefined" &&
    typeof navigator.bluetooth.requestDevice === "function";
  const isSecure = typeof window !== "undefined" ? window.isSecureContext : true;
  const isStandalone =
    typeof window !== "undefined" &&
    (window.matchMedia?.("(display-mode: standalone)")?.matches ||
      navigator.standalone === true);

  return {
    isIOS,
    isBluefy,
    isWebBLE,
    hasWebBluetooth,
    isSecureContext: isSecure,
    isStandalone,
    isSafariWithoutBle: isIOS && !hasWebBluetooth,
    recommendedFrameData: isIOS ? DEFAULT_FRAME_DATA_IOS : DEFAULT_FRAME_DATA_FAST,
    recommendedFrameDelayMs: isIOS
      ? DEFAULT_FRAME_DELAY_IOS_MS
      : DEFAULT_FRAME_DELAY_FAST_MS,
  };
}

export class N76BleClient {
  constructor() {
    /** @type {BluetoothDevice | null} */
    this.device = null;
    /** @type {BluetoothRemoteGATTServer | null} */
    this.server = null;
    /** @type {BluetoothRemoteGATTCharacteristic | null} */
    this.txChar = null;
    /** @type {BluetoothRemoteGATTCharacteristic | null} */
    this.rxChar = null;

    this.isFlashing = false;
    this.telemetry = {
      deviceName: null,
      batteryPercent: null,
      batteryState: null,
      firmware: null,
      screenConfigHex: null,
      screenDesc: null,
    };

    /** @type {Array<(ev: {type: string, detail?: any}) => void>} */
    this._listeners = [];
    /** @type {Array<{nextIndex: number, doneFlag: number, rawHex: string}>} */
    this._ackBuffer = [];
    /** @type {((ack: {nextIndex: number, doneFlag: number, rawHex: string}) => void) | null} */
    this._ackResolver = null;
    this._writeQueue = Promise.resolve();

    this._boundOnNotify = this._onNotify.bind(this);
    this._boundOnDisconnected = this._onDisconnected.bind(this);
  }

  get connected() {
    return Boolean(this.server && this.server.connected && this.txChar && this.rxChar);
  }

  /** @param {(ev: {type: string, detail?: any}) => void} fn */
  subscribe(fn) {
    this._listeners.push(fn);
    return () => {
      this._listeners = this._listeners.filter((l) => l !== fn);
    };
  }

  _emit(type, detail) {
    for (const fn of this._listeners) {
      try {
        fn({ type, detail });
      } catch {
        // Never allow a UI subscriber error to disrupt BLE state
      }
    }
  }

  _log(level, message) {
    this._emit("log", {
      ts: new Date().toLocaleTimeString([], {
        hour12: false,
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }),
      level,
      message,
    });
  }

  /**
   * Connect to the N76 Pro Max over Web Bluetooth.
   *
   * Discovery modes:
   *  - "auto" (default):
   *      * On iOS / Bluefy: uses `acceptAllDevices: true` with `optionalServices`
   *        because Bluefy's CoreBluetooth wrapper drops devices when `filters`
   *        includes unadvertised service UUIDs (N76 ProMax advertises 0xFEE7/0x3802,
   *        NOT Nordic UART 6e400001).
   *      * On Desktop Chrome/Edge: filters by `namePrefix: "N76"` or advertised `0xFEE7`.
   *  - "all": always uses `acceptAllDevices: true`.
   *  - "nus": filters strictly by `services: [NUS_SERVICE_UUID]` so CoreBluetooth
   *    can invoke `retrieveConnectedPeripherals(withServices:)` if supported.
   *
   * @param {{ mode?: "auto" | "all" | "nus", acceptAll?: boolean }} [opts]
   */
  async connect(opts = {}) {
    const env = detectEnvironment();
    if (!env.hasWebBluetooth) {
      throw new Error(
        env.isIOS
          ? "Web Bluetooth is unavailable in iOS Safari. Open this page in Bluefy (free on App Store) to connect to your N76 Pro Max."
          : "Web Bluetooth API is not supported in this browser. Use Chrome, Edge, or Bluefy on iOS.",
      );
    }

    const mode = opts.acceptAll ? "all" : (opts.mode || "auto");
    const WEARFIT_ADV_UUID = "0000fee7-0000-1000-8000-00805f9b34fb";
    const VENDOR_ADV_UUID = "00003802-0000-1000-8000-00805f9b34fb";
    const optionalServices = [NUS_SERVICE_UUID, WEARFIT_ADV_UUID, VENDOR_ADV_UUID];

    let requestOptions;
    if (mode === "all" || (mode === "auto" && env.isIOS)) {
      requestOptions = {
        acceptAllDevices: true,
        optionalServices,
      };
    } else if (mode === "nus") {
      requestOptions = {
        filters: [{ services: [NUS_SERVICE_UUID] }],
        optionalServices,
      };
    } else {
      requestOptions = {
        filters: [
          { namePrefix: "N76" },
          { services: [WEARFIT_ADV_UUID] },
        ],
        optionalServices,
      };
    }

    this._log(
      "info",
      mode === "nus"
        ? "Scanning by Nordic UART Service UUID (6e400001)…"
        : requestOptions.acceptAllDevices
          ? "Opening BLE picker (all nearby advertising devices)…"
          : "Scanning for N76 ProMax (name/0xFEE7)…",
    );

    const device = await navigator.bluetooth.requestDevice(requestOptions);
    await this._attachDevice(device);
    return this.telemetry;
  }

  /** @param {BluetoothDevice} device */
  async _attachDevice(device) {
    if (this.device && this.device !== device) {
      this.device.removeEventListener(
        "gattserverdisconnected",
        this._boundOnDisconnected,
      );
    }
    this.device = device;
    this.device.addEventListener(
      "gattserverdisconnected",
      this._boundOnDisconnected,
    );

    this._log("info", `Connecting to ${device.name || "BLE Watch"}…`);
    const server = await device.gatt.connect();
    this.server = server;

    this._log("info", "Discovering Nordic UART Service (6e400001)…");
    const service = await server.getPrimaryService(NUS_SERVICE_UUID);
    const [txChar, rxChar] = await Promise.all([
      service.getCharacteristic(NUS_TX_CHAR_UUID),
      service.getCharacteristic(NUS_RX_CHAR_UUID),
    ]);

    this.txChar = txChar;
    this.rxChar = rxChar;

    rxChar.addEventListener("characteristicvaluechanged", this._boundOnNotify);
    await rxChar.startNotifications();

    this.telemetry.deviceName = device.name || "N76 ProMax";
    this._log(
      "ok",
      `Connected to ${this.telemetry.deviceName}. Subscribed to RX 6e400003.`,
    );
    this._emit("connection", { connected: true, telemetry: { ...this.telemetry } });

    // Allow watch connect burst to arrive, then query battery & firmware info if not received yet
    await sleep(900);
    if (this.connected && this.telemetry.batteryPercent === null) {
      await this.requestBattery().catch(() => {});
      await sleep(150);
    }
    if (this.connected && this.telemetry.firmware === null) {
      await this.requestInfo().catch(() => {});
    }
  }

  async disconnect() {
    if (this.rxChar) {
      try {
        this.rxChar.removeEventListener(
          "characteristicvaluechanged",
          this._boundOnNotify,
        );
        await this.rxChar.stopNotifications();
      } catch {
        // Ignore teardown errors if link already dropped
      }
    }
    if (this.device?.gatt?.connected) {
      this.device.gatt.disconnect();
    }
    this._cleanupState();
    this._log("info", "Disconnected from watch.");
  }

  _cleanupState() {
    this.server = null;
    this.txChar = null;
    this.rxChar = null;
    this.isFlashing = false;
    this._ackBuffer.length = 0;
    this._ackResolver = null;
    this._emit("connection", { connected: false, telemetry: { ...this.telemetry } });
  }

  _onDisconnected() {
    this._log("warn", "Watch BLE link disconnected.");
    this._cleanupState();
  }

  _onNotify(event) {
    const dv = event.target.value;
    if (!dv) return;
    const raw = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
    const copy = new Uint8Array(raw);
    const dec = decodeRxPacket(copy);

    if (dec.type === "upload_ack" && dec.decoded) {
      const ack = { ...dec.decoded, rawHex: dec.rawHex };
      if (this._ackResolver) {
        const resolve = this._ackResolver;
        this._ackResolver = null;
        resolve(ack);
      } else {
        this._ackBuffer.push(ack);
      }
      return;
    }

    if (dec.type === "battery" && dec.decoded) {
      this.telemetry.batteryPercent = dec.decoded.percent;
      this.telemetry.batteryState = dec.decoded.state;
      this._log(
        "ok",
        `RX Battery: ${dec.decoded.percent}% (${dec.decoded.state})`,
      );
      this._emit("telemetry", { ...this.telemetry });
      return;
    }

    if (dec.type === "watch_info" && dec.decoded) {
      this.telemetry.firmware = dec.decoded.firmware;
      this.telemetry.screenConfigHex = dec.decoded.screenConfigHex;
      this.telemetry.screenDesc = dec.decoded.screenDesc;
      this._log(
        "ok",
        `RX Watch Info: ${dec.decoded.firmware} · ${dec.decoded.screenDesc}`,
      );
      this._emit("telemetry", { ...this.telemetry });
      return;
    }

    this._log("rx", `RX (${copy.byteLength}B): ${dec.rawHex}`);
  }

  /**
   * Queue a safe TX write to `6e400002` using write-without-response (verified required on N76 Pro Max).
   * @param {Uint8Array} pkt
   */
  writeTx(pkt) {
    assertSafePacket(pkt);
    if (!this.connected || !this.txChar) {
      return Promise.reject(new Error("Watch is not connected."));
    }
    const tx = this.txChar;
    const run = async () => {
      if (typeof tx.writeValueWithoutResponse === "function") {
        await tx.writeValueWithoutResponse(pkt);
      } else {
        await tx.writeValue(pkt);
      }
    };
    this._writeQueue = this._writeQueue.then(run, run);
    return this._writeQueue;
  }

  async requestBattery() {
    const pkt = buildBatteryRequest("dt78");
    this._log("tx", `TX Battery query: ${toHex(pkt)}`);
    await this.writeTx(pkt);
  }

  async requestInfo() {
    const pkt = buildInfoRequest();
    this._log("tx", `TX Watch info query: ${toHex(pkt)}`);
    await this.writeTx(pkt);
  }

  async syncTime() {
    const now = new Date();
    const pkt = buildSetTime(now);
    this._log("tx", `TX Sync time (${now.toLocaleTimeString()}): ${toHex(pkt)}`);
    await this.writeTx(pkt);
  }

  async findWatch() {
    const pkt = buildFindWatch();
    this._log("tx", `TX Find watch: ${toHex(pkt)}`);
    await this.writeTx(pkt);
  }

  async sendNotification(text, iconName = "message") {
    const pkts = buildNotificationPackets(text, iconName);
    this._log(
      "tx",
      `TX Notification "${text}" (${pkts.length} packet${pkts.length > 1 ? "s" : ""})`,
    );
    for (const pkt of pkts) {
      await this.writeTx(pkt);
      if (pkts.length > 1) await sleep(20);
    }
  }

  _waitForAck(timeoutMs, signal) {
    if (this._ackBuffer.length > 0) {
      return Promise.resolve(this._ackBuffer.shift());
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        if (this._ackResolver === onAck) this._ackResolver = null;
      };
      const onAck = (ack) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(ack);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new DOMException("Upload aborted by user.", "AbortError"));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("ACK_TIMEOUT"));
      }, timeoutMs);

      this._ackResolver = onAck;
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  /**
   * Validate and flash a 240x288 Wearfit `.bin` watchface over BLE (`0xB0`/`0xAF` + CRC-16/MODBUS).
   * @param {Uint8Array} binBytes
   * @param {{
   *   frameData?: number,
   *   frameDelayMs?: number,
   *   probeBlock0Only?: boolean,
   *   onProgress?: (p: any) => void,
   *   signal?: AbortSignal
   * }} [opts]
   */
  async flashWatchface(binBytes, opts = {}) {
    if (!this.connected) {
      throw new Error("Watch is not connected. Connect to N76 ProMax first.");
    }
    if (this.isFlashing) {
      throw new Error("A watchface transfer is already in progress.");
    }

    // Mandatory hardware safety validation before sending a single byte
    const wf = parseWatchface(binBytes);
    const check = validateWatchface(wf);
    if (!check.valid) {
      throw new Error(`Safety validation blocked flash: ${check.errors.join(" ")}`);
    }

    const env = detectEnvironment();
    const frameData = Math.max(
      20,
      Math.min(168, Number(opts.frameData) || env.recommendedFrameData),
    );
    const frameDelayMs = Math.max(
      2,
      Math.min(50, Number(opts.frameDelayMs) || env.recommendedFrameDelayMs),
    );
    const probeBlock0Only = Boolean(opts.probeBlock0Only);
    const signal = opts.signal;
    const onProgress = opts.onProgress || (() => {});

    const total = binBytes.byteLength;
    const nBlocks = blockCount(total, BLOCK_SIZE);

    this.isFlashing = true;
    this._emit("flash-state", { isFlashing: true });

    // Request Screen Wake Lock so iPhone 16 stays awake during BLE transfer
    let wakeLock = null;
    try {
      if (navigator.wakeLock?.request) {
        wakeLock = await navigator.wakeLock.request("screen");
      }
    } catch {
      // Wake Lock is optional progressive enhancement
    }

    const tStart = performance.now();
    let idx = 0;
    let retries = 0;
    let totalRetries = 0;
    let completed = false;
    let aborted = false;

    try {
      this._ackBuffer.length = 0;
      this._log(
        "info",
        `Starting ${probeBlock0Only ? "Block-0 probe" : "flash"}: ${total.toLocaleString()} B · ${nBlocks} blocks · ${frameData}B payload · ${frameDelayMs}ms pacing`,
      );
      this._log("tx", `TX START ×2: ${toHex(CMD_UPLOAD_START)}`);

      await this.writeTx(CMD_UPLOAD_START);
      await sleep(50);
      await this.writeTx(CMD_UPLOAD_START);
      await sleep(150);

      while (idx < nBlocks) {
        if (signal?.aborted) {
          aborted = true;
          throw new DOMException("Upload aborted by user.", "AbortError");
        }

        // Drain stale ACKs before sending block
        this._ackBuffer.length = 0;

        const { header, frames, crc, chunkLen } = buildBlockPackets(
          binBytes,
          idx,
          frameData,
          BLOCK_SIZE,
        );

        await this.writeTx(header);
        await sleep(frameDelayMs);

        for (const frame of frames) {
          if (signal?.aborted) {
            aborted = true;
            throw new DOMException("Upload aborted by user.", "AbortError");
          }
          await this.writeTx(frame);
          await sleep(frameDelayMs);
        }

        let ack;
        try {
          ack = await this._waitForAck(ACK_TIMEOUT_MS, signal);
        } catch (err) {
          if (err?.name === "AbortError") {
            aborted = true;
            throw err;
          }
          retries += 1;
          totalRetries += 1;
          this._log(
            "warn",
            `Timeout waiting for 0xB0 ACK on block ${idx}/${nBlocks - 1} (retry ${retries}/${MAX_BLOCK_RETRIES})`,
          );
          if (retries >= MAX_BLOCK_RETRIES) {
            throw new Error(
              `No 0xB0 ACK received for block ${idx} after ${MAX_BLOCK_RETRIES} retries. Try lowering BLE Frame Size to 60B or 20B in Watch settings.`,
            );
          }
          continue;
        }

        retries = 0;
        const elapsedSec = Math.max(0.05, (performance.now() - tStart) / 1000);
        const bytesDone = Math.min(total, ack.doneFlag === 1 ? total : ack.nextIndex * BLOCK_SIZE);
        const pct = ack.doneFlag === 1 ? 100 : Math.min(99.9, (ack.nextIndex / nBlocks) * 100);
        const kbps = bytesDone / elapsedSec / 1024;
        const remBytes = Math.max(0, total - bytesDone);
        const etaSec = kbps > 0.1 ? remBytes / (kbps * 1024) : 0;
        const crcHex = `0x${crc.toString(16).toUpperCase().padStart(4, "0")}`;

        if (
          idx === 0 ||
          ack.doneFlag === 1 ||
          ack.nextIndex !== idx + 1 ||
          idx % 10 === 0 ||
          idx === nBlocks - 1
        ) {
          this._log(
            "ok",
            `ACK block ${idx}/${nBlocks - 1} (${chunkLen}B, CRC ${crcHex}) -> next=${ack.nextIndex} done=${ack.doneFlag} (${pct.toFixed(1)}%)`,
          );
        }

        onProgress({
          block: idx + 1,
          totalBlocks: nBlocks,
          pct,
          bytesSent: bytesDone,
          totalBytes: total,
          kbps,
          etaSec,
          elapsedSec,
          retries: totalRetries,
          crcHex,
          done: ack.doneFlag === 1,
        });

        if (probeBlock0Only) {
          this._log("ok", "Block-0 ACK verified! Stopping cleanly (probe mode).");
          completed = true;
          break;
        }

        if (ack.doneFlag === 1) {
          completed = true;
          break;
        }

        idx = ack.nextIndex;
      }
    } finally {
      if (this.connected) {
        this._log("tx", `TX STOP: ${toHex(CMD_UPLOAD_STOP)}`);
        try {
          await this.writeTx(CMD_UPLOAD_STOP);
          await sleep(250);
        } catch (stopErr) {
          this._log("warn", `Warning sending STOP: ${stopErr.message}`);
        }
      }
      if (wakeLock) {
        try {
          await wakeLock.release();
        } catch {
          // Ignore wake lock release error
        }
      }
      this.isFlashing = false;
      this._emit("flash-state", { isFlashing: false });
    }

    const elapsedSec = Math.max(0.05, (performance.now() - tStart) / 1000);
    const kbps = total / elapsedSec / 1024;
    if (completed && !aborted) {
      this._log(
        "ok",
        probeBlock0Only
          ? `Block-0 probe succeeded in ${elapsedSec.toFixed(1)}s.`
          : `Upload COMPLETE: ${total.toLocaleString()} B in ${elapsedSec.toFixed(1)}s (${kbps.toFixed(1)} KB/s, ${totalRetries} retries).`,
      );
    }

    return {
      completed,
      probeBlock0Only,
      elapsedSec,
      kbps,
      totalRetries,
      totalBytes: total,
    };
  }
}
