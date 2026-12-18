import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { callerRootedAtOwner, CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Clock, Config, Context, Effect, Layer, Option, Result, Schema } from 'effect'
import { Digest } from 'effect/crypto'
import { Base64 } from 'effect/encoding'
import { SqlClient } from 'effect/sql'
import {
  type AvatarColor,
  type AvatarInput,
  operations,
  participantsAnnounce,
  participantsAvatar,
  participantsGet,
  participantsList,
  participantsNickname,
  ParticipantsDenied,
  participantsResolve,
  participantsSet,
  participantsSetFor,
  ParticipantsInputInvalid,
  ParticipantsNotFound,
  type Profile,
  type ProfileKind,
  type ProfileSource,
} from './contracts.ts'
import { ProfileDefaults } from './defaults.ts'
import { participantsPeer } from './peer.ts'
import { ParticipantsOptions, type ParticipantsSettings, settingsOf } from './settings.ts'
import { makeParticipantsStore, type ParticipantsStore, type ProfileRow } from './store.ts'
import { profileSection } from './ui-metadata.ts'

/**
 * Participant profiles over SQLite: the name, kind badge, color and avatar every renderer shows. Nothing runs at setup
 * but reading `$USER` once and resolving the SQLite and digest services; the tables appear with the first profile read.
 * `participants.set` edits the caller's own row, `participants.nickname` only the caller's view, `participants.setFor`
 * a local identity for the owner, and `participants.announce` is written by a peer about itself only.
 */

const maxResolveIds = 200

/** One participant as this plugin keys it: a local identity has an empty installation, a peer its did. */
interface Target {
  readonly id: string
  readonly kind: ProfileKind
  readonly installation: string
}

const installationOf = (participant: Participant): string => participant.installation ?? ''

/** An agent acts as `agent:<id>` (`agent-loop`'s `participantIdOf`). */
const agentPrefix = 'agent:'

/** The field of an `agents.get` answer this plugin reads: the agent's configured name. */
const decodeAgentName = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.optionalKey(Schema.String) }))

/**
 * An agent's configured name (D47), asked as the caller: no agent plugin, an unknown agent or a caller that may not read
 * the directory keeps the id as the name, the same fallback a profile without a row has.
 */
const agentNameOf = (id: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.invokeEncoded('agents.get', { id }).pipe(
      Effect.map(answer => Option.getOrUndefined(Option.flatMap(decodeAgentName(answer), agent => Option.fromNullishOr(agent.name)))),
      Effect.catch(() => Effect.succeed(undefined)),
      Effect.map(name => (name === undefined || name.trim() === '' ? null : ([`${agentPrefix}${id}`, name] as const))),
    ),
  )

const targetOf = (options: { readonly id: string; readonly caller: Participant; readonly rows: ReadonlyArray<ProfileRow> }): Target => {
  if (options.id === options.caller.id) return { id: options.id, kind: ProfileDefaults.kindOf(options.caller), installation: installationOf(options.caller) }
  const peer = options.rows.find(row => row.participant === options.id && row.installation !== '')
  const installation = peer?.installation ?? ''
  return { id: options.id, kind: installation === '' ? ProfileDefaults.kindOf({ id: options.id, kind: 'human' }) : 'peer', installation }
}

const profileOf = (options: {
  readonly target: Target
  readonly rows: ReadonlyArray<ProfileRow>
  readonly nicknames: ReadonlyMap<string, string>
  readonly deviceName: string | undefined
  readonly guestNumber: number | undefined
  readonly agentName: string | undefined
  readonly localUser: string | undefined
  readonly owner: boolean
}): Profile => {
  const { target } = options
  const row = options.rows.find(each => each.participant === target.id && each.installation === target.installation)
  const nickname = options.nicknames.get(target.id) ?? null
  const defaultName = ProfileDefaults.defaultNameOf({
    participant: { id: target.id, kind: target.kind, installation: target.installation === '' ? undefined : target.installation },
    localUser: options.localUser,
    deviceName: options.deviceName,
    guestNumber: options.guestNumber,
    agentName: options.agentName,
  })
  const name = nickname ?? row?.name ?? defaultName
  const source: ProfileSource =
    nickname !== null ? 'nickname' : row?.name !== null && row !== undefined ? (target.installation === '' ? 'custom' : 'peer') : 'default'
  return {
    participant: target.id,
    installation: target.installation === '' ? null : target.installation,
    kind: target.kind,
    name,
    defaultName,
    source,
    nickname,
    color: row?.color ?? ProfileDefaults.colorOf(target.id),
    avatar: row !== undefined && row.avatar_hash !== null && row.media_type !== null ? { hash: row.avatar_hash, mediaType: row.media_type } : null,
    initials: TextKit.initials(name),
    updatedAt: row?.updated_at ?? null,
    handle: options.owner && name !== target.id ? target.id : null,
  }
}

