import type { AccessEntry, ThreadAccess } from './contracts.ts'

/**
 * Who a thread reaches, in words (multiplayer D74): the one place the composer chip, the header chip and the thread
 * row take their audience text from, so the three never disagree.
 *
 * - `rule`: a project rule shared it with one or more teams: "Backend · via project rule".
 * - `private`: only its creator, the people it was shared with by hand, and the organization's owners and admins.
 * - `organization`: shared with every member of its organization, the default for a thread with no rule.
 * - `local`: no organization exists, so nobody else reaches it; the chips draw nothing.
 */
type AudienceKind = 'rule' | 'private' | 'organization' | 'local'

export interface Audience {
  readonly kind: AudienceKind
  /** The teams a project rule shared it with, by name (the id when the name is unknown). */
  readonly teams: ReadonlyArray<string>
  /** The header chip: "Backend · via project rule", "Private", "Organization". Empty for `local`. */
  readonly label: string
  /** The composer line before the first message: "Shared with Backend", "Private", "Shared with Acme". */
  readonly composer: string
  /** The thread row's badge: "via project rule" for a rule, empty otherwise so rows stay quiet. */
  readonly row: string
  /** One sentence for a tooltip or a screen reader. */
  readonly detail: string
}

type AccessView = Pick<ThreadAccess, 'visibility' | 'enforced'> & Partial<Pick<ThreadAccess, 'entries' | 'org' | 'keptPrivate'>>

const list = (names: ReadonlyArray<string>) => (names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`)

/** What a project rule's share says: the teams it named, and the words for them. */
export class RuleShare {
  /** The teams a project rule shared a thread with, by name. */
  static readonly teams = (entries: ReadonlyArray<AccessEntry>): ReadonlyArray<string> => [
    ...new Set(entries.filter(entry => entry.source === 'project-rule').map(entry => entry.name ?? entry.org ?? entry.subject)),
  ]

  static readonly audience = (teams: ReadonlyArray<string>): Audience => ({
    kind: 'rule',
    teams,
    label: `${teams.join(', ')} · via project rule`,
    composer: `Shared with ${teams.join(', ')}`,
    row: 'via project rule',
    detail: `A project rule shares this thread with ${list(teams)}. Keep private takes it back; it is never re-added.`,
  })
}

export const audienceLabel = (access: AccessView): Audience => {
  if (!access.enforced)
    return { kind: 'local', teams: [], label: '', composer: '', row: '', detail: 'No organization exists, so only this installation reaches this thread.' }
  const entries = access.entries ?? []
  const teams = RuleShare.teams(entries)
  if (teams.length > 0) return RuleShare.audience(teams)
  if (access.visibility === 'private')
    return {
      kind: 'private',
      teams: [],
      label: 'Private',
      composer: 'Private',
      row: '',
      detail:
        access.keptPrivate === true
          ? 'Kept private: project rules will not share this thread again.'
          : 'Only its creator and the people it is shared with reach this thread.',
    }
  const home = entries.find(entry => entry.source === 'organization')
  const name = home?.name ?? home?.org ?? access.org ?? undefined
  return {
    kind: 'organization',
    teams: [],
    label: 'Organization',
    composer: name === undefined ? 'Organization' : `Shared with ${name}`,
    row: '',
    detail: `Every member of ${name ?? 'the organization'} reaches this thread, as their role allows.`,
  }
}
