'use strict'

const { VictronConsumer } = require('./lib/consumer')
const { ALARM_REASON_BITS, offReasonText } = require('./lib/victron')

module.exports = function createPlugin(app) {
  let consumer = null
  let listener = null
  // Last alarm path and bit field per device ID, so notifications are sent
  // only when an alarm is raised or cleared, not with every advertisement.
  let alarmState = new Map()

  // True when the server still holds a raised notification on this path, for
  // example from before a restart. Without getSelfPath nothing is assumed.
  function activeNotification(path) {
    if (typeof app.getSelfPath !== 'function') return false
    const state = app.getSelfPath(path)?.value?.state
    return state !== undefined && state !== 'normal'
  }

  return {
    id: 'signalk-victron-ble-consumer',
    name: 'Signal K Victron BLE Consumer',
    description: 'Decodes configured Victron BLE advertisements server-side',

    schema: {
      type: 'object',
      properties: {
        devices: {
          title: 'Victron devices',
          type: 'array',
          default: [],
          items: {
            type: 'object',
            required: ['id', 'name', 'mac', 'advertisementKey'],
            properties: {
              id: { title: 'Stable device ID', type: 'string' },
              name: { title: 'Display name', type: 'string' },
              mac: { title: 'BLE MAC address', type: 'string' },
              advertisementKey: {
                title: 'Victron advertisement key',
                type: 'string',
                minLength: 32,
                maxLength: 32
              },
              secondaryBattery: {
                title: 'Secondary battery ID',
                description: 'Publish BMV/SmartShunt auxiliary voltage as a separate Signal K battery',
                type: 'string'
              },
              publishAs: {
                title: 'DC energy meter: publish as',
                description: 'Only for a SmartShunt in DC energy meter mode. Signal K has no ' +
                  'DC-meter group, so its readings stay diagnostic unless you choose the group ' +
                  'that describes the measured source, for example chargers for a wind generator.',
                type: 'string',
                default: '',
                oneOf: [
                  { const: '', title: 'Diagnostics only' },
                  { const: 'chargers', title: 'Charger (electrical.chargers.<id>)' },
                  { const: 'solar', title: 'Solar (electrical.solar.<id>)' },
                  { const: 'alternators', title: 'Alternator (electrical.alternators.<id>)' }
                ]
              },
              enabled: { title: 'Enabled', type: 'boolean', default: true }
            }
          }
        }
      }
    },

    start(settings = {}) {
      consumer = new VictronConsumer(Array.isArray(settings.devices) ? settings.devices : [])
      if (!app.bleApi || typeof app.bleApi.onAdvertisement !== 'function') {
        app.setPluginError(
          'Signal K BLE Provider API unavailable. This plugin requires a ' +
            'Signal K release containing BLE Provider API PR #2588.'
        )
        return
      }
      listener = advertisement => {
        const result = consumer.accept(advertisement)
        if (result && !result.state.decode_error && result.state.decoded?.measurements) {
          const { device, state: { decoded } } = result
          app.handleMessage(this.id, measurementDelta(device, decoded))
          const alarms = alarmDelta(device, decoded, alarmState.get(device.id), activeNotification)
          if (alarms.state === undefined) alarmState.delete(device.id)
          else alarmState.set(device.id, alarms.state)
          if (alarms.delta) app.handleMessage(this.id, alarms.delta)
        }
        const status = consumer.status()
        app.setPluginStatus(
          `Decoded ${status.decoded} Victron advertisements; ${status.errors} errors`
        )
      }
      listener = app.bleApi.onAdvertisement(this.id, listener)
      app.setPluginStatus(`Listening for ${consumer.status().devices.length} configured device(s)`)
    },

    stop() {
      if (listener) listener()
      listener = null
      consumer = null
      alarmState = new Map()
      app.setPluginStatus('Stopped')
    },

    registerWithRouter(router) {
      router.get('/status', (_request, response) => {
        response.status(200).json(consumer ? consumer.status() : {
          received: 0, decoded: 0, ignored: 0, errors: 0, devices: []
        })
      })
    }
  }
}