const peerEditRefused = () =>
  new ParticipantsDenied({
    message: 'a participant from another installation cannot edit its profile here',
    hint: 'Edit your profile at the installation you call home; it travels the next time you accept a capability here.',
  })

const makeParticipants = (options: {
  readonly settings: ParticipantsSettings
  readonly store: ParticipantsStore
  readonly sha256Hex: (bytes: Uint8Array) => Effect.Effect<string>
  readonly localUser: string | undefined
}) => {
  const { settings, store, localUser } = options

  /** The rows, nicknames and device names one profile answer needs, loaded once for a whole page of ids. */
  const load = (request: { readonly ids: ReadonlyArray<string>; readonly participant: Participant }) =>
    Effect.gen(function* () {
      const rows = yield* store.rows({ ids: request.ids })
      const nicknameRows = yield* store.nicknames({ viewer: request.participant.id, ids: request.ids })
      const nicknames = new Map(nicknameRows.map(row => [row.participant, row.name] as const))
      const devices = new Map(
        yield* Effect.forEach(
          request.ids.filter(id => id.startsWith('did:')),
          id => Effect.map(store.deviceName(id), name => [id, name] as const),
          { concurrency: 'unbounded' },
        ),
      )
      const guests = yield* store.guestNumbers(request.ids.filter(ProfileDefaults.isGuest))
      const agents = new Map<string, string>(
        (yield* Effect.forEach(
          request.ids.filter(id => id.startsWith(agentPrefix)),
          id => agentNameOf(id.slice(agentPrefix.length)),
          {
            concurrency: 'unbounded',
          },
        )).flatMap(entry => (entry === null ? [] : [entry])),
      )

      return { rows, nicknames, devices, guests, agents }
    })

  const profiles = (ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const caller = (yield* CurrentInvocation).participant
      const owner = yield* callerRootedAtOwner
      const loaded = yield* load({ ids, participant: caller })

      return ids.map(id =>
        profileOf({
          target: targetOf({ id, caller, rows: loaded.rows }),
          rows: loaded.rows,
          nicknames: loaded.nicknames,
          deviceName: loaded.devices.get(id),
          guestNumber: loaded.guests.get(id),
          agentName: loaded.agents.get(id),
          localUser,
          owner,
        }),
      )
    })

  const profileFor = (id: string) =>
    Effect.flatMap(profiles([id]), found => {
      const [profile] = found
      return profile === undefined ? Effect.die('a profile read answered no profile for its one id') : Effect.succeed(profile)
    })

  /** Decodes, sniffs and stores one avatar, answering the content hash the profile row points at. */
  const storeAvatar = (input: AvatarInput) =>
    Effect.gen(function* () {
      const decoded = Base64.decode(input.base64)
      if (Result.isFailure(decoded))
        return yield* new ParticipantsInputInvalid({
          message: 'the avatar is not valid base64',
          hint: 'Pick the image file again; its bytes are sent as standard base64.',
        })
      const bytes = decoded.success
      if (bytes.length > settings.maxAvatarBytes)
        return yield* new ParticipantsInputInvalid({
          message: `the avatar is ${bytes.length} bytes, over the ${settings.maxAvatarBytes}-byte limit`,
          hint: `Use a PNG, JPEG or WebP under ${Math.floor(settings.maxAvatarBytes / 1024)} KiB, or raise plugins.builtin.participants.config.maxAvatarBytes.`,
        })
      const mediaType = ProfileDefaults.sniffImage(bytes)
      if (mediaType === undefined)
        return yield* new ParticipantsInputInvalid({
          message: 'the avatar is not a PNG, JPEG or WebP image',
          hint: 'Use a PNG, JPEG or WebP file; SVG is refused because it can carry script.',
        })
      if (mediaType !== input.mediaType)
        return yield* new ParticipantsInputInvalid({
          message: `the avatar bytes are ${mediaType}, not ${input.mediaType}`,
          hint: 'Send the media type the file actually is, then retry.',
        })
      const hash = `sha256:${yield* options.sha256Hex(bytes)}`
      yield* store.putAvatar({ hash, mediaType, bytes })

      return hash
    })

  const write = (request: {
    readonly participant: string
    readonly installation: string
    readonly update: {
      readonly name?: string | null | undefined
      readonly color?: AvatarColor | null | undefined
      readonly avatar?: AvatarInput | null | undefined
    }
  }) =>
    Effect.gen(function* () {
      const avatar = request.update.avatar
      let avatarHash: string | null | undefined = undefined
      if (avatar === null) avatarHash = null
      else if (avatar !== undefined) avatarHash = yield* storeAvatar(avatar)
      yield* store.write({
        participant: request.participant,
        installation: request.installation,
        name: request.update.name,
        color: request.update.color,
        avatarHash,
        at: yield* Clock.currentTimeMillis,
      })
    })

  const get = (input: { readonly participant?: string }) =>
    Effect.flatMap(CurrentInvocation, invocation => profileFor(input.participant ?? invocation.participant.id))

  const resolve = (input: { readonly ids: ReadonlyArray<string> }) =>
    input.ids.length > maxResolveIds
      ? Effect.fail(
          new ParticipantsInputInvalid({
            message: `participants.resolve takes at most ${maxResolveIds} ids, got ${input.ids.length}`,
            hint: 'Split the page, or read one profile with participants.get.',
          }),
        )
      : Effect.map(profiles(input.ids), list => ({ profiles: list }))

  const set = (input: { readonly name?: string | null; readonly color?: AvatarColor | null; readonly avatar?: AvatarInput | null }) =>
    Effect.gen(function* () {
      const caller = (yield* CurrentInvocation).participant
      if (caller.installation !== undefined && caller.installation !== null) return yield* peerEditRefused()
      yield* write({ participant: caller.id, installation: '', update: input })
      return yield* profileFor(caller.id)
    })

  const setFor = (input: {
    readonly participant: string
    readonly name?: string | null
    readonly color?: AvatarColor | null
    readonly avatar?: AvatarInput | null
  }) =>
    Effect.gen(function* () {
      const rows = yield* store.rows({ ids: [input.participant] })
      const installation = rows.find(row => row.participant === input.participant && row.installation !== '')?.installation
      if (installation !== undefined)
        return yield* new ParticipantsDenied({
          message: `${input.participant} belongs to another installation, so it edits its own profile there`,
          hint: 'Only an identity of this installation can be edited here; a peer edits at home and its name arrives with its next capability.',
        })
      const id = input.participant
      yield* write({ participant: id, installation: '', update: { name: input.name, color: input.color, avatar: input.avatar } })
      return yield* profileFor(id)
    })

  const nickname = (input: { readonly participant: string; readonly name: string | null }) =>
    Effect.gen(function* () {
      const viewer = (yield* CurrentInvocation).participant
      const rows = yield* store.rows({ ids: [input.participant] })
      const target = targetOf({ id: input.participant, caller: viewer, rows })
      yield* store.nickname({ viewer: viewer.id, participant: target.id, installation: target.installation, name: input.name })
      return yield* profileFor(target.id)
    })

  const list = () =>
    Effect.gen(function* () {
      const rows = yield* store.rowsAll()

      const ids = [...new Set(rows.map(row => row.participant))]
      return { profiles: yield* profiles(ids) }
    })

  const avatar = (input: { readonly hash: string }) =>
    Effect.gen(function* () {
      const found = yield* store.avatar(input.hash)
      if (found === undefined)
        return yield* new ParticipantsNotFound({
          message: `no participant uses the avatar ${input.hash}`,
          hint: 'The profile changed or the avatar was removed; read the participant again to see its current avatar.',
        })

      return { mediaType: found.media_type, base64: Base64.encode(found.bytes) }
    })

  const announce = (input: {
    readonly resource: string
    readonly name?: string | null
    readonly color?: AvatarColor | null
    readonly avatar?: AvatarInput | null
  }) =>
    Effect.gen(function* () {
      const caller = (yield* CurrentInvocation).participant
      const installation = caller.installation
      if (installation === undefined || installation === null)
        return yield* new ParticipantsDenied({
          message: 'participants.announce is a peer operation',
          hint: 'Another installation calls it about its own signed participant after accepting a capability here; edit your profile with participants.set.',
        })
      yield* write({
        participant: caller.id,
        installation,
        update: { name: input.name, color: input.color, avatar: settings.acceptPeerAvatars ? input.avatar : null },
      })
      yield* store.evictPeers(settings.maxPeerProfiles)

      return { participant: caller.id, stored: true }
    })

  return { get, resolve, set, setFor, nickname, list, avatar, announce }
}

