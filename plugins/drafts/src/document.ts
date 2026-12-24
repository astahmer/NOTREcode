import { Effect, Option, Result, Schema } from 'effect'
import { Base64 } from 'effect/encoding'
import type { Doc } from 'yjs'
import { DraftInputInvalid, draftMetaName, draftTextName, draftTitleKey } from './contracts.ts'
import { textDiff } from './text-diff.ts'

/**
 * The CRDT layer: a draft is one Yjs document holding its body (a text) and its title (a map). Yjs updates are binary, so
 * the contract carries them base64. Applying an update is idempotent and commutative, which is what makes two editors
 * converge without a merge step here: the plugin stores and replays bytes, and the CRDT decides the order.
 *
 * Yjs evaluates on the first call that needs a document, never when the plugin loads: its cold import costs ~240 ms in a
 * vitest worker, and a runtime that boots drafts without editing one must not pay it (AGENTS.md golden rule 10).
 */

type Yjs = typeof import('yjs')

/**
 * The state and the text a caller sent disagree: `stale` when the document at that state holds another text, `corrupt`
 * when the state is not a document at all. The caller owns the hint — spaces turns both into its page recovery steps —
 * so this layer reports the fact and nothing about the caller's domain.
 */
// audit-justified error-hint: the caller owns the recovery (spaces maps it to its page steps); this layer has no command to name
export class DraftStateMismatch extends Schema.TaggedError<DraftStateMismatch>()('DraftStateMismatch', {
  message: Schema.String,
  reason: Schema.Literals(['stale', 'corrupt']),
}) {}

/**
 * The document operations, synchronous once `DraftDocuments.load` has evaluated Yjs. Kept as one value so a caller loads Yjs once
 * and then works inside a SQLite transaction without yielding: the node driver is synchronous, so an `await` mid
 * transaction lets another fiber's write busy-wait on the lock this transaction holds and both fail after 5 s.
 */
export interface DraftCrdt {
  readonly empty: () => Doc
  readonly of: (options: { readonly text: string; readonly title: string }) => Doc
  readonly state: (doc: Doc) => string
  readonly apply: (doc: Doc, update: string) => Result.Result<void, DraftInputInvalid>
  readonly text: (doc: Doc) => string
  /** The body's length, which Yjs keeps: an edit of a large draft never builds the whole text to count it. */
  readonly characters: (doc: Doc) => number
  /**
   * The Yjs client ids `update` brings into `doc` for the first time, read before it is applied: who wrote a client's
   * first edit is who wrote it (multiplayer M41). A client the document already knew is left out, so a delta that
   * re-sends others' edits (a server-made one carries the whole state) credits nobody else. None for bytes that are not
   * an update; `apply` reports those.
   */
  readonly newClients: (doc: Doc, update: string) => ReadonlyArray<number>
  /**
   * The Yjs client ids `update` writes new content for: a struct past what `doc` holds of that client (M43). A writer
   * only ever extends its own clients, so an update extending a client another person writes under is forged; a delta
   * re-sending content the document already holds extends nothing. None for bytes that are not an update.
   */
  readonly extendedClients: (doc: Doc, update: string) => ReadonlyArray<number>
  /**
   * The body's characters still standing, by the client id that typed them, as the runs they read in: each run is one
   * stretch of the text one client typed. A writer whose words were all deleted has none.
   */
  readonly textRuns: (doc: Doc) => ReadonlyMap<number, ReadonlyArray<string>>
  readonly title: (doc: Doc, fallback: string) => string
  /**
   * The update that turns `current` into `after` in the document at `state`, or `Option.none()` when the text already is
   * `after`: a minimal diff (`textDiff`), never a replace-all, so a person typing elsewhere in the body keeps their
   * position and their words. Every caller that edits a whole text server-side (a space page write) sends its edit
   * through this one primitive and then `drafts.update`.
   */
  readonly textDelta: (input: {
    readonly state: string
    readonly current: string
    readonly after: string
  }) => Result.Result<Option.Option<string>, DraftStateMismatch>
  /** One value of the draft's meta map at `state`; `undefined` when absent. */
  readonly meta: (state: string, key: string) => Result.Result<unknown, DraftStateMismatch>
  /** The update that sets one meta map value at `state`, or none when it already holds `value`. */
  readonly metaDelta: (input: {
    readonly state: string
    readonly key: string
    readonly value: unknown
  }) => Result.Result<Option.Option<string>, DraftStateMismatch>
}

// oxlint-disable-next-line notrecode/no-module-state -- the lazily imported Yjs module; a fresh copy imports it again
let yjs: Promise<Yjs> | undefined

const moduleOf = (): Promise<Yjs> => (yjs ??= import('yjs'))

