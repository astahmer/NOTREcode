import { callerRootedAtOwner, CurrentInvocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, Option, Schema } from 'effect'
import { type DropFailure, DropFailure as Failure, type Target, type TargetCandidate } from './contracts.ts'
import type { DropStore } from './store.ts'
import { isGuestSubject } from '@notrecode/runtime-contracts/guests'
import { PresenceKey } from '@notrecode/runtime-contracts/presence-key'

/* oxlint-disable antislop/no-export-bag -- this module is the one target-resolution seam: the plugin and D5's outbox share these helpers. */
/**
 * Where a drop may go, and why. Every target kind is authorized through an existing policy, never a new one: a paired
 * relay device comes from the owner's own device list, a person in a thread is `threads.access` right there (the caller
 * needs `queue`, the recipient `read`), and a peer is another installation named by its did. The same rules hold for a
 * phone over the relay, a laptop on the LAN, a federated peer or a browser on the served UI.
 */

export interface Caller {
  readonly id: string
  readonly kind: string
}

/** What a send resolved to: the row's recipient, the label a person sees, and whether a secret can go there. */
export interface ResolvedTarget {
  readonly target: Target
  readonly recipient: string
  readonly recipientKind: 'device' | 'human' | 'peer'
  readonly label: string
  readonly online: boolean
  readonly secretCapable: boolean
  readonly thread: string | null
}

const failure = (reason: DropFailure['reason'], message: string, hint: string) => new Failure({ reason, message, hint })

const ErrorTag = Schema.decodeUnknownOption(
  Schema.Struct({ _tag: Schema.String, kind: Schema.optionalKey(Schema.String), reason: Schema.optionalKey(Schema.String) }),
)
const MessageField = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }))

/** A kernel call by id answers errors as `unknown`; its tag is parsed once here, never cast to a domain type. */
const tagOf = (error: unknown) => {
  const decoded = ErrorTag(error)
  return Option.isSome(decoded)
    ? { tag: decoded.value._tag, kind: decoded.value.kind, reason: decoded.value.reason }
    : { tag: '', kind: undefined, reason: undefined }
}

export const isUnknownOperation = (error: unknown): boolean => {
  const { tag, kind } = tagOf(error)
  return tag === 'ResolutionError' && kind === 'UnknownOperation'
}

/** No plugin implements the operation for this key (a channel nobody delivers). */
export const isMissingImpl = (error: unknown): boolean => {
  const { tag, kind } = tagOf(error)
  return tag === 'ResolutionError' && kind === 'MissingImpl'
}

export const isDenied = (error: unknown): boolean => tagOf(error).tag === 'OperationDenied'

const unexpected = (what: string): DropFailure =>
  failure('storage', `${what} answered an unexpected shape`, `Check that the ${what} plugin is up to date, then retry.`)

const decodeSome = <A>(option: Option.Option<A>, what: string): Effect.Effect<A, DropFailure> =>
  Option.isSome(option) ? Effect.succeed(option.value) : Effect.fail(unexpected(what))

const unknownMembers = (thread: string): DropFailure =>
  failure(
    'forbidden',
    `thread ${thread} could not be checked, so no drop may go through it`,
    'Enable the threads and members plugins (`notre plugins enable threads members`), then retry.',
  )

const notFoundThread = (thread: string): DropFailure =>
  failure('not-found', `no thread ${thread}`, 'List your threads with `notre threads list` and use one of those ids.')

const forbiddenQueue = (thread: string): DropFailure =>
  failure(
    'forbidden',
    `you have no queue right on thread ${thread}, so you cannot drop anything into it`,
    'Ask the thread owner to grant you the queue right (`notre threads share`).',
  )

const forbiddenRecipient = (thread: string, participant: string): DropFailure =>
  failure(
    'forbidden',
    `${participant} cannot read thread ${thread}, so a drop there would be invisible to them`,
    'Pick a person who is in the thread, or share the thread with them first.',
  )

const ThreadAccess = Schema.Struct({
  rights: Schema.Array(Schema.String),
  enforced: Schema.Boolean,
  grants: Schema.Array(Schema.Struct({ participant: Schema.String, rights: Schema.Array(Schema.String) })),
})
type Access = typeof ThreadAccess.Type
const decodeAccess = Schema.decodeUnknownOption(ThreadAccess)

