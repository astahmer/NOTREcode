import {
  type CallerShape,
  Caller,
  type CliFailure,
  type CommandServices,
  Confirm,
  type ConfirmOptions,
  defineCliCommand,
  failure,
  Output,
  render,
} from '@notrecode/cli-plugin'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { type PairingGrant, pairingOffer } from '@notrecode/pairing/contracts'
import { Clock, Effect, Schema } from 'effect'
import { describeCarrierPath } from '@notrecode/runtime-contracts/relay-carrier'
import { type Device, devicesConfirm, devicesList, devicesRevoke, devicesSelf, devicesTrust, relayStatus } from '../contracts.ts'
import { PairOptions } from '../pair-options.ts'
import { admitCommand, guestStanding } from '../standing.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/** A disabled plugin explains how to enable it instead of answering "unknown operation". */
const requireRelay = (caller: CallerShape) =>
  caller.invoke(relayStatus, {}).pipe(
    Effect.asVoid,
    Effect.catchIf(
      error => error.code === 'not_found',
      () =>
        failure(
          'the relay is not enabled in this installation',
          'Run `notre web sign-in` for a one-use link to this installation in a browser on this machine. To pair another device over the internet, run `notre plugins enable relay`, then `notre config set relay.url wss://…` and `notre config set relay.appUrl https://…` to point it at a relay and at the page a phone opens, and `notre serve` to hold the connection.',
        ),
    ),
  )

/**
 * One relay call, local or on the server. Locally the relay plugin must be on; over `--remote-url` the server's own config
 * decides, so a laptop with the relay off can still list, revoke or pair a device on the installation that holds the
 * connection.
 */
const withRelay = Effect.fn('with relay')(function* <A>(
  use: (caller: CallerShape) => Effect.Effect<A, CliFailure, CommandServices>,
): Effect.fn.Return<A, CliFailure, CommandServices> {
  const caller = yield* Caller
  if (!caller.remote) yield* requireRelay(caller)
  return yield* use(caller)
})

const ask = (options: ConfirmOptions) => Effect.flatMap(Confirm, confirm => confirm(options))

const since = (at: number) => new Date(at).toISOString().replace(/\.\d+Z$/, 'Z')

/**
 * The day an expiry falls on, in the shape a person reads: an expiry is a date to plan around, never an age that reads
 * `now` for a device that is still valid, and never the ISO stamp only `--json` should carry.
 */
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const
const dayOf = (at: number) => {
  const day = new Date(at)
  return `${months[day.getUTCMonth()]} ${day.getUTCDate()}, ${day.getUTCFullYear()}`
}

/**
 * One device as a person reads it: the state as a word, then the facts in one column — the id whole on its own line, the
 * ages through `TextKit.age` (an ISO stamp is what `--json` carries, not what a list row shows). A device nobody confirmed
 * is waiting on this person, so its block ends with the one command that admits it. Exported for its test only.
 */
export const deviceLines = (device: Device, now: number): ReadonlyArray<string> => {
  const state =
    device.revokedAt !== null
      ? presentation.statusLabel('idle', { glyph: false, word: `revoked ${TextKit.age({ now, at: device.revokedAt, style: 'detail' })}` })
      : device.confirmedAt === null
        ? presentation.statusLabel('warning', { word: 'awaiting confirmation' })
        : presentation.statusLabel('ok', { word: 'confirmed' })
  const expires =
    device.expiresAt === null
      ? 'never; `notre devices revoke` ends it'
      : device.expiresAt <= now
        ? `expired ${dayOf(device.expiresAt)}`
        : `on ${dayOf(device.expiresAt)}`
  const lines = [
    `${device.id} · ${state}`,
    ...presentation.keyValues(
      [
        { key: 'name', value: device.name },
        { key: 'grants', value: device.expose.join(', ') },
        {
          key: 'standing',
          value: device.owner
            ? `owner device, named ${device.ownerGrantedAt === null ? 'by you' : TextKit.age({ now, at: device.ownerGrantedAt, style: 'detail' })}`
            : (guestStanding(device) ?? 'paired device'),
        },
        { key: 'last seen', value: TextKit.age({ now, at: device.lastSeenAt, style: 'detail' }) },
        { key: 'expires', value: expires },
        { key: 'approvals', value: device.approve ? 'it may approve runs' : 'you answer them' },
      ],
      { indent: '  ' },
    ),
  ]
  if (device.confirmedAt === null && device.revokedAt === null) lines.push(`  next: \`${admitCommand(device)}\``)
  return lines
}

