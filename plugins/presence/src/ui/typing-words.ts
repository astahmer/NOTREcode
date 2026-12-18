import type { RowWatcher } from '../contracts.ts'
import { Avatar } from './avatar.ts'

/**
 * Who is typing, in words (plan §8.1): "Lee is typing…", "Lee and Bea are typing…", "3 people are typing…". A person is
 * called by their first name, as a chat line says it; the count is the server's, which may pass the faces it sent.
 */
export const typistsOf = (watchers: ReadonlyArray<RowWatcher>) => watchers.filter(watcher => watcher.typing === true)

const shortNameOf = (watcher: RowWatcher) => {
  const label = Avatar.labelOf(watcher)
  return watcher.agent === null && watcher.name !== null ? (label.split(/\s+/u)[0] ?? label) : label
}

export const typingSentence = (typists: ReadonlyArray<RowWatcher>, count: number) => {
  const names = typists.map(shortNameOf)
  if (count >= 3 || names.length < count) return `${String(count)} people are typing…`
  if (count === 2) return `${names[0] ?? ''} and ${names[1] ?? ''} are typing…`
  return `${names[0] ?? 'Someone'} is typing…`
}
