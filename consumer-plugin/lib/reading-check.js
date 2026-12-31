'use strict'

/**
 * Detects Instant Readout records that were damaged on the way.
 *
 * The record carries no checksum. The only thing a receiver can verify is the
 * first key byte, so a packet damaged further on still decrypts and decodes,
 * into values that look real. Four checks catch it. None depends on the size
 * of the installation unless the user enters it: no reading is rejected for being too large. At most it
 * has to be seen twice.
 *
 * 1. Marker bits. The specification states that unused bits in the last byte
 *    of a record should be set. "Should" is not a promise, so the check only
 *    applies to a device after it has shown that it follows the rule, and is
 *    dropped again if the device consistently stops.
 *
 * 2. Totals. Consumed charge and daily yield cannot move further between two
 *    packets than the largest current or power the record can express would
 *    move them.
 *
 * 3. Giant jumps. Current, voltage, power and state of charge may change by
 *    maxJumpPercent of the range of their field from one packet to the next.
 *    A percentage of the previous value would not work: around zero every
 *    change is a giant one.
 *
 * 4. Configured ratings. The user may enter the largest current, the battery
 *    capacity and the solar power of the installation. Nothing is assumed when
 *    they are left empty.
 *
 * A record that fails check 2, 3 or 4 is held until the next one confirms it.
 * Real jumps, such as a synchronisation to 100 %, the daily yield reset or a
 * very large load, are therefore published one packet later. A real giant peak
 * seen in only one packet is lost. The same packet delivered again, by a second
 * gateway for example, does not confirm itself.
 *
 * Specification, "Extra manufacturer data", 2022-12-14. Record layouts are on
 * page 3, unused bits on page 2. Its bit numbers include the 32 bit header, the
 * ones below do not.
 * https://communityarchive.victronenergy.com/storage/attachments/extra-manufacturer-data-2022-12-14.pdf
 */

// Number of packets a device must send in a row before its marker bits are
// trusted, or before a device that stopped setting them is no longer checked.
const MARKER_CONFIRMATIONS = 5

// Share of a field's range that may change between two packets. 0 turns the
// giant jump check off; the other two stay on.
const DEFAULT_MAX_JUMP_PERCENT = 10

// How long an identical copy of a held packet is taken for a repeat. After that
// it counts, so that a device whose data does not change is not held forever.
const REPEAT_WINDOW_MS = 10000

const RULES = {
  // Solar charger: 89 bits used, 12 bytes sent.
  0x01: {
    length: 12,
    markerMask: 0xfe,
    // The power field ends at 65534 W; yield is advertised in 0.01 kWh.
    totals: { yield_today_j: seconds => 65534 * seconds + 0.02 * 3600000 },
    ranges: { battery_voltage_v: 327.66, battery_charging_current_a: 3276.6, solar_power_w: 65534 },
    ratings: { solar_power_w: 'maxSolarPowerW' }
  },
  // Battery monitor: 118 bits used, 15 bytes sent.
  0x02: {
    length: 15,
    markerMask: 0xc0,
    // Signed 22 bits of 0.001 A end at 2097.151 A, although the specification
    // lists 4194 A. Consumed charge is in 0.1 Ah.
    totals: { consumed_ah: seconds => 2097.151 * seconds / 3600 + 0.2 },
    ranges: { battery_voltage_v: 327.66, battery_current_a: 2097.151, state_of_charge_percent: 100 },
    ratings: { battery_current_a: 'maxCurrentA', consumed_ah: 'batteryCapacityAh' }
  }
}

class ReadingCheck {
  /**
   * settings: the device configuration. Uses maxJumpPercent, maxCurrentA,
   * batteryCapacityAh and maxSolarPowerW, all optional.
   */
  constructor(settings = {}) {
    const { maxJumpPercent = DEFAULT_MAX_JUMP_PERCENT } = settings
    this.settings = settings
    this.maxJump = maxJumpPercent > 0 ? maxJumpPercent / 100 : Infinity
    this.recordType = null
    this.reset()
  }

  reset() {
    this.markersTrusted = false
    this.markerRun = 0
    this.accepted = null
    this.held = null
  }

  /** Returns null when the record may be used, otherwise the reason it may not. */
  inspect(decoded, now) {
    const rule = RULES[decoded.record_type]
    if (!rule || !decoded.measurements) return null
    if (this.recordType !== decoded.record_type) {
      this.recordType = decoded.record_type
      this.reset()
    }
    if (this.markersMissing(rule, decoded.decrypted_data)) {
      return 'damaged record: marker bits are not set'
    }

    const packet = `${decoded.nonce}:${decoded.decrypted_data}`
    const reading = { values: decoded.measurements, at: now, packet }
    const field = this.accepted && this.disagreement(rule, this.accepted, reading)
    const repeated = this.held?.packet === packet && now - this.held.at < REPEAT_WINDOW_MS
    if (field && (!this.held || repeated || this.disagreement(rule, this.held, reading))) {
      if (!repeated) this.held = reading
      return `unconfirmed change in ${field}: waiting for the next record`
    }
    this.accepted = reading
    this.held = null
    return null
  }

  markersMissing(rule, hex) {
    // Records may grow in a later firmware, which would move the unused bits.
    if (hex.length !== rule.length * 2) return false
    const lastByte = parseInt(hex.slice(-2), 16)
    const set = (lastByte & rule.markerMask) === rule.markerMask

    // markerRun counts consecutive packets that contradict the current belief.
    this.markerRun = set === this.markersTrusted ? 0 : this.markerRun + 1
    if (this.markerRun >= MARKER_CONFIRMATIONS) {
      this.markersTrusted = set
      this.markerRun = 0
    }
    return this.markersTrusted && !set
  }

  /** Name of the first value that changed in a way that needs confirming, or null. */
  disagreement(rule, before, after) {
    const seconds = Math.max(0, after.at - before.at) / 1000
    const moved = (field, limit) => {
      const from = before.values[field]
      const to = after.values[field]
      return from != null && to != null && Math.abs(to - from) > limit
    }
    return Object.keys(rule.totals).find(field => moved(field, rule.totals[field](seconds))) ||
      Object.keys(rule.ranges).find(field => moved(field, rule.ranges[field] * this.maxJump)) ||
      Object.keys(rule.ratings).find(field => {
        const rating = this.settings[rule.ratings[field]]
        // Only crossing the rating needs confirming, not staying above it.
        return rating > 0 && Math.abs(after.values[field]) > rating && Math.abs(before.values[field]) <= rating
      }) ||
      null
  }
}

module.exports = { ReadingCheck, DEFAULT_MAX_JUMP_PERCENT, MARKER_CONFIRMATIONS, REPEAT_WINDOW_MS }