const ProfileList = Schema.decodeUnknownOption(Schema.Struct({ profiles: Schema.Array(Schema.Struct({ participant: Schema.String, name: Schema.String })) }))
const PresenceList = Schema.decodeUnknownOption(Schema.Struct({ watchers: Schema.Array(Schema.Struct({ participant: Schema.String, kind: Schema.String })) }))
const DeviceRow = Schema.Struct({
  id: Schema.String,
  did: Schema.String,
  name: Schema.String,
  expose: Schema.Array(Schema.String),
  confirmedAt: Schema.NullOr(Schema.Number),
  expiresAt: Schema.NullOr(Schema.Number),
  lastSeenAt: Schema.NullOr(Schema.Number),
  revokedAt: Schema.NullOr(Schema.Number),
})
type Device = typeof DeviceRow.Type
const DeviceList = Schema.decodeUnknownOption(Schema.Struct({ devices: Schema.Array(DeviceRow) }))

const ServerList = Schema.decodeUnknownOption(Schema.Struct({ servers: Schema.Array(Schema.Struct({ name: Schema.String, status: Schema.String })) }))

/**
 * The owner's own machines: the servers this installation is paired with (`web.servers`, paired-servers). Only a caller
 * rooted at the owner gets them, as paired-servers itself guards; without that plugin, or for anyone else, this source
 * offers nothing, which is not a failure.
 */
type PairedServer = { readonly name: string; readonly status: string }
const noServers: ReadonlyArray<PairedServer> = []

const serversOf = Effect.fn('drop servers list')(function* (kernel: KernelShape) {
  if (!(yield* callerRootedAtOwner)) return noServers
  return yield* kernel.invokeEncoded('web.servers', {}).pipe(
    Effect.flatMap(output => decodeSome(ServerList(output), 'web.servers')),
    Effect.map((list): ReadonlyArray<PairedServer> => list.servers),
    Effect.catch((error: unknown) =>
      isUnknownOperation(error) || isDenied(error)
        ? Effect.succeed(noServers)
        : Effect.fail(failure('storage', `web.servers failed: ${messageOf(error)}`, 'Check that the paired-servers plugin is up to date, then retry.')),
    ),
  )
})

/** The person a call acts for: the root of its `onBehalfOf` chain, so an agent's drop to `self` lands with its owner. */
const rootOf = (participant: Participant): Participant => (participant.onBehalfOf === undefined ? participant : rootOf(participant.onBehalfOf))

/** Five minutes without a heartbeat: online enough to show a live dot, never a promise of delivery. */
const onlineWindowMillis = 300_000

/**
 * An invitation check is run as the participant itself. The kernel's `Participant.kind` narrows to the tags the
 * transports use, and a drop target is a person of the thread, so the check runs as a human: members decides by id.
 */
const asParticipant = (participant: Caller) => ({
  participant: { id: participant.id, kind: 'human' as const },
  scope: {},
  correlationId: `drop-access-${participant.id}`,
})

/** A paired device calls as `{ id: did, kind: 'human' }` (the relay host builds it that way), so its own exposure is
 * decided from the did, never from a kind the kernel vocabulary does not have. */
const isDeviceCaller = (caller: Caller): boolean => caller.kind === 'device' || caller.id.startsWith('did:')

const messageOf = (error: unknown): string => {
  const decoded = MessageField(error)
  return Option.isSome(decoded) ? decoded.value.message : 'an error without a message'
}

/**
 * One participant's rights on a thread, decided by `threads.access` as that participant. Members is required for a
 * participant target: without it a thread has no membership to check, so the send fails closed instead of guessing.
 */
const accessOf = (options: {
  readonly kernel: KernelShape
  readonly thread: string
  readonly participant: Caller
  /** `recipient` turns a denial into "cannot read the thread", never "you cannot queue". */
  readonly role?: 'caller' | 'recipient' | undefined
}): Effect.Effect<Access, DropFailure> =>
  options.kernel.invokeEncoded('threads.access', { thread: options.thread }).pipe(
    withInvocation(asParticipant(options.participant)),
    Effect.catch((error: unknown) => {
      if (isUnknownOperation(error)) return Effect.fail(unknownMembers(options.thread))
      if (isDenied(error))
        return Effect.fail(options.role === 'recipient' ? forbiddenRecipient(options.thread, options.participant.id) : forbiddenQueue(options.thread))
      if (tagOf(error).tag === 'MembersFailure' && tagOf(error).reason === 'not-found') return Effect.fail(notFoundThread(options.thread))
      return Effect.fail(unknownMembers(options.thread))
    }),
    Effect.flatMap(output => decodeSome(decodeAccess(output), 'threads.access')),
  )

