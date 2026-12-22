import { Option, Schema } from 'effect'

/** A thread's reading place for the page that loads after a full reload (Vite's fallback, a build-skew update): the first
 * message in view and its offset, as `leftAt` keeps across a thread switch; a reader at the newest message saves nothing. */
export const ReadingPlace = Schema.Struct({ top: Schema.Number, messageId: Schema.NullOr(Schema.String), offset: Schema.Number })
export type ReadingPlace = typeof ReadingPlace.Type
export const isFollowing = (reading: ReadingPlace | null) => (reading?.top ?? 0) > -40
/** How long a reading saved before a reload can be restored; older than this, the page was left a while ago. */
export const reloadReadingTtlMs = 60_000
const Saved = Schema.Struct({ threadId: Schema.String, place: ReadingPlace, savedAt: Schema.Number })
type Saved = typeof Saved.Type
const storageKey = 'notrecode.thread-reload-scroll'
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Saved))
const encode = Schema.encodeSync(Schema.fromJsonString(Saved))
const saved = (input: { readonly threadId: string; readonly place: ReadingPlace; readonly savedAt: number }): Saved | null =>
  input.threadId !== '' && !isFollowing(input.place) ? { threadId: input.threadId, place: input.place, savedAt: input.savedAt } : null
const restored = (input: { readonly saved: Saved | null; readonly threadId: string; readonly now: number }): ReadingPlace | null => {
  if (input.saved === null || input.saved.threadId !== input.threadId) return null
  const age = input.now - input.saved.savedAt
  if (age < 0 || age >= reloadReadingTtlMs || isFollowing(input.saved.place)) return null
  return input.saved.place
}
/** Keeps `place` for the next page; at the newest message, or with no thread, clears the entry. */
const save = (input: { readonly threadId: string; readonly place: ReadingPlace; readonly savedAt: number }): void => {
  try {
    const kept = saved(input)
    if (kept === null) globalThis.sessionStorage?.removeItem(storageKey)
    else globalThis.sessionStorage?.setItem(storageKey, encode(kept))
  } catch {
    // A browser that refuses storage keeps the reading for this page only.
  }
}
/** The saved place of `threadId` when it is fresh, cleared once that thread mounts again. */
const take = (input: { readonly threadId: string; readonly now: number }): ReadingPlace | null => {
  try {
    const raw = globalThis.sessionStorage?.getItem(storageKey)
    if (raw === null || raw === undefined) return null
    const parsed = Option.getOrUndefined(decode(raw)) ?? null
    if (parsed === null || parsed.threadId === input.threadId) globalThis.sessionStorage?.removeItem(storageKey)
    return restored({ saved: parsed, threadId: input.threadId, now: input.now })
  } catch {
    return null
  }
}
export const ReloadScroll = { saved, restored, save, take }
