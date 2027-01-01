import { notExposed } from '@notrecode/kernel/not-exposed'
import { EventBus, type EventBusShape, EventTopic } from '@notrecode/events-bus'
import { contribute } from '@notrecode/kernel/contribution'
import { callerIsPerson, callerRootedAtOwner, CurrentInvocation, type Participant, Participants } from '@notrecode/kernel/invocation'
import { invoke, isLoaded, Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { PersonGate, type PersonGateStep } from '@notrecode/runtime-contracts/person-only'
import {
  ownerOf,
  type PanelOwner,
  SharedPanelFailure,
  SharedPanelRefused,
  sharedPanelsLook,
  sharedPanelsSet,
  sharedPanelsShow,
  sharedPanelsWatch,
  type SharedPanelsWatchElement,
} from '@notrecode/runtime-contracts/shared-panel-feed'
import {
  type PanelLimits,
  sharedPanelsChangeAs,
  sharedPanelsCheck,
  sharedPanelsKinds,
  sharedPanelsRefresh,
  sharedPanelsSeed,
  sharedPanelsSeen,
  sharedPanelsSeenChanged,
  sharedPanelsSeenOf,
} from '@notrecode/runtime-contracts/shared-panels'
import { presenceIdOf } from '@notrecode/runtime-contracts/presence-key'
import { followThreadPurge, isThreadNotFound } from '@notrecode/runtime-contracts/thread-purge'
import { migrate } from '@notrecode/storage'
import { Clock, Context, Effect, Layer, Option, Record, RcMap, Schema, Semaphore, Stream } from 'effect'
import { Digest } from 'effect/crypto'
import { SqlClient } from 'effect/sql'
import {
  agentKeys,
  operations,
  sharedPanelsChange,
  sharedPanelsGet,
  sharedPanelsCompact,
  sharedPanelsHistory,
  sharedPanelsRestore,
  sharedPanelsRevertRun,
  sharedPanelsUndo,
} from './contracts.ts'
import { entries as exposures } from './exposures.ts'
import { Hearing } from './hear.ts'
import type { SharedPanelsOptions } from './options.ts'
import { type Looker, makeRooms } from './rooms.ts'
import { mergeText } from './text.ts'
import { makeSharedPanelStore, migrations, type SharedPanelStore } from './store.ts'

/** A call changed a panel: which one and its newest revision, never a value. */
const changedTopic = EventTopic.make({
  name: 'sharedPanels.changed',
  schema: Schema.Struct({
    scope: Schema.Literals(['thread', 'project', 'installation']),
    owner: Schema.String,
    kind: Schema.String,
    panel: Schema.String,
    revision: Schema.Int,
  }),
})

/** The owner of a kind asks open views to ask it again. */
const refreshedTopic = EventTopic.make({ name: 'sharedPanels.refreshed', schema: sharedPanelsRefresh.input })

/** What a failed presence answer stands for: nobody else is shown. */
const nobodySeen: typeof sharedPanelsSeenOf.output.Type = { seen: [] }
const defaultCeiling: PanelLimits = { keys: 5_000, valueBytes: 64_000, totalBytes: 8_000_000 }

/** How long the owner of a kind may take to say which panel an id stands for. */
const checkSeconds = 5

const unknownKind = (kind: string) =>
  new SharedPanelRefused({
    reason: 'unknown-kind',
    message: `No plugin that is on shares panels of the kind "${kind}".`,
    hint: 'Enable the plugin the panel belongs to: `notre plugins list` shows them, `notre plugins enable <plugin>` enables one. What was set stays stored.',
  })

const unknownPanel = (message: string, hint: string) => new SharedPanelRefused({ reason: 'unknown-panel', message, hint })

/** Asks the owner of the kind, which gets a limited time: a read or a write never hangs on another plugin. */
const check = (input: typeof sharedPanelsCheck.input.Type) =>
  invoke(sharedPanelsCheck, input).pipe(
    Effect.timeoutOrElse({
      duration: `${checkSeconds} seconds`,
      orElse: () =>
        Effect.fail(
          new SharedPanelFailure({
            message: `The plugin that owns panels of the kind "${input.kind}" did not answer within ${checkSeconds} seconds.`,
            hint: 'Retry. If it goes on, `notre shared-panels kinds` names the plugin; disable and enable it again.',
          }),
        ),
    }),
  )

/** Without a threads plugin nobody can say, and then the panel's owner decides alone. */
const requireThread = Effect.fn('shared-panels thread')(function* (thread: string) {
  const kernel = yield* Kernel
  if (!(yield* isLoaded(kernel, 'threads.get'))) return
  yield* kernel.invokeEncoded('threads.get', { thread }).pipe(
    Effect.catchTag('OperationFailed', failed =>
      Effect.fail(
        isThreadNotFound(failed)
          ? unknownPanel('The thread of this panel does not exist.', 'Open a thread that exists, and use the panel there.')
          : new SharedPanelFailure({
              message: `the thread of this panel could not be read: ${failed.message}`,
              hint: 'Retry; nothing was changed.',
            }),
      ),
    ),
  )
})

/** The thread or project a call names, as the owner of the kind is asked about it. */
const namedOf = (input: { readonly thread?: string | undefined; readonly project?: string | undefined }) => ({
  ...(input.thread === undefined ? {} : { thread: input.thread }),
  ...(input.project === undefined ? {} : { project: input.project }),
})

/** The rights that let a person see every person's values of a secret kind: writing the thread's panels, approving or managing it. */
const seeingRights: ReadonlySet<string> = new Set(['edit', 'approve', 'manage'])
const RightsAnswer = Schema.Struct({ rights: Schema.Array(Schema.String) })

/**
 * Whether the caller may see every person's values of a secret kind. A panel of a thread asks the thread's rights of
 * `threads.access`, which the caller's own invocation answers; without the members plugin nothing is enforced, so
 * everybody may. A panel of a project or the installation has no thread to ask about: only the installation's owner
 * sees them all. An answer that cannot be read fails the call; it never shows anybody's values by default.
 */
const seesEveryone = Effect.fn('shared-panels sees everyone')(function* (owner: PanelOwner) {
  if (owner.scope !== 'thread') return yield* callerRootedAtOwner
  const kernel = yield* Kernel
  if (!(yield* isLoaded(kernel, 'threads.access'))) return true

  const answer = yield* kernel.invokeEncoded('threads.access', { thread: owner.owner }).pipe(
    Effect.mapError(
      () =>
        new SharedPanelFailure({
          message: 'the rights this person has on the thread could not be read, so its values are not shown',
          hint: 'Open the panel again; nothing was changed.',
        }),
    ),
  )
  const rights = Option.getOrUndefined(Option.map(Schema.decodeUnknownOption(RightsAnswer)(answer), each => each.rights))
  if (rights === undefined) {
    return yield* new SharedPanelFailure({
      message: 'the rights this person has on the thread did not answer in the form expected, so its values are not shown',
      hint: 'Open the panel again; nothing was changed.',
    })
  }

  return rights.some(right => seeingRights.has(right))
})

/** Where a person writes their own values, and where they are stored. */
const mine = 'me/'

/** The person or agent a call answers for: the root of the chain of who asked, past any plugin that runs as part of it. */
const answeringOf = (participant: Participant): Participant => (participant.onBehalfOf === undefined ? participant : answeringOf(participant.onBehalfOf))

/** A plugin that does not declare the kind, or a call that is no plugin's own: nothing is signed with another's name. */
const notDeclared = (kind: string, owner: string, signer: Participant) =>
  new SharedPanelRefused({
    reason: 'not-declared',
    message:
      signer.kind === 'service'
        ? `The plugin "${signer.id}" does not declare panels of the kind "${kind}", so it cannot write them.`
        : `Only a plugin that declares the kind "${kind}" writes its panels as itself, and this call is not one.`,
    hint: `Write it from the plugin "${owner}" that declares the kind, or write the agent's own keys with sharedPanels.change. \`notre plugins info ${owner}\` shows what it declares.`,
  })

/** Who an id under `person/` stands for: what the invocation says, never the input. */
interface Person {
  readonly id: string
  readonly participant: string
  readonly installation: string | null
}

/** One write, as `set` and `change` hand it to the store. */
interface CommitInput {
  readonly reach?: { readonly seq: number } | { readonly run: string }
  readonly restoreHead?: number
  readonly revertPanel?: string
  readonly history?: boolean
  readonly undo?: { readonly beforeRevision: number; readonly panel: string; readonly revision: number; readonly key: string }
  readonly thread?: string | undefined
  readonly project?: string | undefined
  readonly kind: string
  readonly id: string
  readonly changes: (typeof sharedPanelsSet.input.Type)['changes']
  readonly together?: boolean | undefined
  readonly write: (typeof sharedPanelsSet.input.Type)['write']
  /** Who writes, from the invocation. */
  readonly writer: string
  readonly person: Person | undefined
  readonly declared: (typeof sharedPanelsKinds.output.Type)[number]
}

/** Follows one id: every entry of its panel once, then what changed, and the panel it stands for when that changes. */
const follow = (options: {
  readonly at: typeof sharedPanelsWatch.input.Type
  readonly store: SharedPanelStore
  readonly bus: EventBusShape
  /** The most keys any panel keeps here. */
  readonly ceiling: number
  /** The person who watches, for a kind that keeps values per person. */
  readonly you: Effect.Effect<Person | undefined, SharedPanelFailure, Kernel | typeof CurrentInvocation.Identifier>
}) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { kind, id } = options.at
      const named = namedOf(options.at)
      const owner = ownerOf(named)
      const isMine = (other: PanelOwner) => other.scope === owner.scope && other.owner === owner.owner
      // Subscribe before reading, so a change in between is in the first read or has a later notice.
      const changed = yield* options.bus.subscribe(changedTopic)
      const refreshed = yield* options.bus.subscribe(refreshedTopic)
      const person = yield* options.you
      const you = person === undefined ? null : `person/${person.id}/`
      const declared = (yield* invoke(sharedPanelsKinds, {})).find(each => each.kind === kind)
      const personal = declared?.personal === true ? (declared.secret ? 'secret' : 'shared') : null
      /** The entries this watcher may be sent: a secret kind leaves the values of other people out for one who may only read. */
      const sent = <E extends { readonly key: string }>(entries: ReadonlyArray<E>) =>
        declared?.secret !== true
          ? Effect.succeed(entries)
          : Effect.map(seesEveryone(owner), everyone =>
              everyone ? entries : entries.filter(each => !each.key.startsWith('person/') || (you !== null && each.key.startsWith(you))),
            )

      const place = Effect.map(check({ ...named, kind, id, changes: [] }), found =>
        found._tag === 'Unknown' ? { panel: null, closed: null } : { panel: found.panel, closed: found.closed },
      )
      let shown: Effect.Success<typeof place> = yield* place
      let cursor = 0

      /** The entries after a revision: every entry with `all`, else those after `cursor`. */
      const read = Effect.fnUntraced(function* (all: boolean, after = all ? 0 : cursor) {
        const entries = shown.panel === null ? [] : yield* options.store.entries({ ...owner, kind, panel: shown.panel, after })
        cursor = entries.at(-1)?.revision ?? after
        const visible = yield* sent(entries)

        // The last revision delivered, not a second read: a write between the two would claim a change the client never got.
        return { _tag: 'Values', ...shown, all, entries: visible, you, upTo: cursor, personal } satisfies SharedPanelsWatchElement
      })
      const readNew = Effect.gen(function* () {
        // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: `read` below moves `cursor`
        const before = cursor
        const element = yield* read(false)
        if (element.entries.length === 0) return []

        const remembered = Math.min(declared?.limits.keys ?? 0, options.ceiling)
        // A panel remembers as many removed keys as it may hold. Further behind than that, one may be forgotten, and only
        // a full list says that its key is gone. The gap is counted from what was read and not from the notice: the panel
        // may have changed again since the notice was sent.
        return cursor - before > remembered ? [yield* read(true)] : [element]
      })

      const askAgain = Effect.gen(function* () {
        // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: the next line replaces `shown`
        const before = shown
        shown = yield* place
        if (shown.panel !== before.panel) return [yield* read(true)]

        // Only the words changed: the entries the view holds are still right.
        return shown.closed === before.closed
          ? []
          : [{ _tag: 'Values', ...shown, all: false, entries: [], you, upTo: cursor, personal } satisfies SharedPanelsWatchElement]
      })

      /** The revision the client holds, when the first element may carry only what came after it, and a full list is not due. */
      const heldRevision = Effect.fnUntraced(function* () {
        const since = options.at.since
        if (since === undefined || shown.panel === null || since.panel !== shown.panel) return undefined

        const declared = (yield* invoke(sharedPanelsKinds, {})).find(each => each.kind === kind)
        const remembered = Math.min(declared?.limits.keys ?? 0, options.ceiling)
        const newest = yield* options.store.newest({ ...owner, kind, panel: shown.panel })

        // Ahead of the panel (its file was replaced), only a full list is right. Further behind than the removed keys the
        // kind remembers, the same rule as `readNew`: only a full list says what is gone.
        return since.revision <= newest && newest - since.revision <= remembered ? since.revision : undefined
      })

      const held = yield* heldRevision()
      const first = yield* held === undefined ? read(true) : read(false, held)
      type Delivery = Stream.Success<typeof changed> | Stream.Success<typeof refreshed>
      const next = Effect.fnUntraced(function* (delivery: Delivery) {
        // Notices were lost, and nobody knows which or how many: ask again, and read everything.
        if (delivery._tag === 'Lagged') {
          const asked = yield* askAgain
          return asked.some(element => element.all) ? asked : [yield* read(true)]
        }
        const notice = delivery.value
        if (notice.kind !== kind) return []
        if (!('revision' in notice)) return isMine(ownerOf(notice)) ? yield* askAgain : []
        if (!isMine(notice)) return []

        return notice.panel === shown.panel && notice.revision > cursor ? yield* readNew : []
      })

      const updates = Stream.merge(changed, refreshed).pipe(Stream.mapEffect(next), Stream.flattenIterable)
      return Stream.concat(Stream.succeed(first), updates)
    }).pipe(Effect.withSpan('shared-panels watch')),
  )

