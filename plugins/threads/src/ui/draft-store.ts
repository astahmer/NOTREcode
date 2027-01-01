import { viewer } from '@notrecode/web-plugin/viewer'
import { Effect, Option, Queue, Schema, Stream } from 'effect'
import { Pending } from '@notrecode/threads/web/attachments'
import { ImageDraft } from '@notrecode/threads/web/image-draft'

/**
 * A thread's unsent draft and attached files, kept in this browser (DSH: a draft survives a thread switch and a reload).
 * One entry per thread, `new` for the New thread page; an empty draft removes its entry. A browser that refuses
 * storage, or runs out of it, keeps the draft for this page only; oversized files use a separate device record.
 */

const prefix = 'notrecode.draft.'

const Where = Schema.Struct({ mode: Schema.Literals(['folder', 'workspace']), base: Schema.String })

const Saved = Schema.Struct({
  picks: Schema.optionalKey(Schema.Struct({ project: Schema.String, where: Schema.NullOr(Where), drafted: Schema.Record(Schema.String, Schema.String) })),
  files: Schema.optionalKey(Schema.String),
  draft: Schema.String,
  pending: Schema.Array(Pending),
  /** Where the queued message this draft edits stood, so queuing it again puts it back there; null for any other draft. */
  place: Schema.NullOr(Schema.Int).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** These words were sent under `key` and the server may have them: sent again as they are, they go under it too. */
  sent: Schema.NullOr(Schema.Struct({ key: Schema.String, text: Schema.String, annotations: Schema.Array(Schema.String) })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
})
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
  return { ...saved, draft: added.draft, pending: added.pending }
}

/**
 * The draft a thread left in this browser, or `null`. An entry whose files wait in device storage lists none of them, so
 * the draw of what it read is a first draw again (`keepDraft`): compared with the earlier visit's write, it would write
 * the entry again without its device record, and its files would be cleaned away.
 */
const readDraft = (threadId: string): Saved | null => {
  const unwritten = waiting.get(threadId) ?? volatile.get(threadId)
  if (unwritten !== undefined) return unwritten
  try {
    const text = globalThis.localStorage?.getItem(keyOf(threadId)) ?? null
    const saved = text === null ? null : Option.getOrNull(Option.map(decode(text), rebind))
    if (saved?.files !== undefined) written.delete(threadId)
    return saved
  } catch {
    return null
  }
}

// Keep the synchronous copy small enough for the closed-tab index (2 MiB shared by all tabs).
const storableChars = 512 * 1024
const storable = (saved: Saved) => saved.pending.reduce((total, file) => total + file.dataUrl.length, 0) <= storableChars

const volatile = new Map<string, Saved>()
/** The device record's module did not load; `cause` keeps what the import threw. */
class DeviceStorageClosed extends Schema.TaggedError<DeviceStorageClosed>()('DeviceStorageClosed', {
  message: Schema.String,
  hint: Schema.String,
  cause: Schema.String,
}) {}
const device = Effect.tryPromise({
  try: () => import('./device-files.ts'),
  catch: cause =>
    new DeviceStorageClosed({
      message: 'Device storage could not open.',
      hint: 'Send now, or reload and attach the files again.',
      cause: String(cause),
    }),
}).pipe(
  Effect.mapError(error => `${error.message} ${error.hint}`),
  Effect.map(module => module.DeviceFiles.browser),
)
const owner = () => Option.getOrElse(viewer.participant, () => '')
const restoring = new Map<string, string>()
const generations = new Map<string, { id: string; pending: Saved['pending'] }>()
const notices = new Map<string, string>()
const listeners = new Map<string, Set<(message: string) => void>>()
const warn = (key: string, message: string) => {
  notices.set(key, message)
  for (const listener of listeners.get(key) ?? []) listener(message)
}

const reference = (key: string) => {
  try {
    const raw = globalThis.localStorage?.getItem(key)
    return raw ? Option.getOrNull(decode(raw))?.files : undefined
  } catch {
    return undefined
  }
}

