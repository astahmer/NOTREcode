import type { TransportClient } from '@notrecode/transport/client'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Match, Result, Schedule, Stream } from 'effect'
import { Base64 } from 'effect/encoding'
import * as Y from 'yjs'
import { draftMetaName, draftsCursor, draftsUpdate, draftsWatch, draftTextName, draftTitleKey, type DraftSummary } from '../contracts.ts'
import { textDiff } from '../text-diff.ts'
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
 *    composer, a phone composing through CDP while a desktop types: `test/phone-keyboard.system.test.ts`).
 * 4. An edit that echoes back from the server is a no-op (Yjs updates are idempotent), so the field is not rewritten.
 * 5. A page that clears the field on Send clears the shared text too, whether it submitted a form or read Enter on the
 *    keydown: the clear is reconciled a frame later, and at a low interval for the keydown path.
 */

/** Marks the transactions that came from the server, so they are not sent back. */
const remote = Symbol('remote')

/** The transport surface a bound field needs: a call and a subscription, nothing else (a test binds a kernel directly). */
export type DraftClient = Pick<TransportClient, 'invoke' | 'stream'>

/** What a bound field reports to its editor's header, as the composer draws it. */
type DraftSyncEvent =
  | { readonly _tag: 'Synced'; readonly title: string; readonly characters: number; readonly seq: number; readonly draft: DraftSummary | undefined }
  | { readonly _tag: 'Saving'; readonly saving: boolean }
  | { readonly _tag: 'Failed'; readonly message: string }
  | { readonly _tag: 'Removed' }

