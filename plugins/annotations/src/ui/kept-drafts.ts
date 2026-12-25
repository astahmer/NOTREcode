import { Intent } from '@notrecode/web-plugin/client'
import type { LocalDraft } from '@notrecode/web-plugin/draft-annotations'
import { Deferred, Duration, Effect, Option, Schema, Stream } from 'effect'

/**
 * The drafts a page has not finished saving or deleting, kept on the device so a reload or a closed tab loses none.
 *
 * Every page writes its own (`<prefix><page>/<draft>` in `localStorage`) and holds a browser lock named after itself
 * for as long as it lives. The browser lets that lock go when the page ends, however it ends, so whoever is granted it
 * knows the page is gone and finishes what it left, with the same keys. Only the holder of a page's lock sends that
 * page's drafts: two open tabs never both do.
 *
 * Locks need a secure page (https or localhost). Without them nothing proves that a page is gone, only that it does not
 * answer: a reloaded tab still takes its own drafts back, and any other tab offers them as not saved and sends nothing
 * until the person presses Retry (orchestrator, 2026-12-25). The tab pressed takes the draft over, the others let go.
 */

const prefix = 'notrecode.annotation-draft:'
/** In `sessionStorage`: the page this tab showed before a reload. */
const pageKey = 'notrecode.annotation-page'
/** In `sessionStorage`: the page this tab showed, written as it ended. A duplicated tab copies the other key, never this one. */
const endedKey = 'notrecode.annotation-page-ended'

/** A page that ended may be one being reloaded: it takes its own drafts back within this time, ahead of the other tabs. */
const reloadGrace = Duration.seconds(2)

/** Without locks: how long an open page has to answer that it is there. */
const answerTime = Duration.seconds(1)

const channelName = 'notrecode.annotation-pages'
/** What pages without locks tell each other: whether `page` is there, that it is, that it ended. */
const PageMessage = Schema.Struct({ page: Schema.String, says: Schema.Literals(['there?', 'here', 'ended']) })
const decodeMessage = Schema.decodeUnknownOption(PageMessage)

/** What a page does with the drafts of an ended one. */
export interface Heir<R> {
  /** Shows the draft and sends or deletes it. */
  readonly finish: (draft: LocalDraft) => Effect.Effect<void, never, R>
  /** Shows the draft as not saved, for the person to press Retry. */
  readonly offer: (draft: LocalDraft) => Effect.Effect<void, never, R>
  /** An offered draft was taken over by another tab. */
  readonly withdraw: (draft: LocalDraft) => Effect.Effect<void, never, R>
}

const KeptDraft = Schema.Struct({
  /** Who wrote it: someone else signing in on this device does not send it. */
  person: Schema.String,
  key: Schema.String,
  threadId: Schema.String,
  text: Schema.String,
  comment: Schema.String,
  messageId: Schema.String,
  state: Schema.Literals(['saving', 'failed', 'removing']),
  error: Schema.String,
  serverId: Schema.NullOr(Schema.String),
  listed: Schema.Boolean,
  edited: Schema.Boolean,
})
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(KeptDraft))
const encode = Schema.encodeSync(Schema.fromJsonString(KeptDraft))

/** A browser that refuses storage throws on the property itself. */
const attempt = <A>(read: () => A): A | undefined => {
  try {
    return read()
  } catch {
    return undefined
  }
}

const ownerOf = (item: string) => item.slice(prefix.length, item.indexOf('/', prefix.length))
const draftOf = (item: string) => item.slice(item.indexOf('/', prefix.length) + 1)

const lockOf = (owner: string) => `notrecode.annotation-page:${owner}`

/** Takes a lock and keeps it until the answered function is called, or the page ends. Undefined when it was not given. */
const take = (locks: LockManager, owner: string, options: LockOptions = {}) =>
  Effect.callback<(() => void) | undefined>(resume => {
    const held = (lock: Lock | null) => {
      if (lock === null) return resume(Effect.succeed(undefined))
      const { promise, resolve } = Promise.withResolvers<void>()
      resume(Effect.succeed(resolve))
      return promise
    }
    locks.request(lockOf(owner), options, held).catch(() => resume(Effect.succeed(undefined)))
  })

export class KeptDrafts {
  private readonly person: string
  private readonly locks: LockManager | undefined
  private readonly storage: Storage | undefined
  /** What this page's drafts are kept under. */
  private readonly page: string
  /** The page this tab showed before a reload. */
  private readonly before: string | null
  /** Pages whose end is waited for, and pages known to have ended, whose lock this one holds. */
  private readonly awaited = new Set<string>()
  private readonly ended = new Set<string>()
  /** Without locks: drafts shown here and still kept under the page that wrote them, until the person does something with one. */
  private readonly offered = new Map<string, { readonly owner: string; readonly draft: LocalDraft }>()

