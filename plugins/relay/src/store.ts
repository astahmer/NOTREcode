import type { Migration } from '@notrecode/storage'
import { transaction } from '@notrecode/storage'
import { Clock, Effect, Schema } from 'effect'
import { Digest, SecureRandom } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'
import { SqlClient } from 'effect/sql'
import { type Device, RelayFailure } from './contracts.ts'

const tables = [
  'CREATE TABLE IF NOT EXISTS relay_devices (id TEXT PRIMARY KEY, did TEXT NOT NULL UNIQUE, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, expose TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER, revoked_at INTEGER)',
  'CREATE TABLE IF NOT EXISTS relay_pairings (id TEXT PRIMARY KEY, secret BLOB NOT NULL, expose TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)',
]

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-relay',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.forEach(tables, statement => sql.unsafe(statement), { discard: true, concurrency: 1 }),
    ),
  },
  {
    // Appended: an existing installation keeps its devices, and upgrades get a nullable expiry and a refused approval capability.
    id: '002-device-lifetime',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.forEach(
        [
          'ALTER TABLE relay_devices ADD COLUMN expires_at INTEGER',
          'ALTER TABLE relay_devices ADD COLUMN approve INTEGER NOT NULL DEFAULT 0',
          'ALTER TABLE relay_pairings ADD COLUMN device_ttl_ms INTEGER',
          'ALTER TABLE relay_pairings ADD COLUMN approve INTEGER NOT NULL DEFAULT 0',
        ],
        statement => sql.unsafe(statement),
        { discard: true, concurrency: 1 },
      ),
    ),
  },
  {
    // Appended: an existing installation keeps its devices; every device that paired before this migration was admitted
    // on the handshake alone, so it counts as confirmed rather than blocked on a code nobody can retype.
    id: '003-device-confirmation',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.forEach(
        [
          'ALTER TABLE relay_devices ADD COLUMN confirmed_at INTEGER',
          // The match code lives here only while a device waits for its owner, who reads it from `notre devices list` in
          // another process; it is worthless without that device's live handshake and cleared the moment it is confirmed.
          'ALTER TABLE relay_devices ADD COLUMN sas TEXT',
          'ALTER TABLE relay_pairings ADD COLUMN confirm INTEGER NOT NULL DEFAULT 0',
          'UPDATE relay_devices SET confirmed_at = created_at WHERE confirmed_at IS NULL',
        ],
        statement => sql.unsafe(statement),
        { discard: true, concurrency: 1 },
      ),
    ),
  },
  {
    // Appended: the `code` method's doors and the requests they park. A door is a pairing row with no secret (`kind`
    // `code`), so its grant is the one place exposure, lifetime and approval already live; a request is one joiner
    // waiting for the owner's decision, and `device_id`/`token` are what the owner's approval created for it.
    id: '004-pairing-code',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.forEach(
        [
          "ALTER TABLE relay_pairings ADD COLUMN kind TEXT NOT NULL DEFAULT 'link'",
          // Which pairing minted a device, so a client can follow one link to the device it became (`pairing.watch`).
          'ALTER TABLE relay_devices ADD COLUMN pairing TEXT',
          'CREATE TABLE IF NOT EXISTS relay_requests (id TEXT PRIMARY KEY, door TEXT NOT NULL, did TEXT NOT NULL, name TEXT NOT NULL, code TEXT NOT NULL, status TEXT NOT NULL, device_id TEXT, token TEXT, created_at INTEGER NOT NULL)',
          'CREATE INDEX IF NOT EXISTS relay_requests_door ON relay_requests (door)',
        ],
        statement => sql.unsafe(statement),
        { discard: true, concurrency: 1 },
      ),
    ),
  },
  {
    // Appended: an approval no longer writes the device's bearer token into its request row (the serving channel mints
    // it in memory when it hands it over), so a token an earlier build left there is scrubbed.
    id: '005-request-token-at-rest',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql.unsafe('UPDATE relay_requests SET token = NULL').pipe(Effect.asVoid)),
  },
  {
    // Appended: the owner may name a paired device as their own (r81), so its calls run with the owner's standing. An
    // existing installation keeps its devices as ordinary paired devices until the owner names one.
    id: '006-owner-device',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.forEach(
        [
          'ALTER TABLE relay_devices ADD COLUMN owner INTEGER NOT NULL DEFAULT 0',
          'ALTER TABLE relay_devices ADD COLUMN owner_granted_at INTEGER',
          'ALTER TABLE relay_devices ADD COLUMN owner_granted_by TEXT',
        ],
        statement => sql.unsafe(statement),
        { discard: true, concurrency: 1 },
      ),
    ),
  },
  {
    // Appended (M48, D122): a device may pair from a named person's invitation and speak for its guest. Nullable columns,
    // so every existing device and pairing stays an owner-side one exactly as before.
    id: '007-relay-device-guest-m48',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.forEach(
        [
          'ALTER TABLE relay_devices ADD COLUMN guest TEXT',
          'ALTER TABLE relay_devices ADD COLUMN invite TEXT',
          'ALTER TABLE relay_pairings ADD COLUMN guest TEXT',
          'ALTER TABLE relay_pairings ADD COLUMN invite TEXT',
          'CREATE INDEX IF NOT EXISTS relay_devices_invite ON relay_devices (invite)',
        ],
        statement => sql.unsafe(statement),
        { discard: true, concurrency: 1 },
      ),
    ),
  },
  {
    // Appended (M48, D122): a guest phone ends no later than the invitation it paired from. The pairing row keeps that
    // instant until a phone opens the link; null for every other pairing, which keeps its own lifetime as before.
    id: '008-relay-guest-expiry-m48',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      sql.unsafe('ALTER TABLE relay_pairings ADD COLUMN device_expires_by INTEGER').pipe(Effect.asVoid),
    ),
  },
  {
    // Appended (M48, D122): the invitation's label (the invited person's name, else its id), copied when the phone pairs
    // so every device list can say "guest · <label>" without asking the invitations plugin for each row. Null elsewhere.
    id: '009-relay-guest-label-m48',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.forEach(
        ['ALTER TABLE relay_pairings ADD COLUMN guest_label TEXT', 'ALTER TABLE relay_devices ADD COLUMN guest_label TEXT'],
        statement => sql.unsafe(statement),
        { discard: true, concurrency: 1 },
      ),
    ),
  },
  {
    // Appended (M58): a phone with no invitation asks to view or comment on one thread through the relay. A thread takes
    // such requests only while someone who may manage it opened it to them (`relay_ask_threads`, who and when); each
    // request lives five minutes in `relay_asks` with the two words both screens show, and an approval names the device
    // it became. New tables only: nothing an installation already holds changes.
    id: '010-relay-ask-m58',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.forEach(
        [
          'CREATE TABLE IF NOT EXISTS relay_ask_threads (thread TEXT PRIMARY KEY, opened_by TEXT NOT NULL, opened_at INTEGER NOT NULL)',
          'CREATE TABLE IF NOT EXISTS relay_asks (id TEXT PRIMARY KEY, thread TEXT NOT NULL, role TEXT NOT NULL, did TEXT NOT NULL, name TEXT NOT NULL, code TEXT NOT NULL, status TEXT NOT NULL, device_id TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)',
          'CREATE INDEX IF NOT EXISTS relay_asks_thread ON relay_asks (thread, status)',
        ],
        statement => sql.unsafe(statement),
        { discard: true, concurrency: 1 },
      ),
    ),
  },
  {
    // Appended (M71, D168): a phone already let in to one thread may be let in to more, each through its own one-person
    // invitation, as the same device. `relay_device_threads` keeps the invitations added to a device after the one it was
    // bound to, so revoking one ends that thread alone; `invite_ended_at` marks a device whose own invitation was revoked
    // while an added one still holds it. New table and a nullable column: every existing device reads exactly as before.
    id: '011-phone-threads-m71',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.forEach(
        [
          'CREATE TABLE IF NOT EXISTS relay_device_threads (device_id TEXT NOT NULL, invite TEXT NOT NULL, thread TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, ended_at INTEGER, PRIMARY KEY (device_id, invite))',
          'CREATE INDEX IF NOT EXISTS relay_device_threads_invite ON relay_device_threads (invite)',
          'ALTER TABLE relay_devices ADD COLUMN invite_ended_at INTEGER',
        ],
        statement => sql.unsafe(statement),
        { discard: true, concurrency: 1 },
      ),
    ),
  },
]
const maxPairingAttempts = 5

