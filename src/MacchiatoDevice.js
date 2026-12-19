/**
 * MacchiatoDevice.js
 *
 * Volume control for the iBasso Macchiato USB DAC over raw HID reports.
 *
 * Protocol (fixed 64-byte report, report id 0x4B):
 *   read  : 4B 80 3F 08 42 10 00 ...
 *   write : 4B 01 3F 08 01 10 <vol> <vol> 00 ...
 *   reply : contains a 0x10 marker followed by the current volume (0-100)
 *
 * Everything here is asynchronous on purpose. The previous implementation
 * blocked the Electron main process with readTimeout() calls, which stalls
 * every window and IPC handler in the app.
 */

const { EventEmitter } = require('events');

const VENDOR_ID = 0x0661;
const PRODUCT_IDS = [0x0881, 0x0882];

const REPORT_ID = 0x4B;
const REPORT_LENGTH = 64;

const READ_VOLUME_COMMAND = Buffer.from([
  REPORT_ID, 0x80, 0x3F, 0x08, 0x42, 0x10,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00
]);

// Hotplug is event-driven through Windows HID interface notifications. A
// composite device can emit several notifications for one plug/unplug, so
// coalesce them before enumerating HID devices once.
const DEVICE_CHANGE_DEBOUNCE_MS = 150;
// Only used while the volume panel/OSD is visible. Reads let the UI pick up
// manual knob turns and hardware-side changes without touching HID in the
// background for the rest of the session.
const STATE_REFRESH_INTERVAL = 3000;
const WRITE_SETTLE_MS = 250;          // ignore refreshes right after our own write
// A relative wheel step or tray mute from an idle state first asks the device
// for its real level. If the firmware never answers, fall back to the cached
// level after this short delay instead of leaving the action stuck.
const READ_REPLY_TIMEOUT_MS = 200;
// A free-spinning wheel can produce >100 ticks per second; coalescing keeps the
// DAC from queueing a write per tick while the UI still updates instantly.
const WRITE_COALESCE_MS = 25;
const MAX_WRITE_FAILURES = 3;         // transient errors must not drop the link

function buildSetVolumeCommand(volume) {
  const command = Buffer.alloc(REPORT_LENGTH);
  const value = clampVolume(volume);
  command[0] = REPORT_ID;
  command[1] = 0x01;
  command[2] = 0x3F;
  command[3] = 0x08;
  command[4] = 0x01;
  command[5] = 0x10;
  command[6] = value;
  command[7] = value;
  return command;
}

