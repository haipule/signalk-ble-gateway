'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const crypto = require('node:crypto')
const createPlugin = require('../index')
const { alarmDelta, measurementDelta } = require('../index')

// Encrypted battery monitor (0x02) advertisement with the given alarm bits.
function batteryMonitorAdvertisement(keyHex, mac, alarmReason, nonce) {
  const clear = Buffer.alloc(16)
  clear.writeUInt16LE(0xffff, 0)
  clear.writeInt16LE(1333, 2)
  clear.writeUInt16LE(alarmReason, 4)
  const key = Buffer.from(keyHex, 'hex')
  const counter = Buffer.alloc(16)
  counter.writeUInt16LE(nonce, 0)
  const cipher = crypto.createCipheriv('aes-128-ctr', key, counter)
  const encrypted = Buffer.concat([cipher.update(clear), cipher.final()])
  const header = Buffer.from([0x10, 0x00, 0x89, 0xa3, 0x02, 0, 0, key[0]])
  header.writeUInt16LE(nonce, 5)
  return { mac, manufacturerData: { 737: Buffer.concat([header, encrypted]).toString('hex') } }
}

function harness() {
  const app = new EventEmitter()
  const statuses = []
  app.setPluginStatus = value => statuses.push(value)
  app.setPluginError = value => statuses.push(value)
  app.handleMessage = () => {}
  const advertisementCallbacks = new Map()
  app.bleApi = {
    onAdvertisement: (pluginId, callback) => {
      advertisementCallbacks.set(pluginId, callback)
      return () => advertisementCallbacks.delete(pluginId)
    }
  }
  const routes = new Map()
  const router = { get: (path, handler) => routes.set(path, handler) }
  const plugin = createPlugin(app)
  plugin.registerWithRouter(router)
  return { app, plugin, routes, statuses, advertisementCallbacks }
}

function responseRecorder() {
  return {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return this }
  }
}

test('subscribes and unsubscribes through the official BLE API', () => {
  const instance = harness()
  instance.plugin.start({ devices: [] })
  assert.equal(instance.advertisementCallbacks.has(instance.plugin.id), true)
  instance.plugin.stop()
  assert.equal(instance.advertisementCallbacks.size, 0)
})

