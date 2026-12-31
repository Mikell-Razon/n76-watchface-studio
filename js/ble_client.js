/**
 * Web Bluetooth client for N76 Pro Max (iOS Bluefy / WebBLE / Desktop Chrome).
 *
 * Implements:
 *  - Safe NUS GATT session (`6e400001` / TX `6e400002` WWR / RX `6e400003` notify)
 *  - Full 0xB0/0xAF block-by-block uploader with CRC-16/MODBUS, ACK retries & AbortSignal
 *  - Clean handling of HS6621 post-final-block watch reboot (never misreports success as error)
 *  - Persistent session `BluetoothDevice` handle reuse + automatic post-flash reconnect
 *    and `navigator.bluetooth.getDevices()` restoration on supported browsers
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

const LAST_DEVICE_STORAGE_KEY = "n76_last_ble_device_v1";
const WEARFIT_ADV_UUID = "0000fee7-0000-1000-8000-00805f9b34fb";
const VENDOR_ADV_UUID = "00003802-0000-1000-8000-00805f9b34fb";
const POST_FLASH_REBOOT_WINDOW_MS = 25000;

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });

function isDisconnectError(err) {
  const msg = String(err?.message || err || "");
  return (
    msg === "DEVICE_DISCONNECTED" ||
    /disconnect|not connected|gatt|networkerror|device is gone|broken|closed/i.test(msg)
  );
}

function loadSavedDeviceMeta() {
  try {
    const raw = localStorage.getItem(LAST_DEVICE_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveDeviceMeta(device) {
  if (!device) return;
  try {
    localStorage.setItem(
      LAST_DEVICE_STORAGE_KEY,
      JSON.stringify({
        id: device.id || null,
        name: device.name || "N76 ProMax",
        savedAt: Date.now(),
      }),
    );
  } catch {}
}

/**
 * Inspect browser runtime for iOS / Bluefy / Web Bluetooth capabilities.
 */
