import { Clock, Effect, Exit, Option, Schema, Stream } from 'effect'
import { makePageChannel } from './shell-channel.ts'

/**
 * What this page knows about draft annotations before the server says it (owner 2026-12-24): one just written is kept
 * here from the press, and one a message is taking with it leaves every view at that press. The annotations plugin
 * draws both (its layer, the composer's chip, its panel); the thread view's send, steer and queue take the drafts.
 *
 * A draft is named by its `key`, made at the press: the server stores it as `<participant>:<key>`, so the copy here and
 * the server's are one draft, and a repeated add cannot make two.
 */

/**
 * A draft this page changed: written here, edited here, or deleted here. What moves it from one state to the next is the
 * annotations plugin's `draft-machine.ts`; this page state only keeps it where the send can wait for it.
 */
export interface LocalDraft {
  readonly key: string
  readonly threadId: string
  readonly text: string
  /** The words the person wrote last, whatever the server holds. */
  readonly comment: string
  readonly attachments?: ReadonlyArray<{
    readonly _tag: 'AttachmentRef'
    readonly uri: string
    readonly mediaType: string
    readonly name?: string
    readonly size?: number
    readonly imageRef?: string
  }>
  readonly messageId: string
  readonly state: 'saving' | 'kept' | 'failed' | 'removing' | 'gone'
  /** Why it was not saved; `''` otherwise. */
  readonly error: string
  /** The server's id, once known. */
  readonly serverId: string | null
  /** The server listed it before this page changed it: it is drawn in its place in that list, never beside it. */
  readonly listed: boolean
  /** Changed here since the server last held the same words. */
  readonly edited: boolean
}

export type NewLocalDraft = Pick<LocalDraft, 'key' | 'threadId' | 'text' | 'comment' | 'messageId' | 'attachments'>

export interface DraftAnnotationsState {
  readonly local: ReadonlyArray<LocalDraft>
  /** Drafts a message is taking, by key: `null` while it is on its way, then when it was delivered (ms). */
  readonly taken: ReadonlyMap<string, number | null>
  /** The server's id of each draft written here, by key. */
  readonly known: ReadonlyMap<string, string>
}