/** A grant the flags fill in one field at a time: the contract's shape, with its optional keys writable. */
type WritableGrant = { -readonly [Key in keyof PairingGrant]: PairingGrant[Key] }

const noFields = Schema.Struct({})
const toggle = (description: string) => Schema.optionalKey(Schema.Boolean.annotate({ description }))
/** Comma lists are what the flags have always taken: `--expose @default,tools.list` is two entries. */
const commaList = (text: string) =>
  text
    .split(',')
    .map(each => each.trim())
    .filter(each => each !== '')

const deviceId = Schema.String.annotate({ description: 'Device id from `notre devices list`.' })

/** The `link` pairing method's offer, printed as its QR code and the link a phone opens. */
const pairDevice = (options: {
  /** Operation ids and groups; `--scope` replaces it, and neither keeps the historical `@default`. */
  readonly expose?: ReadonlyArray<string> | undefined
  readonly ttlSeconds: number
  /** Comma-separated scope presets or exposure entries; replaces `--expose`. */
  readonly scope?: string | undefined
  /** Device lifetime: `2h`, `7d`, `90` (seconds); absent means it never expires. */
  readonly expires?: string | undefined
  /** Owner-granted approval capability. */
  readonly approve: boolean
  /** Hold the device until the owner confirms the match code both screens show. */
  readonly confirm: boolean
}) =>
  withRelay(caller =>
    Effect.gen(function* () {
      const out = yield* Output
      if (options.expose !== undefined && options.scope !== undefined)
        return yield* failure(
          '--scope and --expose name the same grant',
          'Pass one of them: --scope ui for a preset, or --expose @default,tools.list for operation ids.',
        )
      const deviceTtl = PairOptions.deviceTtl(options.expires)
      if ('problem' in deviceTtl)
        return yield* failure(deviceTtl.problem, 'Pass --expires 2h (or 30m, 7d, 3600); leave it out for a device that never expires.')
      const expose = options.scope === undefined ? (options.expose ?? ['@default']) : PairOptions.exposeOf(options.scope)
      // Each flag adds its grant field only when it was given: an omitted lifetime is not the same as a default one.
      const grant: WritableGrant = { expose }
      if (deviceTtl.seconds !== undefined) grant.deviceTtlSeconds = deviceTtl.seconds
      if (options.approve) grant.approve = true
      if (options.confirm) grant.confirm = true
      const offer = yield* caller.invoke(pairingOffer, { method: 'link', grant, ttlSeconds: options.ttlSeconds })
      const presented = (kind: 'link' | 'qr') => offer.present.find(each => each.kind === kind)?.value ?? ''
      // The offer says where and until when, not the device's lifetime: this command named it, so it prints it back.
      const deviceExpiresAt = deviceTtl.seconds === undefined ? null : (yield* Clock.currentTimeMillis) + deviceTtl.seconds * 1_000
      yield* render(
        offer,
        Effect.gen(function* () {
          yield* out.line(presented('qr'))
          yield* out.line(presented('link'))
          yield* out.status(
            `Scan with the phone, or open the link on it. Single use, expires ${since(offer.expiresAt)}; grants ${expose.join(', ')}. The device ${deviceExpiresAt === null ? 'never expires (notre devices revoke ends it)' : `expires ${since(deviceExpiresAt)}`}. ${options.approve ? 'It may approve runs.' : 'Approvals stay with you (pair with --approve to grant them).'}${options.confirm ? ' It waits for you to compare the 8-character code both screens show and run `notre devices confirm`.' : ''} Keep \`notre serve\` running so the phone can reach this installation.`,
          )
        }),
      )
    }),
  )