test('reports a clear error when the BLE API is unavailable', () => {
  const instance = harness()
  delete instance.app.bleApi
  instance.plugin.start({ devices: [] })
  assert.match(instance.statuses.at(-1), /requires.*PR #2588/i)
  assert.equal(instance.advertisementCallbacks.size, 0)
})

test('status route masks configured keys', () => {
  const instance = harness()
  const key = '00112233445566778899AABBCCDDEEFF'
  instance.plugin.start({ devices: [{
    id: 'house', name: 'House', mac: 'AA:BB:CC:DD:EE:FF',
    advertisementKey: key
  }] })
  const response = responseRecorder()
  instance.routes.get('/status')({}, response)

  assert.equal(response.statusCode, 200)
  assert.equal(response.body.devices[0].key_configured, true)
  assert.equal(JSON.stringify(response.body).includes(key), false)
})

for (const [model, record_type] of [['BMV/SmartShunt', 0x02], ['Lynx', 0x0a]]) {
  test(`${model} publishes capacity in Signal K units and omits unavailable values`, () => {
    function capacity(percent, seconds, ah) {
      const delta = measurementDelta({ id: 'house' }, {
        record_type,
        measurements: { state_of_charge_percent: percent, time_to_go_s: seconds, consumed_ah: ah }
      })
      const prefix = 'electrical.batteries.house.capacity.'
      return Object.fromEntries(delta.updates[0].values
        .filter(({ path }) => path.startsWith(prefix))
        .map(({ path, value }) => [path.slice(prefix.length), value]))
    }

    const expected = { stateOfCharge: 0.5, timeRemaining: 5400 }
    const zero = { stateOfCharge: 0, timeRemaining: 0 }
    const lynx = record_type === 0x0a
    const field = lynx ? 'consumedCharge' : 'dischargeSinceFull'
    expected[field] = lynx ? -3600 : 3600
    zero[field] = 0
    assert.deepEqual(capacity(null, null, -42.1), { [field]: lynx ? -151560 : 151560 })
    assert.deepEqual(capacity(50, 5400, -1), expected)
    assert.deepEqual(capacity(0, 0, -0), zero)
    assert.deepEqual(capacity(null, null, null), {})
    assert.deepEqual(capacity(), {})
  })
}

test('preserves the Lynx consumed charge sign and supplies coulomb metadata', () => {
  const update = measurementDelta({ id: 'lynx' }, {
    record_type: 0x0a, measurements: { consumed_ah: -75.2 }
  }).updates[0]
  const path = 'electrical.batteries.lynx.capacity.consumedCharge'
  assert.deepEqual(update.values, [{ path, value: -270720 }])
  assert.equal(update.meta[0].path, path)
  assert.equal(update.meta[0].value.units, 'C')
})

test('publishes Lynx measurements on battery paths', () => {
  const delta = measurementDelta({ id: 'house' }, {
    record_type: 0x0a,
    measurements: {
      battery_voltage_v: 13.29,
      battery_current_a: 8.7,
      state_of_charge_percent: 67.1,
      time_to_go_s: 90000,
      temperature_c: 32
    }
  })

  assert.deepEqual(delta.updates[0].values, [
    { path: 'electrical.batteries.house.voltage', value: 13.29 },
    { path: 'electrical.batteries.house.current', value: 8.7 },
    { path: 'electrical.batteries.house.capacity.stateOfCharge', value: 0.671 },
    { path: 'electrical.batteries.house.capacity.timeRemaining', value: 90000 },
    { path: 'electrical.batteries.house.temperature', value: 305.15 }
  ])
})

test('publishes Orion output and input measurements on charger paths', () => {
  const delta = measurementDelta({ id: 'orionSt' }, {
    record_type: 0x0f,
    measurements: {
      output_voltage_v: 13.57,
      output_current_a: 48.8,
      input_voltage_v: 13.88,
      input_current_a: 48.8,
      state: 3,
      state_name: 'bulk',
      error: 0,
      error_name: 'no_error',
      off_reason: 0
    }
  })

  assert.deepEqual(delta.updates[0].values, [
    { path: 'electrical.chargers.orionSt.voltage', value: 13.57 },
    { path: 'electrical.chargers.orionSt.current', value: 48.8 },
    { path: 'electrical.chargers.orionSt.inputVoltage', value: 13.88 },
    { path: 'electrical.chargers.orionSt.inputCurrent', value: 48.8 },
    { path: 'electrical.chargers.orionSt.chargingMode', value: 'bulk' },
    { path: 'electrical.chargers.orionSt.chargerState', value: 'bulk' },
    { path: 'electrical.chargers.orionSt.chargerError', value: 'no_error' },
    { path: 'electrical.chargers.orionSt.offReason', value: 'none' }
  ])
})

test('publishes Solar Charger measurements on solar paths', () => {
  const delta = measurementDelta({ id: 'mppt' }, {
    record_type: 0x01,
    measurements: {
      battery_voltage_v: 13.48,
      battery_charging_current_a: 3.6,
      solar_power_w: 50,
      yield_today_j: 3348000,
      external_device_load_a: 2,
      charge_state: 'float',
      charger_error: 'no_error'
    }
  })

  assert.deepEqual(delta.updates[0].values, [
    { path: 'electrical.solar.mppt.voltage', value: 13.48 },
    { path: 'electrical.solar.mppt.current', value: 3.6 },
    { path: 'electrical.solar.mppt.power', value: 48.53 },
    { path: 'electrical.solar.mppt.panelPower', value: 50 },
    { path: 'electrical.solar.mppt.yieldToday', value: 3348000 },
    { path: 'electrical.solar.mppt.loadCurrent', value: 2 },
    { path: 'electrical.solar.mppt.chargingMode', value: 'float' },
    { path: 'electrical.solar.mppt.chargerState', value: 'float' },
    { path: 'electrical.solar.mppt.chargerError', value: 'no_error' }
  ])
  assert.deepEqual(delta.updates[0].meta, [{
    path: 'electrical.solar.mppt.power',
    value: { units: 'W', description: 'DC power, voltage × current' }
  }])
})

test('publishes SmartShunt power from voltage and current', () => {
  const powerOf = measurements => measurementDelta({ id: 'house' }, {
    record_type: 0x02, measurements
  }).updates[0].values.find(({ path }) => path === 'electrical.batteries.house.power')?.value

  // 13.81 × 4.535 is 62.628350000000005 in floating point.
  assert.equal(powerOf({ battery_voltage_v: 13.81, battery_current_a: 4.535 }), 62.63)
  assert.equal(powerOf({ battery_voltage_v: 13.33, battery_current_a: -11.03 }), -147.03)
  assert.equal(powerOf({ battery_voltage_v: 12.8, battery_current_a: 0 }), 0)
  assert.equal(powerOf({ battery_voltage_v: 12.8, battery_current_a: null }), undefined)
  assert.equal(powerOf({ battery_voltage_v: null, battery_current_a: 4.2 }), undefined)
})

test('omits power metadata when no power is published', () => {
  const update = measurementDelta({ id: 'house' }, {
    record_type: 0x02, measurements: { battery_voltage_v: 12.8 }
  }).updates[0]
  assert.equal(update.meta, undefined)
})

// Signal K enumerates chargingMode; the VE.Direct state goes to chargerState.
test('maps VE.Direct states onto the Signal K chargingMode vocabulary', () => {
  const modeFor = state => {
    const delta = measurementDelta({ id: 'mppt' }, {
      record_type: 0x01,
      measurements: { charge_state: state }
    })
    const values = delta.updates[0].values
    return {
      mode: values.find(v => v.path.endsWith('.chargingMode'))?.value,
      state: values.find(v => v.path.endsWith('.chargerState'))?.value
    }
  }

  assert.deepEqual(modeFor('absorption'), { mode: 'acceptance', state: 'absorption' })
  assert.deepEqual(modeFor('bulk'), { mode: 'bulk', state: 'bulk' })
  assert.deepEqual(modeFor('float'), { mode: 'float', state: 'float' })
  assert.deepEqual(modeFor('equalize_manual'), { mode: 'equalize', state: 'equalize_manual' })
  // No Signal K equivalent: fall back to the permitted 'other'.
  assert.deepEqual(modeFor('external_control'), { mode: 'other', state: 'external_control' })
  assert.deepEqual(modeFor('off'), { mode: 'other', state: 'off' })
  assert.deepEqual(modeFor('unknown_99'), { mode: 'other', state: 'unknown_99' })
  assert.deepEqual(modeFor(null), { mode: undefined, state: undefined })
})

test('publishes DC/DC converter voltages on charger paths', () => {
  const delta = measurementDelta({ id: 'orionStart' }, {
    record_type: 0x04,
    measurements: {
      state: 0,
      state_name: 'off',
      error: 0,
      error_name: 'no_error',
      input_voltage_v: 13.15,
      output_voltage_v: 12.9,
      off_reason: 128,
      off_reasons: ['engine_shutdown']
    }
  })

  assert.deepEqual(delta.updates[0].values, [
    { path: 'electrical.chargers.orionStart.voltage', value: 12.9 },
    { path: 'electrical.chargers.orionStart.inputVoltage', value: 13.15 },
    { path: 'electrical.chargers.orionStart.chargingMode', value: 'other' },
    { path: 'electrical.chargers.orionStart.chargerState', value: 'off' },
    { path: 'electrical.chargers.orionStart.chargerError', value: 'no_error' },
    { path: 'electrical.chargers.orionStart.offReason', value: 'engine_shutdown' }
  ])
})

test('publishes nothing for a record type without a path builder', () => {
  const delta = measurementDelta({ id: 'shunt' }, {
    record_type: 0x07,
    measurements: { battery_voltage_v: 12.3 }
  })

  assert.deepEqual(delta.updates[0].values, [])
})

const dcMeterReading = {
  record_type: 0x0d,
  measurements: {
    bmv_monitor_mode: -8,
    battery_voltage_v: 13.34,
    alarm_reason: 0,
    aux_input: 'none',
    aux_voltage_v: null,
    mid_voltage_v: null,
    temperature_k: null,
    battery_current_a: 2.169
  }
}

test('keeps a DC energy meter diagnostic-only by default', () => {
  for (const publishAs of [undefined, '', 'batteries', 'electrical.chargers']) {
    const delta = measurementDelta({ id: 'wind', publishAs }, dcMeterReading)
    assert.deepEqual(delta.updates[0].values, [], `publishAs=${publishAs}`)
  }
})

test('publishes a DC energy meter below the chosen group', () => {
  for (const group of ['chargers', 'solar', 'alternators']) {
    const update = measurementDelta({ id: 'wind', publishAs: group }, dcMeterReading).updates[0]
    assert.deepEqual(update.values, [
      { path: `electrical.${group}.wind.voltage`, value: 13.34 },
      { path: `electrical.${group}.wind.current`, value: 2.169 },
      { path: `electrical.${group}.wind.power`, value: 28.93 }
    ])
    assert.deepEqual(update.meta.map(({ path }) => path), [`electrical.${group}.wind.power`])
  }
})

test('publishes a DC energy meter aux temperature in kelvin', () => {
  const delta = measurementDelta({ id: 'wind', publishAs: 'chargers' }, {
    record_type: 0x0d,
    measurements: { aux_input: 'temperature', temperature_k: 298.15 }
  })
  assert.deepEqual(delta.updates[0].values, [
    { path: 'electrical.chargers.wind.temperature', value: 298.15 }
  ])
})

test('offers the DC energy meter groups in the device schema', () => {
  const { plugin } = harness()
  const option = plugin.schema.properties.devices.items.properties.publishAs
  assert.equal(option.default, '')
  assert.deepEqual(option.oneOf.map(({ const: value }) => value), ['', 'chargers', 'solar', 'alternators'])
})

test('optionally publishes BMV auxiliary voltage as a secondary battery', () => {
  const delta = measurementDelta({ id: 'house', secondaryBattery: 'starter' }, {
    record_type: 0x02,
    measurements: {
      battery_voltage_v: 12.8,
      aux_input: 'aux_voltage',
      aux_voltage_v: 12.6
    }
  })

  assert.deepEqual(delta.updates[0].values, [
    { path: 'electrical.batteries.house.voltage', value: 12.8 },
    { path: 'electrical.batteries.starter.voltage', value: 12.6 }
  ])
})

test('does not publish a secondary battery without its optional ID', () => {
  const delta = measurementDelta({ id: 'house' }, {
    record_type: 0x02,
    measurements: {
      battery_voltage_v: 12.8,
      aux_input: 'aux_voltage',
      aux_voltage_v: 12.6
    }
  })

  assert.deepEqual(delta.updates[0].values, [
    { path: 'electrical.batteries.house.voltage', value: 12.8 }
  ])
})

test('does not map other BMV auxiliary modes to a secondary battery', () => {
  const delta = measurementDelta({ id: 'house', secondaryBattery: 'starter' }, {
    record_type: 0x02,
    measurements: {
      aux_input: 'temperature',
      aux_voltage_v: 12.6,
      temperature_k: 295.15
    }
  })

  assert.deepEqual(delta.updates[0].values, [
    { path: 'electrical.batteries.house.temperature', value: 295.15 }
  ])
})

test('does not publish a secondary battery when auxiliary voltage is unavailable', () => {
  const delta = measurementDelta({ id: 'house', secondaryBattery: 'starter' }, {
    record_type: 0x02,
    measurements: {
      aux_input: 'aux_voltage',
      aux_voltage_v: null
    }
  })

  assert.deepEqual(delta.updates[0].values, [])
})

const shunt = { id: 'house', name: 'House' }
const shuntReading = alarm_reason => ({ record_type: 0x02, measurements: { alarm_reason } })
const alarmPath = name => `notifications.electrical.batteries.house.${name}`
const houseState = bits => ({ base: 'electrical.batteries.house', bits })

test('raises one notification per alarm reason bit', () => {
  const { state, delta } = alarmDelta(shunt, shuntReading(0x0009), undefined)
  assert.deepEqual(state, houseState(0x0009))
  assert.deepEqual(delta.updates[0].values, [
    { path: alarmPath('lowVoltage'), value: {
      state: 'alarm', method: ['visual', 'sound'], message: 'House: Low voltage'
    } },
    { path: alarmPath('lowStarterVoltage'), value: {
      state: 'alarm', method: ['visual', 'sound'], message: 'House: Low starter voltage'
    } }
  ])
})

test('sends alarm notifications only when an alarm changes', () => {
  assert.equal(alarmDelta(shunt, shuntReading(0x0008), houseState(0x0008)).delta, null)
  assert.equal(alarmDelta(shunt, shuntReading(0), houseState(0)).delta, null)
  // First reading after start without alarms and without a stale notification.
  assert.deepEqual(alarmDelta(shunt, shuntReading(0), undefined), { state: houseState(0), delta: null })

  const cleared = alarmDelta(shunt, shuntReading(0x0002), houseState(0x0008)).delta.updates[0].values
  assert.deepEqual(cleared, [
    { path: alarmPath('highVoltage'), value: {
      state: 'alarm', method: ['visual', 'sound'], message: 'House: High voltage'
    } },
    { path: alarmPath('lowStarterVoltage'), value: {
      state: 'normal', method: [], message: 'House: Low starter voltage'
    } }
  ])
})

test('clears a notification left raised from before a restart', () => {
  const stale = path => path === alarmPath('lowSoc')
  const values = alarmDelta(shunt, shuntReading(0), undefined, stale).delta.updates[0].values
  assert.deepEqual(values.map(({ path, value }) => [path, value.state]), [
    [alarmPath('lowSoc'), 'normal']
  ])
})

test('publishes DC energy meter alarms only below its chosen group', () => {
  const reading = { record_type: 0x0d, measurements: { alarm_reason: 0x0040 } }
  assert.equal(alarmDelta({ id: 'wind' }, reading, undefined).delta, null)
  const values = alarmDelta({ id: 'wind', publishAs: 'chargers' }, reading, undefined)
    .delta.updates[0].values
  assert.deepEqual(values.map(({ path }) => path), [
    'notifications.electrical.chargers.wind.highTemperature'
  ])
})

test('ignores records without an alarm field', () => {
  assert.deepEqual(alarmDelta(shunt, { record_type: 0x01, measurements: {} }, undefined),
    { state: undefined, delta: null })
  assert.deepEqual(alarmDelta(shunt, shuntReading(null), undefined),
    { state: undefined, delta: null })
  // An unavailable alarm field keeps the last state rather than clearing alarms.
  assert.deepEqual(alarmDelta(shunt, shuntReading(null), houseState(0x0008)),
    { state: houseState(0x0008), delta: null })
})

test('moves alarms to the new path when a SmartShunt changes mode', () => {
  const meter = { id: 'house', name: 'House', publishAs: 'chargers' }
  const reading = { record_type: 0x0d, measurements: { alarm_reason: 0x0040 } }
  const moved = alarmDelta(meter, reading, houseState(0x0040))
  assert.deepEqual(moved.state, { base: 'electrical.chargers.house', bits: 0x0040 })
  assert.deepEqual(moved.delta.updates[0].values.map(({ path, value }) => [path, value.state]), [
    [alarmPath('highTemperature'), 'normal'],
    ['notifications.electrical.chargers.house.highTemperature', 'alarm']
  ])

  // A truncated reading on the new path keeps the battery alarm as it is.
  const truncated = { record_type: 0x0d, measurements: { alarm_reason: null } }
  assert.deepEqual(alarmDelta(meter, truncated, houseState(0x0040)),
    { state: houseState(0x0040), delta: null })

  // A DC energy meter kept diagnostic-only still clears the battery alarm.
  const hidden = alarmDelta({ id: 'house', name: 'House' }, reading, houseState(0x0040))
  assert.equal(hidden.state, undefined)
  assert.deepEqual(hidden.delta.updates[0].values.map(({ path, value }) => [path, value.state]), [
    [alarmPath('highTemperature'), 'normal']
  ])
})

test('the plugin sends alarm notifications on change from live advertisements', () => {
  const instance = harness()
  const messages = []
  instance.app.handleMessage = (id, delta) => messages.push(delta)
  const key = '00112233445566778899AABBCCDDEEFF'
  const mac = 'AA:BB:CC:DD:EE:01'
  instance.plugin.start({ devices: [{ id: 'house', name: 'House', mac, advertisementKey: key }] })
  const send = (alarm, nonce) => instance.advertisementCallbacks.get(instance.plugin.id)(
    batteryMonitorAdvertisement(key, mac, alarm, nonce))
  const notifications = () => messages
    .flatMap(delta => delta.updates[0].values)
    .filter(({ path }) => path.startsWith('notifications.'))
    .map(({ path, value }) => [path, value.state])

  send(0x0008, 1)
  send(0x0008, 2)
  send(0, 3)
  assert.deepEqual(notifications(), [
    [alarmPath('lowStarterVoltage'), 'alarm'],
    [alarmPath('lowStarterVoltage'), 'normal']
  ])

  // Stopping forgets the last state; a restart raises a present alarm again.
  instance.plugin.stop()
  instance.plugin.start({ devices: [{ id: 'house', name: 'House', mac, advertisementKey: key }] })
  send(0x0008, 4)
  assert.deepEqual(notifications().at(-1), [alarmPath('lowStarterVoltage'), 'alarm'])
})
