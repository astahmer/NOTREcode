import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { HeldCapability, IssuedShare } from '@notrecode/federation/contracts'
import { Schema } from 'effect'

/** The same minute-precision stamp the other screens print, in UTC so a frame is the same on every machine. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/**
 * A did:key is 60+ characters and its prefix is the same on every row, so a row names the tail: enough to tell two
 * grantees apart, short enough to leave the operations on the line.
 */
const tail = (did: string): string => (did.length <= 12 ? did : `…${did.slice(-8)}`)

/** The day a grant lapses: the minute matters to `notre shares list`, the day is what a row has room for. */
const day = (at: number): string => moment(at).slice(0, 10)

/** What a row's keys read: which grant it is, and which half of the screen it came from (`capabilityId` null when held). */
const RowKey = Schema.Struct({
  resource: Schema.String,
  capabilityId: Schema.NullOr(Schema.String),
  state: Schema.Literals(['offered', 'revoked', 'held']),
})

const keyOf = (row: ScreenRow) => ScreenSpecs.decode(RowKey, row.data)

/** A grant this installation issued: live ones are revocable, revoked ones stay listed so the reversal is visible. */
const issuedRow = (share: Schema.Schema.Type<typeof IssuedShare>): ScreenRow => ({
  key: `issued:${share.capabilityId}`,
  label: `${share.revoked ? '✗' : '●'} ${share.kind} ${share.name} · ${tail(share.grantee)}`,
  detail: [day(share.expiresAt), share.operations.join(', '), ...(share.revoked ? ['revoked'] : [])].join(' · '),
  section: share.revoked ? 'revoked here' : 'granted here',
  data: { resource: share.resource, capabilityId: share.capabilityId, state: share.revoked ? 'revoked' : 'offered' },
})

/** A capability another installation granted this one: readable, never revocable here (only its owner can revoke it). */
const heldRow = (held: Schema.Schema.Type<typeof HeldCapability>): ScreenRow => ({
  key: `held:${held.resource}`,
  // The resource id names the owner's key in full, which no row has room for: its kind and name tell the rows apart.
  label: `✓ ${held.resource.split('/').slice(-2).join('/')}`,
  detail: [day(held.expiresAt), held.operations.join(', ')].join(' · '),
  section: 'granted to you',
  data: { resource: held.resource, capabilityId: null, state: 'held' },
})

/**
 * Who may use what here: the grants this installation issued (what another installation's participant may call, and
 * `r` to take one back), then the capabilities other installations granted this one. When nothing is shared either way,
 * one row names the command that shares something.
 */
const rows = (output: Schema.Json, also?: Schema.Json): ReadonlyArray<ScreenRow> => {
  const issued = ScreenSpecs.decode(Schema.Array(IssuedShare), output)
  const held = also === undefined ? [] : ScreenSpecs.decode(Schema.Array(HeldCapability), also)
  const listed = [...issued.map(issuedRow), ...held.map(heldRow)]
  if (listed.length > 0) return listed
  return [
    {
      key: 'nothing-shared',
      label: '○ nothing shared either way',
      detail: 'share one with `notre agents share <agent> --with <did>`; an invitation another installation sends appears here once `notre accept` stores it',
      section: 'granted here',
      data: { resource: '', capabilityId: null, state: 'offered' },
    },
  ]
}

/** What `r` sends, or why this row cannot be revoked from here: a refusal reads as the next step, never as a dead end. */
const revokeInput = (row: ScreenRow): Schema.Json => {
  const key = keyOf(row)
  if (key.state === 'held') throw new Error(`only its owner can revoke it: this installation holds ${key.resource}, it does not own it`)
  if (key.state === 'revoked') throw new Error('that grant is already revoked: share it again to reverse')
  if (key.capabilityId === null) throw new Error('share something first: `notre agents share <agent> --with <did>`')
  return { resource: key.resource, capabilityId: key.capabilityId, confirm: true }
}

const revokedText = (): string => 'revoked: the host refuses its next call; share the same agent or worker again to reverse it.'

/** Every grant this installation issued and every capability it holds: `r` takes an issued one back after a second press. */
const federationScreen: ScreenSpec = {
  id: 'federation',
  title: 'Federation',
  slash: 'federation',
  load: { operation: 'shares.list', input: () => ({}) },
  also: { operation: 'capabilities.list', input: () => ({}) },
  rows,
  actions: [
    {
      key: 'r',
      label: 'Revoke',
      operation: 'capabilities.revoke',
      input: revokeInput,
      confirm: true,
      after: 'result',
      format: revokedText,
    },
  ],
}

/** The `./tui/federation` module `notrecode.tui` declares: the TUI loads it the first time `/federation` opens. */
export default federationScreen
