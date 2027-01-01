import { deviceStore } from '@notrecode/web-plugin/device-store'
import { Clock, Effect, Fiber, Queue, Schedule, Schema, Stream } from 'effect'
import { draftsKeep, draftsKept, draftsKeptWatch, draftsOpen, type KeptDraft, maxKeptCharacters } from '../contracts.ts'
import { mergeKept } from '../kept-merge.ts'
import { textDiff } from '../text-diff.ts'
import type { DraftField } from './draft-field.ts'
import type { SharedComposerClient } from './shared-composer.ts'

/**
 * The composer's unsent text, the same on every device of its person (^emq0pb4g; Telegram's cloud drafts): while nobody
 * else is on the thread, the field's text is kept on the server a moment after it stops changing, and what another
 * device keeps, or a send empties, reaches this field at once. The page's own copy (`draft-store.ts`) stays: typing never
 * waits on the server, and text the server has not acknowledged is kept in this browser.
 *
 * `agreed` is the last text this browser and the server had in common, so an edit made on each side since is joined, not
 * chosen between (`kept-merge.ts`). Only text travels: a picture stays in the browser that holds it. No Yjs here.
 */

/** How often the field is compared with what the server holds: text unchanged for one interval is kept. */
const checkMillis = 1_000
/** Text still changing is kept this often all the same, so a long paragraph is never far from the server. */
const longestUnkeptMillis = 5_000
/**
 * How long a field the page emptied waits for the server to say the words were sent. A failed send puts them back within
 * it; past it the page empties the kept draft itself.
 */
const sendMillis = 5_000
/** The wait after a refused or lost call, doubled each time up to the longest. */
const firstRetryMillis = 5_000
const longestRetryMillis = 5 * 60_000

/** Threads whose agreed text this browser remembers, the least recently kept forgotten first. */
const agreedLimit = 30

const Agreed = Schema.Struct({ seq: Schema.Int, text: Schema.String })
type Agreed = typeof Agreed.Type
const agreements = deviceStore('notrecode.kept-drafts', Schema.Array(Schema.Struct({ thread: Schema.String, ...Agreed.fields })), [])
const nothingAgreed: Agreed = { seq: 0, text: '' }

const agreedOn = (thread: string): Agreed => agreements.read().find(entry => entry.thread === thread) ?? nothingAgreed

const agree = (thread: string, agreed: Agreed) =>
  agreements.write([...agreements.read().filter(entry => entry.thread !== thread), { thread, seq: agreed.seq, text: agreed.text }].slice(-agreedLimit))

/** A write's own name; `randomUUID` is missing on a page served over plain HTTP. */
const newWrite = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')

/** The field shows `text`, the caret kept beside the characters it was beside. */
const show = (field: DraftField, text: string) => {
  const isFocused = globalThis.document.activeElement === field
  const edit = textDiff(field.value, text)
  const moved = (index: number) => {
    if (index <= edit.index) return index
    return index >= edit.index + edit.remove ? index + edit.insert.length - edit.remove : edit.index + edit.insert.length
  }
  const [start, end, direction] = [moved(field.selectionStart), moved(field.selectionEnd), field.selectionDirection ?? 'none']
  field.value = text
  if (isFocused) field.setSelectionRange(start, end, direction)
}

export interface KeptDraftOptions {
  readonly client: Pick<SharedComposerClient, 'invoke' | 'stream'>
  readonly threadId: string
  readonly field: DraftField
  /** Tells the composer the text another device left in its field. */
  readonly text: (value: string) => void
  /** Tells the person something about their draft they did not do here. */
  readonly notice: (message: string) => void
}

/** What wakes the loop: the interval, a moment to keep the text at once (focus or page left), or the server's draft. */
type Signal = { readonly _tag: 'Check' } | { readonly _tag: 'Flush' } | { readonly _tag: 'Kept'; readonly draft: KeptDraft }

/** Keeps the field's text and the server's draft the same until interrupted. Never fails: a lost server leaves the field local. */
export const followKeptDraft = (options: KeptDraftOptions): Effect.Effect<never> => Effect.scoped(follow(options))

