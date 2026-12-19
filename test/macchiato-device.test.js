const test = require('node:test')
const assert = require('node:assert')

const MacchiatoDevice = require('../src/MacchiatoDevice')
const { parseVolumeReport, buildSetVolumeCommand } = MacchiatoDevice

// A device instance with the HID layer replaced, so the state machine can be
// exercised without hardware.
function fakeDevice({ volume = 50, muted = false } = {}) {
  const device = new MacchiatoDevice()
  device.connected = true
  device.volume = volume
  device.muted = muted
  device._hidModule = null
  // Existing state-machine tests describe an open volume UI (periodic polling
  // active). The on-demand paths get dedicated tests below.
  device._pollingActive = true
  device.writes = []
  device._write = (buffer) => {
    device.writes.push(Array.from(buffer).slice(0, 8))
    return true
  }
  return device
}

test('parseVolumeReport reads the documented reply layout', () => {
  const report = Buffer.from([0x4b, 0x01, 0x3f, 0x08, 0x01, 0x10, 65, 65])
  assert.strictEqual(parseVolumeReport(report), 65)
})

test('parseVolumeReport falls back to scanning for the 0x10 marker', () => {
  const report = Buffer.from([0x4b, 0x80, 0x3f, 0x08, 0x42, 0x00, 0x10, 42, 0, 0])
  assert.strictEqual(parseVolumeReport(report), 42)
})

test('parseVolumeReport ignores reports without a volume', () => {
  assert.strictEqual(parseVolumeReport(Buffer.from([0x4b, 0, 0, 0, 0, 0, 0, 0])), null)
  assert.strictEqual(parseVolumeReport(Buffer.from([0x4b, 0, 0])), null)
  assert.strictEqual(parseVolumeReport(null), null)
})

test('buildSetVolumeCommand clamps and mirrors the level', () => {
  assert.deepStrictEqual(Array.from(buildSetVolumeCommand(65).slice(0, 8)), [0x4b, 0x01, 0x3f, 0x08, 0x01, 0x10, 65, 65])
  assert.strictEqual(buildSetVolumeCommand(500)[6], 100)
  assert.strictEqual(buildSetVolumeCommand(-20)[6], 0)
  assert.strictEqual(buildSetVolumeCommand('abc')[6], 0)
  assert.strictEqual(buildSetVolumeCommand(63.6)[6], 64)
})

test('mute remembers the level and unmute restores it', () => {
  const device = fakeDevice({ volume: 40 })

  assert.strictEqual(device.toggleMute(), true)
  assert.strictEqual(device.muted, true)
  assert.strictEqual(device.preMuteVolume, 40)
  assert.strictEqual(device.writes.at(-1)[6], 0)

  assert.strictEqual(device.toggleMute(), true)
  assert.strictEqual(device.muted, false)
  assert.strictEqual(device.volume, 40)
  assert.strictEqual(device.writes.at(-1)[6], 40)
})

test('setting a level clears the muted state', () => {
  const device = fakeDevice({ volume: 40 })
  device.toggleMute()
  device.setVolume(55)

  assert.strictEqual(device.muted, false)
  assert.strictEqual(device.volume, 55)
})

test('adjustVolume moves relative to the last known level', () => {
  const device = fakeDevice({ volume: 40 })
  device.adjustVolume(2)
  assert.strictEqual(device.volume, 42)

  device.adjustVolume(-10)
  assert.strictEqual(device.volume, 32)

  device.adjustVolume(-100)
  assert.strictEqual(device.volume, 0)
})

test('adjustVolume uses the fallback level before the first read', () => {
  const device = fakeDevice({ volume: null })
  device.fallbackVolume = 50

  device.adjustVolume(2)
  assert.strictEqual(device.volume, 52)
})

test('a muted device ignores its own zero reports', () => {
  const device = fakeDevice({ volume: 40 })
  device.toggleMute()
  device._lastWriteAt = 0

  let changes = 0
  device.on('change', () => changes++)

  device._handleReport(Buffer.from([0x4b, 0x01, 0x3f, 0x08, 0x01, 0x10, 0, 0]))
  assert.strictEqual(device.muted, true)
  assert.strictEqual(changes, 0)
})