function clampVolume(volume) {
  const value = Math.round(Number(volume));
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

/**
 * Extract the volume out of a device reply.
 * The exact offset depends on the firmware revision, so prefer the position
 * used by the set command (byte 7) and only then fall back to scanning for the
 * 0x10 marker. Returns null when the report doesn't carry a volume.
 */
function parseVolumeReport(buffer) {
  if (!buffer || buffer.length < 8) return null;

  // Fast path: same layout as the set command.
  if (buffer[5] === 0x10 && buffer[6] <= 100 && buffer[6] === buffer[7]) {
    return buffer[6];
  }

  // Slow path: locate the marker, then take the byte that follows it.
  for (let i = 5; i < buffer.length - 1; i++) {
    if (buffer[i] !== 0x10) continue;
    if (buffer[i + 1] <= 100) return buffer[i + 1];
  }

  return null;
}

class MacchiatoDevice extends EventEmitter {
  constructor(options = {}) {
    super();

    this.id = options.id || null;
    this.name = options.name || 'iBasso Macchiato';

    this.hid = null;
    this.devicePath = null;
    this.connected = false;

    this.volume = null;          // null = not read yet
    this.muted = false;
    this.preMuteVolume = null;
    // Used when the firmware never answers a read request: relative changes
    // still work instead of silently doing nothing.
    this.fallbackVolume = 50;

    this._hidModule = undefined;
    this._lastWriteAt = 0;
    this._writeTimer = null;
    this._pendingWriteVolume = null;
    this._writeFailures = 0;
    this._refreshTimer = null;
    this._watchDebounceTimer = null;
    this._watching = false;
    this._pollingActive = false;
    this._pollSuspended = false;
    this._deviceWatch = options.deviceWatch;
    this._pendingDelta = 0;
    this._pendingToggleMute = false;
    this._pendingReadTimer = null;
    this._pendingReaderTemporary = false;
    this._readActive = false;
    this._pendingRead = null;

    this._unsupported = false;   // node-hid missing
  }

  get available() {
    return !this._unsupported;
  }

  getState() {
    return {
      id: this.id,
      name: this.name,
      connected: this.connected,
      volume: this.volume,
      muted: this.muted
    };
  }

  _emitChange() {
    this.emit('change', this.getState());
  }

  _loadHid() {
    if (this._hidModule !== undefined) return this._hidModule;
    try {
      this._hidModule = require('node-hid');
    } catch (e) {
      this._hidModule = null;
      this._unsupported = true;
      console.log('Macchiato: node-hid is not available, volume control disabled');
    }
    return this._hidModule;
  }

  // ── Device discovery ──────────────────────────────────────────────

  static findDevice(hid) {
    if (!hid) return null;
    try {
      return hid.devices().find(device =>
        device.vendorId === VENDOR_ID &&
        PRODUCT_IDS.includes(device.productId)
      ) || null;
    } catch (e) {
      return null;
    }
  }

  open() {
    const hid = this._loadHid();
    if (!hid) return false;

    const target = MacchiatoDevice.findDevice(hid);
    if (!target) return false;

    this.closeHandle();

    try {
      this.hid = new hid.HID(target.path);
    } catch (e) {
      console.log('Macchiato: failed to open HID device:', e.message);
      this.hid = null;
      return false;
    }

    this.devicePath = target.path;
    this.connected = true;
    this.muted = false;
    this.preMuteVolume = null;
    this.volume = null;

    this.emit('connected', this.getState());
    this._emitChange();

    this._syncRefreshTimer();
    return true;
  }

  closeHandle() {
    this._stopRefreshTimer();
    this._clearPendingChanges();
    this._readActive = false;
    if (this._writeTimer) {
      clearTimeout(this._writeTimer);
      this._writeTimer = null;
    }
    this._pendingWriteVolume = null;
    this._writeFailures = 0;
    const hid = this.hid;
    const pendingRead = this._pendingRead;
    if (hid && pendingRead) {
      // node-hid refuses to close while a read worker is still unwinding.
      // Interrupt it and let its callback close the handle once it is safe.
      pendingRead.canceled = true;
      pendingRead.closeWhenIdle = true;
      try { hid.pause(); } catch (e) { /* already gone */ }
    } else if (hid) {
      try { hid.close(); } catch (e) { /* already gone */ }
    }
    this._pendingRead = null;
    this.hid = null;
    this.devicePath = null;
  }

  close() {
    this.stopWatcher();
    this._handleDisconnect(true);
    this.removeAllListeners();
  }

  _handleDisconnect(quiet = false) {
    const wasConnected = this.connected;
    this.closeHandle();
    this.connected = false;
    this.volume = null;
    this.muted = false;
    this.preMuteVolume = null;
    if (wasConnected && !quiet) {
      this.emit('disconnected', this.getState());
    }
    if (wasConnected) this._emitChange();
  }

  // ── Hotplug watcher ──────────────────────────────────────────────

  _loadDeviceWatch() {
    if (this._deviceWatch !== undefined) return this._deviceWatch;
    try {
      this._deviceWatch = require('tt-windows-utils')?.HidDevices || null;
    } catch (e) {
      this._deviceWatch = null;
      console.log('Macchiato: could not load HID device notifications:', e.message);
    }
    return this._deviceWatch;
  }

  startWatcher() {
    if (this._watching) return true;

    const watch = this._loadDeviceWatch();
    if (!watch || typeof watch.startWatch !== 'function') {
      console.log('Macchiato: HID device notifications are unavailable');
      return false;
    }

    this._watching = true;
    try {
      if (watch.startWatch(() => this._schedulePresenceCheck()) === false) {
        this._watching = false;
        console.log('Macchiato: could not subscribe to HID device notifications');
        return false;
      }
    } catch (e) {
      this._watching = false;
      console.log('Macchiato: could not subscribe to HID device notifications:', e.message);
      return false;
    }

    // Notifications only report changes after registration, so establish the
    // initial presence once. There is no periodic fallback enumeration here.
    this._syncPresence();
    return true;
  }

  stopWatcher() {
    if (this._watchDebounceTimer) {
      clearTimeout(this._watchDebounceTimer);
      this._watchDebounceTimer = null;
    }
    if (!this._watching) return;
    this._watching = false;
    try { this._deviceWatch?.stopWatch?.(); } catch (e) { /* native module may be gone */ }
  }

  _schedulePresenceCheck() {
    if (!this._watching || this._watchDebounceTimer) return;
    this._watchDebounceTimer = setTimeout(() => {
      this._watchDebounceTimer = null;
      if (this._watching) this._syncPresence();
    }, DEVICE_CHANGE_DEBOUNCE_MS);
    if (this._watchDebounceTimer.unref) this._watchDebounceTimer.unref();
  }

  _syncPresence() {
    const hid = this._loadHid();
    if (!hid) return;
    const present = MacchiatoDevice.findDevice(hid) !== null;
    if (present && !this.connected) {
      this.open();
    } else if (!present && this.connected) {
      this._handleDisconnect();
    }
  }

  // ── Volume I/O ───────────────────────────────────────────────────

  // node-hid's convenience "data" listener polls the device every 50 ms even
  // when no report is expected. Drive its read API ourselves so the pending
  // read can be interrupted as soon as the volume UI closes, leaving no HID
  // worker running in the background.
  _issueRead() {
    if (!this._readActive || !this.hid || this._pendingRead) return;
    const hid = this.hid;
    const pendingRead = { canceled: false, closeWhenIdle: false };
    this._pendingRead = pendingRead;
    try {
      hid.read((error, data) => {
        if (this._pendingRead === pendingRead) this._pendingRead = null;
        if (pendingRead.closeWhenIdle) {
          try { hid.close(); } catch (e) { /* already closed */ }
        }
        if (pendingRead.canceled) {
          // Reactivated while the interrupted read was still unwinding.
          if (this._readActive && this.hid === hid) this._issueRead();
          return;
        }
        if (!this._readActive || this.hid !== hid) return;
        if (error) {
          this._readActive = false;
          console.log('Macchiato: HID read failed:', error.message || error);
          this._handleDisconnect();
          return;
        }
        this._handleReport(data);
        this._issueRead();
      });
    } catch (e) {
      this._pendingRead = null;
      this._readActive = false;
      console.log('Macchiato: failed to start HID read:', e.message);
      this._handleDisconnect();
    }
  }

  _startReader() {
    if (!this.hid || this._readActive) return;
    this._readActive = true;
    this._issueRead();
  }

  _stopReader() {
    const pendingRead = this._pendingRead;
    this._readActive = false;
    if (!pendingRead) return;
    pendingRead.canceled = true;
    try { this.hid?.pause?.(); } catch (e) { /* handle may be gone */ }
  }

  _write(buffer) {
    if (!this.hid) return false;
    try {
      this.hid.write(Array.from(buffer));
      this._writeFailures = 0;
      return true;
    } catch (e) {
      this._writeFailures++;
      console.log(`Macchiato: HID write failed (${this._writeFailures}/${MAX_WRITE_FAILURES}):`, e.message);
      // A single failed transfer usually means the device was busy, not unplugged.
      if (this._writeFailures >= MAX_WRITE_FAILURES) this._handleDisconnect();
      return false;
    }
  }

  // Coalesces a burst of volume changes into one transfer carrying the final
  // value. The local state is already updated, so the UI never waits.
  _queueVolumeWrite(volume = this.volume) {
    // Fix the target at queue time. Incoming reports must not change the value
    // this write ends up sending (and the pending write owns it exclusively).
    this._pendingWriteVolume = clampVolume(volume);
    if (this._writeTimer) return;
    this._writeTimer = setTimeout(() => {
      const target = this._pendingWriteVolume;
      this._writeTimer = null;
      this._pendingWriteVolume = null;
      if (this.connected && target !== null) {
        if (this._write(buildSetVolumeCommand(target))) {
          this._lastWriteAt = Date.now();
        }
      }
    }, WRITE_COALESCE_MS);
  }

  // Mute is a discrete action: it has to land now, not after the coalescing
  // window, and it must carry whatever value the user just dialled in.
  _writeVolumeNow(volume = this.volume) {
    if (this._writeTimer) {
      clearTimeout(this._writeTimer);
      this._writeTimer = null;
    }
    this._pendingWriteVolume = null;
    if (!this.connected) return false;
    const sent = this._write(buildSetVolumeCommand(volume));
    if (sent) this._lastWriteAt = Date.now();
    return sent;
  }

  _isWriteSettling() {
    return !!(this._writeTimer ||
      this._pendingWriteVolume !== null ||
      Date.now() - this._lastWriteAt < WRITE_SETTLE_MS);
  }

  refresh() {
    // Don't interleave a read with a write that just happened, or with one that
    // is still waiting for the coalescing window.
    if (this._isWriteSettling()) return;
    if (!this.connected) return;
    this._write(READ_VOLUME_COMMAND);
  }

  _canPoll() {
    return !!(this.connected && this._pollingActive && !this._pollSuspended);
  }

  _syncRefreshTimer() {
    if (!this._canPoll()) {
      this._stopRefreshTimer();
      this._stopReader();
      return;
    }
    this._startReader();
    if (this._refreshTimer) return;
    this._refreshTimer = setInterval(() => this.refresh(), STATE_REFRESH_INTERVAL);
    // Opening the volume UI should show the device's current level promptly
    // rather than waiting for the first interval. One read here also catches a
    // knob that moved while the panel was closed. A pending idle adjustment
    // has already sent its own read; do not stack a second overlapping reply.
    if (!this._pendingReadTimer) this.refresh();
  }

  _stopRefreshTimer() {
    if (this._refreshTimer) {
      clearInterval(this._refreshTimer);
      this._refreshTimer = null;
    }
  }

  _clearPendingChanges() {
    if (this._pendingReadTimer) {
      clearTimeout(this._pendingReadTimer);
      this._pendingReadTimer = null;
    }
    this._pendingDelta = 0;
    this._pendingToggleMute = false;
    this._pendingReaderTemporary = false;
  }

  // A relative change or mute toggle is only safe against a level we have
  // actually read. While the volume UI is closed the cache may be missing or
  // older than a knob turn, so ask for one on-demand report and act on its
  // reply.
  _needsFreshRead() {
    return !this._pollingActive;
  }

  _queuePendingChange(delta = 0, toggle = false) {
    if (delta !== 0) this._pendingDelta += delta;
    if (toggle) this._pendingToggleMute = true;
    if (this._pendingReadTimer) return;

    // Arm the fallback before the read so even a synchronous report cannot
    // leave a stale timer behind.
    this._pendingReadTimer = setTimeout(() => this._flushPendingChanges(), READ_REPLY_TIMEOUT_MS);
    // While the panel is closed there is normally no reader running. Start a
    // temporary one before sending READ, otherwise the device's reply has no
    // pending HID read to land in and the adjustment times out.
    this._pendingReaderTemporary = !this._pollingActive;
    this._startReader();
    this.refresh();
  }

  _flushPendingChanges() {
    this._pendingReadTimer = null;
    // A missing reply is not evidence that the cached level is still valid.
    // Never write to hardware on timeout; the UI action is simply dropped.
    this._pendingDelta = 0;
    this._pendingToggleMute = false;
    if (this._pendingReaderTemporary && !this._pollingActive) this._stopReader();
    this._pendingReaderTemporary = false;
  }

  // ── On-demand polling / lock-screen suspension ───────────────────
  // The volume UI tells us when it is visible. With it closed there is no
  // periodic HID I/O at all: hotplug arrives as a Windows notification and
  // unsolicited reports are still handled if the device sends them. While
  // visible, read on open and then every STATE_REFRESH_INTERVAL so knob turns
  // appear in the UI. Locking forces both polling and the watcher off.

  setPollingActive(active) {
    const next = !!active;
    if (this._pollingActive !== next) {
      this._pollingActive = next;
      // Opening the UI is also a cheap reconciliation point: it discovers a
      // device if notifications are unavailable, or heals a missed removal.
      if (next) this._syncPresence();
    }
    this._syncRefreshTimer();
  }

  suspendPolling() {
    if (this._pollSuspended) return;
    this._pollSuspended = true;
    this._stopRefreshTimer();
    this._stopReader();
    this.stopWatcher();
  }

  resumePolling() {
    if (!this._pollSuspended) return;
    this._pollSuspended = false;
    this.startWatcher();
    this._syncRefreshTimer();
  }

  _handleReport(buffer) {
    const volume = parseVolumeReport(buffer);
    if (volume === null) return;
    // Reports already in flight when the user writes are stale by definition.
    // Keep the optimistic value until the write window has settled, then let
    // the next poll reconcile with the device.
    if (this._isWriteSettling()) return;

    const hasPendingChange = !!this._pendingReadTimer ||
      this._pendingDelta !== 0 ||
      this._pendingToggleMute;
    if (hasPendingChange) {
      if (this._pendingReadTimer) {
        clearTimeout(this._pendingReadTimer);
        this._pendingReadTimer = null;
      }
      const delta = this._pendingDelta;
      const toggle = this._pendingToggleMute;
      this._pendingDelta = 0;
      this._pendingToggleMute = false;

      let base;
      let adoptedChange = false;
      if (this.muted && volume === 0) {
        // A muted device still reports zero. Relative control keeps using the
        // remembered level and unmutes, matching the active-UI behavior.
        base = this.volume === null ? this.fallbackVolume : this.volume;
      } else {
        if (this.muted) {
          this.muted = false;
          this.preMuteVolume = null;
          adoptedChange = true;
        }
        if (this.volume !== volume) adoptedChange = true;
        this.volume = volume;
        this.fallbackVolume = volume;
        base = volume;
      }

      if (delta !== 0) {
        this.setVolume(base + delta);
      } else if (toggle) {
        this._toggleMuteNow();
      } else if (adoptedChange) {
        this._emitChange();
      }
      if (delta !== 0 && toggle) this._toggleMuteNow();
      if (this._pendingReaderTemporary && !this._pollingActive) this._stopReader();
      this._pendingReaderTemporary = false;
      return;
    }

    if (this.muted) {
      // While muted the device reports 0; keep our remembered level instead.
      if (volume === 0) return;
      // The device left the muted state on its own (knob turned, or the mute
      // write never landed). Publish that even when the level itself did not
      // change, otherwise the tray and the panel keep showing "muted".
      this.muted = false;
      this.preMuteVolume = null;
      if (volume === this.volume) {
        this._emitChange();
        return;
      }
    }

    if (volume === this.volume) return;

    this.volume = volume;
    this.fallbackVolume = volume;
    this._emitChange();
  }

  setVolume(volume) {
    const target = clampVolume(volume);
    if (!this.connected) return false;

    this.volume = target;
    this.fallbackVolume = target;
    if (this.muted) {
      this.muted = false;
      this.preMuteVolume = null;
    }
    this._emitChange();
    this._queueVolumeWrite(target);
    return true;
  }

  adjustVolume(delta) {
    if (!this.connected) return false;
    if (this._needsFreshRead()) {
      this._queuePendingChange(delta);
      return true;
    }
    if (this.volume === null) this.refresh();
    const base = this.volume === null ? this.fallbackVolume : this.volume;
    return this.setVolume(base + delta);
  }

  toggleMute() {
    if (!this.connected) return false;
    if (this._needsFreshRead()) {
      this._queuePendingChange(0, true);
      return true;
    }
    return this._toggleMuteNow();
  }

  _toggleMuteNow() {
    if (this.muted) {
      const restore = this.preMuteVolume === null ? (this.volume || 50) : this.preMuteVolume;
      if (!this._writeVolumeNow(restore)) return false;
      this.muted = false;
      this.preMuteVolume = null;
      this.volume = restore;
      this.fallbackVolume = restore;
      this._emitChange();
      return true;
    }

    const remembered = this.volume === null ? 50 : this.volume;
    // A queued write would land after the mute and undo it.
    if (!this._writeVolumeNow(0)) return false;

    this.preMuteVolume = remembered;
    this.muted = true;
    this._emitChange();
    return true;
  }
}

module.exports = MacchiatoDevice;
module.exports.parseVolumeReport = parseVolumeReport;
module.exports.buildSetVolumeCommand = buildSetVolumeCommand;