const list = (options: { readonly all: boolean }) =>
  withRelay(caller =>
    Effect.gen(function* () {
      const out = yield* Output
      const result = yield* caller.invoke(devicesList, { includeRevoked: options.all })
      yield* render(
        result,
        Effect.gen(function* () {
          if (result.devices.length === 0)
            return yield* Effect.forEach(
              presentation.emptyState({
                subject: 'no paired device',
                scope: options.all ? 'on this installation, revoked ones included' : 'on this installation',
                next: { command: '`notre pair`', why: 'prints the QR code a phone scans, then `notre serve` keeps it reachable' },
              }),
              line => out.line(line),
              { discard: true },
            )
          const now = yield* Clock.currentTimeMillis
          // One block per device, a blank line between them: a device's facts never read as the next one's.
          for (const [index, device] of result.devices.entries()) {
            if (index > 0) yield* out.line()
            for (const line of deviceLines(device, now)) yield* out.line(line)
          }
        }),
      )
    }),
  )

/** `notre devices confirm`: the owner compares the code both screens showed and admits the device. */
const confirmDevice = (options: { readonly id: string; readonly code: string }) =>
  withRelay(caller =>
    Effect.gen(function* () {
      const out = yield* Output
      const device = yield* caller.invoke(devicesConfirm, { id: options.id, code: options.code })
      const now = yield* Clock.currentTimeMillis
      yield* render(
        device,
        Effect.forEach(deviceLines(device, now), line => out.line(line), { discard: true }),
      )
    }),
  )

/** `notre devices trust`: the owner names a paired device their own, or takes that standing back. */
const trust = (options: { readonly id: string; readonly asOwner: boolean; readonly revokeOwner: boolean }) =>
  withRelay(caller =>
    Effect.gen(function* () {
      const out = yield* Output
      if (options.asOwner === options.revokeOwner)
        return yield* failure(
          'name the change: --as-owner or --revoke-owner',
          'Pass one of them: --as-owner names this device the owner’s own, --revoke-owner takes that standing back.',
        )
      const device = yield* caller.invoke(devicesTrust, { id: options.id, owner: options.asOwner, confirm: true as const })
      const now = yield* Clock.currentTimeMillis
      yield* render(
        device,
        Effect.forEach(deviceLines(device, now), line => out.line(line), { discard: true }),
      )
    }),
  )

const revoke = (options: { readonly id: string; readonly yes: boolean }) =>
  withRelay(caller =>
    Effect.gen(function* () {
      const out = yield* Output
      const accepted = yield* ask({
        yes: options.yes,
        question: `Revoke ${options.id}? Its open sessions close and it must pair again.`,
        unattended: { message: `${options.id} is still paired: nobody can be asked`, hint: 'Re-run with --yes to revoke it.' },
      })
      if (!accepted) return yield* failure(`${options.id} stays paired`, 'Run `notre devices revoke <id>` again when you want to cut it off.')
      const device = yield* caller.invoke(devicesRevoke, { id: options.id, confirm: true } as const)
      const now = yield* Clock.currentTimeMillis
      yield* render(
        device,
        Effect.forEach(deviceLines(device, now), line => out.line(line), { discard: true }),
      )
    }),
  )

/** The device this command runs as: only a caller connected through the relay is one; `--revoke` cuts it off. */
const self = (options: { readonly revoke: boolean; readonly yes: boolean }) =>
  withRelay(caller =>
    Effect.gen(function* () {
      const out = yield* Output
      if (options.revoke) {
        const accepted = yield* ask({
          yes: options.yes,
          question: 'Revoke this device? It must pair again to reach the installation.',
          unattended: { message: 'this device is still paired: nobody can be asked', hint: 'Re-run with --yes to revoke it.' },
        })
        if (!accepted) return yield* failure('this device stays paired', 'Run `notre devices self --revoke` again when you want to cut it off.')
      }
      const device = yield* caller.invoke(devicesSelf, options.revoke ? { revoke: true } : {})
      const now = yield* Clock.currentTimeMillis
      yield* render(
        device,
        Effect.forEach(deviceLines(device, now), line => out.line(line), { discard: true }),
      )
    }),
  )