const crdtOf = (Y: Yjs): DraftCrdt => ({
  empty: () => new Y.Doc(),
  of: options => {
    const doc = new Y.Doc()
    if (options.text.length > 0) doc.getText(draftTextName).insert(0, options.text)
    doc.getMap(draftMetaName).set(draftTitleKey, options.title)
    return doc
  },
  state: doc => Base64.encode(Y.encodeStateAsUpdate(doc)),
  apply: (doc, update) => {
    const decoded = Base64.decode(update)
    if (Result.isFailure(decoded))
      return Result.fail(
        new DraftInputInvalid({
          message: 'the update is not valid base64',
          hint: 'send the bytes of a Yjs update, base64-encoded: `Base64.encode(update)` where `update` is the argument of `doc.on("update")`, or `Base64.encode(Y.encodeStateAsUpdate(doc))` for a whole document',
        }),
      )
    Y.applyUpdate(doc, decoded.success)
    return Result.succeed(undefined)
  },
  text: doc => doc.getText(draftTextName).toString(),
  characters: doc => doc.getText(draftTextName).length,
  newClients: (doc, update) => {
    const decoded = Base64.decode(update)
    if (Result.isFailure(decoded)) return []
    try {
      const clients = new Set(Y.decodeUpdate(decoded.success).structs.map(struct => struct.id.client))
      return [...clients].filter(client => Y.getState(doc.store, client) === 0)
    } catch {
      return []
    }
  },
  extendedClients: (doc, update) => {
    const decoded = Base64.decode(update)
    if (Result.isFailure(decoded)) return []
    try {
      const structs = Y.decodeUpdate(decoded.success).structs
      return [...new Set(structs.filter(struct => struct.id.clock + struct.length > Y.getState(doc.store, struct.id.client)).map(struct => struct.id.client))]
    } catch {
      return []
    }
  },
  textRuns: doc => {
    const runs = new Map<number, Array<string>>()
    let last: number | undefined
    for (let item = doc.getText(draftTextName)._start; item !== null; item = item.right) {
      if (item.deleted || !item.countable) continue
      const client = item.id.client
      const piece = 'str' in item.content && typeof item.content.str === 'string' ? item.content.str : ''
      const own = runs.get(client) ?? []
      // A deleted stretch between two of one client's items leaves them side by side in the text: one run.
      if (last === client && own.length > 0) own[own.length - 1] += piece
      else own.push(piece)
      runs.set(client, own)
      last = client
    }
    return runs
  },
  title: (doc, fallback) => {
    const value = doc.getMap(draftMetaName).get(draftTitleKey)
    return typeof value === 'string' && value.trim().length > 0 ? value : fallback
  },
  textDelta: input => {
    if (input.current === input.after) return Result.succeed(Option.none())
    const decoded = Base64.decode(input.state)
    if (Result.isFailure(decoded)) return Result.fail(new DraftStateMismatch({ message: 'the state is not valid base64', reason: 'corrupt' }))
    const doc = new Y.Doc()
    const updates: Array<Uint8Array> = []
    doc.on('update', (update: Uint8Array) => updates.push(update))
    try {
      Y.applyUpdate(doc, decoded.success)
      const text = doc.getText(draftTextName)
      if (text.toString() !== input.current) return Result.fail(new DraftStateMismatch({ message: 'the text is not the text of that state', reason: 'stale' }))
      const diff = textDiff(input.current, input.after)
      doc.transact(() => {
        if (diff.remove > 0) text.delete(diff.index, diff.remove)
        if (diff.insert.length > 0) text.insert(diff.index, diff.insert)
      })
      if (updates.length === 0) return Result.succeed(Option.none())
      return Result.succeed(Option.some(Base64.encode(Y.mergeUpdates(updates))))
    } finally {
      doc.destroy()
    }
  },
  meta: (state, key) => {
    const decoded = Base64.decode(state)
    if (Result.isFailure(decoded)) return Result.fail(new DraftStateMismatch({ message: 'the state is not valid base64', reason: 'corrupt' }))
    const doc = new Y.Doc()
    try {
      Y.applyUpdate(doc, decoded.success)
      return Result.succeed(doc.getMap(draftMetaName).get(key))
    } finally {
      doc.destroy()
    }
  },
  metaDelta: input => {
    const decoded = Base64.decode(input.state)
    if (Result.isFailure(decoded)) return Result.fail(new DraftStateMismatch({ message: 'the state is not valid base64', reason: 'corrupt' }))
    const doc = new Y.Doc()
    const updates: Array<Uint8Array> = []
    doc.on('update', (update: Uint8Array) => updates.push(update))
    try {
      Y.applyUpdate(doc, decoded.success)
      const meta = doc.getMap(draftMetaName)
      if (meta.get(input.key) === input.value) return Result.succeed(Option.none())
      doc.transact(() => meta.set(input.key, input.value))
      if (updates.length === 0) return Result.succeed(Option.none())
      return Result.succeed(Option.some(Base64.encode(Y.mergeUpdates(updates))))
    } finally {
      doc.destroy()
    }
  },
})

/** A title from the first line of the body, for a draft created without one. Pure: it never touches a document. */
const titleFromText = (body: string): string => {
  const firstLine = body.split(/\r?\n/, 1)[0]?.trim() ?? ''
  if (firstLine.length === 0) return 'Shared draft'
  return firstLine.length > 200 ? `${firstLine.slice(0, 199)}…` : firstLine
}

/** The CRDT layer, in one namespace so this module exports a contract rather than a bag of free functions. */
export const DraftDocuments = {
  /**
   * Evaluates Yjs, cached, and returns the document operations. Call it before a SQLite transaction, never inside one:
   * the node driver is synchronous, so an `await` mid transaction lets another fiber's write busy-wait on the lock this
   * transaction holds, and both fail after the 5 s busy timeout.
   */
  load: (): Effect.Effect<DraftCrdt> => Effect.map(Effect.promise(moduleOf), crdtOf),
  /** Whether Yjs has been evaluated. The boot test asserts a runtime that calls no CRDT operation keeps this false. */
  loaded: (): boolean => yjs !== undefined,
  /**
   * Testing seam: forget the cached evaluation so a test observes whether one boot evaluates Yjs. Test files share one
   * module graph (`isolate: false`), so without it the answer only depends on which file the worker ran first; the
   * runtime keeps the module evaluated, so this changes nothing a caller can see.
   */
  forgetLoaded: (): void => {
    yjs = undefined
  },
  /** A title from the first line of the body, for a draft created without one. */
  titleFromText,
} as const