const follow = Effect.fn('kept draft follow')(function* (options: KeptDraftOptions) {
  const { client, threadId, field } = options
  const signals = yield* Queue.unbounded<Signal>()

  let agreed = agreedOn(threadId)
  /** The server's draft was read once: before it, a write could only guess what it writes over. */
  let isOpen = false
  /** A server's draft that arrived while a word was being composed or the person was typing; it waits for a pause. */
  let held: KeptDraft | undefined
  /**
   * The person typed since the last check. A draft joined in between two keystrokes lost what the page had typed but not
   * yet drawn (a fresh device whose kept draft arrives a few seconds late, while the person already writes).
   */
  let isTyping = false
  /** The write whose answer is not in yet, or was lost. */
  let writing: { readonly id: string; readonly text: string; readonly base: number } | undefined
  /** The field's text as the person last left it, and since when it differs from the server's. */
  let seen = field.value
  let changedAt: number | undefined
  /** The person emptied the field by hand; otherwise the page did, for a send. */
  let isDeleted = false
  /** The page emptied the field for a send and the server has not answered with a draft since. */
  let isSending = false
  let retryMillis = firstRetryMillis
  let retryAt = 0
  let isTooLongSaid = false
  /** The thread was deleted for good: its text stays in this browser, and nothing is sent any more. */
  let isThreadGone = false

  /** A word being composed is the input method's: never read as the draft, never rewritten. */
  let composing = false
  const isComposing = () => field.composing ?? composing

  const settle = (next: Agreed) => {
    agreed = next
    changedAt = undefined
    agree(threadId, next)
  }

  /** The server's draft against the field. An older one than agreed on is a late echo. */
  const receive = (draft: KeptDraft) => {
    const isReset = draft.seq < agreed.seq
    if (!isReset && draft.seq === agreed.seq) return
    // This page's own write, told by the feed or by a refusal before its answer: only what is typed since is new.
    if (writing !== undefined && draft.write === writing.id) {
      settle({ seq: draft.seq, text: draft.text })
      writing = undefined
      return
    }
    if (isComposing() || isTyping) {
      held = draft
      return
    }
    const local = field.value
    // A server that counts lower lost its drafts (another database): what it holds has nothing in common with this field.
    const next = mergeKept({ base: isReset ? '' : agreed.text, local, kept: draft.text, sent: draft.emptied === 'sent' })
    settle({ seq: draft.seq, text: draft.text })
    writing = undefined
    isSending = false
    if (next.text === local) return
    show(field, next.text)
    seen = next.text
    isDeleted = false
    options.text(next.text)
    if (next.merged) options.notice('Your draft now includes what you typed on another device')
  }

  const keep = Effect.fn('kept draft keep')(function* (text: string, now: number) {
    // The same words over the same draft are the same write: an answer that was lost is told from a refusal by its name.
    const current = writing !== undefined && writing.text === text && writing.base === agreed.seq ? writing : { id: newWrite(), text, base: agreed.seq }
    writing = current
    // Detached: leaving the thread, or company arriving, must not take back a write that is on its way.
    const request = yield* Effect.forkDetach(client.invoke(draftsKeep, { thread: threadId, text, base: current.base, write: current.id }))
    yield* Fiber.join(request).pipe(
      Effect.match({
        // The text stays in the field and in this browser; the same write is tried again.
        onFailure: error => {
          if (error._tag === 'DraftThreadGone') isThreadGone = true
          retryAt = now + retryMillis
          retryMillis = Math.min(longestRetryMillis, retryMillis * 2)
        },
        onSuccess: answer => {
          retryMillis = firstRetryMillis
          if (!answer.kept) return receive(answer.draft)
          if (writing?.id === current.id) writing = undefined
          if (answer.draft.seq > agreed.seq) settle({ seq: answer.draft.seq, text: answer.draft.text })
        },
      }),
    )
  })

  const check = Effect.fn('kept draft check')(function* (isFlush: boolean) {
    if (isComposing()) return
    // Still since the last check: the person paused, and a held draft may join the field now.
    if (field.value === seen) isTyping = false
    // A field the page emptied for a send waits for the server's word: joining a held draft into it would bring back
    // words the person never saw, just as they sent the ones they did. The server's emptied draft replaces the held one.
    if (field.value !== '') isSending = false
    else if (seen !== '' && !isDeleted) isSending = true
    if (held !== undefined && !isTyping && (!isSending || held.emptied === 'sent')) {
      // oxlint-disable-next-line antislop/no-passthrough-variable -- snapshot: `held` is emptied before the draft is received
      const draft = held
      held = undefined
      if (draft.seq > agreed.seq) receive(draft)
    }
    const now = yield* Clock.currentTimeMillis
    const text = field.value
    const isStill = text === seen
    seen = text
    if (text === agreed.text) {
      changedAt = undefined
      return
    }
    changedAt ??= now
    if (!isOpen || isThreadGone || now < retryAt) return
    if (text === '' && !isDeleted) {
      if (now - changedAt < sendMillis) return
    } else if (!isFlush && !isStill && now - changedAt < longestUnkeptMillis) return
    if (text.length > maxKeptCharacters) {
      if (!isTooLongSaid)
        options.notice(
          `This draft is past ${maxKeptCharacters.toLocaleString('en')} characters, so it stays in this browser only; shorten it to have it on your other devices`,
        )
      isTooLongSaid = true
      return
    }
    yield* keep(text, now)
  })

  const onInput = (event: Event) => {
    if (event instanceof InputEvent && event.isComposing) {
      composing = true
      return
    }
    composing = false
    isTyping = true
    isDeleted = field.value === ''
  }
  const onCompositionStart = () => {
    composing = true
  }
  const onCompositionEnd = () => {
    composing = false
  }
  const flush = () => {
    Queue.offerUnsafe(signals, { _tag: 'Flush' })
  }
  const onVisibility = () => {
    if (globalThis.document.visibilityState === 'hidden') flush()
  }
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      field.addEventListener('input', onInput)
      field.addEventListener('compositionstart', onCompositionStart)
      field.addEventListener('compositionend', onCompositionEnd)
      field.addEventListener('blur', flush)
      globalThis.addEventListener('pagehide', flush)
      globalThis.document.addEventListener('visibilitychange', onVisibility)
    }),
    () =>
      Effect.sync(() => {
        field.removeEventListener('input', onInput)
        field.removeEventListener('compositionstart', onCompositionStart)
        field.removeEventListener('compositionend', onCompositionEnd)
        field.removeEventListener('blur', flush)
        globalThis.removeEventListener('pagehide', flush)
        globalThis.document.removeEventListener('visibilitychange', onVisibility)
      }),
  )

  yield* Effect.forkScoped(Effect.repeat(Queue.offer(signals, { _tag: 'Check' }), Schedule.spaced(checkMillis)))

  let followMillis = firstRetryMillis
  const feed = client.stream(draftsKeptWatch, { thread: threadId }).pipe(
    Stream.runForEach(draft => {
      followMillis = firstRetryMillis
      return Queue.offer(signals, { _tag: 'Kept', draft })
    }),
    // A server without the drafts plugin, or a guest who may not read here: the field stays local, asked for ever less.
    Effect.ignore,
    Effect.andThen(
      Effect.suspend(() => {
        // oxlint-disable-next-line antislop/no-passthrough-variable -- snapshot: followMillis grows before this wait starts
        const wait = followMillis
        followMillis = Math.min(longestRetryMillis, followMillis * 2)
        return Effect.sleep(wait)
      }),
    ),
  )
  yield* Effect.forkScoped(Effect.forever(feed))

  // One signal at a time, so a write's answer and the feed never cross.
  return yield* Effect.forever(
    Effect.flatMap(Queue.take(signals), signal => {
      if (signal._tag !== 'Kept') return check(signal._tag === 'Flush')
      return Effect.sync(() => {
        isOpen = true
        // A feed may answer a read older than a write acknowledged since; only a refused write proves a reset.
        if (signal.draft.seq > agreed.seq) receive(signal.draft)
      })
    }),
  )
})

