import { KeyIdentities } from '@notrecode/federation/identity'
import { loadInstallationIdentity } from '@notrecode/federation/installation-identity'
import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { callerRootedAtOwner, CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Clock, Config, Context, Duration, Effect, Exit, Layer, Option, PubSub, Result, Schema, Stream } from 'effect'
import { Digest, SecureRandom, Signature } from 'effect/crypto'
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
  participantsWatch,
  ParticipantsInputInvalid,
  ParticipantsNotFound,
  type Profile,
  type ProfileAgent,
  type ProfileKind,
  type ProfileSource,
} from './contracts.ts'
import { AgentIdentity } from './agent-identity.ts'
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

/** The signing services the installation key is restored with (`loadInstallationIdentity`). */
const cryptoLayer = KeyIdentities.layer.pipe(Layer.provide(Signature.layerWebCrypto), Layer.provideMerge(SecureRandom.layerWebCrypto))

/** One participant as this plugin keys it: a local identity has an empty installation, a peer its did. */
interface Target {
  readonly id: string
  readonly kind: ProfileKind
  readonly installation: string
}

const installationOf = (participant: Participant): string => participant.installation ?? ''

/** The fields of an `agents.get` answer this plugin reads: the agent's configured name, glyph and tone slot. */
const decodeAgent = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.optionalKey(Schema.String),
    glyph: Schema.optionalKey(Schema.String),
    tone: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  }),
)

/** What the agent directory says of one of this installation's agents. */
interface DirectoryAgent {
  readonly name: string | undefined
  readonly glyph: string
  readonly tone: number | null
}

/**
 * An agent's configured name (D47), glyph and tone (M33), asked as the caller: no agent plugin, an unknown agent or a
 * caller that may not read the directory keeps the id as the name and draws the name's letter in the handle's slot, the
 * same fallback a profile without a row has.
 */
const directoryAgentOf = (handle: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.invokeEncoded('agents.get', { id: handle }).pipe(
      Effect.map(answer => Option.getOrUndefined(decodeAgent(answer))),
      Effect.catch(() => Effect.succeed(undefined)),
      Effect.map((agent): readonly [string, DirectoryAgent] => [
        AgentIdentity.participantOf(handle),
        {
          name: agent?.name === undefined || agent.name.trim() === '' ? undefined : agent.name,
          glyph: agent?.glyph ?? '',
          tone: agent?.tone ?? null,
        },
      ]),
    ),
  )

/**
 * One id a caller asked for, and the row it reads: an agent identity (`agent:<handle>@<did>`) reads its handle's row of
 * that installation, this installation's own when the did is ours; any other id reads as it always did (`targetOf`).
 */
interface Lookup {
  readonly asked: string
  readonly id: string
  /** The installation an agent identity named (`''` for this one); `undefined` for an id that named none. */
  readonly installation: string | undefined
}

const lookupOf = (asked: string, localDid: string | undefined): Lookup => {
  const parsed = AgentIdentity.parse(asked)
  if (parsed === null || parsed.installation === null) return { asked, id: asked, installation: undefined }
  const id = AgentIdentity.participantOf(parsed.handle)
  return { asked, id, installation: parsed.installation === localDid ? '' : parsed.installation }
}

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

/**
 * One profile write as `participants.watch` hears it (D108): the participant whose answer changed, and the one viewer it
 * changed for when it is a nickname (`null`: everyone's view changed).
 */
interface ProfileChange {
  readonly participant: string
  readonly viewer: string | null
}