// Signal K enumerates chargingMode as bulk, acceptance, overcharge, float,
// equalize, unknown or other. VE.Direct device states do not map one to one:
// Victron's "absorption" is Signal K's "acceptance", and states such as
// external_control or low_power have no Signal K equivalent. Map to the
// permitted vocabulary here and publish the exact VE.Direct name separately
// on chargerState, so no information is lost.
const SIGNALK_CHARGING_MODES = {
  bulk: 'bulk',
  absorption: 'acceptance',
  float: 'float',
  equalize_manual: 'equalize',
  repeated_absorption: 'acceptance',
  storage: 'float'
}

function chargingMode(state) {
  if (state == null) return null
  return SIGNALK_CHARGING_MODES[state] || 'other'
}

// A record type without an entry here publishes nothing. Falling back to a
// path builder written for a different device would emit measurements under
// paths that do not describe the device that sent them.
// Records 0x09, 0x0b and 0x0c decode but publish nothing: Signal K has no
// battery-protect, Multi or VE.Bus group, and inventing paths below an
// unrelated group would misdescribe the device. Their decoded values are
// visible in the status API and the web application. Record 0x0d (DC energy
// meter) has no group either; it publishes only when the user names the group
// that describes the metered source (device option publishAs).
const PATH_BUILDERS = {
  0x01: solarChargerCandidates,
  0x02: batteryMonitorCandidates,
  0x03: inverterCandidates,
  0x04: dcDcConverterCandidates,
  0x05: smartLithiumCandidates,
  0x06: inverterRsCandidates,
  0x0a: lynxCandidates,
  0x0d: dcEnergyMeterCandidates,
  0x0f: orionCandidates
}

function measurementDelta(device, decoded) {
  const values = decoded.measurements
  const builder = PATH_BUILDERS[decoded.record_type]
  const candidates = builder ? builder(device.id, values, device) : []

  // A BMV/SmartShunt can advertise its auxiliary input as a starter battery
  // voltage. When configured, expose that reading as a separate Signal K
  // battery so existing consumers can use the standard battery voltage path.
  if (
    decoded.record_type === 0x02 &&
    device.secondaryBattery &&
    values.aux_input === 'aux_voltage' &&
    values.aux_voltage_v != null
  ) {
    candidates.push([
      `electrical.batteries.${device.secondaryBattery}.voltage`,
      values.aux_voltage_v
    ])
  }

  const published = candidates
    .filter(([, value]) => value != null)
    .map(([path, value]) => ({ path, value }))
  const meta = []
  const consumedPath = `electrical.batteries.${device.id}.capacity.consumedCharge`
  if (decoded.record_type === 0x0a && values.consumed_ah != null) {
    meta.push({ path: consumedPath, value: {
      units: 'C', description: 'Victron consumed charge since full (negative when discharged)'
    } })
  }
  // `power` is not a schema leaf below batteries or solar. It follows the
  // signalk-venus-plugin, which publishes Victron /Dc/0/Power as
  // <group>.<id>.power, so the unit is supplied explicitly.
  for (const { path } of published) {
    if (path.endsWith('.power')) {
      meta.push({ path, value: { units: 'W', description: 'DC power, voltage × current' } })
    }
  }
  return {
    updates: [{
      ...(meta.length > 0 ? { meta } : {}),
      source: { label: 'Victron BLE', src: device.id },
      timestamp: new Date().toISOString(),
      values: published
    }]
  }
}

/**
 * Signal K path below which a record's alarm notifications are published, or
 * null when the record has no alarm field or is not published at all.
 */
function alarmBase(device, decoded) {
  if (decoded.record_type === 0x02) return `electrical.batteries.${device.id}`
  if (decoded.record_type === 0x0d && DC_METER_GROUPS.has(device.publishAs)) {
    return `electrical.${device.publishAs}.${device.id}`
  }
  return null
}

/**
 * Notifications for the alarm reason bit field of a battery monitor or DC
 * energy meter, one per alarm as the signalk-venus-plugin does:
 * notifications.<base>.<alarmName>, for example
 * notifications.electrical.batteries.house.lowStarterVoltage.
 *
 * Only changes are sent. A raised bit sends state `alarm`; a bit that was
 * raised and is now clear sends `normal`. On the first reading after start
 * (previous undefined) a clear bit sends `normal` only if isActive reports
 * that the server still holds a raised notification on that path.
 *
 * previous is the state returned for the device's last reading,
 * { base, bits }. When the notification path changes, for example when a
 * SmartShunt is switched between battery monitor and DC energy meter mode,
 * alarms raised on the old path are cleared and the new path is evaluated as
 * a first reading.
 *
 * Returns { state, delta }: the state to pass as previous next time
 * (undefined when there is nothing to remember) and the delta, or null.
 */
