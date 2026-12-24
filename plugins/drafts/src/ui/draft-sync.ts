import type { TransportClient } from '@notrecode/transport/client'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Hash, Match, Option, Result, Schedule, Schema, Stream } from 'effect'
import { Base64 } from 'effect/encoding'
import * as Y from 'yjs'
import { draftMetaName, draftsCursor, draftsUpdate, draftsWatch, draftTextName, draftTitleKey, type DraftEvent, type DraftSummary } from '../contracts.ts'
import { LargeText, textDiff } from '../text-diff.ts'
import { cursorIntervalMillis, foldCursors, type Caret, type CursorState } from './composer-cursors.ts'
import type { DraftField } from './draft-field.ts'

/**
 * One shared draft bound to a text field: a Yjs document fed by `drafts.watch` and fed back with `drafts.update`. This
 * module is its own chunk, loaded by the editor's Mount, so Yjs never reaches the first load.
 *
 * Smoothness rules (plans/17 DR1, the user's "if it works and is smooth"):
 * 1. Typing never waits on the network: the field is uncontrolled, each input is diffed into the document at once, and
 *    the deltas go out one request at a time, merged while one is in flight (`Y.mergeUpdates`).
 * 2. A remote edit keeps the caret where the person left it: the selection is held as Yjs relative positions across
 *    the update, so text inserted before the caret pushes it along instead of the caret jumping.
 * 3. An IME composition is never interrupted and never shared: remote text waits for `compositionend`, and the word the
 *    composition commits is the only composition text the document ever sees (proven again in M47 on the thread
 *    composer, a phone composing through CDP while a desktop types: `test/phone-keyboard.system.test.ts`). The others'
 *    edits are held, not applied, while the word is open, so the document stays exactly what the field showed and the
 *    commit is the field against the document: a commit the binder never saw start, a second one, or one the browser
 *    restarted mid-word adds the word once (M76, D179).
 * 4. An edit that echoes back from the server is a no-op (Yjs updates are idempotent), so the field is not rewritten.
 * 5. A page that clears the field on Send clears the shared text too, whether it submitted a form or read Enter on the
 *    keydown: the clear is reconciled a frame later, and at a low interval for the keydown path.
 * 6. The field is the page's own until the draft's snapshot is in it: nothing is diffed against a document that does
 *    not hold the draft yet, and the text the page kept is brought in once, at bind, as an edit since the text it last
 *    showed (M76, D178).
 * 7. A draft has no size limit, and a large one costs a key press no more than comparing its text: the whole document is
 *    never encoded while the person types, and a large paste leaves as several updates, so no request meets a limit of
 *    the connection.
 */

const decodeBytes = (base64: string) => Result.getOrUndefined(Base64.decode(base64))

/** Marks the transactions that came from the server, so they are not sent back. */
const remote = Symbol('remote')
/** Marks the edit that brings the page's own text into the draft at bind: a local edit, sent like typing. */
const broughtIn = Symbol('brought in')

/** What the page last showed of one draft: its document and the text drawn from it. */
interface Shown {
  readonly state: Uint8Array
  readonly text: string
}

/** Characters one edit inserts at most; a longer paste is several edits. At three bytes each, one stays under `sentBytes`. */
const pieceLength = 128 * 1024
/** Bytes of edits one request carries at most: a paired phone's relay closes a connection on a frame over 1 MiB, encoded twice. */
const sentBytes = 400 * 1024
/** Characters a page's text and the draft's have in common before they count as two versions of one text. */
const sameTextLength = 1_000

/** Drafts remembered per browser: a few threads visited in turn, not every draft it ever showed. */
const shownLimit = 50
/** A draft whose document outgrew this is not kept in the browser's storage; the page's memory still holds it. */
const shownStoredLimit = 256 * 1024
/** The remembered draft ids, oldest first; each draft's own entry sits under the key with `:` and its id. */
const shownKey = 'notrecode.drafts.shown'
const shownKeyOf = (draftId: string) => `${shownKey}:${draftId}`

const StoredOrder = Schema.Array(Schema.String)
const decodeOrder = Schema.decodeUnknownOption(Schema.fromJsonString(StoredOrder))
const StoredShown = Schema.Struct({ state: Schema.String, text: Schema.String })
const decodeStored = Schema.decodeUnknownOption(Schema.fromJsonString(StoredShown))