/** The CLI, TUI and palette rendering for every profile operation; the peer-only announcement stays internal. */
const exposures = exposeTools({
  name: 'participants',
  entries: [
    {
      _tag: 'Tool',
      operation: participantsGet.id,
      title: 'A participant profile',
      cli: { positional: ['participant'], capabilities: [] },
      render: { _tag: 'Text', lines: ['{name} · {kind}:{participant} · {source}'] },
    },
    {
      _tag: 'Tool',
      operation: participantsResolve.id,
      title: 'Profiles for a page of participant ids',
      cli: { positional: [], capabilities: [] },
      render: { _tag: 'Text', lines: [{ each: 'profiles', lines: ['{name} · {kind}:{participant}'], empty: 'No participants.' }] },
    },
    {
      _tag: 'Tool',
      operation: participantsSet.id,
      title: 'Edit your display name, color or avatar',
      cli: { positional: [], capabilities: [] },
      render: { _tag: 'Text', lines: ['{name} · {kind}:{participant}[[ · nicknamed {nickname}]]'] },
    },
    {
      _tag: 'Tool',
      operation: participantsSetFor.id,
      title: 'Edit a local participant profile',
      cli: { positional: ['participant'], capabilities: [] },
      render: { _tag: 'Text', lines: ['{name} · {kind}:{participant}'] },
    },
    {
      _tag: 'Tool',
      operation: participantsNickname.id,
      title: 'Nickname a participant in your view',
      cli: { positional: ['participant', 'name'], capabilities: [] },
      render: { _tag: 'Text', lines: ['{name} · {kind}:{participant}[[ · nicknamed {nickname}]]'] },
    },
    {
      _tag: 'Tool',
      operation: participantsList.id,
      title: 'Every participant with a stored profile',
      cli: { positional: [], capabilities: [] },
      render: { _tag: 'Text', lines: [{ each: 'profiles', lines: ['{name} · {kind}:{participant} · {source}'], empty: 'No profiles are stored.' }] },
    },
    {
      _tag: 'Tool',
      operation: participantsAvatar.id,
      title: 'An avatar image, as base64',
      cli: { positional: ['hash'], capabilities: [] },
      render: { _tag: 'Text', lines: ['{mediaType} · {base64|head:48}…'] },
    },
    {
      _tag: 'Internal',
      operation: participantsAnnounce.id,
      reason: 'peer-only: another installation calls it about its own signed participant after accepting a capability here; no local command or tool calls it',
    },
  ],
})