test('a non-zero report while muted un-mutes and publishes the change', () => {
  const device = fakeDevice({ volume: 40 })
  device.toggleMute()
  device._lastWriteAt = 0

  let state = null
  device.on('change', (next) => { state = next })

  device._handleReport(Buffer.from([0x4b, 0x01, 0x3f, 0x08, 0x01, 0x10, 30, 30]))
  assert.strictEqual(device.muted, false)
  assert.strictEqual(device.volume, 30)
  assert.deepStrictEqual(state, device.getState())
})

test('un-muting from a report does not swallow the change when the level is unchanged', () => {
  const device = fakeDevice({ volume: 40 })
  device.toggleMute()
  device._lastWriteAt = 0

  let changes = 0
  device.on('change', () => changes++)

  // Same level as remembered: the mute flag still has to be published.
  device._handleReport(Buffer.from([0x4b, 0x01, 0x3f, 0x08, 0x01, 0x10, 40, 40]))
  assert.strictEqual(device.muted, false)
  assert.strictEqual(changes, 1)
})

test('setVolume on a disconnected device does nothing', () => {
  const device = fakeDevice({ volume: 40 })
  device.connected = false

  assert.strictEqual(device.setVolume(10), false)
  assert.strictEqual(device.volume, 40)
})

function fakeWatch() {
  return {
    starts: 0,
    stops: 0,
    callback: null,
    startWatch(callback) {
      this.starts++
      this.callback = callback
      return true
    },
    stopWatch() {
      this.stops++
      this.callback = null
      return true
    },
    fire() {
      if (this.callback) this.callback()
    }
  }
}

test('HID reads run only while requested and stop without closing the device', (t) => {
  const device = fakeDevice({ volume: 40 })
  device._pollingActive = false
  device.writes = []
  t.after(() => device._stopRefreshTimer())

  assert.strictEqual(device._refreshTimer, null)
  device.setPollingActive(true)
  assert.notStrictEqual(device._refreshTimer, null)
  assert.strictEqual(device.writes.length, 1)
  assert.strictEqual(device.writes[0][1], 0x80)

  const timer = device._refreshTimer
  device.setPollingActive(true)
  assert.strictEqual(device._refreshTimer, timer)
  assert.strictEqual(device.writes.length, 1)

  device.setPollingActive(false)
  assert.strictEqual(device._refreshTimer, null)
  assert.strictEqual(device.writes.length, 1)
  assert.strictEqual(device.connected, true)
})

test('hotplug uses device notifications, coalesces bursts and stops cleanly', async (t) => {
  const watch = fakeWatch()
  const device = new MacchiatoDevice({ deviceWatch: watch })
  let presenceChecks = 0
  device._syncPresence = () => { presenceChecks++ }
  t.after(() => device.stopWatcher())

  assert.strictEqual(device.startWatcher(), true)
  assert.strictEqual(watch.starts, 1)
  assert.strictEqual(presenceChecks, 1)
  assert.strictEqual(device._refreshTimer, null)

  watch.fire()
  watch.fire()
  watch.fire()
  assert.strictEqual(presenceChecks, 1)
  await new Promise(resolve => setTimeout(resolve, 220))
  assert.strictEqual(presenceChecks, 2)

  watch.fire()
  device.stopWatcher()
  assert.strictEqual(watch.stops, 1)
  await new Promise(resolve => setTimeout(resolve, 220))
  assert.strictEqual(presenceChecks, 2)
})

test('watcher registration failure does not silently restore timer polling', () => {
  const device = new MacchiatoDevice({
    deviceWatch: { startWatch: () => false, stopWatch: () => true }
  })
  let presenceChecks = 0
  device._syncPresence = () => { presenceChecks++ }

  assert.strictEqual(device.startWatcher(), false)
  assert.strictEqual(device._watching, false)
  assert.strictEqual(device._refreshTimer, null)
  assert.strictEqual(presenceChecks, 0)
})