/** Phones one thread holds waiting at once (M58). Beyond it the thread answers busy until someone decides or they leave. */
const maxAsksPerThread = 3

/** Phones the whole installation holds waiting at once (M58), across every thread opened to requests. */
const maxAsks = 20

/**
 * Requests nobody let in that one opening of a thread's link takes (M58, per opening since M68, D163), whether they
 * wait, hung up, ran out or were turned down. A phone that hangs up frees its waiting slot at once, so without this count
 * a link held by a stranger could ask and hang up in a loop, and each turn would ring the sharer's bell, push and email
 * again. It counts per opening, not per window of time: a key is free to mint and time is free to wait out, an opening
 * only a manager gives. The request past it closes the link until a manager opens it again; phones let in spend none.
 */
const maxAsksPerOpening = 10

/** How long a decided or abandoned request is kept for the phone still reading it, before the next request sweeps it. */
const askKeptMs = 60 * 60 * 1_000

/** A phone's request to view or comment on one thread (M58), and what became of it. */
export interface AskRow {
  readonly id: string
  readonly thread: string
  readonly role: 'viewer' | 'commenter'
  readonly did: string
  /** The name the person typed on the phone. */
  readonly name: string
  /** The two words both screens show. */
  readonly code: string
  readonly status: 'pending' | 'allowed' | 'refused' | 'expired' | 'gone'
  readonly deviceId: string | null
  readonly createdAt: number
  readonly expiresAt: number
}

const AskDbRow = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  role: Schema.Literals(['viewer', 'commenter']),
  did: Schema.String,
  name: Schema.String,
  code: Schema.String,
  status: Schema.Literals(['pending', 'allowed', 'refused', 'expired', 'gone']),
  device_id: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
  expires_at: Schema.Number,
})
const decodeAsks = Schema.decodeUnknownEffect(Schema.Array(AskDbRow))
const decodeOpeners = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ opened_by: Schema.String })))
const decodeOpenings = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ opened_by: Schema.String, opened_at: Schema.Number })))
const decodeAskIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String })))

/** A pending request past its five minutes reads as expired, whether or not a sweep wrote it yet. */
const askOf = (row: typeof AskDbRow.Type, now: number): AskRow => ({
  id: row.id,
  thread: row.thread,
  role: row.role,
  did: row.did,
  name: row.name,
  code: row.code,
  status: row.status === 'pending' && row.expires_at <= now ? 'expired' : row.status,
  deviceId: row.device_id,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
})

/** A door the owner refused this many times is burned: a code that keeps being declined stops being a way in. */
const maxRefusedRequests = 5

/** Joiners one door parks at once. Beyond it the door answers nothing until the owner decides. */
const maxPendingRequests = 5

/** A request the owner has not decided yet, and what their decision made of it. */
export interface PairingRequestRow {
  readonly id: string
  /** The door (a `code` offer) it asked at. */
  readonly door: string
  readonly did: string
  readonly name: string
  /** The 8-character code both sides show; what the owner compares before deciding. */
  readonly code: string
  readonly status: 'pending' | 'allowed' | 'refused' | 'expired'
  /** The device an approval created for it. */
  readonly deviceId: string | null
  readonly createdAt: number
}

const DeviceRow = Schema.Struct({
  id: Schema.String,
  did: Schema.String,
  name: Schema.String,
  expose: Schema.fromJsonString(Schema.Array(Schema.String)),
  expires_at: Schema.NullOr(Schema.Number),
  approve: Schema.Number,
  owner: Schema.Number,
  owner_granted_at: Schema.NullOr(Schema.Number),
  owner_granted_by: Schema.NullOr(Schema.String),
  confirmed_at: Schema.NullOr(Schema.Number),
  sas: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
  last_seen_at: Schema.NullOr(Schema.Number),
  revoked_at: Schema.NullOr(Schema.Number),
  guest: Schema.NullOr(Schema.String),
  invite: Schema.NullOr(Schema.String),
  guest_label: Schema.NullOr(Schema.String),
})
const decodeDevices = Schema.decodeUnknownEffect(Schema.Array(DeviceRow))
/** A device read for its invitations (M71): with when its own invitation ended while an added thread still held it. */
const decodeInvitedDevices = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ ...DeviceRow.fields, invite_ended_at: Schema.NullOr(Schema.Number) })))
/** One invitation added to a device (M71): the thread it let the device into, from when, until when, and when it ended. */
const decodeAddedRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      device_id: Schema.String,
      invite: Schema.String,
      thread: Schema.String,
      created_at: Schema.Number,
      expires_at: Schema.Number,
      ended_at: Schema.NullOr(Schema.Number),
    }),
  ),
)
const PairingRow = Schema.Struct({
  secret: Schema.Uint8Array,
  expose: Schema.fromJsonString(Schema.Array(Schema.String)),
  expires_at: Schema.Number,
  device_ttl_ms: Schema.NullOr(Schema.Number),
  approve: Schema.Number,
  confirm: Schema.Number,
  guest: Schema.NullOr(Schema.String),
  invite: Schema.NullOr(Schema.String),
  device_expires_by: Schema.NullOr(Schema.Number),
  guest_label: Schema.NullOr(Schema.String),
})
const decodePairings = Schema.decodeUnknownEffect(Schema.Array(PairingRow))
const CountRow = Schema.Array(Schema.Struct({ count: Schema.Number }))
const decodeCount = Schema.decodeUnknownEffect(CountRow)

const DoorRow = Schema.Struct({
  expose: Schema.fromJsonString(Schema.Array(Schema.String)),
  expires_at: Schema.Number,
  device_ttl_ms: Schema.NullOr(Schema.Number),
  approve: Schema.Number,
})
const decodeDoors = Schema.decodeUnknownEffect(Schema.Array(DoorRow))