/**
 * The thread's shared draft took the field: once it holds the person's own words, their private draft is emptied, so a
 * device that opens the thread later does not bring them back after they were sent. `revisions` is the shared draft's id
 * each time this page saw it change, `''` once the field is local again.
 */
export const emptyOnceShared = Effect.fn('kept draft empty once shared')(function* (options: {
  readonly client: Pick<SharedComposerClient, 'invoke'>
  readonly threadId: string
  readonly field: DraftField
  readonly revisions: Stream.Stream<string>
}) {
  const { client, threadId, field } = options
  let isEmptied = false
  const empty = Effect.fn('kept draft move')(function* () {
    const kept = yield* client.invoke(draftsKept, { thread: threadId })
    if (kept.text !== '') {
      const shared = yield* client.invoke(draftsOpen, { thread: threadId, purpose: 'composer' })
      // Words this page has not brought in (typed on another device just now) stay kept.
      const isBroughtIn = shared.text.includes(kept.text.trim()) || (kept.text === agreedOn(threadId).text && shared.text === field.value)
      if (!isBroughtIn) return
      const answer = yield* client.invoke(draftsKeep, { thread: threadId, text: '', base: kept.seq, write: newWrite(), emptied: 'moved' })
      if (!answer.kept) return
      agree(threadId, { seq: answer.draft.seq, text: '' })
    }
    isEmptied = true
  })
  yield* options.revisions.pipe(
    Stream.debounce('1 second'),
    Stream.runForEach(draftId => {
      if (draftId === '') isEmptied = false
      return draftId === '' || isEmptied ? Effect.void : Effect.ignore(empty())
    }),
  )
})