const status = () =>
  withRelay(caller =>
    Effect.gen(function* () {
      const out = yield* Output
      const result = yield* caller.invoke(relayStatus, {})
      // Every value in one column, aligned on the widest key: the ids and URLs a person copies out of this read never run
      // into a label, and a row the installation does not fill (no `peer url`) is left out instead of printed blank.
      const rows = [
        { key: 'relay', value: result.relay ?? '(relay.url not set)' },
        { key: 'rendezvous', value: result.rendezvous },
        { key: 'installation', value: result.installation },
        { key: 'peer url', value: result.peerUrl },
        { key: 'devices', value: `${result.devices} paired, ${result.pendingPairings} pairing link(s) open` },
        { key: 'connection', value: result.connection ?? 'held by `notre serve`, not this command' },
        ...result.direct.map(reach => ({
          key: 'direct',
          value: `${reach.kind} ${reach.addresses.join(', ')}${reach.relayUrl === undefined ? '' : ` (relay ${reach.relayUrl})`}`,
        })),
        ...result.devicePaths.map(each => ({ key: 'path', value: `${each.deviceId} ${describeCarrierPath(each.path)}` })),
      ]
      const lines = presentation.keyValues(rows, { column: presentation.cellWidth('installation') })
      yield* render(
        result,
        Effect.forEach(lines, line => out.line(line), { discard: true }),
      )
    }),
  )

export const pair = defineCliCommand({
  args: noFields,
  flags: Schema.Struct({
    scope: Schema.optionalKey(
      Schema.String.annotate({
        description:
          'Device grant as presets: view (reads), drive (@default), ui (+ agents), admin; or comma-separated operation ids (shell.run, fs.read). Default @default.',
      }),
    ),
    expose: Schema.optionalKey(
      Schema.String.annotate({
        description: 'Comma-separated exposure for the device: @default, @admin, or operation ids. @admin only when listed. Replaced by --scope.',
      }),
    ),
    expires: Schema.optionalKey(
      Schema.String.annotate({
        description: 'How long the paired device keeps access (60s–365d): 30m, 2h, 7d, 1d12h, or seconds. Omitted: no expiry until `notre devices revoke`.',
      }),
    ),
    approve: toggle(
      'Owner-granted: let this device approve and reject runs. Without it a device can start runs but a person on this installation answers their parked approvals.',
    ),
    confirm: toggle('Hold the device until you compare the 8-character code both screens show and run `notre devices confirm <id> --code XXXX-XXXX`.'),
    ttl: Schema.optionalKey(Schema.Int.annotate({ description: 'Seconds the single-use pairing link stays valid (30–86400). Default 600.' })),
  }),
  run: ({ flags }) =>
    pairDevice({
      expose: flags.expose === undefined ? undefined : commaList(flags.expose),
      ttlSeconds: flags.ttl ?? 600,
      scope: flags.scope,
      expires: flags.expires,
      approve: flags.approve === true,
      confirm: flags.confirm === true,
    }),
})

export const listDevices = defineCliCommand({
  args: noFields,
  flags: Schema.Struct({ all: toggle('Include revoked devices.') }),
  run: ({ flags }) => list({ all: flags.all === true }),
})

export const trustDevice = defineCliCommand({
  args: Schema.Struct({ id: deviceId }),
  flags: Schema.Struct({
    asOwner: toggle('Name this device the owner’s own: it then acts with your standing (reveals secrets, sets approval modes, saves profiles).'),
    revokeOwner: toggle('Take that standing back; the device stays paired with its grants.'),
  }),
  run: ({ args, flags }) => trust({ id: args.id, asOwner: flags.asOwner === true, revokeOwner: flags.revokeOwner === true }),
})

export const revokeDevice = defineCliCommand({
  args: Schema.Struct({ id: deviceId }),
  flags: Schema.Struct({ yes: toggle('Revoke without asking (scripts).') }),
  run: ({ args, flags }) => revoke({ id: args.id, yes: flags.yes === true }),
})

export const confirmDeviceCommand = defineCliCommand({
  args: Schema.Struct({ id: deviceId }),
  flags: Schema.Struct({
    code: Schema.String.annotate({ description: 'The 8-character match code both screens showed (`XXXX-XXXX`); its dash, spaces and case do not matter.' }),
  }),
  run: ({ args, flags }) => confirmDevice({ id: args.id, code: flags.code }),
})

export const selfDevice = defineCliCommand({
  args: noFields,
  flags: Schema.Struct({
    revoke: toggle('Revoke the device this command runs as.'),
    yes: toggle('Revoke without asking (scripts).'),
  }),
  run: ({ flags }) => self({ revoke: flags.revoke === true, yes: flags.yes === true }),
})

export const relayStatusCommand = defineCliCommand({ args: noFields, flags: noFields, run: () => status() })
