import { Option, Schema } from 'effect'
import { reloadReadingTtlMs } from './reload-scroll.ts'

const key = 'notrecode.thread-reload-island'
const Entry = Schema.Struct({ threadId: Schema.String, height: Schema.Number, width: Schema.Number, savedAt: Schema.Number })
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Entry))

const retained = (entry: typeof Entry.Type, threadId: string, width: number, now: number): number | null => {
  const age = now - entry.savedAt
  if (threadId === '' || entry.threadId !== threadId || entry.width !== width || age < 0 || age >= reloadReadingTtlMs) return null
  return Number.isFinite(entry.height) && entry.height > 0 ? entry.height : null
}

const save = (panels: Iterable<Element>, savedAt: number) => {
  try {
    for (const panel of panels) {
      const threadId = panel.getAttribute('data-thread-panel')
      const island = panel.querySelector('[data-timeline-island]')
      if (!threadId || !island?.querySelector('[data-message-id]')) continue
      const height = island.getBoundingClientRect().height
      if (height <= 0) continue
      globalThis.sessionStorage?.setItem(key, JSON.stringify({ threadId, height, width: globalThis.innerWidth, savedAt }))
      return
    }
    globalThis.sessionStorage?.removeItem(key)
  } catch {
    // Storage can be disabled. The reading place still gets its own chance to save.
  }
}

const read = (threadId: string, now: number) => {
  try {
    const entry = Option.getOrNull(decode(globalThis.sessionStorage?.getItem(key)))
    return entry === null ? null : retained(entry, threadId, globalThis.innerWidth, now)
  } catch {
    return null
  }
}

export const ReloadIsland = { read, retained, save }
