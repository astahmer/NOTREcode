import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'
import { describeCarrierPath } from '../carrier.ts'
import { Device, devicesList, devicesRevoke, devicesTrust, relayStatus, RelayStatus } from '../contracts.ts'
import { guestStanding } from '../standing.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * Who reaches this installation through the relay: the status of the connection first (the URL, how the records travel,
 * the installation it is reachable as, and what is open on it), then one row per paired device with what it may reach,
 * when it was last seen and what it may do. `x` revokes the picked device after a second press: a revoked device must
 * pair again. Two reads, in that order: `devices.list` for the rows, `relay.status` for the status above them.
 */

const Listed = Schema.Struct({ devices: Schema.Array(Device) })
const RowKey = Schema.Struct({ id: Schema.optionalKey(Schema.String) })

/** A timestamp the way `notre devices list` prints it: ISO 8601, to the second. */
const at = (when: number) => new Date(when).toISOString().replace(/\.\d+Z$/u, 'Z')

/** What the connection line says: whether this process holds the relay, and how its records travel when it does. */
const connectionOf = (status: RelayStatus): string => {
  if (status.connection === null) return 'no connection here'
  return status.path === null ? status.connection : `${status.connection} ${describeCarrierPath(status.path)}`
}

/** The status rows: the relay, the installation this one is reachable as, and what is open on it. */
const statusRows = (status: RelayStatus): ReadonlyArray<ScreenRow> => [
  { key: 'relay', label: 'relay', detail: `${status.relay ?? '(relay.url not set)'} · ${connectionOf(status)}`, section: 'relay', data: {} },
  {
    key: 'installation',
    label: 'installation',
    detail: [status.installation, ...(status.peerUrl === null ? [] : [status.peerUrl]), `rendezvous ${status.rendezvous}`].join(' · '),
    section: 'relay',
    data: {},
  },
  {
    key: 'sessions',
    label: 'sessions',
    detail: [
      TextKit.plural({ count: status.sessions, one: 'session' }),
      TextKit.plural({ count: status.devices, one: 'device' }),
      `${TextKit.plural({ count: status.pendingPairings, one: 'pairing link' })} open`,
    ].join(' · '),
    section: 'relay',
    data: {},
  },
]

/** Where a device sits: one still waiting for its match code, one reaching this installation, one already cut off. */
const sectionOf = (device: Device): string => (device.revokedAt === null ? (device.confirmedAt === null ? 'awaiting confirmation' : 'paired') : 'revoked')

/**
 * One row per device: a device still waiting for its owner leads with the match code to compare against the phone, then
 * its mark, its id, what it may reach, when it was last seen and what it may do. A pending device whose handshake carried
 * no code says so rather than inventing one.
 */
const deviceRow = (device: Device): ScreenRow => ({
  key: `device:${device.id}`,
  label: `${device.revokedAt !== null ? '✗' : device.confirmedAt === null ? '?' : '●'} ${device.name}`,
  detail: [
    ...(device.revokedAt === null && device.confirmedAt === null ? [device.sas === null ? 'match code unavailable' : `match code ${device.sas}`] : []),
    device.id,
    ...(device.owner ? ['owner device: acts as you'] : []),
    ...[guestStanding(device)].filter(word => word !== undefined),
    device.expose.join(',') || 'nothing exposed',
    `seen ${device.lastSeenAt === null ? 'never' : at(device.lastSeenAt)}`,
    ...(device.expiresAt === null ? [] : [`expires ${at(device.expiresAt)}`]),
    ...(device.approve ? ['may approve runs'] : []),
    ...(device.revokedAt === null ? [] : [`revoked ${at(device.revokedAt)}`]),
  ].join(' · '),
  section: sectionOf(device),
  data: { id: device.id },
})

/** No device yet: one row naming the command that pairs one, instead of an empty screen. */
const noDevices: ScreenRow = { key: 'empty', label: 'no device is paired', detail: 'notre pair prints a link and its QR code', section: 'paired', data: {} }

const rows = (output: Schema.Json, also?: Schema.Json): ReadonlyArray<ScreenRow> => {
  const listed = ScreenSpecs.decode(Listed, output).devices
  return [...(also === undefined ? [] : statusRows(ScreenSpecs.decode(RelayStatus, also))), ...(listed.length === 0 ? [noDevices] : listed.map(deviceRow))]
}

/** The id of the device a row names, or the reason this row names none: a status row is not revocable. */
const idOf = (row: ScreenRow): string => {
  const id = ScreenSpecs.decode(RowKey, row.data).id
  if (id === undefined) throw new Error('a relay status row names no device to revoke: pick a device row')
  return id
}

/** What the revoke answered, in the words of the person who asked for it. */
const revokedText = (output: Schema.Json): string => {
  const device = ScreenSpecs.decode(Device, output)
  return `${device.name} is revoked · it must pair again to reach this installation`
}

/** What naming a device the owner's own answered: the standing it now has, in one line. */
const ownedText = (output: Schema.Json): string => {
  const device = ScreenSpecs.decode(Device, output)
  return `${device.name} acts as you now · secrets, approval modes and profiles answer it; take that back with notre devices trust ${device.id} --revoke-owner`
}

/** The relay this installation reaches, the devices paired through it, and `x` revoking one after a second press. */
const devicesScreen: ScreenSpec = {
  id: 'devices',
  title: 'Devices',
  slash: 'devices',
  load: { operation: devicesList.id, input: () => ({}) },
  also: { operation: relayStatus.id, input: () => ({}) },
  rows,
  actions: [
    {
      key: 'o',
      label: 'Name as my device',
      operation: devicesTrust.id,
      input: row => ({ id: idOf(row), owner: true, confirm: true }),
      confirm: true,
      after: 'result',
      format: ownedText,
    },
    {
      key: 'x',
      label: 'Revoke',
      operation: devicesRevoke.id,
      input: row => ({ id: idOf(row), confirm: true }),
      confirm: true,
      after: 'result',
      format: revokedText,
    },
  ],
}

export default devicesScreen
