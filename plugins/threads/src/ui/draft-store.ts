import { Option, Schema } from 'effect'
import { Pending } from '@notrecode/threads/web/attachments'
import { ImageDraft } from '@notrecode/threads/web/image-draft'

/**
 * A thread's unsent draft and attached files, kept in this browser (DSH: a draft survives a thread switch and a reload).
 * One entry per thread, `new` for the New thread page; an empty draft removes its entry. A browser that refuses
 * storage, or runs out of it, keeps the draft for this page only; files that do not fit are dropped before the text.
 */

const prefix = 'notrecode.draft.'

const Saved = Schema.Struct({ draft: Schema.String, pending: Schema.Array(Pending) })
type Saved = typeof Saved.Type

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Saved))
const encode = Schema.encodeSync(Schema.fromJsonString(Saved))

const keyOf = (threadId: string) => `${prefix}${threadId === '' ? 'new' : threadId}`

/**
 * A picture whose `@ImageN` the kept words lost (owner 2026-12-18: the words were kept before the line that named it)
 * takes a name again, so every thumbnail the draft shows still resolves.
 */
const rebind = (saved: Saved): Saved => {
  const bound = ImageDraft.retain({ pending: saved.pending, draft: saved.draft })
  if (bound.length === saved.pending.length) return saved
  const unbound = saved.pending.filter(file => !bound.includes(file))
  const added = ImageDraft.add({ draft: saved.draft, pending: bound, items: unbound })
  return { draft: added.draft, pending: added.pending }
}

/** The draft a thread left in this browser, or `null`. */
const readDraft = (threadId: string): Saved | null => {
  const unwritten = waiting.get(threadId)
  if (unwritten !== undefined) return unwritten
  try {
    const text = globalThis.localStorage?.getItem(keyOf(threadId)) ?? null
    return text === null ? null : Option.getOrNull(Option.map(decode(text), rebind))
  } catch {
    return null
  }
}

/**
 * More than any browser keeps for a page (5 to 10 million characters): files past it are not even encoded, because the
 * draft is written on each key press and encoding a 200 MB file takes far longer than the press.
 */
const storableChars = 10 * 1024 * 1024
const storable = (saved: Saved) => saved.pending.reduce((total, file) => total + file.dataUrl.length, 0) <= storableChars

/** The words alone, without the names of the files that are not kept with them. */
const wordsOf = (saved: Saved): Saved => ({
  draft: saved.pending.reduce((text, file) => ImageDraft.remove({ draft: text, imageRef: file.imageRef }), saved.draft),
  pending: [],
})

/** Keeps `saved` for `threadId`, or forgets it when it holds nothing. */
const writeDraft = (threadId: string, saved: Saved) => {
  const key = keyOf(threadId)
  try {
    if (saved.draft === '' && saved.pending.length === 0) {
      globalThis.localStorage?.removeItem(key)
      return
    }
    globalThis.localStorage?.setItem(key, encode(storable(saved) ? saved : wordsOf(saved)))
  } catch {
    // Over the browser's quota: the text alone still fits.
    try {
      globalThis.localStorage?.setItem(key, encode(wordsOf(saved)))
    } catch {
      // Storage refused outright: the draft lives as long as this page.
    }
  }
}

/**
 * A draft past this many characters is kept once the person pauses, not on each key press: writing it whole takes longer
 * than a key press may. The page that goes (a reload, a phone's tab put away) keeps it first. The shared composer
 * forgets its own older state at the same size (`draft-sync.ts`), so words kept a moment late are never read as deleted.
 */
const largeDraft = 256 * 1024
const pauseMillis = 500

/** The large drafts not kept yet, by thread, newest words only. */
const waiting = new Map<string, Saved>()
// oxlint-disable-next-line notrecode/no-module-state -- the one timer of `waiting`, which belongs to the page as the storage does
let pause: ReturnType<typeof setTimeout> | undefined
// oxlint-disable-next-line notrecode/no-module-state -- the page's listeners are added with its first large draft
let listening = false

const keepWaiting = () => {
  clearTimeout(pause)
  for (const [threadId, saved] of waiting) writeDraft(threadId, saved)
  waiting.clear()
}

/** Keeps `saved` now, or at the next pause when it is large. */
const keepSoon = (threadId: string, saved: Saved) => {
  if (saved.draft.length <= largeDraft) {
    waiting.delete(threadId)
    writeDraft(threadId, saved)
    return
  }
  waiting.set(threadId, saved)
  clearTimeout(pause)
  pause = setTimeout(keepWaiting, pauseMillis)
  if (listening) return
  listening = true
  globalThis.addEventListener('pagehide', keepWaiting)
  globalThis.document.addEventListener('visibilitychange', keepWaiting)
}

/** What each thread last wrote, so a draw that changed nothing writes nothing. */
const written = new Map<string, Saved>()

/**
 * A new thread's first send created the thread it belongs to: the draft this browser kept for the New thread page follows
 * it. The ack then clears it under the created thread's id, so the next New thread truly starts empty (QA 2026-12-11
 * row 5: an answered first prompt came back as an unsent draft).
 */
const moveDraft = (fromThreadId: string, toThreadId: string) => {
  if (fromThreadId === toThreadId) return
  keepWaiting()
  const saved = readDraft(fromThreadId)
  // The page that moves it wrote both keys: the new thread's next draw starts from what it now holds, not from nothing.
  written.delete(fromThreadId)
  try {
    globalThis.localStorage?.removeItem(keyOf(fromThreadId))
  } catch {
    // A browser that refuses storage has no stale key to clear either.
  }
  if (saved === null) {
    written.delete(toThreadId)
    return
  }
  writeDraft(toThreadId, saved)
  written.set(toThreadId, saved)
}

/**
 * Keeps a thread's draft as a draw shows it: the view calls this on every draw, and only a draft or a file list that
 * changed since the last write reaches storage. The first draw of a thread only remembers what it found.
 */
const keepDraft = (threadId: string, draft: string, pending: Saved['pending']) => {
  const last = written.get(threadId)
  if (last !== undefined && last.draft === draft && last.pending === pending) return
  written.set(threadId, { draft, pending })
  if (last === undefined) return
  keepSoon(threadId, { draft, pending })
}

/**
 * Writes a draft the person just changed, without waiting for a draw: the page can go away (a reload, a restart) before
 * the next one, and the words and pictures typed since the last draw went with it (owner 2026-12-18).
 */
const saveDraft = (input: { readonly threadId: string; readonly draft: string; readonly pending: Saved['pending'] }) => {
  const saved = { draft: input.draft, pending: input.pending }
  written.set(input.threadId, saved)
  keepSoon(input.threadId, saved)
}

/** This browser's kept drafts: read one when a page opens, save each edit, keep it as each draw shows it, and move a new thread's. */
export const Drafts = { read: readDraft, save: saveDraft, keep: keepDraft, move: moveDraft }
