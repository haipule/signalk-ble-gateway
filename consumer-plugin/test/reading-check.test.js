'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const createPlugin = require('../index')
const { VictronConsumer } = require('../lib/consumer')
const { DEFAULT_MAX_JUMP_PERCENT, MARKER_CONFIRMATIONS, REPEAT_WINDOW_MS } = require('../lib/reading-check')

const KEY = '00112233445566778899AABBCCDDEEFF'
const MAC = 'AA:BB:CC:DD:EE:FF'

function pack(length, fields) {
  let bits = 0n
  for (const [start, width, value] of fields) {
    bits |= BigInt.asUintN(width, BigInt(value)) << BigInt(start)
  }
  return Buffer.from(Array.from({ length }, (_, i) => Number((bits >> BigInt(8 * i)) & 0xffn)))
}

function battery({ volts = 12.75, amps = -0.71, consumedAh = 4.9, soc = 98, markers = 3 } = {}) {
  return pack(15, [
    [0, 16, 0xffff], [16, 16, Math.round(volts * 100)], [64, 2, 3],
    [66, 22, Math.round(amps * 1000)], [88, 20, Math.round(consumedAh * 10)],
    [108, 10, Math.round(soc * 10)], [118, 2, markers]
  ])
}

function solar({ watts = 120, yieldKwh = 0.53, markers = 0x7f } = {}) {
  return pack(12, [
    [0, 8, 3], [16, 16, 1380], [32, 16, 85], [48, 16, Math.round(yieldKwh * 100)],
    [64, 16, watts], [80, 9, 0x1ff], [89, 7, markers]
  ])
}

let lastNonce = 0

function advertisement(clear, type = 0x02) {
  const nonce = ++lastNonce
  const key = Buffer.from(KEY, 'hex')
  const counter = Buffer.alloc(16)
  counter.writeUInt16LE(nonce, 0)
  const cipher = crypto.createCipheriv('aes-128-ctr', key, counter)
  const header = Buffer.from([0x10, 0x00, 0x81, 0xa3, type, 0, 0, key[0]])
  header.writeUInt16LE(nonce, 5)
  return {
    mac: MAC,
    rssi: -60,
    manufacturerData: { 737: Buffer.concat([header, cipher.update(clear), cipher.final()]).toString('hex') }
  }
}

function setup(settings = {}) {
  const clock = { t: 1000 }
  const device = { id: 'house', mac: MAC, advertisementKey: KEY, ...settings }
  const consumer = new VictronConsumer([device], () => clock.t)
  return {
    consumer,
    // Returns the decode error, or null when the record was accepted.
    send(clear, { type, seconds = 1 } = {}) {
      clock.t += seconds * 1000
      return consumer.accept(advertisement(clear, type)).state.decode_error
    }
  }
}

function learnMarkers(send, clear, type) {
  for (let i = 0; i < MARKER_CONFIRMATIONS; i += 1) assert.equal(send(clear, { type }), null)
}

test('rejects a damaged record seen on a BMV-712 and keeps the last good reading', () => {
  const { consumer, send } = setup()
  send(battery())
  assert.match(send(battery({ amps: -1237.59, consumedAh: 66942, soc: 97 })), /unconfirmed change in consumed_ah/)

  const { measurements } = consumer.status().devices[0].decoded
  assert.equal(measurements.consumed_ah, -4.9)
  assert.equal(measurements.battery_current_a, -0.71)
  assert.equal(consumer.status().errors, 1)
  assert.equal(send(battery()), null)
})

test('does not publish a rejected record', () => {
  const published = []
  let receive
  const plugin = createPlugin({
    bleApi: { onAdvertisement: (_id, callback) => { receive = callback; return () => {} } },
    handleMessage: (_id, delta) => published.push(delta),
    setPluginStatus() {},
    setPluginError() {}
  })
  plugin.start({ devices: [{ id: 'house', name: 'House', mac: MAC, advertisementKey: KEY }] })
  receive(advertisement(battery()))
  receive(advertisement(battery({ consumedAh: 66942 })))
  assert.equal(published.length, 1)
  receive(advertisement(battery()))
  assert.equal(published.length, 2)
})