function alarmDelta(device, decoded, previous, isActive = () => false) {
  const base = alarmBase(device, decoded)
  const bits = decoded.measurements?.alarm_reason
  // A record of an alarm-carrying type without its alarm field (a truncated
  // advertisement) changes nothing, not even the remembered path.
  if (base !== null && bits == null) return { state: previous, delta: null }
  const label = device.name || device.id
  const values = []
  const notify = (path, state, text) => values.push({ path, value: {
    state,
    // A cleared notification asks for no visual or sound method.
    method: state === 'alarm' ? ['visual', 'sound'] : [],
    message: `${label}: ${text}`
  } })

  let last = previous
  if (previous !== undefined && previous.base !== base) {
    for (const [bit, name, text] of ALARM_REASON_BITS) {
      if ((previous.bits & bit) !== 0) notify(`notifications.${previous.base}.${name}`, 'normal', text)
    }
    last = undefined
  }

  let state = last
  if (base !== null) {
    state = { base, bits }
    for (const [bit, name, text] of ALARM_REASON_BITS) {
      const path = `notifications.${base}.${name}`
      const raised = (bits & bit) !== 0
      const wasRaised = last === undefined ? isActive(path) : (last.bits & bit) !== 0
      if (raised && (last === undefined || !wasRaised)) notify(path, 'alarm', text)
      else if (!raised && wasRaised) notify(path, 'normal', text)
    }
  }

  if (values.length === 0) return { state, delta: null }
  return {
    state,
    delta: {
      updates: [{
        source: { label: 'Victron BLE', src: device.id },
        timestamp: new Date().toISOString(),
        values
      }]
    }
  }
}

/**
 * DC power from an advertised voltage and current, or null when either is
 * unavailable. Rounded to 0.01 W: voltage carries 0.01 V and current at most
 * 0.001 A resolution, so further digits are only floating-point residue.
 */
function dcPower(voltage, current) {
  if (voltage == null || current == null) return null
  return Math.round(voltage * current * 100) / 100
}

// Signal K models solar controllers under electrical.solar, which carries
// exact leaves for every MPPT advertisement field. electrical.chargers has no
// power, energy or panel leaf, so the MPPT is published as solar.
function solarChargerCandidates(id, values) {
  const base = `electrical.solar.${id}`
  return [
    [`${base}.voltage`, values.battery_voltage_v],
    [`${base}.current`, values.battery_charging_current_a],
    // Battery-side output power; panelPower is the PV input power.
    [`${base}.power`, dcPower(values.battery_voltage_v, values.battery_charging_current_a)],
    [`${base}.panelPower`, values.solar_power_w],
    [`${base}.yieldToday`, values.yield_today_j],
    [`${base}.loadCurrent`, values.external_device_load_a],
    [`${base}.chargingMode`, chargingMode(values.charge_state)],
    [`${base}.chargerState`, values.charge_state],
    [`${base}.chargerError`, values.charger_error]
  ]
}

// The DC/DC converter advertisement carries only voltages plus operating
// state. Output side uses the standard charger voltage leaf; the source side
// is an explicit extension, matching how the Orion XS record is published.
// chargingMode is schema-defined; chargerError is an explicit extension.
function dcDcConverterCandidates(id, values) {
  const base = `electrical.chargers.${id}`
  return [
    [`${base}.voltage`, values.output_voltage_v],
    [`${base}.inputVoltage`, values.input_voltage_v],
    [`${base}.chargingMode`, chargingMode(values.state_name)],
    [`${base}.chargerState`, values.state_name],
    [`${base}.chargerError`, values.error_name],
    [`${base}.offReason`, offReasonText(values.off_reason)]
  ]
}

