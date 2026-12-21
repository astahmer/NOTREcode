import type { TransportClient } from '@notrecode/transport/client'
import { Effect } from 'effect'
import { draftsOpen } from '../contracts.ts'
import type { SharedPresence } from './composer-cursors.ts'
import { bindDraft, newCursorSession } from './draft-sync.ts'
import type { DraftField } from './draft-field.ts'

/**
 * The thread composer, shared (plan invite-collab C7, lead decisions 1 and 3): while one person is in the thread the
 * field is the page's own uncontrolled composer and no draft exists. Once `presence.changed` shows a second person, the
 * field binds to the thread's one composer draft: text travels through the drafts CRDT (draft-sync.ts, its own chunk and
 * Yjs), each person's caret is drawn named, and whoever presses Send sends as themselves; the cleared field is a draft
 * edit, so it clears for everyone.
 *
 * This module is the binder, loaded by `composer-presence.ts` only for a thread two people watch. Everything stays local
 * when the server cannot share (no presence, no drafts plugin, `composer: 'off'`): a composer that cannot sync must
 * still type.
 */

/** The transport surface the shared composer needs; a test binds a kernel through the same shape. */
export type SharedComposerClient = Pick<TransportClient, 'participant' | 'invoke' | 'stream' | 'invokeById'>

/**
 * What the binder tells the composer that owns the field: the text a remote edit left in it, the draft and revision it
 * shows (a send claims it, `drafts.claim`; `draftId: ''` once the field is local again), and another person's edit (a
 * steer right after it asks first).
 */
export interface ComposerReports {
  readonly text: (value: string) => void
  readonly revision?: ((revision: { readonly draftId: string; readonly seq: number }) => void) | undefined
  readonly edited?: ((edit: { readonly participant: string; readonly at: number }) => void) | undefined
}

export interface BindSharedComposerOptions {
  readonly client: SharedComposerClient
  readonly threadId: string
  readonly field: DraftField
  /** The caret container; found next to the field when omitted. */
  readonly container?: HTMLElement | null | undefined
  readonly report: ComposerReports
  /** The presence answer that bound this field: its watcher names label the carets until profiles arrive. */
  readonly company: SharedPresence
  readonly session?: string | undefined
  /** Where the shown states are kept: the browser's storage by default; a test gives each simulated browser its own. */
  readonly storage?: Storage | undefined
}

/**
 * The shared composer for one field, until the field leaves the page: open the thread's composer draft, bring in what was
 * typed before the second person arrived (once, `draft-sync.ts` rule 6), then follow it. Never succeeds: it is the page's
 * composer for as long as it is mounted.
 */
export const bindSharedComposer = Effect.fn('bind shared composer')(function* (options: BindSharedComposerOptions) {
  const company = options.company
  const opened = yield* options.client.invoke(draftsOpen, { thread: options.threadId, purpose: 'composer' }).pipe(
    // A server without drafts, or one whose composer is switched off, keeps the field local: typing never waits on it.
    Effect.catch(() => Effect.succeed(undefined)),
  )
  if (opened === undefined) return yield* Effect.never

  const names = new Map(company.watchers.flatMap(watcher => (watcher.name === null ? [] : [[watcher.participant, watcher.name] as const])))
  // The caret layer loads with the sync chunk, on the first shared thread: a lone user never downloads it.
  const { mountCursorOverlay } = yield* Effect.promise(() => import('./cursor-overlay.ts'))
  const overlay = yield* Effect.acquireRelease(
    Effect.sync(() =>
      mountCursorOverlay({
        field: options.field,
        container: options.container ?? options.field.closest('form')?.querySelector<HTMLElement>('[data-part="composer-cursors"]') ?? null,
        invokeById: options.client.invokeById,
        nameOf: participant => names.get(participant),
      }),
    ),
    overlay => Effect.sync(() => overlay.destroy()),
  )

  const report = options.report
  yield* Effect.acquireRelease(Effect.void, () =>
    Effect.sync(() => {
      delete options.field.dataset.shared
      // The field is the page's own again: a send claims nothing.
      report.revision?.({ draftId: '', seq: 0 })
    }),
  )
  return yield* bindDraft({
    client: options.client,
    draftId: opened.draft.id,
    field: options.field,
    titleField: null,
    // The composer has no status line of its own: saving, failure and removal change nothing it draws; the revision it
    // reached is what a send claims.
    emit: event => {
      if (event._tag === 'Synced') report.revision?.({ draftId: opened.draft.id, seq: event.seq })
    },
    onRemoteEdit: report.edited,
    onText: report.text,
    // The page knows the field is shared only once the draft's snapshot is in it, so nothing types into a void; the
    // marker leaves with the mount (a thread switch reuses the textarea).
    onBound: () => {
      options.field.dataset.shared = 'on'
    },
    cursors: { session: options.session ?? newCursorSession(), render: overlay.render },
    submitForm: options.field.closest('form'),
    // Enter sends without submitting the form (the textarea's keydown handler), so the clear is also reconciled.
    reconcileMillis: 250,
    storage: options.storage,
  })
})
