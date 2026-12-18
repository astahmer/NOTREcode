import type { ThreadSummary } from './contracts.ts'

/** What the summary reads of one thread, already counted. */
export interface SummaryFacts {
  readonly thread: string
  /** People the thread was shared with by name (not its creator, not an invitation's guests). */
  readonly people: number
  /** Browsers signed in through the thread's live invitations. */
  readonly guests: number
  /** Live invitations nobody signed in through yet. */
  readonly invitations: number
  /** Live public pages (share links). */
  readonly publicPages: number
  /** The thread is shared with its organization by role (members enforced, visibility `shared`, an organization). */
  readonly organization: boolean
  /** The address a link opens on from outside this machine; null when there is none. */
  readonly publicOrigin: string | null
}

const counted = (count: number, one: string, many: string) => `${String(count)} ${count === 1 ? one : many}`

/**
 * The chip's line, from the most to the least open: `Reachable from the internet` when something a stranger can open (a
 * public page, an invitation, a guest) is served on a public address; else what reaches outside the owner, joined with
 * ` · `; else `Organization` when the thread is shared by role; else `Private`.
 */
export const summaryOf = (facts: SummaryFacts): ThreadSummary => {
  const parts = [
    facts.people > 0 ? counted(facts.people, 'person', 'people') : null,
    facts.guests > 0 ? counted(facts.guests, 'guest', 'guests') : null,
    facts.invitations > 0 ? counted(facts.invitations, 'invitation', 'invitations') : null,
    facts.publicPages > 0 ? counted(facts.publicPages, 'public page', 'public pages') : null,
  ].filter(part => part !== null)
  const counts = { people: facts.people, guests: facts.guests, invitations: facts.invitations, publicPages: facts.publicPages }
  const strangers = facts.guests + facts.invitations + facts.publicPages
  if (facts.publicOrigin !== null && strangers > 0)
    return { thread: facts.thread, line: 'Reachable from the internet', detail: `${parts.join(' · ')} · on ${facts.publicOrigin}`, reach: 'internet', counts }
  if (parts.length > 0)
    return { thread: facts.thread, line: parts.join(' · '), detail: facts.organization ? 'and its organization by role' : '', reach: 'shared', counts }
  if (facts.organization)
    return { thread: facts.thread, line: 'Organization', detail: 'Every member of its organization, by role', reach: 'organization', counts }
  return { thread: facts.thread, line: 'Private', detail: 'Not shared with anyone by name, link or rule', reach: 'private', counts }
}