const current = (id: string) => {
  const key = id.slice(0, id.lastIndexOf('#'))
  try {
    const raw = globalThis.localStorage.getItem(key)
    return raw !== null && Option.getOrNull(decode(raw))?.files === id
  } catch {
    // Refused storage is not evidence that a draft is gone.
    return true
  }
}
const clean = () =>
  Effect.runFork(
    device.pipe(
      Effect.flatMap(store => store.clean(current)),
      Effect.ignore,
    ),
  )

/** Drops the entry's reference to the device record `id`, keeping its words; an entry with no words goes. */
const forget = (key: string, id: string) => {
  try {
    const raw = globalThis.localStorage.getItem(key)
    const saved = raw === null ? null : Option.getOrNull(decode(raw))
    if (saved?.files !== id) return
    const { files: _files, ...words } = saved
    if (words.draft === '' && !words.pending.length) globalThis.localStorage.removeItem(key)
    else globalThis.localStorage.setItem(key, encode(words))
  } catch {
    // Refused storage keeps the reference: the next read says the same.
  }
}

type Restored = { readonly id: string; readonly pending: Saved['pending']; readonly notice: string }
const follow = (threadId: string) =>
  Stream.callback<Restored>(queue =>
    Effect.gen(function* () {
      const notify = (notice: string) => {
        Queue.offerUnsafe(queue, { id: '', pending: [], notice })
      }
      const group = listeners.get(threadId) ?? new Set()
      listeners.set(threadId, group)
      group.add(notify)
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          group.delete(notify)
          if (!group.size) listeners.delete(threadId)
        }),
      )
      const warning = notices.get(threadId)
      if (warning) notify(warning)
      const key = keyOf(threadId)
      const id = reference(key)
      if (id && !volatile.has(threadId) && id.startsWith(`${key}#${encodeURIComponent(owner())}:`)) {
        restoring.set(threadId, id)
        const valid = () => reference(key) === id
        yield* device.pipe(
          Effect.flatMap(store => store.read(id, valid)),
          Effect.catchTag('DraftFilesGone', gone =>
            Effect.sync(() => {
              if (!valid()) return []
              // Found nothing: the notice shows once and the entry stops naming the record, so a reload does not repeat it.
              notify(`${gone.message} ${gone.hint}`)
              forget(key, id)
              return []
            }),
          ),
          Effect.match({
            onFailure: message => {
              if (valid()) notify(message)
            },
            onSuccess: pending => {
              if (!pending.length || !valid()) return
              generations.set(threadId, { id, pending })
              Queue.offerUnsafe(queue, { id, pending, notice: '' })
            },
          }),
          Effect.ensuring(
            Effect.sync(() => {
              if (restoring.get(threadId) === id) restoring.delete(threadId)
            }),
          ),
        )
      }
      return yield* Effect.never
    }),
  )