const deviceOperations: ReadonlySet<string> = new Set(['devices.pair', 'devices.confirm'])
const DeviceNamed = Schema.Struct({ did: Schema.String, name: Schema.String })

/**
 * Keeps the device name a pairing reveals (`devices.confirm` answers the device's did and name), so a device's default
 * name is the one the phone shows instead of a did tail. The relay plugin owns those operations: the contribution
 * selects exactly those two ids, so a kernel without the relay plugin simply has nothing to finalize.
 *
 * A finalize, not an observe: the name must be stored before the pairing call returns, and only `setDeviceName`'s own
 * tagged failure is logged and dropped. A device that paired successfully must not fail because a display name could not
 * be kept, and its did fallback still renders.
 */
const keepDeviceNames = (store: ParticipantsStore) =>
  contributeEach({
    select: operation => deviceOperations.has(operation.id),
    build: () => ({
      phase: 'finalize',
      name: 'device-name',
      map: output =>
        Option.match(Schema.decodeUnknownOption(DeviceNamed)(output), {
          onNone: () => Effect.succeed(output),
          onSome: device =>
            store.setDeviceName(device).pipe(
              Effect.as(output),
              Effect.catchTag('ParticipantsStorageFailure', error =>
                Effect.as(Effect.logWarning(`participants: the device name was not kept: ${error.message} ${error.hint}`), output),
              ),
            ),
        }),
    }),
  })