export const sharedPanelsPlugin = (options: SharedPanelsOptions = {}) =>
  definePlugin({
    id: 'shared-panels',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'shared-panels', migrations })
      const store = makeSharedPanelStore(sql)
      const bus = yield* EventBus
      const ceiling = { ...defaultCeiling, ...options.ceiling }
      const digest = Context.get(yield* Layer.build(Digest.layerWebCrypto), Digest.Digest)
      const utf8 = new TextEncoder()

      /** The person a call writes for: 16 hex digits of the hash of who they are and where, so a key stays short. */
      const personOf = Effect.fn('shared-panels person')(function* () {
        const { participant } = yield* CurrentInvocation
        const installation = participant.installation ?? null
        const hex = yield* digest.digestHex(Digest.sha256, utf8.encode(JSON.stringify([participant.id, installation]))).pipe(
          Effect.mapError(
            () =>
              new SharedPanelFailure({
                message: 'the values of this person could not be told apart from those of others',
                hint: 'Try again; nothing was changed.',
              }),
          ),
        )

        return { id: hex.slice(0, 16), participant: participant.id, installation } satisfies Person
      })
      /** The watcher of a kind that keeps values per person, when a person watches. */
      const watcherOf = (kind: string) =>
        Effect.gen(function* () {
          const kinds = yield* invoke(sharedPanelsKinds, {}).pipe(
            Effect.mapError(
              error =>
                new SharedPanelFailure({
                  message: `the kinds of shared panels could not be read (${error._tag})`,
                  hint: 'Open the panel again; nothing was changed.',
                }),
            ),
          )
          const declared = kinds.find(each => each.kind === kind)
          if (declared?.personal !== true || !(yield* callerIsPerson)) return undefined
          return yield* personOf()
        })

      const rooms = yield* makeRooms
      /** The room of one view id: the place a person tells is in that view's content. */
      const roomOf = (input: { readonly thread?: string; readonly project?: string; readonly kind: string; readonly id: string }) => {
        const owner = ownerOf(namedOf(input))
        return JSON.stringify([owner.scope, owner.owner, input.kind, input.id])
      }
      /** The person who calls, and whether presence lets them be shown; a program is nobody here. */
      const lookerOf = Effect.gen(function* () {
        if (!(yield* callerIsPerson)) return undefined
        const person = yield* personOf()
        const seen = yield* invoke(sharedPanelsSeen, {}).pipe(Effect.orElseSucceed(() => ({ seen: false, name: null })))

        return {
          person: person.id,
          participant: presenceIdOf({ id: person.participant, installation: person.installation }),
          name: seen.name,
          seen: seen.seen,
        } satisfies Looker
      })
      const look = (input: typeof sharedPanelsLook.input.Type) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const declared = (yield* invoke(sharedPanelsKinds, {})).find(each => each.kind === input.kind)
            if (declared === undefined) return yield* unknownKind(input.kind)
            return yield* rooms.join(roomOf(input), input.session, yield* lookerOf)
          }).pipe(Effect.withSpan('shared-panels look')),
        )
      const show = Effect.fn('shared-panels show')(function* (input: typeof sharedPanelsShow.input.Type) {
        const looker = yield* lookerOf
        if (looker === undefined) {
          return yield* new SharedPanelRefused({
            reason: 'people-only',
            message: 'Only a person is shown where they are in a shared panel.',
            hint: 'Read the values of the panel with sharedPanels.get; a program has no place in it.',
          })
        }

        return { shown: yield* rooms.show(roomOf(input), input.session, looker, input.at) }
      })
      /** The caller hid: every view of theirs leaves the others' lists, if presence no longer lets them be shown. */
      const seenChanged = Effect.fn('shared-panels seen changed')(function* () {
        const looker = yield* lookerOf

        return { views: looker === undefined ? 0 : yield* rooms.hide(looker) }
      })

      // One permit per owner, so an owner that is slow in one thread holds no other. It is there for the purge alone: a
      // write looks whether its thread exists and stores under the permit, and the purge removes under it, so a write
      // never lands after its thread was purged. Between processes the database transaction is what is correct.
      const locks = yield* RcMap.make({ lookup: (_owner: string) => Semaphore.make(1) })
      const alone = <A, E, R>(owner: PanelOwner, effect: Effect.Effect<A, E, R>) =>
        Effect.scoped(Effect.flatMap(RcMap.get(locks, `${owner.scope}:${owner.owner}`), lock => lock.withPermit(effect)))

      // The kinds whose panels outlive their thread, asked at the deletion: a kind nobody declares then is removed.
      const handle = yield* KernelHandle
      const movedKinds = handle.current.pipe(
        Effect.flatMap(kernel => kernel.invoke(sharedPanelsKinds, {})),
        Effect.map(kinds => kinds.filter(each => each.whenThreadGoes === 'installation').map(each => each.kind)),
        Effect.mapError(
          error =>
            new SharedPanelFailure({
              message: `the kinds of shared panels could not be read (${error._tag})`,
              hint: 'Nothing was removed; the next server start tries again.',
            }),
        ),
      )
      const hearing = Hearing.make(store)
      const purge = followThreadPurge({
        plugin: 'shared-panels',
        kept: 'values of shared panels',
        operations: { purge: 'threads.delete', read: 'threads.get' },
        notes: {
          purging: store.purging,
          settled: store.settled,
          remove: threads =>
            threads.length === 0
              ? Effect.void
              : Effect.flatMap(movedKinds, moved =>
                  Effect.forEach(threads, thread => alone({ scope: 'thread', owner: thread }, store.remove(thread, moved)), { discard: true }),
                ).pipe(Effect.tap(() => hearing.forget(threads))),
          unsettled: store.unsettled,
        },
      })
      yield* purge.resume

      const get = Effect.fn('shared-panels get')(function* (input: typeof sharedPanelsGet.input.Type) {
        const declared = yield* invoke(sharedPanelsKinds, {})
        const kinds = new Set(declared.map(each => each.kind))
        const secret = new Set(declared.filter(each => each.secret).map(each => each.kind))
        const panels = yield* store.panels({ ...ownerOf(input), kind: input.kind, panel: input.panel })
        // A secret kind keeps the values of other people from a caller who may only read; then the names of others are left out too.
        const hidden = panels.some(each => secret.has(each.kind)) && !(yield* seesEveryone(ownerOf(input)))
        const you = (yield* callerIsPerson) ? `person/${(yield* personOf()).id}/` : undefined
        const people = yield* store.people(ownerOf(input))
        // Who hides is not named behind their own values, to anybody but themselves: their keys stay, without whose they are.
        const caller = (yield* CurrentInvocation).participant
        const own = (each: (typeof people)[number]) => each.participant === caller.id && each.installation === (caller.installation ?? null)
        const others = people.filter(each => !own(each))
        const { seen } = yield* invoke(sharedPanelsSeenOf, {
          people: others.slice(0, 100).map(each => ({ id: each.participant, installation: each.installation })),
        }).pipe(Effect.orElseSucceed(() => nobodySeen))
        const shown = new Set([...people.filter(own), ...(hidden ? [] : others.filter((_, index) => seen[index] === true))])

        return {
          panels: panels.map(each => ({
            ...each,
            owner: kinds.has(each.kind) ? ('on' as const) : ('off' as const),
            values:
              hidden && secret.has(each.kind)
                ? Record.filter(each.values, (_value, key) => !key.startsWith('person/') || (you !== undefined && key.startsWith(you)))
                : each.values,
          })),
          people: people.filter(each => shown.has(each)).map(({ person, participant, installation }) => ({ person, participant, installation })),
        }
      })

      /** What one panel of a kind may keep here: what its plugin asks for, at most the ceiling. */
      const limitsOf = (declared: PanelLimits): PanelLimits => ({
        keys: Math.min(declared.keys, ceiling.keys),
        valueBytes: Math.min(declared.valueBytes, ceiling.valueBytes),
        totalBytes: Math.min(declared.totalBytes, ceiling.totalBytes),
      })

      const refusedValues = (kind: string, plugin: string, bad: ReadonlyArray<string>) =>
        new SharedPanelRefused({
          reason: 'bad-value',
          message: `A panel of the kind "${kind}" does not take the value of ${bad.map(key => `"${key}"`).join(', ')}, so nothing of this call was saved.`,
          hint: `Send a value of the form the plugin "${plugin}" describes.`,
        })

      const seed = Effect.fn('shared-panels seed')(function* (input: typeof sharedPanelsSeed.input.Type) {
        const { thread, kind, id, values } = input
        const named = namedOf(input)
        const owner = ownerOf(named)
        const declared = (yield* invoke(sharedPanelsKinds, {})).find(each => each.kind === kind)
        if (declared === undefined) return yield* unknownKind(kind)
        const writer = Hearing.writerOf((yield* CurrentInvocation).participant)

        return yield* alone(
          owner,
          Effect.gen(function* () {
            if (thread !== undefined) yield* requireThread(thread)
            // A closed panel is seeded all the same: its owner keeps it closed while it copies.
            const found = yield* check({ ...named, kind, id, changes: values })
            if (found._tag === 'Unknown')
              return yield* unknownPanel(`There is no ${kind} behind this panel.`, 'Name the thing the panel stands for, then try again.')
            if (found.bad.length > 0) return yield* refusedValues(kind, declared.plugin, found.bad)

            const at = { ...owner, kind, panel: found.panel }
            const now = yield* Clock.currentTimeMillis
            return yield* Effect.uninterruptible(
              Effect.gen(function* () {
                const seeded = yield* store.seed({ ...at, writer, values, limits: limitsOf(declared.limits), at: now })
                if (seeded.seeded && seeded.revision > 0) yield* bus.publish(changedTopic, { ...at, revision: seeded.revision })

                return { panel: found.panel, ...seeded }
              }),
            )
          }),
        )
      })

      /**
       * `me/<name>` becomes the key of the person who calls; a key of another person, or `me/` from a program, is refused,
       * so nobody writes another's values.
       */
      const ownKeys = Effect.fn('shared-panels own keys')(function* (kind: string, changes: (typeof sharedPanelsSet.input.Type)['changes']) {
        const touches = changes.some(change => change.key.startsWith(mine) || change.key.startsWith('person/'))
        if (!touches) return { changes, person: undefined }
        if (!(yield* callerIsPerson)) {
          return yield* new SharedPanelRefused({
            reason: 'people-only',
            message: `Only a person writes their own values in a panel of the kind "${kind}", and ${changes.find(change => change.key.startsWith(mine) || change.key.startsWith('person/'))?.key ?? 'a key'} is one.`,
            hint: 'Ask the person to set it in the thread; read the values of every person with sharedPanels.get.',
          })
        }
        const person = yield* personOf()
        const prefix = `person/${person.id}/`
        const others = changes.filter(change => change.key.startsWith('person/') && !change.key.startsWith(prefix))
        if (others.length > 0) {
          return yield* new SharedPanelRefused({
            reason: 'bad-value',
            message: `${others.map(change => `"${change.key}"`).join(', ')} belong to another person, so nothing of this call was saved.`,
            hint: 'Write your own values as `me/<name>`.',
          })
        }
        const renamed = changes.map(change => (change.key.startsWith(mine) ? { ...change, key: `${prefix}${change.key.slice(mine.length)}` } : change))
        const long = renamed.filter(change => change.key.length > 200)
        if (long.length > 0) {
          return yield* new SharedPanelRefused({
            reason: 'bad-value',
            message: `A key is 200 characters at most, and stored as ${long.map(change => `"${change.key}"`).join(', ')} it is longer, so nothing of this call was saved.`,
            hint: `Give it a shorter name: \`me/\` stands for \`${prefix}\`.`,
          })
        }
        if (new Set(renamed.map(change => change.key)).size < renamed.length) {
          return yield* new SharedPanelRefused({
            reason: 'bad-value',
            message: 'The call names one of your keys twice, once as `me/`, so nothing of it was saved.',
            hint: 'Name each key once, as `me/<name>`.',
          })
        }

        return { changes: renamed, person }
      })

      /**
       * The write itself, for a person (`set`) and an agent (`change`): under the owner's permit, after the owner of the
       * kind looked at it, in one transaction, and everyone who follows the panel hears of it.
       */
      const commit = Effect.fn('shared-panels commit')(function* (input: CommitInput) {
        const { thread, project, kind, id, changes: requested, writer, person, declared } = input
        const invocation = yield* CurrentInvocation
        const runId = invocation.participant.kind === 'agent' ? invocation.correlationId : undefined
        const { startsFrom } = declared
        const limits = limitsOf(declared.limits)
        const unordered =
          startsFrom === null ? [] : requested.filter(change => change.key.startsWith(startsFrom) && (change.from === undefined || change.value === undefined))
        if (unordered.length > 0) {
          return yield* new SharedPanelRefused({
            reason: 'bad-value',
            message: `A key of a panel of the kind "${kind}" that starts with "${startsFrom}" is changed from the revision it was made on and is never removed, and ${unordered.map(change => `"${change.key}"`).join(', ')} did otherwise, so nothing of this call was saved.`,
            hint: 'Give each such change a value and `from`, the revision of the key it was made on (0 for a new key); mark a removed one inside its value.',
          })
        }
        const named = namedOf(input)
        const owner = ownerOf(named)
        const writeAlone = Effect.gen(function* () {
          if (thread !== undefined) yield* requireThread(thread)
          const target = requested.some(change => change.update !== undefined) ? yield* check({ ...named, kind, id, changes: [] }) : undefined
          const panel = target?._tag === 'Panel' ? target.panel : undefined
          const current = panel === undefined ? [] : yield* store.entries({ ...owner, kind, panel, after: 0, keys: requested.map(change => change.key) })
          const changes = yield* Effect.forEach(requested, change =>
            Effect.gen(function* () {
              const { key, update } = change
              if (update === undefined) return change
              if (change.value !== undefined) return yield* refusedValues(kind, declared.plugin, [key])
              const entry = current.find(each => each.key === key)
              const merged = yield* mergeText(entry, update)

              return { ...change, ...merged }
            }),
          )
          const revisions = requested.flatMap(({ key, update }) =>
            update === undefined
              ? []
              : [
                  {
                    _tag: 'Revision' as const,
                    key,
                    revision: current.find(each => each.key === key)?.revision ?? 0,
                    refused: 'The text changed. Send the update again.',
                  },
                ],
          )
          const found = yield* check({
            ...named,
            kind,
            id,
            changes: changes.map(({ key, value, update }) => ({ key, ...(value === undefined ? {} : { value }), text: update !== undefined })),
          })
          if (found._tag === 'Unknown' || (panel !== undefined && found.panel !== panel)) {
            return yield* unknownPanel(
              `${thread === undefined ? (project === undefined ? 'This installation' : 'This project') : 'This thread'} has no ${kind} behind this panel.`,
              'Open it again and use the panel it shows now.',
            )
          }
          if (found.closed !== null) {
            return yield* new SharedPanelRefused({
              reason: 'closed',
              message: found.closed,
              hint: 'Use the panel the thread shows now; this one only shows what was set.',
            })
          }
          if (found.bad.length > 0) return yield* refusedValues(kind, declared.plugin, found.bad)

          const { undo } = input
          const expected = input.revertPanel ?? undo?.panel
          if (expected !== undefined && expected !== found.panel) {
            return yield* unknownPanel('This view now shows another panel.', 'Open the original panel and try again.')
          }
          const at = { ...owner, kind, panel: found.panel }
          const now = yield* Clock.currentTimeMillis
          // Not interruptible: a caller that goes away right after the commit must not keep the others from hearing of it.
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const written = yield* store.write({
                ...at,
                writer,
                ...input.write,
                runId,
                reach: input.reach,
                restoreHead: input.restoreHead,
                revert: input.revertPanel !== undefined,
                ...(undo === undefined ? {} : { undo }),
                changes,
                together: input.together === true,
                startsFrom,
                conditions: [
                  ...found.conditions,
                  ...revisions,
                  ...(undo === undefined
                    ? []
                    : [
                        {
                          _tag: 'Revision' as const,
                          key: undo.key,
                          revision: undo.revision,
                          inverse: true as const,
                          refused: 'This key has changed since that revision.',
                        },
                      ]),
                ],
                person,
                limits,
                at: now,
              })
              if (written.newest !== undefined) yield* bus.publish(changedTopic, { ...at, revision: written.newest })

              return { panel: found.panel, changes: written.changes, ...(input.history ? { revisions: revisions.length > 0 ? [] : written.revisions } : {}) }
            }),
          )
        })
        return yield* alone(owner, writeAlone)
      })

      const set = Effect.fn('shared-panels set')(function* (input: typeof sharedPanelsSet.input.Type) {
        const { kind } = input
        const declared = (yield* invoke(sharedPanelsKinds, {})).find(each => each.kind === kind)
        if (declared === undefined) return yield* unknownKind(kind)
        const writeStep: PersonGateStep = {
          operation: sharedPanelsSet.id,
          step: `change the panel of the kind "${kind}" in the thread`,
          undo: 'set the values back: the panel keeps its history, so sharedPanels.undo or the panel history reverts it',
        }
        if (declared.writers === 'people' && !(yield* PersonGate.allows(writeStep))) {
          return yield* new SharedPanelRefused({
            reason: 'people-only',
            message: yield* PersonGate.refusal(writeStep),
            hint: 'Ask the person to change it in the thread; read what is set with sharedPanels.get.',
          })
        }
        // From the call itself, never from its input: nobody writes in another's name.
        const writer = Hearing.writerOf((yield* CurrentInvocation).participant)

        const { changes, person } = declared.personal ? yield* ownKeys(kind, input.changes) : { changes: input.changes, person: undefined }
        const saved = yield* commit({ ...input, changes, writer, person, declared })
        if (declared.writers === 'people') yield* PersonGate.tell(writeStep)

        return saved
      })

      /**
       * The write of `change` and `changeAs`: each key is changed from the revision it names, the changes go together, and
       * the answer says which keys somebody else changed since.
       */
      const changedAs = Effect.fn('shared-panels changed as')(function* (
        input: typeof sharedPanelsChange.input.Type,
        declared: (typeof sharedPanelsKinds.output.Type)[number],
        writer: string,
        write: { readonly client: string; readonly count: number },
      ) {
        // A change gives way when somebody else changed its key after the revision it names.
        const changes = input.changes.map(({ key, value, revision }) => ({ key, ...(value === undefined ? {} : { value }), held: revision, from: revision }))
        const written = yield* commit({ ...input, changes, together: true, write, writer, person: undefined, declared })
        const conflicts = written.changes.flatMap((each, index) => (!each.saved && each.entry.revision !== input.changes[index]?.revision ? [each.entry] : []))

        return { panel: written.panel, saved: written.changes.every(each => each.saved), conflicts }
      })

      // Goes up with each call, so a call is never taken for a resend of the one before (the store answers those unchanged).
      let agentCount = 0
      const change = Effect.fn('shared-panels change')(function* (input: typeof sharedPanelsChange.input.Type) {
        const { kind } = input
        const declared = (yield* invoke(sharedPanelsKinds, {})).find(each => each.kind === kind)
        if (declared === undefined) return yield* unknownKind(kind)
        const personal = input.changes.find(each => each.key.startsWith(mine) || each.key.startsWith('person/'))
        if (personal !== undefined) {
          return yield* new SharedPanelRefused({
            reason: 'people-only',
            message: `"${personal.key}" holds a person’s own values, which only that person writes, so nothing of this call was saved.`,
            hint: "Leave the keys under `me/` and `person/` out; read every person's values with sharedPanels.get.",
          })
        }
        const theirs = declared.writers === 'people' ? input.changes.filter(each => !each.key.startsWith(agentKeys)) : []
        if (theirs.length > 0) {
          return yield* new SharedPanelRefused({
            reason: 'people-only',
            message: `Only people change ${theirs.map(each => `"${each.key}"`).join(', ')} in a panel of the kind "${kind}", so nothing of this call was saved.`,
            hint: `Write your own keys under \`${agentKeys}\`, or ask the person to change it in the thread.`,
          })
        }
        const writer = Hearing.writerOf((yield* CurrentInvocation).participant)
        agentCount = Math.max(agentCount + 1, yield* Clock.currentTimeMillis)
        return yield* changedAs(input, declared, writer, { client: 'agent', count: agentCount })
      })

      // The same rule as the agent's count, for the plugins' writes: a plugin's call is never taken for a resend of another.
      let pluginCount = 0
      /**
       * An installed plugin's server code sets values of a kind it declares. The plugin signing is the participant the host
       * runs the call as, and the rights are those of the call it answers: a person's own, for a kind only people write.
       */
      const changeAs = Effect.fn('shared-panels change as plugin')(function* (input: typeof sharedPanelsChangeAs.input.Type) {
        const { kind } = input
        const declared = (yield* invoke(sharedPanelsKinds, {})).find(each => each.kind === kind)
        if (declared === undefined) return yield* unknownKind(kind)
        const { participant: signer, answeringGrant } = yield* CurrentInvocation
        if (signer.kind !== 'service' || signer.id !== declared.plugin) return yield* notDeclared(kind, declared.plugin, signer)

        const answering = answeringOf(signer)
        const direct = Participants.actsAsPerson(answering) ? sharedPanelsSet.id : sharedPanelsChange.id
        if (answeringGrant !== undefined && !answeringGrant.has(direct)) return yield* notExposed(direct)
        if (declared.writers === 'people' && !Participants.actsAsPerson(answering)) {
          return yield* new SharedPanelRefused({
            reason: 'people-only',
            message: `Only a person changes a panel of the kind "${kind}", and this call answers the ${answering.kind} "${answering.id}", not a person.`,
            hint: 'Ask the person to make the change in the thread; a plugin writes a panel only for a person who asked for it.',
          })
        }
        const personal = input.changes.find(each => each.key.startsWith(mine) || each.key.startsWith('person/'))
        if (personal !== undefined) {
          return yield* new SharedPanelRefused({
            reason: 'people-only',
            message: `"${personal.key}" holds a person’s own values, which only that person writes, so nothing of this call was saved.`,
            hint: 'Leave the keys under `me/` and `person/` out; a person changes them in the thread.',
          })
        }

        pluginCount = Math.max(pluginCount + 1, yield* Clock.currentTimeMillis)
        const caller = answering.kind === 'service' ? null : [answering.id, answering.installation ?? null]
        return yield* changedAs(input, declared, JSON.stringify([signer.id, null, caller]), { client: 'plugin', count: pluginCount })
      })

      const history = Effect.fn('shared-panels list history')(function* (input: typeof sharedPanelsHistory.input.Type) {
        if (input.thread !== undefined) yield* requireThread(input.thread)
        return yield* store.history({ ...input, ...ownerOf(namedOf(input)) })
      })

      const compact = Effect.fn('shared-panels compact')(function* (input: typeof sharedPanelsCompact.input.Type) {
        if (!(yield* callerIsPerson))
          return yield* new SharedPanelRefused({
            reason: 'people-only',
            message: 'Only a person can compact panel history.',
            hint: 'Ask the panel owner to review the preview.',
          })
        if (input.thread !== undefined) yield* requireThread(input.thread)
        const owner = ownerOf(namedOf(input))
        const { panel, seq } = input
        const stats = yield* alone(owner, store.compact({ ...input, ...owner }))
        yield* Effect.annotateCurrentSpan({ panel, seq, ...stats })

        return { ...stats, panel, oldestSeq: seq, applied: input.confirm === true, limited: stats.changes ? (['undo', 'revertRun', 'restore'] as const) : [] }
      })

      const restore = Effect.fn('shared-panels restore')(function* (input: typeof sharedPanelsRestore.input.Type) {
        const { kind, panel, seq } = input
        const restoreStep: PersonGateStep = {
          operation: sharedPanelsRestore.id,
          step: `restore the panel "${panel}" to sequence ${seq} in the thread`,
          undo: 'restore the sequence it had before: the panel keeps its history',
        }
        if (!(yield* PersonGate.allows(restoreStep)))
          return yield* new SharedPanelRefused({
            reason: 'people-only',
            message: yield* PersonGate.refusal(restoreStep),
            hint: 'Ask a panel editor to restore it.',
          })
        const declared = (yield* invoke(sharedPanelsKinds, {})).find(each => each.kind === kind)
        if (!declared) return yield* unknownKind(kind)
        const at = { ...ownerOf(namedOf(input)), kind, panel }
        yield* store.reach(at, { seq })
        const head = yield* store.newest(at)
        const rows = yield* store.changes({ ...at, after: seq, through: head })
        if (seq > head || rows.length !== head - seq || (seq > 0 && (yield* store.history({ ...at, before: seq + 1, limit: 1 })).changes[0]?.seq !== seq))
          return yield* unknownPanel('This sequence is unavailable.', 'Choose a sequence from sharedPanels.history.')
        if (rows.some(row => row.hasText))
          return yield* new SharedPanelRefused({
            reason: 'bad-value',
            message: 'This restore includes SharedText. Nothing was restored.',
            hint: 'Use the client’s Yjs UndoManager for text undo and redo.',
          })
        // Keep the earliest inverse and the latest revision of each affected key.
        const inverses = new Map<string, (typeof sharedPanelsSet.input.Type)['changes'][number]>()
        for (const { key, before, revision } of [...rows].reverse()) {
          const from = inverses.get(key)?.from ?? revision
          inverses.set(key, { key, from, ...(before === undefined ? {} : { value: before }) })
        }
        const requested = [...inverses.values()]
        const { changes, person } = declared.personal ? yield* ownKeys(kind, requested) : { changes: requested, person: undefined }
        agentCount = Math.max(agentCount + 1, yield* Clock.currentTimeMillis)
        const written = yield* commit({
          ...input,
          declared,
          person,
          changes,
          reach: { seq },
          restoreHead: head,
          revertPanel: panel,
          together: true,
          history: true,
          writer: Hearing.writerOf((yield* CurrentInvocation).participant),
          write: { client: 'restore', count: agentCount },
        })
        yield* Effect.annotateCurrentSpan({ panel, seq, keys: changes.length })
        yield* PersonGate.tell(restoreStep)

        return { panel, seq: written.revisions?.at(-1) ?? head }
      })

      const revertRun = Effect.fn('shared-panels revert run')(function* (input: typeof sharedPanelsRevertRun.input.Type) {
        const { kind, panel, runId } = input
        const revertStep: PersonGateStep = {
          operation: sharedPanelsRevertRun.id,
          step: `revert the run ${runId} of the panel "${panel}" in the thread`,
          undo: 'change the values back: the panel keeps its history',
        }
        if (!(yield* PersonGate.allows(revertStep)))
          return yield* new SharedPanelRefused({
            reason: 'people-only',
            message: yield* PersonGate.refusal(revertStep),
            hint: 'Ask a panel editor to revert it.',
          })
        const declared = (yield* invoke(sharedPanelsKinds, {})).find(each => each.kind === kind)
        if (!declared) return yield* unknownKind(kind)
        const at = { ...ownerOf(namedOf(input)), kind, panel }
        yield* store.reach(at, { run: runId })
        const rows = yield* store.changes({ ...at, after: 0 })
        if (rows.some(row => row.runId === runId && row.hasText))
          return yield* new SharedPanelRefused({
            reason: 'bad-value',
            message: 'This run includes SharedText. Nothing was reverted.',
            hint: 'Use the client’s Yjs UndoManager for text undo and redo.',
          })
        const heads = new Map(rows.map(row => [row.key, row.revision] as const))
        const inverses = new Map<string, (typeof sharedPanelsSet.input.Type)['changes'][number]>()
        const skipped = new Set<string>()
        // Fold each chain backwards. Stop at an intervening writer, whose value the next inverse restores.
        for (const row of [...rows].reverse()) {
          const { key, before } = row
          if (row.runId !== runId) continue
          if (heads.get(key) !== row.revision) {
            if (!inverses.has(key)) skipped.add(key)
            continue
          }
          const from = inverses.get(key)?.from ?? row.revision
          inverses.set(key, { key, from, ...(before === undefined ? {} : { value: before }) })
          heads.set(key, row.beforeRevision)
        }
        if (!inverses.size && !skipped.size) return yield* unknownPanel('No recorded changes match this run.', 'Check the run ID and stored panel.')
        const reverted: string[] = []
        if (inverses.size) {
          agentCount = Math.max(agentCount + 1, yield* Clock.currentTimeMillis)
          const written = yield* commit({
            ...input,
            revertPanel: panel,
            declared,
            writer: Hearing.writerOf((yield* CurrentInvocation).participant),
            person: undefined,
            reach: { run: runId },
            changes: [...inverses.values()],
            write: { client: 'revert/' + runId, count: agentCount },
          })
          for (const { saved, entry } of written.changes)
            if (saved) reverted.push(entry.key)
            else skipped.add(entry.key)
        }
        yield* Effect.annotateCurrentSpan({ panel, runId, reverted: reverted.length, skipped: skipped.size })
        if (inverses.size > 0) yield* PersonGate.tell(revertStep)

        return { panel, reverted, skipped: [...skipped] }
      })
      const undo = Effect.fn('shared-panels undo')(function* (input: typeof sharedPanelsUndo.input.Type) {
        const { kind, panel, revision } = input
        const declared = (yield* invoke(sharedPanelsKinds, {})).find(each => each.kind === kind)
        if (declared === undefined) return yield* unknownKind(kind)
        const writer = Hearing.writerOf((yield* CurrentInvocation).participant)
        yield* store.reach({ ...ownerOf(namedOf(input)), kind, panel }, { seq: revision })
        const [row] = yield* store.changes({ ...ownerOf(namedOf(input)), kind, panel, after: revision - 1, through: revision })
        if (row === undefined || row.revision !== revision || row.writer !== writer || row.count === null) {
          return yield* unknownPanel('No change of yours matches this revision.', 'Check the panel and revision with sharedPanels.get.')
        }
        const { key, before } = row
        if (!(yield* callerIsPerson) && (key.startsWith(mine) || key.startsWith('person/') || (declared.writers === 'people' && !key.startsWith(agentKeys)))) {
          return yield* new SharedPanelRefused({
            reason: 'people-only',
            message: 'Only a person can change this key.',
            hint: 'Ask the person to open the panel.',
          })
        }
        if (yield* store.includesText({ ...ownerOf(namedOf(input)), kind, panel, revision })) {
          return yield* new SharedPanelRefused({
            reason: 'bad-value',
            message: 'This change includes SharedText. Nothing was undone.',
            hint: 'Use the client’s Yjs UndoManager for text undo and redo.',
          })
        }
        const inverse = [{ key, from: revision, ...(before === undefined ? {} : { value: before }) }]
        const { changes, person } = declared.personal ? yield* ownKeys(kind, inverse) : { changes: inverse, person: undefined }
        agentCount = Math.max(agentCount + 1, yield* Clock.currentTimeMillis)
        const written = yield* commit({
          ...input,
          writer,
          declared,
          changes,
          person,
          reach: { seq: revision },
          undo: { panel, revision, beforeRevision: row.beforeRevision, key },
          write: { client: 'undo', count: agentCount },
        })

        return { panel: written.panel, revision: written.changes[0]?.entry.revision ?? 0, saved: written.changes.every(each => each.saved) }
      })

      return [
        contribute(sharedPanelsCompact).impl({ name: 'sqlite', strength: 'default', run: compact }),
        contribute(sharedPanelsHistory).impl({ name: 'sqlite', strength: 'default', run: history }),
        contribute(sharedPanelsRestore).impl({ name: 'sqlite', strength: 'default', run: restore }),
        contribute(sharedPanelsRevertRun).impl({ name: 'sqlite', strength: 'default', run: revertRun }),
        contribute(sharedPanelsUndo).impl({ name: 'sqlite', strength: 'default', run: undo }),
        contribute(sharedPanelsGet).impl({ name: 'sqlite', strength: 'default', run: get }),
        contribute(sharedPanelsWatch).impl({
          name: 'sqlite',
          strength: 'default',
          run: at => follow({ at, store, bus, ceiling: ceiling.keys, you: watcherOf(at.kind) }),
        }),
        contribute(sharedPanelsLook).impl({ name: 'rooms', strength: 'default', run: look }),
        contribute(sharedPanelsShow).impl({ name: 'rooms', strength: 'default', run: show }),
        // Only presence knows who chose to hide, so without it nobody is shown.
        contribute(sharedPanelsSeen).impl({ name: 'nobody', strength: 'default', run: () => Effect.succeed({ seen: false, name: null }) }),
        contribute(sharedPanelsSeenOf).impl({ name: 'nobody', strength: 'default', run: ({ people }) => Effect.succeed({ seen: people.map(() => false) }) }),
        contribute(sharedPanelsSeenChanged).impl({ name: 'rooms', strength: 'default', run: seenChanged }),
        contribute(sharedPanelsSet).impl({ name: 'sqlite', strength: 'default', run: set }),
        contribute(sharedPanelsChange).impl({ name: 'sqlite', strength: 'default', run: change }),
        contribute(sharedPanelsChangeAs).impl({ name: 'sqlite', strength: 'default', run: changeAs }),
        contribute(sharedPanelsSeed).impl({ name: 'sqlite', strength: 'default', run: seed }),
        contribute(sharedPanelsKinds).impl({ name: 'none', strength: 'default', run: () => Effect.succeed([]) }),
        // An owner's answer for its own kind is stronger, so this one is left with the kinds nobody declared.
        contribute(sharedPanelsCheck).impl({ name: 'undeclared', strength: 'default', run: input => Effect.fail(unknownKind(input.kind)) }),
        contribute(sharedPanelsRefresh).impl({ name: 'bus', strength: 'default', run: input => bus.publish(refreshedTopic, input) }),
        purge.contribution,
        whenLoaded(exposeTools({ name: 'shared-panels', entries: exposures })),
        ...(options.agentHears === 'off' ? [] : hearing.contributions),
      ]
    }),
  })