/**
 * What each draft held when this page last showed it, by draft id: the browser's storage first, this page's memory when
 * the storage holds none of it (it refused, or the document outgrew it). A thread switch, a remount or a reload binds
 * the same draft again: the page's text is then an edit since that state (words typed alone are added, a sent draft is
 * not put back), not a whole text to write again. It is kept with each text the page shows, as `draft-store.ts` keeps
 * the text with each draw: a state older than the text would bring back words the draft already holds, which a tab
 * discarded in the background (no `pagehide`, no cleanup) or another tab of the browser leaves behind.
 */
const memories = new WeakMap<object, Map<string, Shown>>()
/** The memory of a page whose browser gives it no storage. */
const noStorage = {}
const memoryOf = (storage: Storage | undefined) => {
  const key = storage ?? noStorage
  const known = memories.get(key)
  if (known !== undefined) return known
  const created = new Map<string, Shown>()
  memories.set(key, created)
  return created
}

/** The browser's storage; reading it throws where the browser blocks it for this page. */
const browserStorage = (): Storage | undefined => {
  try {
    return globalThis.localStorage ?? undefined
  } catch {
    return undefined
  }
}

const shownOf = (storage: Storage | undefined, draftId: string): Shown | undefined => {
  try {
    const raw = storage?.getItem(shownKeyOf(draftId)) ?? null
    const stored = raw === null ? undefined : Option.getOrUndefined(decodeStored(raw))
    const state = stored === undefined ? undefined : decodeBytes(stored.state)
    if (stored !== undefined && state !== undefined) return { state, text: stored.text }
  } catch {
    // Storage refused: this page's memory is all there is.
  }
  return memoryOf(storage).get(draftId)
}

/** Moves `draftId` to the newest end of the stored order, forgetting the oldest entries past the limit. */
const touchStored = (storage: Storage, draftId: string) => {
  const raw = storage.getItem(shownKey)
  const order = raw === null ? [] : Option.getOrElse(decodeOrder(raw), () => [])
  if (order[order.length - 1] === draftId) return
  const next = [...order.filter(id => id !== draftId), draftId]
  for (const evicted of next.splice(0, Math.max(0, next.length - shownLimit))) storage.removeItem(shownKeyOf(evicted))
  storage.setItem(shownKey, JSON.stringify(next))
}

/** Forgets what a draft held: a state older than the text it shows would bring words back (rule 6), none at all does not. */
const forgetShown = (storage: Storage | undefined, draftId: string) => {
  memoryOf(storage).delete(draftId)
  try {
    storage?.removeItem(shownKeyOf(draftId))
  } catch {
    // Storage refused: nothing was kept there.
  }
}

/** Whether a document of this many bytes outgrew the browser's storage, once written as base64. */
const outgrowsStorage = (bytes: number) => Math.ceil(bytes / 3) * 4 > shownStoredLimit

const rememberShown = (storage: Storage | undefined, draftId: string, shown: Shown) => {
  const memory = memoryOf(storage)
  memory.delete(draftId)
  memory.set(draftId, shown)
  const oldest = memory.keys().next()
  if (memory.size > shownLimit && oldest.done !== true) memory.delete(oldest.value)
  if (storage === undefined) return
  try {
    if (outgrowsStorage(shown.state.length)) storage.removeItem(shownKeyOf(draftId))
    else {
      storage.setItem(shownKeyOf(draftId), JSON.stringify({ state: Base64.encode(shown.state), text: shown.text }))
      touchStored(storage, draftId)
    }
  } catch {
    // Storage refused or full: an entry left from before would be older than the page's memory, so it goes.
    try {
      storage.removeItem(shownKeyOf(draftId))
    } catch {
      // Refused outright: nothing was kept to go stale.
    }
  }
}

/**
 * The Yjs client that brings `text` into a draft at `base`: the same for every page that brings the same text into the
 * same state, so two tabs restoring one kept draft write identical items and the draft holds it once (D178). The state
 * is its Yjs snapshot, the deletions with the clocks: a deletion moves no clock, so two pages at one state vector can
 * hold different texts, and one client writing two different edits would split the pages from the server. Never 0.
 */
const broughtInClient = (draftId: string, base: Uint8Array, text: string): number =>
  // Neither a draft id nor base64 holds a line break, so no two triples spell the same text.
  Hash.string(`${draftId}\n${Base64.encode(base)}\n${text}`) >>> 0 || 1

type TextEdit = ReturnType<typeof textDiff>