// SmartShunt and BMV. Convert percent to a ratio.
// The decoder already converted time remaining to seconds.
function batteryMonitorCandidates(id, values) {
  const base = `electrical.batteries.${id}`
  return [
    [`${base}.voltage`, values.battery_voltage_v],
    [`${base}.current`, values.battery_current_a],
    [`${base}.power`, dcPower(values.battery_voltage_v, values.battery_current_a)],
    [`${base}.capacity.stateOfCharge`, values.state_of_charge_percent == null
      ? null : values.state_of_charge_percent / 100],
    [`${base}.capacity.timeRemaining`, values.time_to_go_s],
    [`${base}.capacity.dischargeSinceFull`, values.consumed_ah == null
      ? null : -values.consumed_ah * 3600],
    // The aux temperature is advertised in 0.01 K, which is already the
    // Signal K unit, so it passes through unconverted.
    [`${base}.temperature`, values.temperature_k]
    // The starter and mid-point voltages have no Signal K leaf. They stay in
    // the status API rather than being invented below `voltage`, which the
    // schema defines as a value leaf with only `ripple` beneath it.
  ]
}

// Groups a DC energy meter may be published under: each has the dcQualities
// voltage, current and temperature leaves. Anything else publishes nothing.
const DC_METER_GROUPS = new Set(['chargers', 'solar', 'alternators'])

// SmartShunt in DC energy meter mode. Published only below the group the user
// chose for the metered source; the default keeps it diagnostic-only.
function dcEnergyMeterCandidates(id, values, device = {}) {
  if (!DC_METER_GROUPS.has(device.publishAs)) return []
  const base = `electrical.${device.publishAs}.${id}`
  return [
    [`${base}.voltage`, values.battery_voltage_v],
    [`${base}.current`, values.battery_current_a],
    [`${base}.power`, dcPower(values.battery_voltage_v, values.battery_current_a)],
    // Aux temperature arrives in kelvin, the Signal K unit.
    [`${base}.temperature`, values.temperature_k]
  ]
}

// SmartLithium reports per-cell voltages, which Signal K does not model, so
// they stay in the status API. Pack voltage and temperature are published.
function smartLithiumCandidates(id, values) {
  const base = `electrical.batteries.${id}`
  return [
    [`${base}.voltage`, values.battery_voltage_v],
    [`${base}.temperature`, values.temperature_c == null
      ? null : values.temperature_c + 273.15]
  ]
}

function inverterCandidates(id, values) {
  const base = `electrical.inverters.${id}`
  return [
    [`${base}.dc.voltage`, values.battery_voltage_v],
    [`${base}.ac.lineNeutralVoltage`, values.ac_voltage_v],
    [`${base}.ac.current`, values.ac_current_a],
    [`${base}.ac.apparentPower`, values.ac_apparent_power_va]
  ]
}

function inverterRsCandidates(id, values) {
  const base = `electrical.inverters.${id}`
  return [
    [`${base}.dc.voltage`, values.battery_voltage_v],
    [`${base}.dc.current`, values.battery_current_a],
    [`${base}.ac.realPower`, values.ac_out_power_w]
  ]
}

function lynxCandidates(id, values) {
  const base = `electrical.batteries.${id}`
  return [
    [`${base}.voltage`, values.battery_voltage_v],
    [`${base}.current`, values.battery_current_a],
    [`${base}.capacity.stateOfCharge`, values.state_of_charge_percent == null
      ? null : Math.round(values.state_of_charge_percent * 10) / 1000],
    [`${base}.capacity.timeRemaining`, values.time_to_go_s],
    // Match Venus /ConsumedAmphours. Lynx BLE has no /History/LastDischarge.
    [`${base}.capacity.consumedCharge`, values.consumed_ah == null
      ? null : Math.round(values.consumed_ah * 3600) || 0],
    [`${base}.temperature`, values.temperature_c == null ? null : values.temperature_c + 273.15]
  ]
}

function orionCandidates(id, values) {
  // Signal K has no DC/DC converter group. Model the Orion as the charger it
  // functionally is. voltage/current are standard charger output qualities;
  // inputVoltage/inputCurrent are explicit extensions for the source side.
  const base = `electrical.chargers.${id}`
  return [
    [`${base}.voltage`, values.output_voltage_v],
    [`${base}.current`, values.output_current_a],
    [`${base}.inputVoltage`, values.input_voltage_v],
    [`${base}.inputCurrent`, values.input_current_a],
    [`${base}.chargingMode`, chargingMode(values.state_name)],
    [`${base}.chargerState`, values.state_name],
    [`${base}.chargerError`, values.error_name],
    // Explicit extension like chargerState: the schema has no off-reason leaf.
    [`${base}.offReason`, offReasonText(values.off_reason)]
  ]
}

module.exports.measurementDelta = measurementDelta
module.exports.alarmDelta = alarmDelta