const RequestRow = Schema.Struct({
  id: Schema.String,
  door: Schema.String,
  did: Schema.String,
  name: Schema.String,
  code: Schema.String,
  /** A row this build does not know is a decode failure, not a request silently treated as pending. */
  status: Schema.Literals(['pending', 'allowed', 'refused', 'expired']),
  device_id: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
  door_expires_at: Schema.Number,
})
const decodeRequests = Schema.decodeUnknownEffect(Schema.Array(RequestRow))
const decodeStatusCounts = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ status: Schema.String, count: Schema.Number })))
const decodeDeviceIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ device_id: Schema.String })))
const decodeAddedInvites = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ invite: Schema.String })))
const decodePendingApprovals = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      door: Schema.String,
      did: Schema.String,
      name: Schema.String,
      code: Schema.String,
      status: Schema.Literals(['pending', 'allowed', 'refused', 'expired']),
      device_id: Schema.NullOr(Schema.String),
      created_at: Schema.Number,
      door_expires_at: Schema.Number,
      expose: Schema.fromJsonString(Schema.Array(Schema.String)),
      device_ttl_ms: Schema.NullOr(Schema.Number),
      approve: Schema.Number,
    }),
  ),
)

/** One parked request as a caller reads it: a pending one whose door expired reads `expired`, not `pending`. */
const requestOf = (row: typeof RequestRow.Type, now: number): PairingRequestRow => ({
  id: row.id,
  door: row.door,
  did: row.did,
  name: row.name,
  code: row.code,
  status: row.status === 'pending' && row.door_expires_at <= now ? 'expired' : row.status,
  deviceId: row.device_id,
  createdAt: row.created_at,
})

const deviceOf = (row: typeof DeviceRow.Type): Device => ({
  id: row.id,
  did: row.did,
  name: row.name,
  expose: row.expose,
  expiresAt: row.expires_at,
  approve: row.approve === 1,
  owner: row.owner === 1,
  ownerGrantedAt: row.owner_granted_at,
  ownerGrantedBy: row.owner_granted_by,
  confirmedAt: row.confirmed_at,
  sas: row.sas,
  createdAt: row.created_at,
  lastSeenAt: row.last_seen_at,
  revokedAt: row.revoked_at,
  guest: row.guest,
  invite: row.invite,
  guestLabel: row.guest_label,
})

/**
 * The invitation guest a device speaks for (D122), `undefined` for the owner's own devices: the one place a host, a guard
 * and a list decide which of the two a row is.
 */
const deviceGuest = (device: Device): string | undefined => (device.guest === undefined || device.guest === null ? undefined : device.guest)

/**
 * When a device paired at `now` ends: its lifetime from then, but never past `expiresBy` (a guest phone's invitation,
 * D122), so the earlier of the two wins; `null` when neither bounds it.
 */
const deviceExpiry = (options: { readonly now: number; readonly deviceTtlMs: number | null; readonly expiresBy: number | null }): number | null => {
  const lifetime = options.deviceTtlMs === null ? null : options.now + options.deviceTtlMs
  if (options.expiresBy === null) return lifetime
  return lifetime === null ? options.expiresBy : Math.min(lifetime, options.expiresBy)
}

/** Why the installation must refuse this device at `now`, in the order the refusal text names: revoked, out of lifetime, unconfirmed. */
export type DeviceRefusal = 'revoked' | 'expired' | 'unconfirmed'

/** The one place the order of those refusals lives; `undefined` means the device may reach the installation. */
const deviceRefusal = (device: Device, now: number): DeviceRefusal | undefined => {
  if (device.revokedAt !== null) return 'revoked'
  if (device.expiresAt !== null && device.expiresAt <= now) return 'expired'
  return device.confirmedAt === null ? 'unconfirmed' : undefined
}

/**
 * The device that holds an invitation's guest at `now` (D122): bound to it and neither revoked nor expired. A phone still
 * waiting for its match code holds it too, so the sharer decides that one (Deny frees it) before another phone binds.
 */
const holdsInvite = (device: Device, now: number): boolean => {
  const refusal = deviceRefusal(device, now)
  return device.invite !== null && device.invite !== undefined && (refusal === undefined || refusal === 'unconfirmed')
}

/** Why a phone may not bind this invitation: another phone holds its guest already (D122, one holder per guest). */
const inviteHeld = (options: { readonly invite: string; readonly holder: Device }) =>
  new RelayFailure({
    message: `invitation ${options.invite} already has a phone: ${options.holder.name}`,
    hint:
      options.holder.confirmedAt === null
        ? 'One invitation binds one phone. Deny the phone waiting in Share first, then pair again.'
        : 'One invitation binds one phone. To move the person to another phone, revoke this invitation and invite them again.',
  })

/** What a device row answers to (D122): whose guest it speaks for, why it is refused, whether it holds its invitation. */
export class DeviceRules {
  static readonly guest = deviceGuest
  static readonly refusal = deviceRefusal
  static readonly holdsInvite = holdsInvite
  static readonly inviteHeld = inviteHeld
}

const storageFailure = (cause: { readonly message: string }) =>
  new RelayFailure({ message: `relay storage failed: ${cause.message}`, hint: 'Check that the installation database is writable, then retry.' })

const randomId = (prefix: string, bytes: number) =>
  Effect.flatMap(Effect.service(SecureRandom.SecureRandom), random => Effect.map(random.randomBytes(bytes), raw => `${prefix}${Base64Url.encode(raw)}`))

const hashToken = (token: string) =>
  Effect.flatMap(Effect.service(Digest.Digest), digest =>
    Effect.map(Effect.orDie(digest.digest(Digest.sha256, new TextEncoder().encode(token))), raw => Base64Url.encode(raw)),
  )

/** A fresh device bearer token and the hash the device row keeps: the token itself is never stored. */
const mintToken = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom
  const token = `mrt_${Base64Url.encode(yield* random.randomBytes(32))}`

  return { token, hash: yield* hashToken(token) }
})