test('lock suspension stops polling and watching until resumed', (t) => {
  const watch = fakeWatch()
  const device = fakeDevice({ volume: 40 })
  device._deviceWatch = watch
  device._syncPresence = () => {}
  t.after(() => {
    device._stopRefreshTimer()
    device.stopWatcher()
  })

  device.setPollingActive(true)
  assert.strictEqual(device.startWatcher(), true)
  assert.notStrictEqual(device._refreshTimer, null)

  device.suspendPolling()
  assert.strictEqual(device._refreshTimer, null)
  assert.strictEqual(device._watching, false)
  assert.strictEqual(watch.stops, 1)

  // The UI also closes while locked: unlocking must not start reads again.
  device.setPollingActive(false)
  device.resumePolling()
  assert.strictEqual(device._watching, true)
  assert.strictEqual(watch.starts, 2)
  assert.strictEqual(device._refreshTimer, null)

  device.setPollingActive(true)
  assert.notStrictEqual(device._refreshTimer, null)
})

test('relative adjustment while hidden reads the real level before writing', (t) => {
  const device = fakeDevice({ volume: 40 })
  device._pollingActive = false
  device.writes = []
  t.after(() => {
    device._clearPendingChanges()
    if (device._writeTimer) clearTimeout(device._writeTimer)
  })

  assert.strictEqual(device.adjustVolume(5), true)
  assert.strictEqual(device.adjustVolume(5), true)
  assert.strictEqual(device.volume, 40)
  assert.strictEqual(device.writes.length, 1)
  assert.strictEqual(device.writes[0][1], 0x80)

  device._handleReport(Buffer.from([0x4b, 0x01, 0x3f, 0x08, 0x01, 0x10, 70, 70]))
  assert.strictEqual(device.volume, 80)
  assert.strictEqual(device._pendingReadTimer, null)
  assert.strictEqual(device._pendingDelta, 0)
})

test('mute toggle while hidden waits for the real level before muting', (t) => {
  const device = fakeDevice({ volume: 40 })
  device._pollingActive = false
  device.writes = []
  t.after(() => {
    device._clearPendingChanges()
    if (device._writeTimer) clearTimeout(device._writeTimer)
  })

  assert.strictEqual(device.toggleMute(), true)
  assert.strictEqual(device.muted, false)
  assert.strictEqual(device.writes.length, 1)
  assert.strictEqual(device.writes[0][1], 0x80)

  device._handleReport(Buffer.from([0x4b, 0x01, 0x3f, 0x08, 0x01, 0x10, 70, 70]))
  assert.strictEqual(device.muted, true)
  assert.strictEqual(device.preMuteVolume, 70)
  assert.strictEqual(device.writes.at(-1)[6], 0)
})

test('a pending relative step is dropped instead of writing a stale level on timeout', async (t) => {
  const device = fakeDevice({ volume: 40 })
  device._pollingActive = false
  device.writes = []
  t.after(() => {
    device._clearPendingChanges()
    if (device._writeTimer) clearTimeout(device._writeTimer)
  })

  device.adjustVolume(3)
  assert.strictEqual(device.writes.length, 1)
  assert.strictEqual(device.writes[0][1], 0x80)
  await new Promise(resolve => setTimeout(resolve, 240))
  assert.strictEqual(device.volume, 40)
  assert.strictEqual(device.writes.length, 1)
  assert.strictEqual(device._pendingReadTimer, null)
  assert.strictEqual(device._pendingDelta, 0)
  assert.strictEqual(device._writeTimer, null)
})

test('a stale report cannot change the value of a queued volume write', async (t) => {
  const device = fakeDevice({ volume: 50 })
  t.after(() => {
    device._clearPendingChanges()
    if (device._writeTimer) clearTimeout(device._writeTimer)
  })

  assert.strictEqual(device.setVolume(80), true)
  // A reply to the previous poll arrives inside the 25ms coalescing window.
  device._handleReport(Buffer.from([0x4b, 0x01, 0x3f, 0x08, 0x01, 0x10, 65, 65]))
  assert.strictEqual(device.volume, 80)
  assert.strictEqual(device.writes.length, 0)

  await new Promise(resolve => setTimeout(resolve, 40))
  assert.strictEqual(device.volume, 80)
  assert.strictEqual(device.writes.at(-1)[6], 80)

  // A late report from before the write is ignored during the settle window.
  device._lastWriteAt = Date.now()
  device._handleReport(Buffer.from([0x4b, 0x01, 0x3f, 0x08, 0x01, 0x10, 60, 60]))
  assert.strictEqual(device.volume, 80)
})