test('has no limit on the size of a reading that is seen twice', () => {
  const { send } = setup()
  send(battery())
  for (const amps of [-1237.59, 2097, -2097]) {
    assert.match(send(battery({ amps })), /unconfirmed change in battery_current_a/)
    assert.equal(send(battery({ amps })), null)
    assert.equal(send(battery({ amps })), null)
  }

  const mppt = setup()
  const type = 0x01
  mppt.send(solar(), { type })
  assert.match(mppt.send(solar({ watts: 60000 }), { type }), /unconfirmed change in solar_power_w/)
  assert.equal(mppt.send(solar({ watts: 60000 }), { type }), null)
})

test('publishes ordinary large load changes at once', () => {
  const { send } = setup()
  send(battery())
  // Engine start with a voltage dip, back to idle, then charging.
  assert.equal(send(battery({ amps: -180, volts: 10.4 })), null)
  assert.equal(send(battery()), null)
  assert.equal(send(battery({ amps: 120, volts: 14.4 })), null)
})

test('rejects a damaged current when everything else is intact', () => {
  const { send } = setup()
  send(battery())
  assert.match(send(battery({ amps: 903.2 })), /unconfirmed change in battery_current_a/)
  assert.equal(send(battery()), null)
})

test('the size of the jump is configurable per device', () => {
  const strict = setup({ maxJumpPercent: 2 })
  strict.send(battery())
  assert.match(strict.send(battery({ amps: -60 })), /unconfirmed change/)

  const loose = setup({ maxJumpPercent: 50 })
  loose.send(battery())
  assert.equal(loose.send(battery({ amps: -900 })), null)
})

test('0 turns only the giant jump check off', () => {
  const { send } = setup({ maxJumpPercent: 0 })
  send(battery())
  assert.equal(send(battery({ amps: -2097, soc: 40 })), null)
  assert.match(send(battery({ consumedAh: 66942 })), /unconfirmed change in consumed_ah/)
})

test('configured ratings are checked, and a confirmed overload is still published', () => {
  const { send } = setup({ maxCurrentA: 150, batteryCapacityAh: 200 })
  send(battery())
  assert.equal(send(battery({ amps: -140 })), null)
  assert.match(send(battery({ amps: 160 })), /unconfirmed change in battery_current_a/)
  assert.equal(send(battery({ amps: 165 })), null)
  assert.equal(send(battery({ amps: 170 })), null)
  assert.equal(send(battery()), null)

  const mppt = setup({ maxSolarPowerW: 200 })
  mppt.send(solar(), { type: 0x01 })
  assert.match(mppt.send(solar({ watts: 900 }), { type: 0x01 }), /unconfirmed change in solar_power_w/)
  assert.equal(mppt.send(solar(), { type: 0x01 }), null)
})

test('no rating is assumed when none is configured', () => {
  const { send } = setup()
  send(battery({ consumedAh: 900 }))
  assert.equal(send(battery({ amps: -200, consumedAh: 900.1 })), null)
})

test('the setting is offered with the default the check uses', () => {
  const { properties } = createPlugin({}).schema.properties.devices.items
  assert.equal(properties.maxJumpPercent.default, DEFAULT_MAX_JUMP_PERCENT)
})

test('accepts the fastest change in consumed charge the current field can express', () => {
  const { send } = setup()
  let consumedAh = 100
  send(battery({ amps: -2097, consumedAh }))
  for (let i = 0; i < 10; i += 1) {
    consumedAh += 2097 / 3600
    assert.equal(send(battery({ amps: -2097, consumedAh })), null)
  }
})

test('allows more change after a longer silence', () => {
  const { send } = setup()
  send(battery({ consumedAh: 10 }))
  assert.equal(send(battery({ consumedAh: 60 }), { seconds: 600 }), null)
})

test('publishes a real jump once the next record confirms it', () => {
  const { send } = setup()
  send(battery({ consumedAh: 40, soc: 75 }))
  assert.match(send(battery({ consumedAh: 0, soc: 100 })), /unconfirmed change/)
  assert.equal(send(battery({ consumedAh: 0, soc: 100 })), null)
  assert.equal(send(battery({ consumedAh: 0, soc: 100 })), null)
})

