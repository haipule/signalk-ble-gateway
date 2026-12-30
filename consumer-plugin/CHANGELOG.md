# Changelog

## Unreleased

- Convert SmartSolar MPPT yield today to exact joules. A raw value of 83 was
  published as 2988000.0000000005 J instead of 2988000 J.
- Publish battery-side DC power for SmartSolar MPPT (`electrical.solar.<id>.power`)
  and BMV/SmartShunt (`electrical.batteries.<id>.power`), calculated as
  voltage × current with `units: "W"` metadata, following the
  signalk-venus-plugin path for `/Dc/0/Power`.
- Add the optional device setting **DC energy meter: publish as**. A SmartShunt
  in DC energy meter mode (record `0x0D`) then publishes voltage, current,
  power and aux temperature below the chosen `electrical.chargers`,
  `electrical.solar` or `electrical.alternators` group. The default keeps the
  record diagnostic-only, as before.
- Publish the Orion XS and Orion Smart DC-DC off reason as
  `electrical.chargers.<id>.offReason`: `none`, the named reasons such as
  `engine_shutdown`, or `unknown_0x<bits>` for bits without a confirmed name.
- Publish BMV/SmartShunt alarms as Signal K notifications, one per alarm reason
  bit, for example `notifications.electrical.batteries.<id>.lowStarterVoltage`,
  named like the signalk-venus-plugin. They are sent only when an alarm is
  raised or cleared.

## 0.2.5

- Show the existing Victron BLE icon in the Signal K webapp list.
- Publish Lynx Smart BMS `capacity.consumedCharge` in signed coulombs.
  The status display continues to show amp-hours.
- Add an optional secondary battery ID for publishing a BMV or SmartShunt
  auxiliary starter-battery voltage on a standard Signal K battery path.
- Skip manufacturer records that are not Instant Readout (a leading byte other
  than 0x10, such as the VE.Smart Networking beacons a SmartShunt interleaves
  with its readings) instead of reporting them as decode errors.
- A decode error no longer replaces the last good reading of a device.
- A device is reported online while a valid reading arrived within the last
  two minutes, instead of following the most recent packet.
- Only freshly decoded readings are published to Signal K.

## 0.2.2

- Add SmartSolar MPPT Instant Readout support (record type `0x01`), decoded to
  the published Victron "Extra manufacturer data" specification and verified
  against the victron-ble reference vectors.
- Publish MPPT measurements below `electrical.solar.<id>`, which defines
  leaves for panel power, daily yield and load current. `electrical.chargers`
  has no such leaves.
- Convert yield today from the advertised 0.01 kWh to joules, the Signal K
  unit for `yieldToday`.
- Add Orion Smart DC-DC converter support (record type `0x04`), publishing
  output and input voltage. This record is distinct from the Orion XS record
  `0x0F` and has a different layout.
- Publish nothing for record types without a verified decoder. Previously an
  unrecognized record fell through to the Lynx battery paths, which could
  publish another device's measurements below `electrical.batteries`.
- Publish operating state and charger error as text for both the solar and
  charger groups. These were previously diagnostic-only. `chargingMode` is a
  Signal K schema leaf with an enumerated vocabulary, so VE.Direct states are
  mapped onto it: `absorption` becomes `acceptance`, and a state without a
  Signal K equivalent becomes `other`. `chargerState` and `chargerError` are
  explicit extensions carrying the exact VE.Direct names, as the schema
  defines no leaf for either.
- Name the VE.Direct device states and the charger error codes that have a
  settled meaning. A live SmartSolar MPPT reported state 252, which is
  `external_control` and previously decoded as `unknown_252`.
- Add test instructions for GitHub issue #1.
- Decode the remaining record types with a published layout: battery monitor
  (`0x02`, SmartShunt and BMV), inverter (`0x03`), SmartLithium (`0x05`),
  Inverter RS (`0x06`), Smart Battery Protect (`0x09`), Multi RS (`0x0B`),
  VE.Bus (`0x0C`) and DC energy meter (`0x0D`). These are decoded from the
  specification without hardware and are documented as untested.
- Publish the battery monitor and SmartLithium below
  `electrical.batteries.<id>`, and the inverter records below
  `electrical.inverters.<id>`. Records `0x09`, `0x0B`, `0x0C` and `0x0D`
  decode but publish nothing, as Signal K has no matching group.
- Resolve the auxiliary field of records `0x02` and `0x0D` through its 2-bit
  selector, returning only the reading the device actually sent.
- Leave records `0x07` and `0x08` unimplemented; the specification marks both
  layouts undetermined.
- Report SmartLithium cell readings as a bound and a voltage. The
  specification defines the two end values as thresholds rather than
  measurements, so reporting them as 2.60 V and 3.86 V stated a precision the
  device never sent and made an over-voltage cell read as an ordinary value.
- Reject the mid-point voltage selector on the DC energy meter, whose
  specification table lists selectors 0, 2 and 3 only.
- Keep unavailable SmartLithium cells in position in the diagnostic web
  application, so a missing reading cannot renumber the cells after it.

## 0.2.1

- Add a generic Victron BLE energy-and-radio pictogram to the WebApp favicon,
  manifest, and header.

## 0.2.0

- Promote the official Signal K BLE Provider API consumer to stable after the
  completed long-duration gateway acceptance test.
- Confirm stable operation on Signal K Server 2.31 or newer.
- Published to npm on 2026-08-22 via GitHub Actions Trusted Publishing from
  tag `v0.2.0` (workflow run `32600878628`, attempt 2).
- npm package shasum: `272adee08a5d78c153e3ff31eee13e31d3ea48a0`.

## 0.2.0-beta.1

- Subscribe to the official Signal K BLE Provider API introduced in Signal K
  Server 2.31.
- Decrypt and decode configured Victron Lynx Smart BMS advertisements.
- Decode observed Victron Orion XS Instant Readout advertisements.
- Publish validated battery and charger measurements as Signal K deltas.
- Provide a protected diagnostic web application without exposing encryption
  keys.