/** A message named an annotation the server does not hold: it stays unsent, so the words never leave without it. */
export class AnnotationNotSaved extends Schema.TaggedError<AnnotationNotSaved>()('AnnotationNotSaved', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const localPrefix = 'local:'

const keyOf = (id: string) => id.slice(id.lastIndexOf(':') + 1)

/** A delivered draft the server still lists this long after was not removed there: it shows again. */
const settleMillis = 5_000

const without = <V>(map: ReadonlyMap<string, V>, keys: ReadonlySet<string>): ReadonlyMap<string, V> => new Map([...map].filter(([key]) => !keys.has(key)))

export class DraftAnnotations {
  private readonly channel = makePageChannel<DraftAnnotationsState>({ local: [], taken: new Map(), known: new Map() }, (left, right) => left === right)

  /** The current state, then every change. */
  get changes(): Stream.Stream<DraftAnnotationsState> {
    return this.channel.changes
  }

  readonly current = () => this.channel.current()

  /** What names a draft in every id it has. */
  static readonly keyOf = keyOf

  /** Whether two ids name one draft: its id here and the one the server gave it. */
  static readonly same = (left: string, right: string) => keyOf(left) === keyOf(right)

  static readonly isTaken = (state: DraftAnnotationsState, id: string) => state.taken.has(keyOf(id))

  /** The id a view shows for a draft written here: the server's once known. */
  static readonly idOf = (state: DraftAnnotationsState, draft: LocalDraft) => state.known.get(draft.key) ?? `${localPrefix}${draft.key}`

  private readonly change = (next: (state: DraftAnnotationsState) => DraftAnnotationsState) =>
    Effect.sync(() => {
      const before = this.channel.current()
      const after = next(before)
      this.channel.publish(after)
      if (after.local !== before.local) this.recorder?.(before.local, after.local)
    })

  /** Told every change of the drafts kept here, in the same step: what lets them survive a reload. */
  recorder: ((before: ReadonlyArray<LocalDraft>, after: ReadonlyArray<LocalDraft>) => void) | null = null

  readonly find = (id: string): LocalDraft | undefined => this.current().local.find(entry => DraftAnnotations.same(entry.key, id))

  /** Keeps `draft` in the place of the one with its key, or after the others. */
  readonly put = (draft: LocalDraft) =>
    this.change(state => ({
      ...state,
      local: state.local.some(entry => entry.key === draft.key) ? state.local.map(entry => (entry.key === draft.key ? draft : entry)) : [...state.local, draft],
      known: draft.serverId === null ? state.known : new Map(state.known).set(draft.key, draft.serverId),
    }))

  /** Lets go of a draft: the server's list is what its views show again. */
  readonly forget = (key: string) => this.change(state => ({ ...state, local: state.local.filter(entry => entry.key !== key) }))

  /**
   * The server listed a thread's drafts. One it answered for needs no copy here: from then on the list is the truth, also
   * for what another tab did to it. One being changed or deleted here keeps its copy until that is answered.
   */
  readonly seen = (threadId: string, annotations: ReadonlyArray<{ readonly id: string; readonly comment: string }>) =>
    Effect.flatMap(Clock.currentTimeMillis, now =>
      this.change(state => {
        const listed = new Map(annotations.map(annotation => [keyOf(annotation.id), annotation]))
        const covered = state.local.filter(entry => {
          if (entry.threadId !== threadId) return false
          if (entry.state === 'kept') return true
          // A change to one that was sent or deleted elsewhere since: nothing is left to retry it on.
          if (entry.state === 'failed' && entry.listed && !listed.has(entry.key)) return true
          // Its add arrived, whatever became of the answer.
          return (entry.state === 'saving' || entry.state === 'failed') && !entry.edited && listed.has(entry.key)
        })
        const undelivered = [...state.taken].filter(([key, at]) => at !== null && now - at >= settleMillis && listed.has(key)).map(([key]) => key)
        if (covered.length === 0 && undelivered.length === 0) return state
        const known = new Map(state.known)
        for (const entry of covered) {
          const id = listed.get(entry.key)?.id
          if (id !== undefined) known.set(entry.key, id)
        }
        return { local: state.local.filter(entry => !covered.includes(entry)), taken: without(state.taken, new Set(undelivered)), known }
      }),
    )

  /** Waits until none of the drafts `among` picks is still on its way to the server. */
  private readonly settled = (among: (draft: LocalDraft) => boolean) =>
    this.channel.changes.pipe(
      Stream.filter(state => !state.local.some(entry => entry.state === 'saving' && among(entry))),
      Stream.runHead,
      Effect.map(Option.getOrElse(this.current)),
    )

  /** Waits for the saves still in flight among `keys`, or fails with why one of them did not reach the server. */
  private readonly savedIds = (keys: ReadonlyArray<string>, ids: ReadonlyArray<string>) =>
    this.settled(entry => keys.includes(entry.key)).pipe(
      Effect.flatMap(state => {
        const failed = state.local.find(entry => entry.state === 'failed' && keys.includes(entry.key))
        return failed === undefined
          ? Effect.succeed(ids.map(id => state.known.get(keyOf(id)) ?? id))
          : Effect.fail(
              new AnnotationNotSaved({
                message: `An annotation of this message was not saved: ${failed.error}`,
                hint: 'Press Retry on it in the annotations above the composer, or delete it, then send again.',
              }),
            )
      }),
    )

  /**
   * Runs a send that takes the drafts `ids`: they leave every view before anything else happens and come back when it
   * fails, stops, or answers that it `carried` nothing. `send` gets the server's ids, once every save in flight is done.
   */
  readonly carry = <A, E, R>(input: {
    readonly ids: ReadonlyArray<string>
    readonly send: (ids: ReadonlyArray<string>) => Effect.Effect<A, E, R>
    readonly carried: (answer: A) => boolean
  }): Effect.Effect<A, E | AnnotationNotSaved, R> =>
    Effect.suspend(() => {
      // A view a frame behind can still name one just deleted: the message goes without it.
      const deleted = (id: string) => ['removing', 'gone'].includes(this.find(id)?.state ?? '')
      const free = input.ids.filter(id => !DraftAnnotations.isTaken(this.current(), id) && !deleted(id))
      if (free.length === 0) return input.send([])
      const keys = free.map(keyOf)
      const mine = new Set(keys)
      return this.change(state => ({ ...state, taken: new Map([...state.taken, ...keys.map(key => [key, null] as const)]) })).pipe(
        Effect.andThen(this.savedIds(keys, free)),
        Effect.flatMap(input.send),
        Effect.onExit(exit =>
          Effect.flatMap(Clock.currentTimeMillis, now =>
            this.change(state =>
              Exit.isSuccess(exit) && input.carried(exit.value)
                ? {
                    ...state,
                    local: state.local.filter(entry => !mine.has(entry.key)),
                    taken: new Map([...state.taken, ...keys.map(key => [key, now] as const)]),
                  }
                : { ...state, taken: without(state.taken, mine) },
            ),
          ),
        ),
      )
    })
}

/** The page's own: every island and the thread view share it. A test makes another. */
export const draftAnnotations = new DraftAnnotations()
