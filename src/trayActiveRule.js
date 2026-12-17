// Rule for the solid (active) tray icon. This is intentionally independent
// from audioDeviceMatch, which binds the Macchiato HID controls to an endpoint.
// Here only the current default Windows playback endpoint is inspected.

const TRAY_ACTIVE_MODES = ["name", "type", "device", "off"]
const TRAY_ACTIVE_TYPES = [
  "headphones",
  "headset",
  "speakers",
  "lineLevel",
  "digitalAudioDisplay",
  "spdif",
  "remoteNetwork",
  "digitalPassthrough",
  "unknown"
]

function getTrayActiveRule(settings = {}) {
  const source = settings && typeof settings === "object" ? settings : {}
  const mode = TRAY_ACTIVE_MODES.includes(source.trayActiveMode)
    ? source.trayActiveMode
    : "name"
  const type = TRAY_ACTIVE_TYPES.includes(source.trayActiveType)
    ? source.trayActiveType
    : "headphones"
  const name = typeof source.trayActiveName === "string"
    ? source.trayActiveName
    : "macchiato"
  const deviceId = typeof source.trayActiveDeviceId === "string"
    ? source.trayActiveDeviceId
    : ""
  return { mode, name, type, deviceId }
}

function matchesTrayActiveRule(device, settings = {}) {
  if (!device) return false
  const rule = getTrayActiveRule(settings)

  switch (rule.mode) {
    case "off":
      return false
    case "type": {
      const formFactor = typeof device.formFactor === "string" && device.formFactor
        ? device.formFactor
        : "unknown"
      return formFactor === rule.type
    }
    case "device":
      return !!rule.deviceId && device.id === rule.deviceId
    case "name": {
      const needle = rule.name.trim().toLowerCase()
      if (!needle) return false
      return [device.displayName, device.deviceName, device.endpointName]
        .some(value => String(value || "").toLowerCase().includes(needle))
    }
    default:
      return false
  }
}

module.exports = {
  TRAY_ACTIVE_MODES,
  TRAY_ACTIVE_TYPES,
  getTrayActiveRule,
  matchesTrayActiveRule
}