const Redeemed = Schema.Struct({ participant: Schema.Struct({ id: Schema.String }) })

/**
 * Numbers an invitation's guest when its link is redeemed (`web.redeem`, web-auth's), so `Guest 3` is the third guest
 * that joined this installation and keeps that number on every later read. A finalize like `keepDeviceNames`: a sign-in
 * never fails because a number could not be kept, and the guest then reads as `Guest`.
 */
const numberGuests = (store: ParticipantsStore) =>
  contributeEach({
    select: operation => operation.id === 'web.redeem',
    build: () => ({
      phase: 'finalize',
      name: 'guest-number',
      map: output =>
        Option.match(
          Option.filter(Schema.decodeUnknownOption(Redeemed)(output), redeemed => ProfileDefaults.isGuest(redeemed.participant.id)),
          {
            onNone: () => Effect.succeed(output),
            onSome: redeemed =>
              store.numberGuest(redeemed.participant.id).pipe(
                Effect.as(output),
                Effect.catchTag('ParticipantsStorageFailure', error =>
                  Effect.as(Effect.logWarning(`participants: the guest number was not kept: ${error.message} ${error.hint}`), output),
                ),
              ),
          },
        ),
    }),
  })

/** Participant profiles: names, colors, avatars and nicknames, announced across installations by the caller itself. */
export const makeParticipantsPlugin = (options: ParticipantsOptions = {}) =>
  definePlugin({
    id: 'participants',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = settingsOf(yield* Schema.decodeUnknownEffect(ParticipantsOptions)(options))
      const store = yield* makeParticipantsStore(yield* SqlClient.SqlClient)
      const provided = yield* Effect.serviceOption(Digest.Digest)
      const digest = Option.isSome(provided) ? provided.value : Context.get(yield* Layer.build(Digest.layerWebCrypto), Digest.Digest)
      const localUser = Option.getOrUndefined(yield* Config.String('USER').pipe(Config.option))

      const participants = makeParticipants({
        settings,
        store,
        sha256Hex: bytes => digest.digestHex(Digest.sha256, bytes),
        localUser,
      })
      return [
        contribute(participantsGet).impl({ name: 'sqlite', strength: 'default', run: participants.get }),
        contribute(participantsResolve).impl({ name: 'sqlite', strength: 'default', run: participants.resolve }),
        contribute(participantsSet).impl({ name: 'sqlite', strength: 'default', run: participants.set }),
        contribute(participantsSetFor).impl({ name: 'sqlite', strength: 'default', run: participants.setFor }),
        contribute(participantsNickname).impl({ name: 'sqlite', strength: 'default', run: participants.nickname }),
        contribute(participantsList).impl({ name: 'sqlite', strength: 'default', run: participants.list }),
        contribute(participantsAvatar).impl({ name: 'sqlite', strength: 'default', run: participants.avatar }),
        contribute(participantsAnnounce).impl({ name: 'sqlite', strength: 'default', run: participants.announce }),
        whenLoaded(exposures),
        contributeUi({ plugin: 'participants', entries: [profileSection] }),
        ...participantsPeer,
        keepDeviceNames(store),
        numberGuests(store),
      ]
    }),
  })