/** What the page's own text adds to a draft at bind: the document it is an edit of, and the edits, first to last. */
interface BroughtIn {
  readonly state: Uint8Array
  readonly edits: ReadonlyArray<TextEdit>
}

/** Writes one edit into `text`: a long insertion as several transactions, so each update fits one request (rule 7). */
const writeEdit = (doc: Y.Doc, text: Y.Text, edit: TextEdit) => {
  const [first = '', ...rest] = LargeText.pieces(edit.insert, pieceLength)
  doc.transact(() => {
    if (edit.remove > 0) text.delete(edit.index, edit.remove)
    if (first !== '') text.insert(edit.index, first)
  })
  let at = edit.index + first.length
  for (const piece of rest) {
    text.insert(at, piece)
    at += piece.length
  }
}

/** The transport surface a bound field needs: a call and a subscription, nothing else (a test binds a kernel directly). */
export type DraftClient = Pick<TransportClient, 'invoke' | 'stream'>

/** What a bound field reports to its editor's header, as the composer draws it. */
type DraftSyncEvent =
  | { readonly _tag: 'Synced'; readonly title: string; readonly characters: number; readonly seq: number; readonly draft: DraftSummary | undefined }
  | { readonly _tag: 'Saving'; readonly saving: boolean }
  | { readonly _tag: 'Failed'; readonly message: string }
  | { readonly _tag: 'Removed' }