test('a pending mute toggle is dropped if the device never answers', async (t) => {
  const device = fakeDevice({ volume: 40 })
  device._pollingActive = false
  device.writes = []
  t.after(() => {
    device._clearPendingChanges()
    if (device._writeTimer) clearTimeout(device._writeTimer)
  })

  assert.strictEqual(device.toggleMute(), true)
  assert.strictEqual(device.writes.length, 1)
  assert.strictEqual(device.writes[0][1], 0x80)
  await new Promise(resolve => setTimeout(resolve, 240))
  assert.strictEqual(device.muted, false)
  assert.strictEqual(device.writes.length, 1)
  assert.strictEqual(device._pendingToggleMute, false)
})

test('a failed unmute write keeps the muted state and reports failure', () => {
  const device = fakeDevice({ volume: 40 })
  assert.strictEqual(device.toggleMute(), true)
  device._lastWriteAt = 0
  device._write = () => false
  let changes = 0
  device.on('change', () => changes++)

  assert.strictEqual(device.toggleMute(), false)
  assert.strictEqual(device.muted, true)
  assert.strictEqual(device.volume, 40)
  assert.strictEqual(device.preMuteVolume, 40)
  assert.strictEqual(changes, 0)
})

function fakeHidModule() {
  const instance = {
    writes: [],
    readCallbacks: [],
    readCalls: 0,
    pauses: 0,
    closes: 0,
    read(callback) {
      this.readCalls++
      this.readCallbacks.push(callback)
    },
    pause() {
      this.pauses++
    },
    write(buffer) {
      this.writes.push(Array.from(buffer).slice(0, 8))
    },
    close() {
      this.closes++
    },
    emitData(buffer) {
      const callback = this.readCallbacks.shift()
      assert.ok(callback, 'expected a pending HID read')
      callback(null, buffer)
    },
    interrupt() {
      const callback = this.readCallbacks.shift()
      assert.ok(callback, 'expected a pending HID read')
      callback(new Error('read interrupted'), null)
    }
  }
  return {
    instance,
    module: {
      devices: () => [{ vendorId: 0x0661, productId: 0x0881, path: 'fake' }],
      HID: function FakeHid() { return instance }
    }
  }
}

test('opened device performs no reads until the volume UI asks for them', (t) => {
  const { instance, module } = fakeHidModule()
  const device = new MacchiatoDevice()
  device._hidModule = module
  t.after(() => {
    device.setPollingActive(false)
    device.closeHandle()
  })

  assert.strictEqual(device.open(), true)
  assert.strictEqual(device.connected, true)
  assert.strictEqual(instance.readCalls, 0)
  assert.strictEqual(instance.writes.length, 0)
  assert.strictEqual(device._refreshTimer, null)

  device.setPollingActive(true)
  assert.strictEqual(instance.readCalls, 1)
  assert.strictEqual(instance.writes.length, 1)
  assert.strictEqual(instance.writes[0][1], 0x80)

  // A report feeds the state machine and queues the next read while visible.
  instance.emitData(Buffer.from([0x4b, 0x01, 0x3f, 0x08, 0x01, 0x10, 64, 64]))
  assert.strictEqual(device.volume, 64)
  assert.strictEqual(instance.readCalls, 2)
  assert.strictEqual(instance.readCallbacks.length, 1)
})

test('closing the volume UI interrupts and stops the node-hid read loop', (t) => {
  const { instance, module } = fakeHidModule()
  const device = new MacchiatoDevice()
  device._hidModule = module
  t.after(() => {
    device.setPollingActive(false)
    device.closeHandle()
  })

  device.open()
  device.setPollingActive(true)
  assert.strictEqual(instance.readCalls, 1)

  device.setPollingActive(false)
  assert.strictEqual(instance.pauses, 1)
  assert.strictEqual(instance.writes.length, 1)
  instance.interrupt()
  assert.strictEqual(device.connected, true)
  assert.strictEqual(instance.readCallbacks.length, 0)
  assert.strictEqual(instance.writes.length, 1)
})