/** The caller may queue on the thread, and the recipient may read it: both checked as themselves, never from input. */
const authorizeParticipant = Effect.fn('authorize participant')(function* (options: {
  readonly kernel: KernelShape
  readonly thread: string
  readonly participant: string
  readonly caller: Caller
}): Effect.fn.Return<void, DropFailure> {
  const own = yield* accessOf({ kernel: options.kernel, thread: options.thread, participant: options.caller })
  if (!own.rights.includes('queue') && (own.enforced || isGuestSubject(options.caller.id))) return yield* forbiddenQueue(options.thread)
  const theirs = yield* accessOf({
    kernel: options.kernel,
    thread: options.thread,
    participant: { id: options.participant, kind: 'human' },
    role: 'recipient',
  })
  if (!theirs.rights.includes('read') && (theirs.enforced || isGuestSubject(options.participant)))
    return yield* forbiddenRecipient(options.thread, options.participant)
})

/** A device may be dropped to when the owner asks, or when the device's own exposure carries `drop.send`. */
const deviceMaySend = (device: Device, caller: Caller): boolean =>
  !isDeviceCaller(caller) || caller.id === device.did || device.expose.some(entry => entry === 'drop.send' || entry === '@default')

const deviceIsLive = (device: Device, now: number): boolean =>
  device.revokedAt === null && device.confirmedAt !== null && (device.expiresAt === null || device.expiresAt > now)

const devicesOf = (kernel: KernelShape): Effect.Effect<ReadonlyArray<Device>, DropFailure> =>
  kernel.invokeEncoded('devices.list', {}).pipe(
    Effect.flatMap(output => decodeSome(DeviceList(output), 'devices.list')),
    Effect.map(list => list.devices),
    // No relay plugin, or a caller that is not the owner: this source has nothing to offer, which is not a failure.
    Effect.catch((error: unknown) =>
      isUnknownOperation(error) || isDenied(error)
        ? Effect.succeed([])
        : Effect.fail(failure('storage', `devices.list failed: ${messageOf(error)}`, 'Check that the relay plugin is up to date, then retry.')),
    ),
  )

/** Names come from participants when it answers; the id itself is a fine label elsewhere. */
export const labelOf = (kernel: KernelShape, participant: string): Effect.Effect<string, DropFailure> =>
  kernel.invokeEncoded('participants.resolve', { ids: [participant] }).pipe(
    Effect.flatMap(output => decodeSome(ProfileList(output), 'participants.resolve')),
    Effect.map(list => list.profiles[0]?.name ?? participant),
    // Names are a nicety: without the participants plugin the id is the label, never a refused send.
    Effect.catch((error: unknown) =>
      isUnknownOperation(error) || isDenied(error)
        ? Effect.succeed(participant)
        : Effect.fail(failure('storage', `participants.resolve failed: ${messageOf(error)}`, 'Check that the participants plugin is up to date, then retry.')),
    ),
  )

const onlineInThread = (kernel: KernelShape, thread: string, participant: string): Effect.Effect<boolean, DropFailure> =>
  kernel.invokeEncoded('presence.list', { thread }).pipe(
    Effect.flatMap(output => decodeSome(PresenceList(output), 'presence.list')),
    Effect.map(list => list.watchers.some(watcher => PresenceKey.profileIdOf(watcher.participant) === participant)),
    // Presence is a nicety: without it the target is listed as offline, never refused.
    Effect.catch((error: unknown) =>
      isUnknownOperation(error) || isDenied(error)
        ? Effect.succeed(false)
        : Effect.fail(failure('storage', `presence.list failed: ${messageOf(error)}`, 'Check that the presence plugin is up to date, then retry.')),
    ),
  )

