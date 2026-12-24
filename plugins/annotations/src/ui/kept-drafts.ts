import type { LocalDraft } from '@notrecode/web-plugin/draft-annotations'
import { Option, Schema } from 'effect'

/**
 * The drafts this tab has not finished saving or deleting, kept through a reload (`sessionStorage`: one item per draft).
 * A tab keeps its own: two tabs sending one draft could write older words over newer ones.
 */

const prefix = 'notrecode.annotation-draft:'

const KeptDraft = Schema.Struct({
  /** Who wrote it: someone else signing in on this tab does not send it. */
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

/** Keeps what changed between two states of the page: called in the same step as the press that made the change. */
const record = (person: string) => (before: ReadonlyArray<LocalDraft>, after: ReadonlyArray<LocalDraft>) => {
  try {
    const storage = globalThis.sessionStorage
    const left = new Set(after.map(draft => draft.key))
    for (const draft of before) if (!left.has(draft.key)) storage?.removeItem(`${prefix}${draft.key}`)
    for (const draft of after) {
      if (before.includes(draft)) continue
      const { state } = draft
      if (state === 'kept' || state === 'gone') storage?.removeItem(`${prefix}${draft.key}`)
      else storage?.setItem(`${prefix}${draft.key}`, encode({ ...draft, state, person }))
    }
  } catch {
    // A browser that refuses storage, or has no room left, keeps the draft for this page only.
  }
}

/** What an earlier page of this tab left unfinished on a thread. */
const read = (person: string, threadId: string): ReadonlyArray<LocalDraft> => {
  try {
    const storage = globalThis.sessionStorage
    if (storage === undefined) return []
    const keys = Array.from({ length: storage.length }, (_, at) => storage.key(at)).filter(key => key?.startsWith(prefix) === true)
    return keys.flatMap(key => {
      const kept = Option.getOrUndefined(decode(storage.getItem(key ?? '')))
      if (kept === undefined || kept.person !== person || kept.threadId !== threadId) return []
      const { person: _, ...draft } = kept
      return [draft]
    })
  } catch {
    return []
  }
}

export const KeptDrafts = { record, read }