/** A tab's cursor session: random from `getRandomValues`, which also exists on a plain-HTTP page (unlike `randomUUID`). */
export const newCursorSession = (): string => {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Runs until interrupted (the field left the page): follows the draft, applies remote edits to the fields, sends local
 * ones. `emit` reports what the editor's header shows.
 */
export const bindDraft = Effect.fn('bind draft')(function* (options: {
  readonly client: DraftClient
  readonly draftId: string
  readonly field: DraftField
  readonly titleField: HTMLInputElement | null
  readonly emit: (event: DraftSyncEvent) => void
  /** Called after a remote edit changed the field, so a controlled parent keeps its own model in step with the draft. */
  readonly onText?: (value: string) => void
  /** Live carets: this tab's session, and what to draw after every change of text or caret. */
  readonly cursors?: { readonly session: string; readonly render: (carets: ReadonlyArray<Caret>) => void }
  /** The form whose submit clears the field: the cleared text is diffed into the draft on the next frame. */
  readonly submitForm?: HTMLFormElement | null
  /** Reconciles another write to the field at this interval, for a clear that arrives without a submit (Enter). */
  readonly reconcileMillis?: number
  /** Where the shown states are kept (rule 6): the browser's storage by default; a test gives each simulated browser its own. */
  readonly storage?: Storage | undefined
  /** Runs once the draft's snapshot is in the field: the page knows the field is shared, not merely asking to be. */
  readonly onBound?: () => void
  /**
   * Another person's edit left text in the field: who moved a caret last (`''` when no caret was heard), and when. A
   * cleared field is someone's send, not an edit, and reports nothing.
   */
  readonly onRemoteEdit?: ((edit: { readonly participant: string; readonly at: number }) => void) | undefined
}) {
  const { client, draftId, field, titleField, emit } = options
  const storage = options.storage ?? browserStorage()
  const doc = new Y.Doc()
  const text = doc.getText(draftTextName)
  const meta = doc.getMap<unknown>(draftMetaName)
  /** The document's text, built once per change: the binder reads it several times per key press. */
  let drawn: string | undefined
  text.observe(() => {
    drawn = undefined
  })
  const textNow = () => (drawn ??= text.toString())
  const cursors = options.cursors
  let folded: CursorState = []
  const titleOf = () => {
    const value = meta.get(draftTitleKey)
    return typeof value === 'string' ? value : ''
  }
  /**
   * An input method composition is open, as this binder heard it: the field's text is the input method's, not the
   * document's, so it is never read as an edit and never rewritten under the person (rule 3).
   */
  let composing = false
  /** The field's own answer wins: the composer's editor heard the composition even when it began before this binder. */
  const composingNow = () => field.composing ?? composing
  /** The draft's events that arrived while a word was open, applied in order once it commits (rule 3). */
  let held: Array<DraftEvent> = []
  /** The draft's snapshot is in the field: until then the field is the page's own text (rule 6). */
  let bound = false

  /** The field shows the document, the caret kept at the same place in the text around it. */
  const refreshField = (anchors: ReadonlyArray<Y.RelativePosition> | undefined) => {
    // Held until the composition commits: rewriting the field now would take the word out from under the input method.
    if (composingNow()) return
    const value = textNow()
    if (field.value !== value) {
      const fieldFocused = globalThis.document.activeElement === field
      field.value = value
      if (fieldFocused && anchors !== undefined) {
        const [start, end] = anchors.map(anchor => Y.createAbsolutePositionFromRelativePosition(anchor, doc)?.index ?? value.length)
        field.setSelectionRange(start ?? value.length, end ?? value.length, field.selectionDirection ?? 'none')
      }
    }
    if (titleField !== null && globalThis.document.activeElement !== titleField && titleField.value !== titleOf()) titleField.value = titleOf()
  }

  /**
   * The selection as positions that stick to the character on their left (`assoc -1`): text another person types at
   * the caret lands after it, so two people typing at the same spot each keep their own words together.
   */
  const caretAnchors = () => [field.selectionStart, field.selectionEnd].map(index => Y.createRelativePositionFromTypeIndex(text, index, -1))

  /**
   * The texts reported to a controlled parent that it may still draw back. It draws them in order, each after its own
   * update, while the binder already wrote newer text into the field: a field holding one of them is the page catching
   * up, not an edit, and diffing it into the document would delete the newer characters for everyone.
   */
  let reported: Array<string> = []
  const report = (value: string) => {
    if (options.onText === undefined) return
    reported.push(value)
    options.onText(value)
  }

  /** Applies the server's bytes, holding the selection as relative positions across them. */
  const applyRemote = (base64: string) => {
    const bytes = decodeBytes(base64)
    if (bytes === undefined) return emit({ _tag: 'Failed', message: 'the server sent a draft update this page cannot read; reload the page' })
    const shown = field.value
    const anchors = shown === textNow() ? caretAnchors() : undefined
    Y.applyUpdate(doc, bytes, remote)
    refreshField(anchors)
    // Only a change is reported: the echo of this tab's own edit reaches the parent after its next keystroke, and the
    // older text it carries would be drawn back over that keystroke.
    if (field.value !== shown) {
      report(field.value)
      if (field.value.trim() !== '') remoteEdit(WallClock.currentTimeMillis())
    }
    showsDocument()
    renderCarets()
  }

  /**
   * Who edited remotely: the last person whose caret this tab heard. An edit leaves at once while its caret is throttled
   * behind it, so an edit nobody's caret explains yet is named by the next caret that arrives.
   */
  let lastEditor = ''
  let unnamedEditAt: number | undefined
  const remoteEdit = (at: number) => {
    if (options.onRemoteEdit === undefined) return
    if (lastEditor === '') unnamedEditAt = at
    options.onRemoteEdit({ participant: lastEditor, at })
  }
  const heardCaret = (participant: string) => {
    if (unnamedEditAt !== undefined && participant !== lastEditor) options.onRemoteEdit?.({ participant, at: unnamedEditAt })
    lastEditor = participant
    unnamedEditAt = undefined
  }

  // Live carets: this tab announces where its caret is; the others' arrive on the same stream as the edits.
  let focused = false
  let announcementPending = false
  let lastSentAt = 0
  let stopped = false
  const encodeAnchor = (index: number) => Base64.encode(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, index, -1)))
  const decodeAnchor = (base64: string): Y.RelativePosition | undefined => {
    const bytes = decodeBytes(base64)
    if (bytes === undefined) return undefined
    try {
      return Y.decodeRelativePosition(bytes)
    } catch {
      return undefined
    }
  }
  /** Draws every caret against the local document: the anchors are Yjs positions, so they move with the text. */
  const renderCarets = () => {
    if (cursors === undefined) return
    folded = foldCursors(folded, undefined, WallClock.currentTimeMillis())
    cursors.render(
      Object.values(folded).map(entry => {
        const head = entry.head === null ? undefined : decodeAnchor(entry.head)
        const index = head === undefined ? null : (Y.createAbsolutePositionFromRelativePosition(head, doc)?.index ?? null)
        return { participant: entry.participant, session: entry.session, at: entry.at, index }
      }),
    )
  }
  /**
   * Announces this tab's caret, coalescing however many events arrive: one announcement is pending at a time and the
   * one that leaves is the latest state. A caret is decoration, so a failed announcement never interrupts typing.
   */
  const sendCursor = () => {
    if (stopped || cursors === undefined) return
    lastSentAt = WallClock.currentTimeMillis()
    const anchor = focused ? encodeAnchor(field.selectionStart) : null
    const head = focused ? encodeAnchor(field.selectionEnd) : null
    // A caret is decoration: a failed announcement is dropped, and the next keystroke sends a fresh one.
    Effect.runFork(client.invoke(draftsCursor, { draftId, session: cursors.session, anchor, head }).pipe(Effect.ignore))
  }
  const announce = () => {
    if (cursors === undefined || announcementPending) return
    announcementPending = true
    const wait = Math.max(0, cursorIntervalMillis - (WallClock.currentTimeMillis() - lastSentAt))
    Effect.runFork(
      Effect.sleep(wait).pipe(
        Effect.andThen(
          Effect.sync(() => {
            announcementPending = false
            sendCursor()
          }),
        ),
      ),
    )
  }

  // Local edits: one request in flight; what is typed meanwhile is merged into the next one.
  let pending: Array<Uint8Array> = []
  let inFlight = false
  const flush = (): void => {
    if (inFlight || pending.length === 0) return
    let count = 0
    let bytes = 0
    for (const update of pending) {
      if (count > 0 && bytes + update.length > sentBytes) break
      bytes += update.length
      count += 1
    }
    const merged = count === 1 ? pending[0] : Y.mergeUpdates(pending.slice(0, count))
    pending = pending.slice(count)
    if (merged === undefined) return
    inFlight = true
    emit({ _tag: 'Saving', saving: true })
    Effect.runFork(
      client.invoke(draftsUpdate, { draftId, update: Base64.encode(merged) }).pipe(
        Effect.match({
          onFailure: error => {
            // Kept for the next try: the edit is in the document, only its delivery failed.
            pending = [merged, ...pending]
            emit({ _tag: 'Failed', message: `${describeError(error)}; your text is kept and is sent with your next edit` })
          },
          onSuccess: () => emit({ _tag: 'Saving', saving: pending.length > 0 }),
        }),
        Effect.ensuring(
          Effect.sync(() => {
            inFlight = false
            flush()
          }),
        ),
      ),
    )
  }
  doc.on('update', (update, origin) => {
    if (origin === remote) return
    pending.push(update)
    flush()
  })

  /**
   * The field against the document, as one local edit. Sound only while the document is what the field showed before
   * the edit: the binder is bound and no remote edit was applied since the field last drew it.
   */
  const takeField = () => {
    const value = field.value
    const diff = textDiff(textNow(), value)
    if (diff.remove === 0 && diff.insert === '') return
    writeEdit(doc, text, diff)
    drawn = value
    showsDocument()
  }

  /**
   * The word committed (or the browser shows it is over): the field is taken against the document, which held nothing
   * new meanwhile, then the held edits are applied around it, the caret kept after the word (rules 2 and 3).
   */
  const settle = () => {
    composing = false
    if (composingNow()) return
    if (bound) takeField()
    for (const event of held.splice(0)) receive(event)
    announce()
  }

  const onInput = (event?: Event) => {
    // Composition text is the input method's until it commits: pushing it would send every intermediate form of the
    // word being composed to the other pages, as edits of their own.
    if (event instanceof InputEvent && event.isComposing) {
      composing = true
      return
    }
    if (composingNow()) return
    // An input event can only come from the person typing in this field.
    focused = true
    // The page's own text until the draft is in the field: it is brought in at bind, never diffed against nothing.
    if (!bound) return
    // A word ended without the binder hearing its end: what it held is applied now, after the word.
    if (composing || held.length > 0) return settle()
    takeField()
    announce()
  }
  /** The page rewrote the field without typing in it: the cleared text is a draft edit like any other. */
  const reconcile = () => {
    if (!bound || composingNow()) return
    if (composing || held.length > 0) return settle()
    // In step: the parent has drawn the reports it holds, so the next write to the field is the page's own again.
    if (field.value === textNow()) {
      reported = []
      return
    }
    const late = reported.indexOf(field.value)
    if (late === -1) return onInput()
    reported = reported.slice(late + 1)
    refreshField(undefined)
  }
  const onSubmit = () => {
    // The page clears its model draft while handling the submit; its re-render lands in the same task.
    globalThis.requestAnimationFrame(() => reconcile())
  }
  const onSelectionChange = () => {
    if (globalThis.document.activeElement === field) announce()
  }
  const onFocus = () => {
    focused = true
    announce()
  }
  const onBlur = () => {
    focused = false
    announce()
  }
  const onTitle = () => {
    const next = titleField?.value.trim() ?? ''
    if (next !== '' && next !== titleOf()) doc.transact(() => meta.set(draftTitleKey, next))
  }
  const onCompositionStart = () => {
    composing = true
  }
  /**
   * The composition committed or was abandoned. Nobody's edit was applied while it was open, so the document is what
   * the field showed when it began, and the field against it is exactly the word: a commit whose start this binder
   * missed, a second commit, or a composition the browser restarted mid-word adds it once (M76, D179).
   */
  const onCompositionEnd = () => settle()
  /** The page unloads (a reload): what it showed is remembered as a thread switch remembers it (rule 6). */
  const remember = () => {
    if (!bound) return
    const state = Y.encodeStateAsUpdate(doc)
    rememberShown(storage, draftId, { state, text: textNow() })
    outgrownAt = outgrowsStorage(state.length) ? text.length : undefined
  }
  /** The characters the draft had when its document last outgrew the browser's storage; none while it fits. */
  let outgrownAt: number | undefined
  /** Too large to encode on each key press. A draft sent or cut to half since is looked at again. */
  const large = () => text.length > shownStoredLimit || (outgrownAt !== undefined && text.length > outgrownAt / 2)
  /** A large draft's older state is already forgotten. */
  let forgotten = false
  /**
   * The field shows the document again after an edit: remembered at once, as the page keeps the text it draws, so a page
   * that goes without cleanup leaves a state as new as its text (rule 6). A word being composed is not shown text yet.
   * A large draft leaves no state instead, until the page lets it go: encoding it takes longer than a key press may.
   */
  const showsDocument = () => {
    if (composingNow() || field.value !== textNow()) return
    if (!large()) {
      remember()
      forgotten = false
    } else if (!forgotten) {
      forgetShown(storage, draftId)
      forgotten = true
    }
  }
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      field.addEventListener('input', onInput)
      field.addEventListener('compositionstart', onCompositionStart)
      field.addEventListener('compositionend', onCompositionEnd)
      field.addEventListener('focus', onFocus)
      field.addEventListener('blur', onBlur)
      globalThis.document.addEventListener('selectionchange', onSelectionChange)
      globalThis.addEventListener('pagehide', remember)
      titleField?.addEventListener('change', onTitle)
      options.submitForm?.addEventListener('submit', onSubmit)
    }),
    () =>
      Effect.sync(() => {
        field.removeEventListener('input', onInput)
        field.removeEventListener('compositionstart', onCompositionStart)
        field.removeEventListener('compositionend', onCompositionEnd)
        field.removeEventListener('focus', onFocus)
        field.removeEventListener('blur', onBlur)
        globalThis.document.removeEventListener('selectionchange', onSelectionChange)
        globalThis.removeEventListener('pagehide', remember)
        titleField?.removeEventListener('change', onTitle)
        options.submitForm?.removeEventListener('submit', onSubmit)
        stopped = true
        // The next binding of this draft reads the page's text as an edit since this state (rule 6).
        remember()
        doc.destroy()
      }),
  )

  // A page that clears the field on Enter does not submit the form: one cheap comparison catches that write too.
  const reconcileMillis = options.reconcileMillis ?? 0
  if (reconcileMillis > 0) yield* Effect.forkScoped(Effect.repeat(Effect.sync(reconcile), Schedule.spaced(reconcileMillis)))

  /**
   * The state the page's text is an edit since, or none when the draft's text wins. The state this browser last showed
   * of the draft, when the draft still holds it: the text unchanged since is not brought back (the draft was sent or
   * edited meanwhile), text typed alone since is an edit. Without one: the draft's own state when the page's text holds
   * it whole (an empty draft, or text typed after it); none when the draft holds the page's text whole (an older copy
   * of it); otherwise both were typed apart, and the page's text joins the draft's as a concurrent edit. A large draft
   * leaves no state across a reload: when the two are versions of one text, only what the page's has of its own joins, so a passage
   * someone deleted meanwhile can come back, and no words are lost.
   */
  const baseOf = (local: string, server: string): BroughtIn | undefined => {
    const kept = shownOf(storage, draftId)
    const contained =
      kept !== undefined &&
      [...Y.decodeStateVector(Y.encodeStateVectorFromUpdate(kept.state))].every(([client, clock]) => clock <= Y.getState(doc.store, client))
    if (kept !== undefined && contained) return local === kept.text ? undefined : { state: kept.state, edits: [textDiff(kept.text, local)] }
    if (server === '' || local.includes(server)) return { state: Y.encodeStateAsUpdate(doc), edits: [textDiff(server, local)] }
    if (server.includes(local)) return undefined
    const { common, inserts } = LargeText.missing(server, local)
    if (common < sameTextLength || common < Math.min(server.length, local.length) / 2)
      return { state: Y.encodeStateAsUpdate(new Y.Doc()), edits: [textDiff('', local)] }
    return inserts.length === 0 ? undefined : { state: Y.encodeStateAsUpdate(doc), edits: inserts }
  }

  /**
   * Brings `local` into the draft as an edit since `state`, written by a client every page computes alike from the same
   * draft, state and text (D178): two tabs bringing the same text into an empty draft at once write the same items, so
   * the draft holds it once; different texts are both kept. A plain Yjs update, so a server or a page of an earlier
   * build merges it as any other.
   */
  const bringIn = ({ state, edits }: BroughtIn, local: string) => {
    const scratch = new Y.Doc()
    Y.applyUpdate(scratch, state, remote)
    const client = broughtInClient(draftId, Y.encodeSnapshot(Y.snapshot(scratch)), local)
    // A client the draft already knows (one chance in four billion) would be extended by another writer: a fresh one.
    // Set before the edit and after the base is in: only the edit is written under it.
    if (Y.getState(scratch.store, client) === 0 && Y.getState(doc.store, client) === 0 && client !== doc.clientID) scratch.clientID = client
    const scratchText = scratch.getText(draftTextName)
    const updates: Array<Uint8Array> = []
    scratch.on('update', update => updates.push(update))
    // Last to first, so an edit never moves the place of one still to come.
    for (const edit of edits.toReversed()) writeEdit(scratch, scratchText, edit)
    scratch.destroy()
    for (const update of updates) Y.applyUpdate(doc, update, broughtIn)
  }

  /** The draft's first snapshot: the page's own text is brought in, once, then the field shows the draft (rule 6). */
  const open = (state: string) => {
    const bytes = decodeBytes(state)
    if (bytes === undefined) return emit({ _tag: 'Failed', message: 'the server sent a draft update this page cannot read; reload the page' })
    const local = field.value
    Y.applyUpdate(doc, bytes, remote)
    const server = textNow()
    const base = local === server ? undefined : baseOf(local, server)
    if (base !== undefined) bringIn(base, local)
    refreshField(undefined)
    if (field.value !== local) {
      report(field.value)
      if (field.value.trim() !== '') remoteEdit(WallClock.currentTimeMillis())
    }
    renderCarets()
  }

  /** One event of the draft's feed; while a word is open, every edit waits for it in order (rule 3). */
  const receive = (event: DraftEvent): void => {
    if (event._tag !== 'Cursor' && (composingNow() || held.length > 0)) {
      held.push(event)
      return
    }
    return Match.valueTags(event, {
      Snapshot: event => {
        if (bound) applyRemote(event.state)
        else open(event.state)
        field.readOnly = false
        if (!bound) {
          bound = true
          options.onBound?.()
        }
        showsDocument()
        // Opening the composer tells the others where this tab's caret is; a tab that is not focused stays quiet.
        if (globalThis.document.activeElement === field) {
          focused = true
          announce()
        }
        return emit({ _tag: 'Synced', title: titleOf() || event.draft.title, characters: text.length, seq: event.seq, draft: event.draft })
      },
      Updated: event => {
        applyRemote(event.update)
        return emit({ _tag: 'Synced', title: event.title, characters: text.length, seq: event.seq, draft: undefined })
      },
      Removed: () => {
        field.readOnly = true
        return emit({ _tag: 'Removed' })
      },
      Cursor: event => {
        folded = foldCursors(folded, event, WallClock.currentTimeMillis())
        heardCaret(event.participant.id)
        return renderCarets()
      },
    })
  }

  yield* client.stream(draftsWatch, cursors === undefined ? { draftId } : { draftId, session: cursors.session }).pipe(
    Stream.runForEach(event => Effect.sync(() => receive(event))),
    Effect.catch(error => Effect.sync(() => emit({ _tag: 'Failed', message: `${describeError(error)}; reopen the draft to follow it again` }))),
  )
})