const decodeBytes = (base64: string) => Result.getOrUndefined(Base64.decode(base64))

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
  /** The local text to keep when the shared draft is still empty (typed before the second person joined). */
  readonly seed?: () => string
  /** Live carets: this tab's session, and what to draw after every change of text or caret. */
  readonly cursors?: { readonly session: string; readonly render: (carets: ReadonlyArray<Caret>) => void }
  /** The form whose submit clears the field: the cleared text is diffed into the draft on the next frame. */
  readonly submitForm?: HTMLFormElement | null
  /** Reconciles another write to the field at this interval, for a clear that arrives without a submit (Enter). */
  readonly reconcileMillis?: number
  /** Runs once the draft's snapshot is in the field: the page knows the field is shared, not merely asking to be. */
  readonly onBound?: () => void
  /**
   * Another person's edit left text in the field: who moved a caret last (`''` when no caret was heard), and when. A
   * cleared field is someone's send, not an edit, and reports nothing.
   */
  readonly onRemoteEdit?: ((edit: { readonly participant: string; readonly at: number }) => void) | undefined
}) {
  const { client, draftId, field, titleField, emit } = options
  const doc = new Y.Doc()
  const text = doc.getText(draftTextName)
  const meta = doc.getMap<unknown>(draftMetaName)
  const cursors = options.cursors
  let folded: CursorState = []
  const titleOf = () => {
    const value = meta.get(draftTitleKey)
    return typeof value === 'string' ? value : ''
  }
  /**
   * An input method composition is open: the field's text is the input method's, not the document's, so it is never
   * read as an edit and never rewritten under the person (rule 3).
   */
  let composing = false
  /** The field's text and caret when the composition began: the diff the commit applies is against these. */
  let compositionBase = ''
  let compositionIndex = 0
  /** Where the composition began in the document, so text the others type there meanwhile is kept, not diffed away. */
  let compositionAnchor: Y.RelativePosition | undefined

  /** The field shows the document, the caret kept at the same place in the text around it. */
  const refreshField = (anchors: ReadonlyArray<Y.RelativePosition> | undefined) => {
    // Held until the composition commits: rewriting the field now would take the word out from under the input method.
    if (composing) return
    const value = text.toString()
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
    const anchors = shown === text.toString() ? caretAnchors() : undefined
    Y.applyUpdate(doc, bytes, remote)
    refreshField(anchors)
    // Only a change is reported: the echo of this tab's own edit reaches the parent after its next keystroke, and the
    // older text it carries would be drawn back over that keystroke.
    if (field.value !== shown) {
      report(field.value)
      if (field.value.trim() !== '') remoteEdit(WallClock.currentTimeMillis())
    }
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
    const merged = pending.length === 1 ? pending[0] : Y.mergeUpdates(pending)
    pending = []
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

  const onInput = (event?: Event) => {
    // Composition text is the input method's until it commits: pushing it would send every intermediate form of the
    // word being composed to the other pages, as edits of their own.
    if (composing || (event instanceof InputEvent && event.isComposing)) return
    // An input event can only come from the person typing in this field.
    focused = true
    const diff = textDiff(text.toString(), field.value)
    if (diff.remove === 0 && diff.insert === '') return
    doc.transact(() => {
      if (diff.remove > 0) text.delete(diff.index, diff.remove)
      if (diff.insert !== '') text.insert(diff.index, diff.insert)
    })
    announce()
  }
  /** The page rewrote the field without typing in it: the cleared text is a draft edit like any other. */
  const reconcile = () => {
    if (composing) return
    // In step: the parent has drawn the reports it holds, so the next write to the field is the page's own again.
    if (field.value === text.toString()) {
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
    compositionBase = field.value
    compositionIndex = field.selectionStart
    compositionAnchor = Y.createRelativePositionFromTypeIndex(text, compositionIndex, -1)
  }
  /**
   * The composition committed or was abandoned. What it changed is the diff between the field it began on and the one
   * it left, applied at the position it began at: the others' text typed there meanwhile is not part of that diff, so
   * it is kept instead of being taken for a deletion. The field then shows the document again and (rule 2) the caret
   * stays just after the word.
   */
  const onCompositionEnd = () => {
    composing = false
    const diff = textDiff(compositionBase, field.value)
    const beganAt = compositionAnchor === undefined ? diff.index : (Y.createAbsolutePositionFromRelativePosition(compositionAnchor, doc)?.index ?? diff.index)
    const at = Math.max(0, Math.min(beganAt + diff.index - compositionIndex, text.length))
    if (diff.remove > 0 || diff.insert !== '') {
      doc.transact(() => {
        if (diff.remove > 0) text.delete(at, Math.min(diff.remove, text.length - at))
        if (diff.insert !== '') text.insert(at, diff.insert)
      })
    }
    const caret = Y.createRelativePositionFromTypeIndex(text, Math.min(text.length, at + diff.insert.length), -1)
    refreshField([caret, caret])
    report(field.value)
    announce()
  }
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      field.addEventListener('input', onInput)
      field.addEventListener('compositionstart', onCompositionStart)
      field.addEventListener('compositionend', onCompositionEnd)
      field.addEventListener('focus', onFocus)
      field.addEventListener('blur', onBlur)
      globalThis.document.addEventListener('selectionchange', onSelectionChange)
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
        titleField?.removeEventListener('change', onTitle)
        options.submitForm?.removeEventListener('submit', onSubmit)
        stopped = true
        doc.destroy()
      }),
  )

  // A page that clears the field on Enter does not submit the form: one cheap comparison catches that write too.
  const reconcileMillis = options.reconcileMillis ?? 0
  if (reconcileMillis > 0) yield* Effect.forkScoped(Effect.repeat(Effect.sync(reconcile), Schedule.spaced(reconcileMillis)))

  let bound = false
  yield* client.stream(draftsWatch, cursors === undefined ? { draftId } : { draftId, session: cursors.session }).pipe(
    Stream.runForEach(event =>
      Effect.sync(() => {
        return Match.valueTags(event, {
          Snapshot: event => {
            applyRemote(event.state)
            field.readOnly = false
            const seed = options.seed?.() ?? ''
            if (text.length === 0 && seed !== '') doc.transact(() => text.insert(0, seed))
            if (!bound) {
              bound = true
              options.onBound?.()
            }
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
      }),
    ),
    Effect.catch(error => Effect.sync(() => emit({ _tag: 'Failed', message: `${describeError(error)}; reopen the draft to follow it again` }))),
  )
})