/** Devices and pending pairings on the installation's own sqlite file, shared by `notre pair` and the serving process. */
export const makeDeviceStore = (sql: SqlClient.SqlClient) => {
  const run = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) => Effect.mapError(effect, storageFailure)

  /** The device columns every read selects, in one place: each one builds the same `Device`. */
  const deviceColumns = sql`id, did, name, expose, expires_at, approve, owner, owner_granted_at, owner_granted_by, confirmed_at, sas, created_at, last_seen_at, revoked_at, guest, invite, guest_label`

  /** A parked request with the door it waits at: its expiry decides whether a pending one still counts as waiting. */
  const requestSelect = sql`SELECT r.id, r.door, r.did, r.name, r.code, r.status, r.device_id, r.created_at, p.expires_at AS door_expires_at FROM relay_requests r JOIN relay_pairings p ON p.id = r.door`

  const createPairing = Effect.fn('relay pairing create')(function* (options: {
    readonly expose: ReadonlyArray<string>
    readonly ttlMs: number
    /** Lifetime the paired device gets; absent/null pairs a device that never expires. */
    readonly deviceTtlMs?: number | null
    /** Owner-granted: whether the paired device may approve and reject runs. */
    readonly approve: boolean
    /** Whether the owner must confirm the match code both screens show before the device reaches anything. */
    readonly confirm: boolean
    /**
     * The invitation guest the device will speak for (D122), the invitation's label device lists show, and the instant it
     * ends at the latest (its invitation's expiry), whatever its lifetime says; absent for an owner-side pairing.
     */
    readonly bind?: { readonly guest: string; readonly invite: string; readonly label: string; readonly expiresBy: number } | undefined
  }) {
    const random = yield* SecureRandom.SecureRandom
    const id = yield* randomId('p_', 12)
    const secret = yield* random.randomBytes(32)
    const now = yield* Clock.currentTimeMillis
    const expiresAt = now + options.ttlMs
    const deviceTtlMs = options.deviceTtlMs ?? null
    const expiresBy = options.bind?.expiresBy ?? null
    yield* run(sql`DELETE FROM relay_pairings WHERE expires_at < ${now}`)
    yield* run(
      sql`INSERT INTO relay_pairings (id, secret, expose, expires_at, device_ttl_ms, approve, confirm, kind, guest, invite, device_expires_by, guest_label) VALUES (${id}, ${secret}, ${JSON.stringify(options.expose)}, ${expiresAt}, ${deviceTtlMs}, ${options.approve ? 1 : 0}, ${options.confirm ? 1 : 0}, 'link', ${options.bind?.guest ?? null}, ${options.bind?.invite ?? null}, ${expiresBy}, ${options.bind?.label ?? null})`,
    )

    return {
      id,
      secret: Base64Url.encode(secret),
      expiresAt,
      deviceExpiresAt: deviceExpiry({ now, deviceTtlMs, expiresBy }),
      approve: options.approve,
      confirm: options.confirm,
    }
  })

  /** The secret of a live pairing; counts the attempt, so a pairing burns after `maxPairingAttempts` handshakes. */
  const pairingSecret = Effect.fn('relay pairing secret')(function* (id: string) {
    const now = yield* Clock.currentTimeMillis
    const rows = yield* run(
      sql`SELECT secret, expose, expires_at, device_ttl_ms, approve, confirm, guest, invite, device_expires_by, guest_label FROM relay_pairings WHERE id = ${id} AND kind = 'link' AND expires_at >= ${now} AND attempts < ${maxPairingAttempts}`.pipe(
        Effect.flatMap(decodePairings),
      ),
    )
    const row = rows[0]
    if (row === undefined) return undefined
    yield* run(sql`UPDATE relay_pairings SET attempts = attempts + 1 WHERE id = ${id}`)

    return row.secret
  })

  /** One device row, from a grant: the pairing registry every method writes to. The token comes back to its caller only. */
  const insertDevice = Effect.fn('relay device insert')(function* (options: {
    readonly did: string
    readonly name: string
    readonly grant: { readonly expose: ReadonlyArray<string>; readonly deviceTtlMs: number | null; readonly approve: boolean }
    readonly confirmedAt: number | null
    readonly sas: string | null
    readonly pairing: string | null
    readonly now: number
    /** The invitation guest this device speaks for and that invitation's label (D122); absent for an owner-side device. */
    readonly bind?: { readonly guest: string; readonly invite: string; readonly label: string | null } | null | undefined
    /** The instant the device ends at the latest, whatever its lifetime says (a guest's invitation expiry, D122). */
    readonly expiresBy?: number | null | undefined
  }) {
    const { token, hash: tokenHash } = yield* mintToken
    const id = yield* randomId('dev_', 9)
    yield* sql`DELETE FROM relay_devices WHERE did = ${options.did}`
    const expiresAt = deviceExpiry({ now: options.now, deviceTtlMs: options.grant.deviceTtlMs, expiresBy: options.expiresBy ?? null })
    const guest = options.bind?.guest ?? null
    const invite = options.bind?.invite ?? null
    const guestLabel = options.bind?.label ?? null
    yield* sql`INSERT INTO relay_devices (id, did, name, token_hash, expose, expires_at, approve, confirmed_at, sas, created_at, pairing, guest, invite, guest_label) VALUES (${id}, ${options.did}, ${options.name}, ${tokenHash}, ${JSON.stringify(options.grant.expose)}, ${expiresAt}, ${options.grant.approve ? 1 : 0}, ${options.confirmedAt}, ${options.sas}, ${options.now}, ${options.pairing}, ${guest}, ${invite}, ${guestLabel})`

    return {
      device: {
        id,
        did: options.did,
        name: options.name,
        expose: options.grant.expose,
        expiresAt,
        approve: options.grant.approve,
        owner: false,
        ownerGrantedAt: null,
        ownerGrantedBy: null,
        confirmedAt: options.confirmedAt,
        sas: options.sas,
        createdAt: options.now,
        lastSeenAt: null,
        revokedAt: null,
        guest,
        invite,
        guestLabel,
      } satisfies Device,
      token,
    }
  })

  /** Consumes the pairing and registers the device in one transaction: a secret pairs exactly one device. */
  const completePairing = Effect.fn('relay pairing complete')(function* (options: {
    readonly pairing: string
    readonly did: string
    readonly name: string
    /** The match code this handshake showed the device; kept only while the device waits for its owner. */
    readonly sas: string
  }) {
    const now = yield* Clock.currentTimeMillis
    const device = yield* transaction(
      Effect.gen(function* () {
        const rows =
          yield* sql`SELECT secret, expose, expires_at, device_ttl_ms, approve, confirm, guest, invite, device_expires_by, guest_label FROM relay_pairings WHERE id = ${options.pairing} AND kind = 'link' AND expires_at >= ${now}`.pipe(
            Effect.flatMap(decodePairings),
          )
        const pairing = rows[0]
        if (pairing === undefined) return undefined
        // One phone per invitation (D122): two links minted before either was opened bind only the first phone to open one.
        if (pairing.invite !== null) {
          const bound = yield* sql`SELECT ${deviceColumns} FROM relay_devices WHERE invite = ${pairing.invite} AND revoked_at IS NULL`.pipe(
            Effect.flatMap(decodeDevices),
          )
          const holder = bound.map(deviceOf).find(device => holdsInvite(device, now))
          if (holder !== undefined) return { held: inviteHeld({ invite: pairing.invite, holder }) } as const
        }
        yield* sql`DELETE FROM relay_pairings WHERE id = ${options.pairing}`
        // A pairing that asked for confirmation starts unconfirmed: the owner's code check is what admits the device.
        const confirmedAt = pairing.confirm === 1 ? null : now
        return yield* insertDevice({
          did: options.did,
          name: options.name,
          grant: { expose: pairing.expose, deviceTtlMs: pairing.device_ttl_ms, approve: pairing.approve === 1 },
          confirmedAt,
          sas: confirmedAt === null ? options.sas : null,
          pairing: options.pairing,
          now,
          bind: pairing.guest === null || pairing.invite === null ? null : { guest: pairing.guest, invite: pairing.invite, label: pairing.guest_label },
          expiresBy: pairing.device_expires_by,
        })
      }),
    ).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(storageFailure))
    if (device !== undefined && 'held' in device) return yield* device.held

    return device
  })

  /**
   * Mints a `code` door: a reusable offer that carries **no secret**, only the grant a joiner would receive and how long it
   * answers. It is a pairing row of kind `code`, so the exposure, lifetime and approval a door grants live where every
   * other pairing keeps them, and the attempt counter that burns a guessed link stays link-only.
   */
  const createDoor = Effect.fn('relay door create')(function* (options: {
    readonly expose: ReadonlyArray<string>
    readonly ttlMs: number
    readonly deviceTtlMs?: number | null
    readonly approve: boolean
  }) {
    const id = yield* randomId('d_', 12)
    const now = yield* Clock.currentTimeMillis
    const expiresAt = now + options.ttlMs
    const deviceTtlMs = options.deviceTtlMs ?? null
    yield* run(sql`DELETE FROM relay_pairings WHERE expires_at < ${now}`)
    yield* run(sql`DELETE FROM relay_requests WHERE door NOT IN (SELECT id FROM relay_pairings)`)
    yield* run(
      sql`INSERT INTO relay_pairings (id, secret, expose, expires_at, device_ttl_ms, approve, confirm, kind) VALUES (${id}, ${new Uint8Array(0)}, ${JSON.stringify(options.expose)}, ${expiresAt}, ${deviceTtlMs}, ${options.approve ? 1 : 0}, 0, 'code')`,
    )

    return { id, expiresAt, deviceExpiresAt: deviceTtlMs === null ? null : now + deviceTtlMs, approve: options.approve }
  })

  /** A live door's grant, or `undefined` when it expired or was never one. */
  const door = Effect.fn('relay door read')(function* (id: string) {
    const now = yield* Clock.currentTimeMillis
    const rows = yield* run(
      sql`SELECT expose, expires_at, device_ttl_ms, approve FROM relay_pairings WHERE id = ${id} AND kind = 'code' AND expires_at >= ${now}`.pipe(
        Effect.flatMap(decodeDoors),
      ),
    )

    const row = rows[0]
    if (row === undefined) return undefined
    return { expose: row.expose, deviceTtlMs: row.device_ttl_ms, approve: row.approve === 1, expiresAt: row.expires_at }
  })

  /**
   * Parks one joiner at a door and returns it, or `undefined` when the door is gone, expired, burned by `maxRefusedRequests`
   * refusals, or already holds `maxPendingRequests` joiners: a door stops answering instead of queueing unbounded work.
   */
  const createRequest = Effect.fn('relay request create')(function* (options: {
    readonly door: string
    readonly did: string
    readonly name: string
    readonly sas: string
  }) {
    const now = yield* Clock.currentTimeMillis
    const request = yield* transaction(
      Effect.gen(function* () {
        const doors =
          yield* sql`SELECT expose, expires_at, device_ttl_ms, approve FROM relay_pairings WHERE id = ${options.door} AND kind = 'code' AND expires_at >= ${now}`.pipe(
            Effect.flatMap(decodeDoors),
          )
        if (doors[0] === undefined) return undefined
        const counts =
          yield* sql`SELECT status, COUNT(*) AS count FROM relay_requests WHERE door = ${options.door} AND status IN ('pending', 'refused') GROUP BY status`.pipe(
            Effect.flatMap(decodeStatusCounts),
          )
        const of = (status: string) => counts.find(row => row.status === status)?.count ?? 0
        if (of('refused') >= maxRefusedRequests) return undefined
        if (of('pending') >= maxPendingRequests) return undefined
        const id = yield* randomId('req_', 9)
        yield* sql`INSERT INTO relay_requests (id, door, did, name, code, status, created_at) VALUES (${id}, ${options.door}, ${options.did}, ${options.name}, ${options.sas}, 'pending', ${now})`

        return {
          id,
          door: options.door,
          did: options.did,
          name: options.name,
          code: options.sas,
          status: 'pending' as const,
          deviceId: null,
          createdAt: now,
        } satisfies PairingRequestRow
      }),
    ).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(storageFailure))

    return request
  })

  /** One parked request, with `expired` when the door it waits at ran out. */
  const request = (id: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const rows = yield* run(sql`${requestSelect} WHERE r.id = ${id}`.pipe(Effect.flatMap(decodeRequests)))

      const row = rows[0]
      return row === undefined ? undefined : requestOf(row, now)
    })

  /** The requests nobody decided yet, oldest first, optionally only those of one door. */
  const pendingRequests = (options: { readonly door?: string | undefined } = {}) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const rows = yield* run(
        (options.door === undefined
          ? sql`${requestSelect} WHERE r.status = 'pending' ORDER BY r.created_at`
          : sql`${requestSelect} WHERE r.status = 'pending' AND r.door = ${options.door} ORDER BY r.created_at`
        ).pipe(Effect.flatMap(decodeRequests)),
      )

      return rows.map(row => requestOf(row, now)).filter(row => row.status === 'pending')
    })

  /**
   * The owner's approval: the request becomes a device of the door's grant. Its token is not kept anywhere: the channel
   * that holds the handshake mints the one it hands over (`handOverToken`), so a joiner that hung up leaves a device no
   * token opens. The approval *is* the consent, so the device starts confirmed. `undefined` when the request is no longer
   * pending (decided twice, or its door expired).
   */
  const approveRequest = Effect.fn('relay request approve')(function* (id: string) {
    const now = yield* Clock.currentTimeMillis
    const approved = yield* transaction(
      Effect.gen(function* () {
        const rows =
          yield* sql`SELECT r.id, r.door, r.did, r.name, r.code, r.status, r.device_id, r.created_at, p.expires_at AS door_expires_at, p.expose, p.device_ttl_ms, p.approve FROM relay_requests r JOIN relay_pairings p ON p.id = r.door WHERE r.id = ${id} AND r.status = 'pending'`.pipe(
            Effect.flatMap(decodePendingApprovals),
          )
        const row = rows[0]
        if (row === undefined || row.door_expires_at <= now) return undefined
        const device = yield* insertDevice({
          did: row.did,
          name: row.name,
          grant: { expose: row.expose, deviceTtlMs: row.device_ttl_ms, approve: row.approve === 1 },
          confirmedAt: now,
          sas: null,
          pairing: null,
          now,
        })
        yield* sql`UPDATE relay_requests SET status = 'allowed', device_id = ${device.device.id} WHERE id = ${id}`

        return { request: { ...requestOf(row, now), status: 'allowed' as const, deviceId: device.device.id }, device: device.device }
      }),
    ).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(storageFailure))

    return approved
  })

  /** The owner's refusal: the request stops waiting and counts against the door, so five of them burn it. */
  const refuseRequest = (id: string) =>
    Effect.gen(function* () {
      yield* run(sql`UPDATE relay_requests SET status = 'refused' WHERE id = ${id} AND status = 'pending'`)
      return yield* request(id)
    })

  /**
   * The token for the device an approved request became, minted now for the channel that holds that joiner's handshake:
   * the device row's hash is replaced, so only this answer opens it. `undefined` when the request is not an approved one
   * with a live device.
   */
  const handOverToken = Effect.fn('relay request token')(function* (id: string) {
    const minted = yield* mintToken
    const handed = yield* transaction(
      Effect.gen(function* () {
        const rows = yield* sql`SELECT device_id FROM relay_requests WHERE id = ${id} AND status = 'allowed' AND device_id IS NOT NULL`.pipe(
          Effect.flatMap(decodeDeviceIds),
        )
        const deviceId = rows[0]?.device_id
        if (deviceId === undefined) return undefined
        const updated = yield* sql`UPDATE relay_devices SET token_hash = ${minted.hash} WHERE id = ${deviceId} AND revoked_at IS NULL RETURNING id`

        return updated.length === 0 ? undefined : { deviceId, token: minted.token }
      }),
    ).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(storageFailure))

    return handed
  })

  const askColumns = sql`id, thread, role, did, name, code, status, device_id, created_at, expires_at`

  /**
   * M58: opens one thread to phones asking through the relay, remembering who opened it (they hear of each request), or
   * closes it again. Closing refuses the next phone at once; a request already waiting stays for its sharer to decide.
   */
  const setAskThread = (options: { readonly thread: string; readonly by: string; readonly open: boolean }) =>
    Effect.flatMap(Clock.currentTimeMillis, now =>
      run(
        options.open
          ? sql`INSERT INTO relay_ask_threads (thread, opened_by, opened_at) VALUES (${options.thread}, ${options.by}, ${now}) ON CONFLICT (thread) DO UPDATE SET opened_by = excluded.opened_by, opened_at = excluded.opened_at`
          : sql`DELETE FROM relay_ask_threads WHERE thread = ${options.thread}`,
      ),
    )

  /** Who opened this thread to requests, or `undefined` while it takes none. */
  const askOpener = (thread: string) =>
    run(sql`SELECT opened_by FROM relay_ask_threads WHERE thread = ${thread}`.pipe(Effect.flatMap(decodeOpeners))).pipe(Effect.map(rows => rows[0]?.opened_by))

  /**
   * Parks one phone's request, or says why not: `closed` when the thread takes no requests (or does not exist: the store
   * cannot tell, and the phone must not either), `known` when the phone's key is already one of this installation's live
   * relay devices (M63, D153: the per-phone limit counts devices, which only the installation mints, not keys, which any
   * page mints; and approving it again would replace that device), `busy` when this phone already waits on it, the thread holds
   * `maxAsksPerThread` waiting phones, the installation `maxAsks`, or this opening of its link already took
   * `maxAsksPerOpening` requests nobody let in, which also closes the link (M68, D163). With the request, who opened the thread.
   * `addTo` is the live guest device the caller found asking for a thread it does not reach yet (M71, D168): that one
   * device is let through as a request to add the thread, any other live device of the key is still `known`.
   */
  const createAsk = Effect.fn('relay ask create')(function* (options: {
    readonly thread: string
    readonly role: 'viewer' | 'commenter'
    readonly did: string
    readonly name: string
    readonly code: string
    readonly ttlMs: number
    readonly addTo?: string | undefined
  }) {
    const now = yield* Clock.currentTimeMillis
    return yield* transaction(
      Effect.gen(function* () {
        yield* sql`UPDATE relay_asks SET status = 'expired' WHERE status = 'pending' AND expires_at <= ${now}`
        // A request nobody let in stays while the opening it came in on lasts: it is what that opening spent (M68), and
        // sweeping it after the hour would hand a stranger a new budget for the price of waiting. One from an earlier
        // opening no longer counts, so it goes after its hour, or a link kept open would keep every opening's rows.
        yield* sql`DELETE FROM relay_asks WHERE status != 'pending' AND created_at < ${now - askKeptMs} AND (status = 'allowed'
          OR NOT EXISTS (SELECT 1 FROM relay_ask_threads opened WHERE opened.thread = relay_asks.thread AND opened.opened_at <= relay_asks.created_at))`
        const opener = (yield* sql`SELECT opened_by, opened_at FROM relay_ask_threads WHERE thread = ${options.thread}`.pipe(Effect.flatMap(decodeOpenings)))[0]
        if (opener === undefined) return { _tag: 'Closed' } as const
        const known =
          yield* sql`SELECT id FROM relay_devices WHERE did = ${options.did} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ${now})`.pipe(
            Effect.flatMap(decodeAskIds),
          )
        if (known.some(row => row.id !== options.addTo)) return { _tag: 'Known' } as const
        const pending = yield* sql`SELECT ${askColumns} FROM relay_asks WHERE status = 'pending'`.pipe(Effect.flatMap(decodeAsks))
        const onThread = pending.filter(row => row.thread === options.thread)
        if (onThread.some(row => row.did === options.did) || onThread.length >= maxAsksPerThread || pending.length >= maxAsks) return { _tag: 'Busy' } as const
        const spent = yield* sql`SELECT id FROM relay_asks WHERE thread = ${options.thread} AND status != 'allowed' AND created_at >= ${opener.opened_at}`
        if (spent.length >= maxAsksPerOpening) {
          // Closed, so Share reads it closed and the manager's next Open gives the link a new budget.
          yield* sql`DELETE FROM relay_ask_threads WHERE thread = ${options.thread}`
          return { _tag: 'Busy' } as const
        }
        const id = yield* randomId('ask_', 9)
        const expiresAt = now + options.ttlMs
        yield* sql`INSERT INTO relay_asks (id, thread, role, did, name, code, status, created_at, expires_at) VALUES (${id}, ${options.thread}, ${options.role}, ${options.did}, ${options.name}, ${options.code}, 'pending', ${now}, ${expiresAt})`
        const ask: AskRow = {
          id,
          thread: options.thread,
          role: options.role,
          did: options.did,
          name: options.name,
          code: options.code,
          status: 'pending',
          deviceId: null,
          createdAt: now,
          expiresAt,
        }

        return { _tag: 'Parked', ask, opener: opener.opened_by } as const
      }),
    ).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(storageFailure))
  })

  /** One request as it stands now. */
  const ask = (id: string) =>
    Effect.flatMap(Clock.currentTimeMillis, now =>
      run(sql`SELECT ${askColumns} FROM relay_asks WHERE id = ${id}`.pipe(Effect.flatMap(decodeAsks))).pipe(
        Effect.map(rows => (rows[0] === undefined ? undefined : askOf(rows[0], now))),
      ),
    )

  /** The requests still waiting, oldest first: on these threads, or everywhere. */
  const pendingAsks = (threads?: ReadonlyArray<string>) =>
    Effect.flatMap(Clock.currentTimeMillis, now =>
      run(
        (threads === undefined
          ? sql`SELECT ${askColumns} FROM relay_asks WHERE status = 'pending' AND expires_at > ${now} ORDER BY created_at`
          : threads.length === 0
            ? sql`SELECT ${askColumns} FROM relay_asks WHERE 0`
            : sql`SELECT ${askColumns} FROM relay_asks WHERE status = 'pending' AND expires_at > ${now} AND ${sql.in('thread', threads)} ORDER BY created_at`
        ).pipe(Effect.flatMap(decodeAsks)),
      ).pipe(Effect.map(rows => rows.map(row => askOf(row, now)))),
    )

  /**
   * M63 (D153): the requests still marked waiting when a serve starts. No phone can be behind them (its channel ended
   * with the process that held it), so they end as expired; the ids come back so their inbox rows close too.
   */
  const expireWaitingAsks = run(sql`UPDATE relay_asks SET status = 'expired' WHERE status = 'pending' RETURNING id`.pipe(Effect.flatMap(decodeAskIds))).pipe(
    Effect.map(rows => rows.map(row => row.id)),
  )

  /** Ends a request that is still waiting: turned down, out of time, or its phone hung up. The row it ends as, if any. */
  const endAsk = (id: string, status: 'refused' | 'expired' | 'gone') =>
    Effect.andThen(run(sql`UPDATE relay_asks SET status = ${status} WHERE id = ${id} AND status = 'pending'`), ask(id))

  /**
   * The sharer's approval: the waiting request becomes a confirmed device bound to the invitation guest it was admitted
   * as (D122), under the guest ceiling, ending at `expiresBy` at the latest. Like a `code` door's approval, no token is
   * kept: the channel that still holds the phone's handshake mints the one it hands over (`handOverAskToken`).
   * `undefined` when the request no longer waits (decided twice, expired, or the phone left).
   *
   * M71 (D168): with `addTo`, the phone is already that live device speaking for `guest`, and the approval adds the
   * invitation's thread to it instead (`relay_device_threads`), its other threads left as they were; the device keeps its
   * lifetime (D169). `undefined` too when the device is no longer that live guest, or when a phone asked as new turns out
   * to be a live device by now: an approval never replaces a device, which would end the threads it reached.
   */
  const allowAsk = Effect.fn('relay ask allow')(function* (options: {
    readonly id: string
    readonly guest: string
    readonly invite: string
    readonly label: string
    readonly deviceTtlMs: number
    readonly expiresBy: number
    readonly addTo?: string | undefined
  }) {
    const now = yield* Clock.currentTimeMillis
    return yield* transaction(
      Effect.gen(function* () {
        const rows = yield* sql`SELECT ${askColumns} FROM relay_asks WHERE id = ${options.id} AND status = 'pending' AND expires_at > ${now}`.pipe(
          Effect.flatMap(decodeAsks),
        )
        const row = rows[0]
        if (row === undefined) return undefined
        const holder = (yield* sql`SELECT ${deviceColumns} FROM relay_devices WHERE did = ${row.did}`.pipe(Effect.flatMap(decodeDevices))).map(deviceOf)[0]
        // Standing as `createAsk` counts a known key: neither revoked nor expired, confirmed or not.
        const standing = holder !== undefined && holder.revokedAt === null && (holder.expiresAt === null || holder.expiresAt > now) ? holder : undefined
        if (options.addTo !== undefined) {
          const live = standing !== undefined && deviceRefusal(standing, now) === undefined ? standing : undefined
          if (live === undefined || live.id !== options.addTo || live.guest !== options.guest) return undefined
          const expiresAt = live.expiresAt === null ? options.expiresBy : Math.min(live.expiresAt, options.expiresBy)
          yield* sql`INSERT INTO relay_device_threads (device_id, invite, thread, created_at, expires_at, ended_at) VALUES (${live.id}, ${options.invite}, ${row.thread}, ${now}, ${expiresAt}, NULL)
            ON CONFLICT (device_id, invite) DO UPDATE SET thread = excluded.thread, created_at = excluded.created_at, expires_at = excluded.expires_at, ended_at = NULL`
          yield* sql`UPDATE relay_asks SET status = 'allowed', device_id = ${live.id} WHERE id = ${options.id}`
          return live
        }
        if (standing !== undefined) return undefined
        const device = yield* insertDevice({
          did: row.did,
          name: row.name,
          grant: { expose: ['@guest'], deviceTtlMs: options.deviceTtlMs, approve: false },
          confirmedAt: now,
          sas: null,
          pairing: null,
          now,
          bind: { guest: options.guest, invite: options.invite, label: options.label },
          expiresBy: options.expiresBy,
        })
        yield* sql`UPDATE relay_asks SET status = 'allowed', device_id = ${device.device.id} WHERE id = ${options.id}`

        return device.device
      }),
    ).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(storageFailure))
  })

  /** The token for the device an approved request became, minted for the channel holding that phone; see `handOverToken`. */
  const handOverAskToken = Effect.fn('relay ask token')(function* (id: string) {
    const minted = yield* mintToken
    return yield* transaction(
      Effect.gen(function* () {
        const rows = yield* sql`SELECT device_id FROM relay_asks WHERE id = ${id} AND status = 'allowed' AND device_id IS NOT NULL`.pipe(
          Effect.flatMap(decodeDeviceIds),
        )
        const deviceId = rows[0]?.device_id
        if (deviceId === undefined) return undefined
        const updated = yield* sql`UPDATE relay_devices SET token_hash = ${minted.hash} WHERE id = ${deviceId} AND revoked_at IS NULL RETURNING id`

        return updated.length === 0 ? undefined : { deviceId, token: minted.token }
      }),
    ).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(storageFailure))
  })

  /** The device one pairing link produced, for a client that follows an offer to its device. */
  const deviceByPairing = (pairing: string) =>
    run(sql`SELECT ${deviceColumns} FROM relay_devices WHERE pairing = ${pairing}`.pipe(Effect.flatMap(decodeDevices))).pipe(
      Effect.map(rows => (rows[0] === undefined ? undefined : deviceOf(rows[0]))),
    )

  /** A live `link` pairing by its id, so a client can tell a waiting offer from one that expired. */
  const pairing = Effect.fn('relay pairing read')(function* (id: string) {
    const now = yield* Clock.currentTimeMillis
    const rows = yield* run(
      sql`SELECT expose, expires_at, device_ttl_ms, approve FROM relay_pairings WHERE id = ${id} AND kind = 'link' AND expires_at >= ${now}`.pipe(
        Effect.flatMap(decodeDoors),
      ),
    )

    const row = rows[0]
    return row === undefined ? undefined : { expiresAt: row.expires_at }
  })

  /** Every request parked at one door, newest first, decided or not: what a client watching the door reads. */
  const requestsFor = (door: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const rows = yield* run(sql`${requestSelect} WHERE r.door = ${door} ORDER BY r.created_at DESC`.pipe(Effect.flatMap(decodeRequests)))

      return rows.map(row => requestOf(row, now))
    })

  const select = (where: 'did' | 'id' | 'token_hash', value: string) =>
    run(sql`SELECT ${deviceColumns} FROM relay_devices WHERE ${sql(where)} = ${value}`.pipe(Effect.flatMap(decodeDevices))).pipe(
      Effect.map(rows => (rows[0] === undefined ? undefined : deviceOf(rows[0]))),
    )

  /**
   * The devices these invitations let in (D122), revoked ones included, newest first, each as that invitation sees it:
   * a device bound to one of them, revoked from the moment its own invitation ended while an added thread kept it
   * (M71); and a device one of them was added to (M71, D168), under that invitation, joined when it was added, revoked
   * when that invitation ended, and expiring with the earlier of the two.
   */
  const byInvites = (invites: ReadonlyArray<string>) =>
    invites.length === 0
      ? Effect.succeed<ReadonlyArray<Device>>([])
      : run(
          Effect.gen(function* () {
            const own = yield* sql`SELECT ${deviceColumns}, invite_ended_at FROM relay_devices WHERE ${sql.in('invite', invites)}`.pipe(
              Effect.flatMap(decodeInvitedDevices),
            )
            const added =
              yield* sql`SELECT device_id, invite, thread, created_at, expires_at, ended_at FROM relay_device_threads WHERE ${sql.in('invite', invites)}`.pipe(
                Effect.flatMap(decodeAddedRows),
              )
            const ids = [...new Set(added.map(row => row.device_id))]
            const holders =
              ids.length === 0
                ? []
                : (yield* sql`SELECT ${deviceColumns} FROM relay_devices WHERE ${sql.in('id', ids)}`.pipe(Effect.flatMap(decodeDevices))).map(deviceOf)
            const ownViews = own.map(row => {
              const device = deviceOf(row)
              return { ...device, revokedAt: device.revokedAt ?? row.invite_ended_at }
            })
            const addedViews = added.flatMap(row => {
              const device = holders.find(each => each.id === row.device_id)
              if (device === undefined) return []
              return [
                {
                  ...device,
                  invite: row.invite,
                  createdAt: row.created_at,
                  confirmedAt: row.created_at,
                  expiresAt: device.expiresAt === null ? row.expires_at : Math.min(device.expiresAt, row.expires_at),
                  revokedAt: device.revokedAt ?? row.ended_at,
                } satisfies Device,
              ]
            })

            return [...ownViews, ...addedViews].sort((left, right) => right.createdAt - left.createdAt)
          }),
        )

  /**
   * Ends what one invitation (or one of its guests) let in through the relay (D122, M71): its threads are its own, so a
   * device it was added to loses that invitation alone, and a device bound to it that another invitation still holds
   * (an added thread live and in time) is marked so rather than revoked. A device left reaching nothing through any live
   * invitation is revoked. Answers the devices it revoked and those it only took this invitation from.
   */
  const endInvite = Effect.fn('relay invite end')(function* (options: { readonly invite: string; readonly guest?: string | undefined }) {
    const now = yield* Clock.currentTimeMillis
    return yield* transaction(
      Effect.gen(function* () {
        const holdsAnother = (device: string, except: string) =>
          sql`SELECT invite FROM relay_device_threads WHERE device_id = ${device} AND invite != ${except} AND ended_at IS NULL AND expires_at > ${now}`.pipe(
            Effect.map(rows => rows.length > 0),
          )
        const own = (yield* sql`SELECT ${deviceColumns}, invite_ended_at FROM relay_devices WHERE invite = ${options.invite} AND revoked_at IS NULL`.pipe(
          Effect.flatMap(decodeInvitedDevices),
        )).filter(row => options.guest === undefined || row.guest === options.guest)
        const ownEnded = yield* Effect.forEach(own, row =>
          Effect.gen(function* () {
            const holds = yield* holdsAnother(row.id, options.invite)
            if (holds) yield* sql`UPDATE relay_devices SET invite_ended_at = COALESCE(invite_ended_at, ${now}) WHERE id = ${row.id}`
            else yield* sql`UPDATE relay_devices SET revoked_at = COALESCE(revoked_at, ${now}) WHERE id = ${row.id}`

            return { id: row.id, holds }
          }),
        )
        const revoked = ownEnded.filter(each => !each.holds).map(each => each.id)
        const kept = ownEnded.filter(each => each.holds).map(each => each.id)
        const added =
          yield* sql`SELECT device_id, invite, thread, created_at, expires_at, ended_at FROM relay_device_threads WHERE invite = ${options.invite} AND ended_at IS NULL`.pipe(
            Effect.flatMap(decodeAddedRows),
          )
        for (const row of added) {
          const holder = (yield* sql`SELECT ${deviceColumns}, invite_ended_at FROM relay_devices WHERE id = ${row.device_id}`.pipe(
            Effect.flatMap(decodeInvitedDevices),
          ))[0]
          if (holder === undefined || (options.guest !== undefined && holder.guest !== options.guest)) continue
          yield* sql`UPDATE relay_device_threads SET ended_at = ${now} WHERE device_id = ${row.device_id} AND invite = ${row.invite}`
          // The device's own invitation ended earlier and this was the last one holding it: nothing is left to reach.
          if (holder.revoked_at === null && holder.invite_ended_at !== null && !(yield* holdsAnother(holder.id, options.invite))) {
            yield* sql`UPDATE relay_devices SET revoked_at = COALESCE(revoked_at, ${now}) WHERE id = ${holder.id}`
            revoked.push(holder.id)
          } else kept.push(holder.id)
        }

        return { revoked, kept }
      }),
    ).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(storageFailure))
  })

  return {
    setAskThread,
    askOpener,
    expireWaitingAsks,
    createAsk,
    ask,
    pendingAsks,
    endAsk,
    allowAsk,
    handOverAskToken,
    createPairing,
    createDoor,
    door,
    createRequest,
    request,
    pendingRequests,
    approveRequest,
    refuseRequest,
    handOverToken,
    deviceByPairing,
    pairing,
    requestsFor,
    pairingSecret,
    completePairing,
    byDid: (did: string) => select('did', did),
    byId: (id: string) => select('id', id),
    byInvites,
    endInvite,
    /**
     * The invitations added to this device that have not ended (M71, D168): the threads it reaches beside its own
     * invitation's, which its Revoke must end too.
     */
    addedInvites: (device: string) =>
      run(
        sql`SELECT invite FROM relay_device_threads WHERE device_id = ${device} AND ended_at IS NULL ORDER BY created_at`.pipe(
          Effect.flatMap(decodeAddedInvites),
        ),
      ).pipe(Effect.map(rows => rows.map(row => row.invite))),
    /**
     * Drops the pairing links minted for this invitation (or for one of its guests) that no phone opened yet (D122): a
     * revoked invitation or a removed guest must not be paired again from a link handed out earlier. How many it dropped.
     */
    dropInvitePairings: (options: { readonly invite: string; readonly guest?: string | undefined }) =>
      run(
        (options.guest === undefined
          ? sql`DELETE FROM relay_pairings WHERE invite = ${options.invite} RETURNING id`
          : sql`DELETE FROM relay_pairings WHERE invite = ${options.invite} AND guest = ${options.guest} RETURNING id`
        ).pipe(Effect.map(rows => rows.length)),
      ),
    /** The device a token belongs to, when it is still active. */
    byToken: (token: string) => Effect.flatMap(hashToken(token), hash => select('token_hash', hash)),
    touch: (id: string) => Effect.flatMap(Clock.currentTimeMillis, now => run(sql`UPDATE relay_devices SET last_seen_at = ${now} WHERE id = ${id}`)),
    list: (includeRevoked: boolean) =>
      run(
        (includeRevoked
          ? sql`SELECT ${deviceColumns} FROM relay_devices ORDER BY created_at DESC`
          : sql`SELECT ${deviceColumns} FROM relay_devices WHERE revoked_at IS NULL ORDER BY created_at DESC`
        ).pipe(Effect.flatMap(decodeDevices)),
      ).pipe(Effect.map(rows => rows.map(deviceOf))),
    revoke: (id: string) =>
      Effect.flatMap(Clock.currentTimeMillis, now => run(sql`UPDATE relay_devices SET revoked_at = COALESCE(revoked_at, ${now}) WHERE id = ${id}`)),
    /**
     * Names a device the owner's own, or withdraws that standing: `by` is the owner credential's participant, kept with
     * the instant while the flag is on so `devices.list` can say who granted it and when.
     */
    setOwner: (options: { readonly id: string; readonly owner: boolean; readonly by: string }) =>
      Effect.flatMap(Clock.currentTimeMillis, now =>
        run(
          options.owner
            ? sql`UPDATE relay_devices SET owner = 1, owner_granted_at = ${now}, owner_granted_by = ${options.by} WHERE id = ${options.id}`
            : sql`UPDATE relay_devices SET owner = 0, owner_granted_at = NULL, owner_granted_by = NULL WHERE id = ${options.id}`,
        ),
      ),
    /** Records the owner's confirmation of the match code and drops the code; the device's next handshake is admitted. */
    confirm: (id: string) =>
      Effect.flatMap(Clock.currentTimeMillis, now =>
        run(sql`UPDATE relay_devices SET confirmed_at = COALESCE(confirmed_at, ${now}), sas = NULL WHERE id = ${id}`),
      ),
    counts: run(
      Effect.all({
        devices: sql`SELECT COUNT(*) AS count FROM relay_devices WHERE revoked_at IS NULL`.pipe(Effect.flatMap(decodeCount)),
        pairings: Effect.flatMap(Clock.currentTimeMillis, now =>
          // Only a link is a pending pairing; a code door is the `code` method's, not a single-use link anybody waits on.
          sql`SELECT COUNT(*) AS count FROM relay_pairings WHERE expires_at >= ${now} AND kind = 'link'`.pipe(Effect.flatMap(decodeCount)),
        ),
      }),
    ).pipe(Effect.map(counts => ({ devices: counts.devices[0]?.count ?? 0, pairings: counts.pairings[0]?.count ?? 0 }))),
  }
}

export type DeviceStore = ReturnType<typeof makeDeviceStore>
