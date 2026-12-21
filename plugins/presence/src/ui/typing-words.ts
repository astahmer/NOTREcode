import type { RowWatcher } from '../contracts/views.ts'
import { Avatar } from './avatar.ts'

/**
 * Who is typing, in words (plan §8.1): "Lee is typing…", "Lee and Bea are typing…", "Several people are typing…" (Slack's
 * three steps: past two, names stop helping). A person is called by their first name, as a chat line says it; the count is
 * the server's, which may pass the faces it sent.
 */
export const typistsOf = (watchers: ReadonlyArray<RowWatcher>) => watchers.filter(watcher => watcher.typing === true)

/**
 * A person's first word, unless it would not tell them apart: a numbered name ("Guest 2") keeps its number, and two
 * typists who share a first word keep their whole names. An agent keeps its name.
 */
const firstWordOf = (watcher: RowWatcher) => {
  const label = Avatar.labelOf(watcher)
  if (watcher.agent !== null || watcher.name === null) return null
  const [first = label, ...rest] = label.split(/\s+/u)
  return rest.some(word => /^\p{N}+$/u.test(word)) ? null : first
}

const shortNamesOf = (typists: ReadonlyArray<RowWatcher>) => {
  const firsts = typists.map(firstWordOf)
  return typists.map((watcher, at) => {
    const first = firsts[at] ?? null
    const shared = first !== null && firsts.filter(other => other === first).length > 1
    return first === null || shared ? Avatar.labelOf(watcher) : first
  })
}

export const typingSentence = (typists: ReadonlyArray<RowWatcher>, count: number) => {
  const names = shortNamesOf(typists)
  if (count >= 3 || names.length < count) return 'Several people are typing…'
  if (count === 2) return `${names[0] ?? ''} and ${names[1] ?? ''} are typing…`
  return `${names[0] ?? 'Someone'} is typing…`
}