test('reactivating before the interrupted read unwinds restarts reading once', (t) => {
  const { instance, module } = fakeHidModule()
  const device = new MacchiatoDevice()
  device._hidModule = module
  t.after(() => {
    device.setPollingActive(false)
    device.closeHandle()
  })

  device.open()
  device.setPollingActive(true)
  device.setPollingActive(false)
  device.setPollingActive(true)
  // Still the original read in flight; the new request waits for it to unwind.
  assert.strictEqual(instance.readCalls, 1)
  assert.strictEqual(device._readActive, true)

  instance.interrupt()
  assert.strictEqual(device.connected, true)
  assert.strictEqual(instance.readCalls, 2)
  assert.strictEqual(instance.readCallbacks.length, 1)
})

test('closing a device with an in-flight read defers raw close until it unwinds', () => {
  const { instance, module } = fakeHidModule()
  const device = new MacchiatoDevice()
  device._hidModule = module
  device.open()
  device.setPollingActive(true)
  assert.strictEqual(instance.readCallbacks.length, 1)

  device.close()
  assert.strictEqual(device.connected, false)
  assert.strictEqual(instance.pauses, 1)
  assert.strictEqual(instance.closes, 0)

  instance.interrupt()
  assert.strictEqual(instance.closes, 1)
  assert.strictEqual(instance.readCallbacks.length, 0)
})

test('an idle relative adjustment starts a temporary reader and stops it after the reply', async (t) => {
  const { instance, module } = fakeHidModule()
  const device = new MacchiatoDevice()
  device._hidModule = module
  t.after(() => {
    device._clearPendingChanges()
    if (device._writeTimer) clearTimeout(device._writeTimer)
    device.setPollingActive(false)
    device.closeHandle()
  })

  device.open()
  device.setPollingActive(true)
  instance.emitData(Buffer.from([0x4b, 0x01, 0x3f, 0x08, 0x01, 0x10, 64, 64]))
  assert.strictEqual(device.volume, 64)
  device.setPollingActive(false)
  instance.interrupt() // let the cancelled background read unwind
  assert.strictEqual(device._readActive, false)
  assert.strictEqual(instance.readCallbacks.length, 0)
  instance.writes = []

  assert.strictEqual(device.adjustVolume(2), true)
  assert.strictEqual(instance.readCallbacks.length, 1)
  assert.strictEqual(instance.writes[0][1], 0x80)

  instance.emitData(Buffer.from([0x4b, 0x01, 0x3f, 0x08, 0x01, 0x10, 70, 70]))
  assert.strictEqual(device.volume, 72)
  assert.strictEqual(device._readActive, false)
  assert.strictEqual(instance.readCallbacks.length, 0)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.strictEqual(instance.writes.at(-1)[1], 0x01)
  assert.strictEqual(instance.writes.at(-1)[6], 72)
})

test('a hidden relative adjustment with no cached level reads the device before writing', async (t) => {
  const { instance, module } = fakeHidModule()
  const device = new MacchiatoDevice()
  device._hidModule = module
  t.after(() => {
    device._clearPendingChanges()
    if (device._writeTimer) clearTimeout(device._writeTimer)
    device.setPollingActive(false)
    device.closeHandle()
  })

  device.open()
  assert.strictEqual(device.volume, null)
  assert.strictEqual(device.adjustVolume(-5), true)
  assert.strictEqual(device.volume, null)
  assert.strictEqual(instance.readCallbacks.length, 1)
  assert.strictEqual(instance.writes[0][1], 0x80)

  instance.emitData(Buffer.from([0x4b, 0x01, 0x3f, 0x08, 0x01, 0x10, 70, 70]))
  assert.strictEqual(device.volume, 65)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.strictEqual(instance.writes.at(-1)[6], 65)
})