  constructor(person: string) {
    this.person = person
    const tab = attempt(() => globalThis.sessionStorage)
    this.locks = attempt(() => globalThis.navigator.locks)
    this.storage = attempt(() => globalThis.localStorage)
    this.page = Intent.fresh()
    const before = attempt(() => tab?.getItem(pageKey)) ?? null
    this.before = this.locks !== undefined || before === attempt(() => tab?.getItem(endedKey)) ? before : null
    attempt(() => tab?.setItem(pageKey, this.page))
  }

  /** Keeps what changed between two states of the page: called in the same step as the press that made the change. */
  readonly record = (before: ReadonlyArray<LocalDraft>, after: ReadonlyArray<LocalDraft>) => {
    // A browser that refuses storage, or has no room left, keeps the draft for this page only.
    attempt(() => {
      const left = new Set(after.map(draft => draft.key))
      for (const draft of before) if (!left.has(draft.key)) this.drop(draft.key)
      for (const draft of after) {
        if (before.includes(draft) || this.offered.get(draft.key)?.draft === draft) continue
        const { state } = draft
        if (state === 'kept' || state === 'gone') this.drop(draft.key)
        else {
          this.storage?.setItem(this.item(this.page, draft.key), encode({ ...draft, state, person: this.person }))
          this.claim(draft.key)
        }
      }
    })
  }

  private readonly drop = (key: string) => {
    this.storage?.removeItem(this.item(this.page, key))
    this.claim(key)
  }

  /** An offered draft is this page's from now on: the other tabs that offer it see it go. */
  private readonly claim = (key: string) => {
    const offer = this.offered.get(key)
    if (offer === undefined) return
    this.offered.delete(key)
    this.storage?.removeItem(this.item(offer.owner, key))
  }

  /**
   * Hands `heir` each draft an ended page left, for as long as this page lives: what this tab had before a reload at
   * once, what a closed tab had once it is sure that tab is not coming back.
   */
  readonly takeOver = <R>(heir: Heir<R>): Effect.Effect<void, never, R> =>
    Effect.suspend(() => (this.locks === undefined ? this.withoutLocks(heir) : this.withLocks(this.locks, heir)))

  /** Finishes a draft of the page `owner` here. */
  private readonly inherit = <R>(heir: Heir<R>, owner: string, draft: LocalDraft) =>
    // Kept as this page's own first, dropped as the other's second: ended in between, it is there twice, never lost.
    Effect.andThen(
      heir.finish(draft),
      Effect.sync(() => attempt(() => this.storage?.removeItem(this.item(owner, draft.key)))),
    )

  private readonly withoutLocks = <R>(heir: Heir<R>): Effect.Effect<void, never, R> =>
    Effect.suspend(() => {
      const { before, page } = this
      const channel = attempt(() => new BroadcastChannel(channelName))
      const tell = (message: typeof PageMessage.Type) => attempt(() => channel?.postMessage(message))
      const asked = new Map<string, Deferred.Deferred<void>>()
      const answers = (owner: string) =>
        Effect.suspend(() => {
          const answer = asked.get(owner) ?? Deferred.makeUnsafe<void>()
          asked.set(owner, answer)
          tell({ page: owner, says: 'there?' })
          return Deferred.await(answer).pipe(
            Effect.timeoutOption(answerTime),
            Effect.map(Option.isSome),
            Effect.ensuring(Effect.sync(() => asked.delete(owner))),
          )
        })
      const offer = (owner: string) =>
        Effect.forEach(
          this.left(owner),
          left => {
            // A delete was the person's last word, and doing it twice changes nothing.
            if (left.state === 'removing') return this.inherit(heir, owner, left)
            const draft: LocalDraft = { ...left, state: 'failed', error: 'the tab it was written in closed first' }
            this.offered.set(draft.key, { owner, draft })
            return heir.offer(draft)
          },
          { discard: true },
        )
      const follow = (owner: string) => Effect.flatMap(answers(owner), there => (there ? Effect.void : offer(owner)))
      const hear = (message: typeof PageMessage.Type): Effect.Effect<void, never, R> => {
        if (message.says === 'there?') return Effect.sync(() => (message.page === page ? tell({ page, says: 'here' }) : undefined))
        const answer = asked.get(message.page)
        if (message.says === 'here') return answer === undefined ? Effect.void : Effect.asVoid(Deferred.succeed(answer, undefined))
        return Effect.asVoid(Effect.forkDetach(Effect.andThen(Effect.sleep(reloadGrace), follow(message.page))))
      }
      const messages =
        channel === undefined
          ? Stream.empty
          : Stream.fromEventListener<MessageEvent>(channel, 'message').pipe(
              Stream.flatMap(event => Stream.fromIterable(Option.toArray(decodeMessage(event.data)))),
            )
      const taken = Stream.fromEventListener<StorageEvent>(globalThis, 'storage').pipe(
        Stream.filter(event => event.newValue === null && event.key?.startsWith(prefix) === true),
        Stream.flatMap(event => {
          const item = event.key ?? ''
          const offer = this.offered.get(draftOf(item))
          return offer?.owner === ownerOf(item) ? Stream.make(offer.draft) : Stream.empty
        }),
      )
      // In the listener itself: a page that ends runs nothing after it.
      const ending = Effect.callback<never>(() => {
        const end = () => {
          attempt(() => globalThis.sessionStorage.setItem(endedKey, page))
          tell({ page, says: 'ended' })
        }
        globalThis.addEventListener('pagehide', end)
        return Effect.sync(() => globalThis.removeEventListener('pagehide', end))
      })
      const others = [...this.owners()].filter(owner => owner !== before && owner !== page)
      return Effect.all(
        [
          Stream.runForEach(messages, hear),
          Stream.runForEach(taken, heir.withdraw),
          ending,
          before === null ? Effect.void : Effect.forEach(this.left(before), draft => this.inherit(heir, before, draft), { discard: true }),
          Effect.forEach(others, follow, { concurrency: 'unbounded', discard: true }),
        ],
        { concurrency: 'unbounded', discard: true },
      )
    })