test('a damaged record delivered twice does not confirm itself', () => {
  const clock = { t: 1000 }
  const consumer = new VictronConsumer([{ id: 'house', mac: MAC, advertisementKey: KEY }], () => clock.t)
  consumer.accept(advertisement(battery()))
  const damaged = advertisement(battery({ consumedAh: 66942 }))
  for (let i = 0; i < 3; i += 1) {
    clock.t += 100
    assert.match(consumer.accept(damaged).state.decode_error, /unconfirmed change/)
  }
  assert.equal(consumer.accept(advertisement(battery())).state.decode_error, null)
})

test('an unchanged record is accepted after the repeat window', () => {
  const clock = { t: 1000 }
  const consumer = new VictronConsumer([{ id: 'house', mac: MAC, advertisementKey: KEY }], () => clock.t)
  consumer.accept(advertisement(battery({ soc: 75 })))
  const full = advertisement(battery({ soc: 100 }))
  assert.match(consumer.accept(full).state.decode_error, /unconfirmed change/)
  clock.t += REPEAT_WINDOW_MS
  assert.equal(consumer.accept(full).state.decode_error, null)
})

test('two different damaged records do not confirm each other', () => {
  const { send } = setup()
  send(battery())
  assert.match(send(battery({ consumedAh: 66942 })), /unconfirmed change/)
  assert.match(send(battery({ consumedAh: 31007 })), /unconfirmed change/)
  assert.equal(send(battery()), null)
})

test('recovers when the very first record was damaged', () => {
  const { send } = setup()
  assert.equal(send(battery({ consumedAh: 66942 })), null)
  assert.match(send(battery()), /unconfirmed change/)
  assert.equal(send(battery()), null)
})

test('rejects cleared marker bits once the device has shown that it sets them', () => {
  const { send } = setup()
  assert.equal(send(battery({ markers: 1 })), null)
  learnMarkers(send, battery())
  assert.match(send(battery({ markers: 1 })), /marker bits/)
  assert.equal(send(battery()), null)
})

test('never rejects a device that does not set the marker bits', () => {
  const { send } = setup()
  for (let i = 0; i < 50; i += 1) assert.equal(send(battery({ markers: 0 })), null)
})

test('stops checking marker bits when a device consistently stops setting them', () => {
  const { send } = setup()
  learnMarkers(send, battery())
  for (let i = 1; i < MARKER_CONFIRMATIONS; i += 1) {
    assert.match(send(battery({ markers: 0 })), /marker bits/)
  }
  for (let i = 0; i < 10; i += 1) assert.equal(send(battery({ markers: 0 })), null)
})

test('checks solar charger marker bits and daily yield', () => {
  const { send } = setup()
  const type = 0x01
  learnMarkers(send, solar(), type)
  assert.match(send(solar({ markers: 0x5f }), { type }), /marker bits/)
  assert.match(send(solar({ yieldKwh: 412.7 }), { type }), /unconfirmed change in yield_today_j/)
  assert.equal(send(solar(), { type }), null)
})

test('publishes the daily yield reset one record later', () => {
  const { send } = setup()
  const type = 0x01
  send(solar({ yieldKwh: 1.4 }), { type })
  assert.match(send(solar({ yieldKwh: 0 }), { type }), /unconfirmed change/)
  assert.equal(send(solar({ yieldKwh: 0 }), { type }), null)
})

test('unavailable values are not treated as a jump', () => {
  const { send } = setup()
  send(battery())
  assert.equal(send(battery({ consumedAh: 0xfffff / 10, soc: 0x3ff / 10 })), null)
  assert.equal(send(battery()), null)
})

test('marker masks match the reference advertisements of the victron-ble project', () => {
  const vectors = [
    ['100289a302b040af925d09a4d89aa0128bdef48c6298a9', 'aff4d0995b7d1e176c0c33ecb9e70dcd'],
    ['100242a0016207adceb37b605d7e0ee21b24df5c', 'adeccb947395801a4dd45a2eaa44bf17']
  ]
  for (const [manufacturerData, advertisementKey] of vectors) {
    const consumer = new VictronConsumer([{ id: 'ref', mac: MAC, advertisementKey }])
    for (let i = 0; i < 20; i += 1) {
      const result = consumer.accept({ mac: MAC, manufacturerData: { 737: manufacturerData } })
      assert.equal(result.state.decode_error, null)
    }
    assert.equal(consumer.checks.get('ref').markersTrusted, true)
  }
})