const makeParticipants = (options: {
  readonly settings: ParticipantsSettings
  readonly store: ParticipantsStore
  readonly sha256Hex: (bytes: Uint8Array) => Effect.Effect<string>
  readonly localUser: string | undefined
  /** This installation's did, the namespace of its agents' identities (M33); `undefined` when its key cannot be read. */
  readonly installationDid: Effect.Effect<string | undefined>
  /** Every profile write of this process, published once it is stored; the watchers filter it. */
  readonly changes: PubSub.PubSub<ProfileChange>
}) => {
  const { settings, store, localUser, changes } = options

  /** The rows, nicknames and device names one profile answer needs, loaded once for a whole page of ids. */
  const load = (request: { readonly ids: ReadonlyArray<string>; readonly participant: Participant; readonly agentHandles: ReadonlyArray<string> }) =>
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
      const agents = new Map<string, DirectoryAgent>(
        yield* Effect.forEach(request.agentHandles, handle => directoryAgentOf(handle), {
          concurrency: 'unbounded',
        }),
      )

      return { rows, nicknames, devices, guests, agents }
    })

  /**
   * The agent a profile is (M33): this installation's agents read their glyph and tone from the directory and are
   * namespaced by this installation's did; another installation's agent by its own did, with its letter and its handle's
   * slot. A key that cannot be read leaves a local agent's identity the id its turns act as, never a guess.
   */
  const agentOf = (target: Target, localDid: string | undefined, directory: DirectoryAgent | undefined): ProfileAgent | null => {
    const parsed = target.kind === 'agent' ? AgentIdentity.parse(target.id) : null
    if (parsed === null || parsed.installation !== null) return null
    const installation = target.installation === '' ? localDid : target.installation
    const local = target.installation === ''
    return {
      identity: installation === undefined ? target.id : AgentIdentity.key({ handle: parsed.handle, installation }),
      handle: parsed.handle,
      glyph: local ? (directory?.glyph ?? '') : '',
      tone: local ? (directory?.tone ?? null) : null,
    }
  }

  const profiles = (ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const caller = (yield* CurrentInvocation).participant
      const owner = yield* callerRootedAtOwner
      // Only a page naming an agent reads the installation's key: a page of people never touches it.
      const localDid = ids.some(id => AgentIdentity.parse(id) !== null) ? yield* options.installationDid : undefined
      const lookups = ids.map(id => lookupOf(id, localDid))
      const canonical = [...new Set(lookups.map(lookup => lookup.id))]
      const localHandles = lookups.flatMap(lookup => {
        const parsed = lookup.installation === undefined || lookup.installation === '' ? AgentIdentity.parse(lookup.id) : null
        return parsed === null ? [] : [parsed.handle]
      })
      const loaded = yield* load({ ids: canonical, participant: caller, agentHandles: [...new Set(localHandles)] })

      return lookups.map(lookup => {
        const target: Target =
          lookup.installation === undefined
            ? targetOf({ id: lookup.id, caller, rows: loaded.rows })
            : { id: lookup.id, kind: 'agent', installation: lookup.installation }
        const directory = target.installation === '' ? loaded.agents.get(lookup.id) : undefined
        const profile = profileOf({
          target,
          rows: loaded.rows,
          nicknames: loaded.nicknames,
          deviceName: loaded.devices.get(lookup.id),
          guestNumber: loaded.guests.get(lookup.id),
          agentName: directory?.name,
          localUser,
          owner,
        })
        return { ...profile, participant: lookup.asked, agent: agentOf(target, localDid, directory) }
      })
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
      yield* PubSub.publish(changes, { participant: request.participant, viewer: null })
    })

  const get = (input: { readonly participant?: string }) =>
    Effect.flatMap(CurrentInvocation, invocation => profileFor(input.participant ?? invocation.participant.id))

  const tooMany = (operation: string, count: number) =>
    new ParticipantsInputInvalid({
      message: `${operation} takes at most ${maxResolveIds} ids, got ${count}`,
      hint: 'Split the page, or read one profile with participants.get.',
    })

  const resolve = (input: { readonly ids: ReadonlyArray<string> }) =>
    input.ids.length > maxResolveIds
      ? Effect.fail(tooMany('participants.resolve', input.ids.length))
      : Effect.map(profiles(input.ids), list => ({ profiles: list }))

  /**
   * The ids a viewer named, told again each time one's profile changes for that viewer (D108). A viewer learns only of
   * ids it named, the same reach `participants.resolve` gives it, and a nickname only reaches the viewer who set it. The
   * subscription is taken before the first event, so a write between a view's first read and its subscribing is heard.
   */
  const watch = (input: { readonly ids: ReadonlyArray<string> }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (input.ids.length > maxResolveIds) return yield* tooMany('participants.watch', input.ids.length)
        const viewer = (yield* CurrentInvocation).participant
        const localDid = input.ids.some(id => AgentIdentity.parse(id) !== null) ? yield* options.installationDid : undefined
        const asked = new Map<string, Array<string>>()
        for (const lookup of input.ids.map(id => lookupOf(id, localDid))) asked.set(lookup.id, [...(asked.get(lookup.id) ?? []), lookup.asked])
        const subscription = yield* PubSub.subscribe(changes)

        const heard = Stream.fromSubscription(subscription).pipe(
          Stream.filter(change => change.viewer === null || change.viewer === viewer.id),
          Stream.filterMap(change => {
            const ids = asked.get(change.participant)
            return ids === undefined ? Result.failVoid : Result.succeed({ changed: ids })
          }),
        )
        const nothingYet: ReadonlyArray<string> = []
        return Stream.concat(Stream.make({ changed: nothingYet }), heard)
      }),
    )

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
      yield* PubSub.publish(changes, { participant: target.id, viewer: viewer.id })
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

  return { get, resolve, watch, set, setFor, nickname, list, avatar, announce }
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
    {
      _tag: 'Internal',
      operation: participantsWatch.id,
      reason: 'subscription: a live view follows it to read participants.resolve again; participants.resolve is the exposed read',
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
      const sql = yield* SqlClient.SqlClient
      /**
       * This installation's did, the namespace of its agents' identities (M33): the same key federation signs with, read
       * from this installation's own database the way the relay and task receipts read it, so an identity is the same
       * with federation loaded or not. Read the first time a page names an agent, never at boot; a success is kept for the
       * generation, a failure is retried on the next read and leaves the local id meanwhile.
       */
      const installationDid = yield* Effect.cachedWithTTL(
        Effect.map(loadInstallationIdentity.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.provide(cryptoLayer)), identity => identity.did),
        exit => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
      )

      const changes = yield* PubSub.unbounded<ProfileChange>()

      const participants = makeParticipants({
        settings,
        store,
        sha256Hex: bytes => digest.digestHex(Digest.sha256, bytes),
        localUser,
        changes,
        installationDid: installationDid.pipe(
          Effect.catch(error =>
            Effect.as(Effect.logWarning(`participants: the installation key could not be read for agent identities: ${error.message}`), undefined),
          ),
        ),
      })
      return [
        contribute(participantsGet).impl({ name: 'sqlite', strength: 'default', run: participants.get }),
        contribute(participantsResolve).impl({ name: 'sqlite', strength: 'default', run: participants.resolve }),
        contribute(participantsWatch).impl({ name: 'sqlite', strength: 'default', run: participants.watch }),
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