/** Who the caller may drop to, across every source that answers: paired devices and the people of one thread. */
export const listTargets = Effect.fn('targets list')(function* (options: {
  readonly kernel: KernelShape
  readonly store: DropStore
  readonly caller: Caller
  readonly now: number
  readonly query?: string | undefined
  readonly thread?: string | undefined
  readonly limit: number
}): Effect.fn.Return<ReadonlyArray<TargetCandidate>, DropFailure> {
  const { kernel, store, caller } = options
  const servers = yield* serversOf(kernel)
  const fromServers: ReadonlyArray<TargetCandidate> = servers.map(server => ({
    target: { kind: 'server', server: server.name },
    label: server.name,
    // `unknown` is a link nobody opened yet, not an offline machine: the candidate says so instead of guessing.
    online: server.status === 'unknown' ? null : server.status === 'online',
    // A secret to another machine waits for that machine's installation key (plans/work/drop-finish.md F5).
    secretCapable: false,
  }))
  const devices = yield* devicesOf(kernel)
  const fromDevices: ReadonlyArray<TargetCandidate> = yield* Effect.forEach(
    devices.filter(device => deviceIsLive(device, options.now) && deviceMaySend(device, caller)),
    device =>
      Effect.map(store.keyOf(device.did), (key): TargetCandidate => ({
        target: { kind: 'device', deviceId: device.id },
        label: device.name,
        online: device.lastSeenAt !== null && options.now - device.lastSeenAt < onlineWindowMillis,
        secretCapable: key !== undefined,
      })),
  )

  const none: ReadonlyArray<TargetCandidate> = []
  const fromThread = yield* Effect.gen(function* () {
    const thread = options.thread
    if (thread === undefined) return none
    const own = yield* accessOf({ kernel, thread, participant: caller })
    if (!own.rights.includes('queue') && own.enforced) return none
    const presence = yield* kernel.invokeEncoded('presence.list', { thread }).pipe(
      Effect.flatMap(output => decodeSome(PresenceList(output), 'presence.list')),
      Effect.catch((error: unknown) =>
        isUnknownOperation(error) || isDenied(error)
          ? Effect.succeed({ watchers: [] })
          : Effect.fail(failure('storage', `presence.list failed: ${messageOf(error)}`, 'Check that the presence plugin is up to date, then retry.')),
      ),
    )
    // Everyone named by an explicit grant, plus whoever watches the thread right now: deduplicated by participant.
    const grantees = own.grants.filter(grant => grant.rights.includes('read')).map(grant => grant.participant)
    const watchers = presence.watchers
      .filter(watcher => watcher.kind === 'human' || watcher.kind === 'device' || watcher.kind === 'peer')
      .flatMap(watcher => PresenceKey.profileIdOf(watcher.participant) ?? [])
    const people = [...new Set([...grantees, ...watchers])].filter(participant => participant !== caller.id)
    const candidates = yield* Effect.forEach(people, participant =>
      Effect.gen(function* () {
        // A candidate the caller cannot actually reach is left out, so the list never offers a refused send.
        const theirs = yield* accessOf({ kernel, thread, participant: { id: participant, kind: 'human' }, role: 'recipient' }).pipe(Effect.option)
        const reachable = Option.isSome(theirs) && (theirs.value.rights.includes('read') || !theirs.value.enforced)
        if (!reachable) return undefined
        const [label, key] = yield* Effect.all([labelOf(kernel, participant), store.keyOf(participant)], { concurrency: 2 })

        return {
          target: { kind: 'participant', thread, participant },
          label,
          online: true,
          secretCapable: key !== undefined,
        } satisfies TargetCandidate
      }),
    )

    return candidates.filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== undefined)
  })

  const query = options.query?.toLowerCase()
  const all = [...fromServers, ...fromDevices, ...fromThread]
  const seen = new Set<string>()
  const deduped = all.filter(candidate => {
    const key = targetKey(candidate.target)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const matched =
    query === undefined
      ? deduped
      : deduped.filter(candidate => candidate.label.toLowerCase().includes(query) || JSON.stringify(candidate.target).toLowerCase().includes(query))
  return matched.slice(0, options.limit)
})

/** One key per distinct target, so a target listed twice (a device that is also a participant's) shows once. */
const targetKey = (target: Target): string => {
  switch (target.kind) {
    case 'device':
      return `device:${target.deviceId}`
    case 'participant':
      return `participant:${target.participant}:${target.thread}`
    case 'channel':
      return `channel:${target.channel}:${target.address}`
    case 'peer':
      return `peer:${target.installation}`
    case 'server':
      return `server:${target.server}`
    case 'self':
      return 'self'
  }
}

/** One target resolved and authorized: the recipient the row names, whether it is online, and whether it holds a key. */
export const resolveTarget = Effect.fn('target resolve')(function* (options: {
  readonly kernel: KernelShape
  readonly store: DropStore
  readonly target: Target
  readonly caller: Caller
  readonly now: number
}): Effect.fn.Return<ResolvedTarget, DropFailure> {
  const { kernel, store, target, caller } = options
  if (target.kind !== 'participant' && isGuestSubject(caller.id))
    return yield* failure('forbidden', 'a guest may only drop to participants of the invited thread', 'Choose a participant in the thread you joined.')
  if (target.kind === 'self') {
    if (!(yield* callerRootedAtOwner))
      return yield* failure(
        'forbidden',
        'only the installation owner, or what they started, may drop into the owner’s own inbox',
        'Send to a participant of a thread you share with them instead.',
      )
    const owner = rootOf((yield* CurrentInvocation).participant)
    return {
      target,
      recipient: owner.id,
      recipientKind: 'human',
      label: yield* labelOf(kernel, owner.id),
      online: true,
      secretCapable: (yield* store.keyOf(owner.id)) !== undefined,
      thread: null,
    }
  }
  // A paired machine is delivered by `drop.send` itself, over paired-servers' link; it holds no key here yet (F5).
  if (target.kind === 'server')
    return yield* failure(
      'invalid',
      `a secret cannot go to ${target.server} yet: that machine has no drop key this installation can seal to`,
      'Send it as a text, or open notrecode on that machine and send it to a device paired there.',
    )
  if (target.kind === 'participant') {
    yield* authorizeParticipant({ kernel, thread: target.thread, participant: target.participant, caller })
    const [label, key, online] = yield* Effect.all(
      [labelOf(kernel, target.participant), store.keyOf(target.participant), onlineInThread(kernel, target.thread, target.participant)],
      {
        concurrency: 3,
      },
    )
    return { target, recipient: target.participant, recipientKind: 'human', label, online, secretCapable: key !== undefined, thread: target.thread }
  }

  if (target.kind === 'device') {
    const devices = yield* devicesOf(kernel)
    if (devices.length === 0)
      return yield* failure(
        'not-found',
        'no paired device is reachable',
        'Pair a phone or a browser first (`notre pair`), and check that the relay plugin is enabled.',
      )
    const device = devices.find(each => each.id === target.deviceId || each.did === target.deviceId)
    if (device === undefined)
      return yield* failure('not-found', `no device ${target.deviceId}`, 'List the paired devices with `notre devices list` and use one of those ids.')
    if (!deviceIsLive(device, options.now))
      return yield* failure(
        'forbidden',
        `device ${device.name} is not confirmed, or no longer reaches this installation`,
        'Confirm it from the pairing screen, or pair it again with `notre pair`.',
      )
    if (!deviceMaySend(device, caller))
      return yield* failure(
        'forbidden',
        `device ${device.name} was not granted drop.send`,
        'Ask the owner to pair it with the `@default` exposure (or add `drop.send`), then retry.',
      )
    return {
      target,
      recipient: device.did,
      recipientKind: 'device',
      label: device.name,
      online: device.lastSeenAt !== null && options.now - device.lastSeenAt < onlineWindowMillis,
      secretCapable: (yield* store.keyOf(device.did)) !== undefined,
      thread: null,
    }
  }

  // A channel is delivered by another plugin straight from `drop.send`: it has no recipient here, so no key either.
  if (target.kind === 'channel')
    return yield* failure(
      'invalid',
      `the ${target.channel} channel carries text and files, not secrets, and has no recipient key here`,
      'Send a secret to a paired device or a thread participant instead.',
    )

  // A peer installation: another machine, a teammate or a federated participant. The outbox drains it (D5); the row and
  // its authorization live here, so the core never depends on one transport.
  if (caller.kind === 'agent')
    return yield* failure(
      'forbidden',
      'an agent may drop to the owner’s devices and to thread participants, not directly to another installation',
      'Send to a thread participant, or ask the person to run it (`notre drop send …`).',
    )

  const recipient = target.participant ?? target.installation
  return { target, recipient, recipientKind: 'peer', label: recipient, online: false, secretCapable: false, thread: null }
})