  private readonly withLocks = <R>(locks: LockManager, heir: Heir<R>): Effect.Effect<void, never, R> =>
    Effect.suspend(() => {
      const pickUp = (owner: string) => Effect.forEach(this.left(owner), draft => this.inherit(heir, owner, draft), { discard: true })
      const follow = (owner: string): Effect.Effect<void, never, R> =>
        Effect.suspend(() => {
          if (owner === this.page || this.awaited.has(owner)) return Effect.void
          if (this.ended.has(owner)) return pickUp(owner)
          this.awaited.add(owner)
          return Effect.flatMap(this.end(locks, owner), letGo => {
            this.awaited.delete(owner)
            if (letGo === undefined) return Effect.void
            if (this.left(owner).length === 0) return Effect.sync(letGo)
            // Held from here on: a tab that sees this device's storage a moment late never finds the lock free.
            this.ended.add(owner)
            return pickUp(owner)
          })
        })
      const owners = Stream.merge(
        // Another tab began to save one: its end is waited for from now on.
        Stream.fromEventListener<StorageEvent>(globalThis, 'storage').pipe(
          Stream.filter(event => event.newValue !== null && event.key?.startsWith(prefix) === true),
          Stream.map(event => ownerOf(event.key ?? '')),
        ),
        Stream.suspend(() => Stream.fromIterable(this.owners())),
      )
      return Effect.andThen(
        // Asked for before anything is kept under this page's name, so no other tab is ever ahead in the line.
        Effect.forkDetach(take(locks, this.page), { startImmediately: true }),
        Stream.runForEach(owners, owner => Effect.forkDetach(follow(owner), { startImmediately: true })),
      )
    })

  /** Waits until the page `owner` has ended for good, and answers what lets its lock go. */
  private readonly end = (locks: LockManager, owner: string): Effect.Effect<(() => void) | undefined> =>
    Effect.flatMap(take(locks, owner), letGo => {
      if (letGo === undefined || owner === this.before) return Effect.succeed(letGo)
      letGo()
      return Effect.sleep(reloadGrace).pipe(
        Effect.andThen(take(locks, owner, { ifAvailable: true })),
        Effect.flatMap(again => (again === undefined ? this.end(locks, owner) : Effect.succeed(again))),
      )
    })

  private readonly item = (owner: string, key: string) => `${prefix}${owner}/${key}`

  private readonly items = (): ReadonlyArray<string> =>
    attempt(() => {
      const { storage } = this
      return Array.from({ length: storage?.length ?? 0 }, (_, at) => storage?.key(at) ?? '').filter(key => key.startsWith(prefix))
    }) ?? []

  private readonly owners = () => new Set(this.items().map(ownerOf))

  /** This person's drafts kept under the page `owner`. */
  private readonly left = (owner: string): ReadonlyArray<LocalDraft> =>
    this.items().flatMap(item => {
      if (ownerOf(item) !== owner) return []
      const kept = Option.getOrUndefined(decode(attempt(() => this.storage?.getItem(item))))
      if (kept === undefined || kept.person !== this.person) return []
      const { person: _, ...draft } = kept
      return [draft]
    })
}