const writeDraft = (threadId: string, saved: Saved) => {
  const key = keyOf(threadId)
  // Server-side views have no browser lifetime. Never share a page-only draft between their renders.
  if (typeof window === 'undefined') return
  const previous = generations.get(threadId)
  const old = restoring.get(threadId) ?? previous?.id ?? (saved.pending.length || saved.draft === '' ? reference(key) : undefined)
  if (!saved.pending.length || previous?.pending !== saved.pending) notices.delete(threadId)
  try {
    const storage = globalThis.localStorage
    if (!saved.pending.length) {
      // Text can change while the initial device read is in flight.
      if (saved.draft === '' && !(saved.sent && old && previous === undefined)) {
        restoring.delete(threadId)
        storage.removeItem(key)
      } else if (old && restoring.get(threadId) === old) {
        storage.setItem(key, encode({ ...saved, files: old }))
        return
      } else {
        // This page has not shown the entry's files yet (a draw before device storage gives them back after a reload):
        // they are still the draft's. Only removing files the page showed, or sending the draft, lets go of the record.
        const unshown = previous === undefined ? reference(key) : undefined
        storage.setItem(key, encode(unshown === undefined ? saved : { ...saved, files: unshown }))
        if (unshown !== undefined) return
      }
      volatile.delete(threadId)
      generations.delete(threadId)
      if (old) clean()
      return
    }
    if (previous && previous.pending === saved.pending) {
      if (reference(key) !== previous.id) return
      storage.setItem(key, encode({ ...saved, pending: [], files: previous.id }))
      if (volatile.has(threadId)) volatile.set(threadId, saved)
      return
    }
    if (storable(saved)) {
      try {
        storage.setItem(key, encode(saved))
        volatile.delete(threadId)
        generations.delete(threadId)
        if (old) clean()
        return
      } catch {
        // The small record can still fit even when the data URLs cannot.
      }
    }
    const token = globalThis.crypto.getRandomValues(new Uint32Array(4)).join('-')
    const id = `${key}#${encodeURIComponent(owner())}:${token}`
    storage.setItem(key, encode({ ...saved, pending: [], files: id }))
    generations.set(threadId, { id, pending: saved.pending })
    volatile.set(threadId, saved)
    Effect.runFork(
      device.pipe(
        Effect.flatMap(store => store.save(id, saved.pending)),
        Effect.match({
          onSuccess: () => {
            if (generations.get(threadId)?.id === id) volatile.delete(threadId)
            clean()
          },
          onFailure: message => {
            if (generations.get(threadId)?.id === id) {
              warn(threadId, message)
              clean()
            }
          },
        }),
      ),
    )
  } catch {
    volatile.set(threadId, saved)
    if (saved.pending.length) warn(threadId, 'Device storage is full or unavailable. Send now, or free space and attach the files again.')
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
  if (saved.draft.length <= largeDraft || saved.pending.length || generations.has(threadId)) {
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
 * Keeps a thread's draft as a draw shows it: the view calls this on every draw, and only a draft or a file list that
 * changed since the last write reaches storage. The first draw of a thread only remembers what it found.
 */
const keepDraft = (threadId: string, saved: Saved) => {
  const last = written.get(threadId)
  if (
    last !== undefined &&
    last.draft === saved.draft &&
    last.pending === saved.pending &&
    last.place === saved.place &&
    last.sent?.key === saved.sent?.key &&
    last.picks?.project === saved.picks?.project &&
    last.picks?.where === saved.picks?.where &&
    last.picks?.drafted === saved.picks?.drafted
  )
    return
  written.set(threadId, saved)
  if (last === undefined) return
  keepSoon(threadId, saved)
}

/**
 * Writes a draft the person just changed, without waiting for a draw: the page can go away (a reload, a restart) before
 * the next one, and the words and pictures typed since the last draw went with it (owner 2026-12-18).
 */
const saveDraft = (input: Saved & { readonly threadId: string }) => {
  const { threadId, ...saved } = input
  written.set(threadId, saved)
  keepSoon(threadId, saved)
}

/** The bytes a kept draft takes in storage, written first when it waits; `Infinity` when a reload would lose it. */
const storedBytes = (threadId: string) => {
  const draft = waiting.get(threadId)
  if (draft) {
    waiting.delete(threadId)
    writeDraft(threadId, draft)
  }
  if (volatile.has(threadId) && !reference(keyOf(threadId))) return Infinity
  const raw = globalThis.localStorage.getItem(keyOf(threadId))
  return raw === null ? Infinity : new TextEncoder().encode(raw).length
}

/** This browser's kept drafts: read one when a page opens, save each edit, and keep it as each draw shows it. */
export const Drafts = {
  Where,
  follow,
  rebind,
  current: (threadId: string, id: string) => reference(keyOf(threadId)) === id,
  storedBytes,
  read: readDraft,
  save: saveDraft,
  keep: keepDraft,
}