export function detectEnvironment() {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
  const platform = typeof navigator !== "undefined" ? navigator.platform || "" : "";
  const maxTouchPoints =
    typeof navigator !== "undefined" ? navigator.maxTouchPoints || 0 : 0;

  const isIOS =
    /iPhone|iPad|iPod/i.test(ua) || (platform === "MacIntel" && maxTouchPoints > 1);
  const isBluefy = /Bluefy/i.test(ua);
  const isWebBLE = /WebBLE/i.test(ua);
  const hasWebBluetooth =
    typeof navigator !== "undefined" &&
    typeof navigator.bluetooth !== "undefined" &&
    typeof navigator.bluetooth.requestDevice === "function";
  const supportsGetDevices =
    hasWebBluetooth && typeof navigator.bluetooth.getDevices === "function";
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
    supportsGetDevices,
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
    this.isReconnecting = false;
    this.reconnectReason = null;
    this.telemetry = {
      deviceName: loadSavedDeviceMeta()?.name || null,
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
    /** @type {((err: Error) => void) | null} */
    this._ackRejector = null;
    this._writeQueue = Promise.resolve();

    this._userInitiatedDisconnect = false;
    this._lastFlashCompletedAt = 0;
    /** @type {AbortController | null} */
    this._reconnectAbort = null;
    /** @type {Promise<any> | null} */
    this._connectInFlight = null;
    this._connectInFlightIsAuto = false;

    this._boundOnNotify = this._onNotify.bind(this);
    this._boundOnDisconnected = this._onDisconnected.bind(this);
  }

  get connected() {
    return Boolean(this.server && this.server.connected && this.txChar && this.rxChar);
  }

  /** True when a live BluetoothDevice handle is retained in this tab for zero-picker reconnect. */
  get hasSessionDevice() {
    return Boolean(this.device);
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

  _emitConnectionState() {
    this._emit("connection", {
      connected: this.connected,
      reconnecting: this.isReconnecting,
      reconnectReason: this.reconnectReason,
      hasSessionDevice: this.hasSessionDevice,
      telemetry: { ...this.telemetry },
    });
  }

  /**
   * Cancel any active background auto-reconnect loop.
   */
  stopAutoReconnect() {
    if (this._reconnectAbort) {
      this._reconnectAbort.abort();
      this._reconnectAbort = null;
    }
    if (this._connectInFlightIsAuto) {
      this._connectInFlight = null;
      this._connectInFlightIsAuto = false;
    }
    if (this.isReconnecting) {
      this.isReconnecting = false;
      this.reconnectReason = null;
      this._emitConnectionState();
    }
  }

  /**
   * Silently restore a previously authorized watch on browsers that support
   * Web Bluetooth persistent permissions (`navigator.bluetooth.getDevices()`).
   *
   * On iOS Bluefy (where `getDevices()` is not implemented), this exits cleanly
   * and returns `false` without throwing.
   *
   * @param {{ silent?: boolean }} [opts]
   * @returns {Promise<boolean>}
   */
  async tryRestoreAuthorizedDevice(opts = {}) {
    const env = detectEnvironment();
    if (!env.supportsGetDevices || this.connected || this.isFlashing) {
      return false;
    }

    try {
      const devices = await navigator.bluetooth.getDevices();
      if (!Array.isArray(devices) || devices.length === 0) return false;

      const saved = loadSavedDeviceMeta();
      const match =
        (saved?.id && devices.find((d) => d.id === saved.id)) ||
        devices.find((d) => /n76/i.test(d.name || "")) ||
        (devices.length === 1 ? devices[0] : null);

      if (!match) return false;

      if (!opts.silent) {
        this._log(
          "info",
          `Found remembered watch ${match.name || "N76 ProMax"} — reconnecting…`,
        );
      }

      try {
        await this._attachDevice(match, { quietTelemetry: false });
        return true;
      } catch (directErr) {
        // On Desktop Chrome/Edge, a permitted device may need one advertisement before gatt.connect()
        if (typeof match.watchAdvertisements === "function") {
          const watchCtrl = new AbortController();
          const timer = setTimeout(() => watchCtrl.abort(), 2800);
          try {
            await new Promise((resolve, reject) => {
              const onAdv = () => {
                match.removeEventListener("advertisementreceived", onAdv);
                resolve();
              };
              const onAbort = () => {
                match.removeEventListener("advertisementreceived", onAdv);
                reject(new Error("Advertisement watch timed out"));
              };
              match.addEventListener("advertisementreceived", onAdv, { once: true });
              watchCtrl.signal.addEventListener("abort", onAbort, { once: true });
              match.watchAdvertisements({ signal: watchCtrl.signal }).catch(reject);
            });
            await this._attachDevice(match);
            return true;
          } catch {
            if (!opts.silent) {
              this._log(
                "info",
                `Remembered watch not immediately reachable (${directErr.message}).`,
              );
            }
            return false;
          } finally {
            clearTimeout(timer);
            watchCtrl.abort();
          }
        }
        if (!opts.silent) {
          this._log(
            "info",
            `Remembered watch reconnect deferred (${directErr.message}).`,
          );
        }
        return false;
      }
    } catch {
      return false;
    }
  }

  /**
   * Reconnect directly to the retained in-session `BluetoothDevice` handle
   * (`device.gatt.connect()`) — zero picker dialog, zero BLE advertisement scan,
   * and works even while iOS Settings -> Bluetooth holds the ANCS/HID link.
   *
   * @param {{ attempts?: number, retryDelayMs?: number, reason?: string }} [opts]
   */
  async reconnect(opts = {}) {
    if (this.connected) return this.telemetry;
    if (!this.device) {
      throw new Error("No watch handle saved in this session. Tap Connect Watch.");
    }

    this.stopAutoReconnect();
    this._userInitiatedDisconnect = false;

    const attempts = Math.max(1, Number(opts.attempts) || 2);
    const retryDelayMs = Math.max(500, Number(opts.retryDelayMs) || 1500);
    const target = this.device;

    let lastErr = null;
    for (let i = 0; i < attempts; i++) {
      try {
        await this._attachDevice(target);
        return this.telemetry;
      } catch (err) {
        lastErr = err;
        if (i + 1 < attempts) {
          await sleep(retryDelayMs);
        }
      }
    }
    throw lastErr || new Error("Could not reconnect to watch.");
  }

  /**
   * Run a gentle, cancellable background reconnect loop against the retained
   * `BluetoothDevice` handle (primarily while the HS6621 watch reboots for ~5–15s
   * after applying a new watchface).
   *
   * @param {{
   *   initialDelayMs?: number,
   *   retryDelayMs?: number,
   *   maxAttempts?: number,
   *   reason?: string
   * }} [opts]
   */
  startAutoReconnect(opts = {}) {
    if (!this.device || this.connected || this.isFlashing || this._userInitiatedDisconnect) {
      return;
    }

    this.stopAutoReconnect();

    const initialDelayMs = Math.max(0, Number(opts.initialDelayMs ?? 4500));
    const retryDelayMs = Math.max(1000, Number(opts.retryDelayMs ?? 3000));
    const maxAttempts = Math.max(1, Number(opts.maxAttempts ?? 10));
    const reason = opts.reason || "reconnect";
    const target = this.device;

    const ctrl = new AbortController();
    this._reconnectAbort = ctrl;
    this.isReconnecting = true;
    this.reconnectReason = reason;
    this._emitConnectionState();

    (async () => {
      try {
        if (initialDelayMs > 0) {
          await sleep(initialDelayMs, ctrl.signal);
        }

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          if (
            ctrl.signal.aborted ||
            this.connected ||
            this.isFlashing ||
            this._userInitiatedDisconnect ||
            this.device !== target
          ) {
            return;
          }

          try {
            if (attempt === 1) {
              this._log(
                "info",
                `Reconnecting to ${target.name || "N76 ProMax"}…`,
              );
            }
            await this._attachDevice(target, {
              silentConnectLog: attempt > 1,
              abortSignal: ctrl.signal,
              connectTimeoutMs: 12000,
              isAuto: true,
            });
            if (ctrl.signal.aborted) return;

            this._reconnectAbort = null;
            this.isReconnecting = false;
            this.reconnectReason = null;
            this._log(
              "ok",
              `Reconnected automatically to ${this.telemetry.deviceName}.`,
            );
            this._emitConnectionState();
            this._emit("reconnected", { reason, telemetry: { ...this.telemetry } });
            return;
          } catch (err) {
            if (ctrl.signal.aborted) return;
            if (attempt === maxAttempts) {
              this._log(
                "info",
                `Auto-reconnect paused (${err.message}). Tap Reconnect once the watch is awake.`,
              );
            }
          }

          if (attempt < maxAttempts) {
            await sleep(retryDelayMs, ctrl.signal);
          }
        }
      } catch (err) {
        if (err?.name !== "AbortError") {
          this._log("warn", `Auto-reconnect stopped: ${err.message}`);
        }
      } finally {
        if (this._reconnectAbort === ctrl) {
          this._reconnectAbort = null;
          this.isReconnecting = false;
          this.reconnectReason = null;
          this._emitConnectionState();
        }
      }
    })();
  }

  /**
   * Connect to the N76 Pro Max over Web Bluetooth.
   *
   * Order of preference when `mode === "auto"` and `!opts.forcePicker`:
   *  1. Reuse retained in-session `this.device` via `device.gatt.connect()` (instant, zero picker).
   *  2. Restore a previously permitted device via `navigator.bluetooth.getDevices()` (where supported).
   *  3. Open the Web Bluetooth device picker (`requestDevice`):
   *      * `"auto"` on iOS: `acceptAllDevices: true` + `optionalServices` (finds advertising watch).
   *      * `"nus"`: `filters: [{ services: [NUS_SERVICE_UUID] }]` + `optionalServices`
   *        (allows CoreBluetooth `retrieveConnectedPeripherals(withServices:)` on WebBLE / iOS
   *         to find an already-paired watch without touching iOS Bluetooth Settings).
   *      * `"auto"` on Desktop Chrome/Edge: filters by `namePrefix: "N76"` or `0xFEE7`.
   *
   * @param {{ mode?: "auto" | "all" | "nus", acceptAll?: boolean, forcePicker?: boolean }} [opts]
   */
  async connect(opts = {}) {
    const env = detectEnvironment();
    if (!env.hasWebBluetooth) {
      throw new Error(
        env.isIOS
          ? "Web Bluetooth is unavailable in iOS Safari. Open this page in Bluefy or WebBLE to connect to your N76 Pro Max."
          : "Web Bluetooth API is not supported in this browser. Use Chrome, Edge, Bluefy, or WebBLE.",
      );
    }

    this.stopAutoReconnect();
    this._userInitiatedDisconnect = false;

    const mode = opts.acceptAll ? "all" : opts.mode || "auto";
    const forcePicker = Boolean(opts.forcePicker);

    // Tier 1: Reuse retained in-session BluetoothDevice handle (no picker, works while paired in iOS Settings!)
    if (!forcePicker && mode === "auto" && this.device) {
      let lastDirectErr = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          if (attempt === 1) {
            this._log(
              "info",
              `Reconnecting to ${this.device.name || "N76 ProMax"} without rescanning…`,
            );
          }
          await this._attachDevice(this.device, { silentConnectLog: attempt > 1 });
          return this.telemetry;
        } catch (err) {
          lastDirectErr = err;
          if (attempt < 2) {
            await sleep(1000);
          }
        }
      }
      this._log(
        "info",
        `Saved session handle unavailable (${lastDirectErr?.message || "timeout"}); opening device picker…`,
      );
    }

    // Tier 2: Persistent Web Bluetooth permissions (`getDevices()`, where supported)
    if (!forcePicker && mode === "auto" && env.supportsGetDevices) {
      const restored = await this.tryRestoreAuthorizedDevice({ silent: false });
      if (restored) {
        return this.telemetry;
      }
    }

    // Tier 3: Standard Web Bluetooth picker
    const optionalServices = [NUS_SERVICE_UUID, WEARFIT_ADV_UUID, VENDOR_ADV_UUID];

    let requestOptions;
    if (mode === "nus") {
      requestOptions = {
        filters: [{ services: [NUS_SERVICE_UUID] }],
        optionalServices,
      };
    } else if (mode === "all" || (mode === "auto" && env.isIOS)) {
      requestOptions = {
        acceptAllDevices: true,
        optionalServices,
      };
    } else {
      requestOptions = {
        filters: [{ namePrefix: "N76" }, { services: [WEARFIT_ADV_UUID] }],
        optionalServices,
      };
    }

    this._log(
      "info",
      mode === "nus"
        ? "Looking up paired/connected watch via Nordic UART Service (6e400001)…"
        : requestOptions.acceptAllDevices
          ? "Opening BLE picker (all nearby advertising devices)…"
          : "Scanning for N76 ProMax (name/0xFEE7)…",
    );

    const device = await navigator.bluetooth.requestDevice(requestOptions);
    await this._attachDevice(device);
    return this.telemetry;
  }

  /**
   * Connect GATT, discover NUS TX/RX, subscribe to notifications, and read initial telemetry.
   * Serialized via `this._connectInFlight` to prevent overlapping CoreBluetooth connect requests.
   *
   * @param {BluetoothDevice} device
   * @param {{
   *   silentConnectLog?: boolean,
   *   quietTelemetry?: boolean,
   *   abortSignal?: AbortSignal,
   *   connectTimeoutMs?: number
   * }} [opts]
   */
  async _attachDevice(device, opts = {}) {
    if (this._connectInFlight) {
      return this._connectInFlight;
    }

    const work = (async () => {
      if (this.device && this.device !== device) {
        try {
          this.device.removeEventListener(
            "gattserverdisconnected",
            this._boundOnDisconnected,
          );
        } catch {}
      }

      this.device = device;
      // Remove first so custom WebKit/Bluefy polyfills never double-register listeners
      try {
        device.removeEventListener(
          "gattserverdisconnected",
          this._boundOnDisconnected,
        );
      } catch {}
      device.addEventListener("gattserverdisconnected", this._boundOnDisconnected);

      if (!opts.silentConnectLog) {
        this._log("info", `Connecting to ${device.name || "N76 ProMax"}…`);
      }

      const connectPromise = device.gatt.connect();
      let server;
      if (opts.abortSignal || opts.connectTimeoutMs) {
        const racers = [connectPromise];
        let timeoutId = null;
        if (opts.connectTimeoutMs) {
          racers.push(
            new Promise((_, reject) => {
              timeoutId = setTimeout(
                () => reject(new Error("Connection attempt timed out.")),
                opts.connectTimeoutMs,
              );
            }),
          );
        }
        if (opts.abortSignal) {
          racers.push(
            new Promise((_, reject) => {
              if (opts.abortSignal.aborted) {
                reject(new DOMException("Aborted", "AbortError"));
                return;
              }
              opts.abortSignal.addEventListener(
                "abort",
                () => reject(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            }),
          );
        }
        try {
          server = await Promise.race(racers);
        } catch (raceErr) {
          // Avoid unhandled rejection if the underlying CoreBluetooth connect resolves or rejects later
          connectPromise.catch(() => {});
          throw raceErr;
        } finally {
          if (timeoutId !== null) clearTimeout(timeoutId);
        }
      } else {
        server = await connectPromise;
      }

      if (opts.abortSignal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      this.server = server;

      if (!opts.silentConnectLog) {
        this._log("info", "Discovering Nordic UART Service (6e400001)…");
      }
      const service = await server.getPrimaryService(NUS_SERVICE_UUID);
      const [txChar, rxChar] = await Promise.all([
        service.getCharacteristic(NUS_TX_CHAR_UUID),
        service.getCharacteristic(NUS_RX_CHAR_UUID),
      ]);

      if (this.rxChar && this.rxChar !== rxChar) {
        try {
          this.rxChar.removeEventListener(
            "characteristicvaluechanged",
            this._boundOnNotify,
          );
        } catch {}
      }

      this.txChar = txChar;
      this.rxChar = rxChar;
      this._writeQueue = Promise.resolve();

      try {
        rxChar.removeEventListener("characteristicvaluechanged", this._boundOnNotify);
      } catch {}
      rxChar.addEventListener("characteristicvaluechanged", this._boundOnNotify);
      await rxChar.startNotifications();

      this.telemetry.deviceName = device.name || this.telemetry.deviceName || "N76 ProMax";
      saveDeviceMeta(device);

      this.isReconnecting = false;
      this.reconnectReason = null;
      this._log(
        "ok",
        `Connected to ${this.telemetry.deviceName}. Subscribed to RX 6e400003.`,
      );
      this._emitConnectionState();

      if (!opts.quietTelemetry) {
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
    })();

    this._connectInFlight = work;
    this._connectInFlightIsAuto = Boolean(opts.isAuto);
    try {
      await work;
    } finally {
      if (this._connectInFlight === work) {
        this._connectInFlight = null;
        this._connectInFlightIsAuto = false;
      }
    }
  }

  async disconnect() {
    this._userInitiatedDisconnect = true;
    this.stopAutoReconnect();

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
    this._cleanupState({ clearFlashing: true });
    this._log("info", "Disconnected from watch.");
  }

  _cleanupState({ clearFlashing = false } = {}) {
    if (this.rxChar) {
      try {
        this.rxChar.removeEventListener(
          "characteristicvaluechanged",
          this._boundOnNotify,
        );
      } catch {}
    }
    this.server = null;
    this.txChar = null;
    this.rxChar = null;
    this._writeQueue = Promise.resolve();
    if (clearFlashing) {
      this.isFlashing = false;
    }
    this._ackResolver = null;
    this._ackRejector = null;
    this._emitConnectionState();
  }

  _onDisconnected() {
    const pendingReject = this._ackRejector;
    const wasFlashing = this.isFlashing;
    const withinPostFlashWindow =
      this._lastFlashCompletedAt > 0 &&
      Date.now() - this._lastFlashCompletedAt < POST_FLASH_REBOOT_WINDOW_MS;

    this._cleanupState({ clearFlashing: false });

    // Wake up any awaiting _waitForAck immediately instead of hanging 5s
    if (pendingReject) {
      pendingReject(new Error("DEVICE_DISCONNECTED"));
    }

    if (wasFlashing) {
      // Let flashWatchface() decide whether this was an expected post-final-block reboot or a real mid-transfer drop
      return;
    }

    if (this._userInitiatedDisconnect) {
      return;
    }

    if (withinPostFlashWindow && this.device) {
      this._log(
        "info",
        "Watch rebooted to apply new watchface — reconnecting automatically…",
      );
      this.startAutoReconnect({
        initialDelayMs: 4500,
        retryDelayMs: 3000,
        maxAttempts: 10,
        reason: "post-flash",
      });
      return;
    }

    this._log("warn", "Watch BLE link disconnected.");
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
        this._ackRejector = null;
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
      if (!this.connected || this.txChar !== tx) {
        throw new Error("Watch is not connected.");
      }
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
    if (!this.connected) {
      return Promise.reject(new Error("DEVICE_DISCONNECTED"));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        if (this._ackResolver === onAck) this._ackResolver = null;
        if (this._ackRejector === onReject) this._ackRejector = null;
      };
      const onAck = (ack) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(ack);
      };
      const onReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const onAbort = () => {
        onReject(new DOMException("Upload aborted by user.", "AbortError"));
      };
      const timer = setTimeout(() => {
        onReject(new Error("ACK_TIMEOUT"));
      }, timeoutMs);

      this._ackResolver = onAck;
      this._ackRejector = onReject;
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
   *
   * Handles HS6621 watch behavior cleanly:
   *  - Once all frames of the final block (`isLast = 1`) are transmitted, the watch frequently
   *    reboots immediately to apply the new watchface and drops BLE before or right after the
   *    final `0xB0 02 ... 01` ACK arrives. That disconnect is recognized as success (`rebootedOnFinish`)
   *    and triggers automatic reconnection to the retained `BluetoothDevice` handle.
   *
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

    this.stopAutoReconnect();
    this._userInitiatedDisconnect = false;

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
    let rebootedOnFinish = false;

    const emitFinalProgress = (crcHex) => {
      const elapsedSec = Math.max(0.05, (performance.now() - tStart) / 1000);
      const kbps = total / elapsedSec / 1024;
      onProgress({
        block: nBlocks,
        totalBlocks: nBlocks,
        pct: 100,
        bytesSent: total,
        totalBytes: total,
        kbps,
        etaSec: 0,
        elapsedSec,
        retries: totalRetries,
        crcHex,
        done: true,
      });
    };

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

        const isFinalBlock = idx === nBlocks - 1;
        const { header, frames, crc, chunkLen } = buildBlockPackets(
          binBytes,
          idx,
          frameData,
          BLOCK_SIZE,
        );
        const crcHex = `0x${crc.toString(16).toUpperCase().padStart(4, "0")}`;

        let finalBlockTransmitted = false;

        try {
          await this.writeTx(header);
          await sleep(frameDelayMs);

          for (let fi = 0; fi < frames.length; fi++) {
            if (signal?.aborted) {
              aborted = true;
              throw new DOMException("Upload aborted by user.", "AbortError");
            }
            const isVeryLastFrame =
              isFinalBlock && !probeBlock0Only && fi === frames.length - 1;
            try {
              await this.writeTx(frames[fi]);
            } catch (writeErr) {
              if (isVeryLastFrame && isDisconnectError(writeErr)) {
                await sleep(250);
                if (
                  !this.connected ||
                  /disconnect|not connected/i.test(String(writeErr?.message || ""))
                ) {
                  finalBlockTransmitted = true;
                  rebootedOnFinish = true;
                  completed = true;
                  this._log(
                    "ok",
                    `Final block ${idx}/${nBlocks - 1} (${chunkLen}B, CRC ${crcHex}) sent — watch rebooted to apply watchface.`,
                  );
                  emitFinalProgress(crcHex);
                  break;
                }
              }
              throw writeErr;
            }
            await sleep(frameDelayMs);
          }
        } catch (txErr) {
          if (txErr?.name === "AbortError") {
            aborted = true;
            throw txErr;
          }
          if (isDisconnectError(txErr) || !this.connected) {
            throw new Error(
              `Watch disconnected at block ${idx + 1}/${nBlocks} (${Math.round(
                (idx / nBlocks) * 100,
              )}%). Keep the watch close and try again.`,
            );
          }
          throw txErr;
        }

        if (completed) {
          break;
        }

        if (isFinalBlock && !probeBlock0Only) {
          finalBlockTransmitted = true;
        }

        let ack;
        try {
          ack = await this._waitForAck(ACK_TIMEOUT_MS, signal);
        } catch (err) {
          if (err?.name === "AbortError") {
            aborted = true;
            throw err;
          }

          if (err?.message === "DEVICE_DISCONNECTED" || !this.connected) {
            if (finalBlockTransmitted && !probeBlock0Only && !aborted) {
              rebootedOnFinish = true;
              completed = true;
              this._log(
                "ok",
                `Final block ${idx}/${nBlocks - 1} (${chunkLen}B, CRC ${crcHex}) sent — watch rebooted to apply watchface.`,
              );
              emitFinalProgress(crcHex);
              break;
            }
            throw new Error(
              `Watch disconnected at block ${idx + 1}/${nBlocks} (${Math.round(
                (idx / nBlocks) * 100,
              )}%). Keep the watch close and try again.`,
            );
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
        const isDone = ack.doneFlag === 1 || (!probeBlock0Only && ack.nextIndex >= nBlocks);
        const bytesDone = Math.min(total, isDone ? total : ack.nextIndex * BLOCK_SIZE);
        const pct = isDone ? 100 : Math.min(99.9, (ack.nextIndex / nBlocks) * 100);
        const kbps = bytesDone / elapsedSec / 1024;
        const remBytes = Math.max(0, total - bytesDone);
        const etaSec = kbps > 0.1 ? remBytes / (kbps * 1024) : 0;

        if (
          idx === 0 ||
          isDone ||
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
          block: isDone ? nBlocks : idx + 1,
          totalBlocks: nBlocks,
          pct,
          bytesSent: bytesDone,
          totalBytes: total,
          kbps,
          etaSec,
          elapsedSec,
          retries: totalRetries,
          crcHex,
          done: isDone,
        });

        if (probeBlock0Only) {
          this._log("ok", "Block-0 ACK verified! Stopping cleanly (probe mode).");
          completed = true;
          break;
        }

        if (isDone) {
          completed = true;
          break;
        }

        idx = ack.nextIndex;
      }
    } finally {
      if (this.connected && !rebootedOnFinish) {
        this._log("tx", `TX STOP: ${toHex(CMD_UPLOAD_STOP)}`);
        try {
          await this.writeTx(CMD_UPLOAD_STOP);
          await sleep(250);
        } catch (stopErr) {
          if (completed && isDisconnectError(stopErr)) {
            rebootedOnFinish = true;
            this._log("info", "Watch disconnected while applying watchface.");
          } else {
            this._log("warn", `Warning sending STOP: ${stopErr.message}`);
          }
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
      if (completed && !aborted && !probeBlock0Only) {
        this._lastFlashCompletedAt = Date.now();
      }
      this._emit("flash-state", { isFlashing: false });
      this._emitConnectionState();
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

      // If the watch already rebooted/disconnected during finish, automatically reconnect to our retained handle
      if (!probeBlock0Only && !this.connected && this.device && !this._userInitiatedDisconnect) {
        this.startAutoReconnect({
          initialDelayMs: 4500,
          retryDelayMs: 3000,
          maxAttempts: 10,
          reason: "post-flash",
        });
      }
    }

    return {
      completed,
      rebootedOnFinish: rebootedOnFinish || !this.connected,
      probeBlock0Only,
      elapsedSec,
      kbps,
      totalRetries,
      totalBytes: total,
    };
  }
}
