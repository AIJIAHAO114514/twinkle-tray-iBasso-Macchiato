const test = require('node:test')
const assert = require('node:assert')

const {
  TRAY_ACTIVE_MODES,
  TRAY_ACTIVE_TYPES,
  getTrayActiveRule,
  matchesTrayActiveRule
} = require('../src/trayActiveRule')

const macchiato = {
  id: 'endpoint-macchiato',
  endpointName: '耳机 (Macchiato)',
  deviceName: 'iBasso Macchiato',
  displayName: '耳机 (iBasso Macchiato)',
  formFactor: 'headphones'
}

test('default tray rule preserves the Macchiato name highlight', () => {
  assert.deepStrictEqual(getTrayActiveRule(), {
    mode: 'name',
    name: 'macchiato',
    type: 'headphones',
    deviceId: ''
  })
  assert.strictEqual(matchesTrayActiveRule(macchiato, {}), true)
  assert.strictEqual(matchesTrayActiveRule({
    displayName: 'Speakers (Realtek(R) Audio)',
    formFactor: 'speakers'
  }, {}), false)
  assert.strictEqual(matchesTrayActiveRule(null, {}), false)
})

test('name rule is case-insensitive across all friendly-name fields', () => {
  const settings = { trayActiveMode: 'name', trayActiveName: '  MACCHIATO ' }
  assert.strictEqual(matchesTrayActiveRule(macchiato, settings), true)
  assert.strictEqual(matchesTrayActiveRule({ endpointName: 'Speakers (Macchiato)' }, settings), true)
  assert.strictEqual(matchesTrayActiveRule({ deviceName: 'iBasso Macchiato' }, settings), true)
  assert.strictEqual(matchesTrayActiveRule({ displayName: '其他设备' }, settings), false)
  assert.strictEqual(matchesTrayActiveRule(macchiato, { trayActiveMode: 'name', trayActiveName: '   ' }), false)
})

test('type rule follows the Windows form factor and ignores other types', () => {
  const settings = { trayActiveMode: 'type', trayActiveType: 'headphones' }
  assert.strictEqual(matchesTrayActiveRule(macchiato, settings), true)
  assert.strictEqual(matchesTrayActiveRule({ ...macchiato, formFactor: 'speakers' }, settings), false)
  assert.strictEqual(matchesTrayActiveRule({ ...macchiato, formFactor: 'headset' }, settings), false)

  settings.trayActiveType = 'speakers'
  assert.strictEqual(matchesTrayActiveRule(macchiato, settings), false)
  assert.strictEqual(matchesTrayActiveRule({ ...macchiato, formFactor: 'speakers' }, settings), true)
})

test('missing form factor is treated as unknown type', () => {
  const settings = { trayActiveMode: 'type', trayActiveType: 'unknown' }
  assert.strictEqual(matchesTrayActiveRule({ ...macchiato, formFactor: undefined }, settings), true)
  assert.strictEqual(matchesTrayActiveRule({ ...macchiato, formFactor: '' }, settings), true)
  assert.strictEqual(matchesTrayActiveRule({ ...macchiato, formFactor: 'headphones' }, settings), false)
})

test('device rule matches only the chosen endpoint id', () => {
  const settings = { trayActiveMode: 'device', trayActiveDeviceId: macchiato.id }
  assert.strictEqual(matchesTrayActiveRule(macchiato, settings), true)
  assert.strictEqual(matchesTrayActiveRule({ ...macchiato, id: 'another-endpoint' }, settings), false)
  assert.strictEqual(matchesTrayActiveRule(macchiato, { trayActiveMode: 'device', trayActiveDeviceId: '' }), false)
})

test('off mode never lights and invalid stored values fall back safely', () => {
  assert.strictEqual(matchesTrayActiveRule(macchiato, { trayActiveMode: 'off' }), false)
  assert.deepStrictEqual(getTrayActiveRule({
    trayActiveMode: 'bogus',
    trayActiveName: 123,
    trayActiveType: 'bogus',
    trayActiveDeviceId: {}
  }), {
    mode: 'name',
    name: 'macchiato',
    type: 'headphones',
    deviceId: ''
  })
  assert.ok(TRAY_ACTIVE_MODES.includes('type'))
  assert.ok(TRAY_ACTIVE_TYPES.includes('digitalAudioDisplay'))
})
