import { Option, Schema } from 'effect'
import { PullRequestRefused } from '../pull-request-contracts.ts'
import type { PullRequestRow } from '../repository-pull-request-contracts.ts'

/**
 * What the pull request tab and detail panel share: a read's refusal shape, the problem shape a failed read shows, the
 * forge link's words and the one phrasing of a pull request's review state and checks. The refusal block itself is the
 * shared `Refusal` of `@notrecode/web-plugin/refusal`.
 */

const PullRequestRefusal = Schema.Struct({ message: Schema.String, hint: Schema.String, reason: PullRequestRefused.fields.reason })
type PullRequestRefusal = typeof PullRequestRefusal.Type

/** `quiet`: a fact about the folder (no repository, no remote), said without the look of a fault. */
const Problem = Schema.Struct({ message: Schema.String, hint: Schema.String, quiet: Schema.optionalKey(Schema.Boolean) })

/** What the review decision says, never whose review is missing (`REVIEW_REQUIRED` names no person). */
const reviewNote = (row: PullRequestRow): string => {
  if (row.reviewDecision === 'REVIEW_REQUIRED') return ', review required'
  if (row.reviewDecision === 'CHANGES_REQUESTED') return ', changes requested'
  if (row.reviewDecision === 'APPROVED') return ', approved'
  return ''
}

/** The refusal decoder, checks line and forge link label the two pull request views share. */
export class PullRequestUi {
  /** Why one read failed, in the page's words, with the next step when the operation named one. */
  static readonly Problem = Problem

  /** The refusal shape an operation answers, or none when the failure is something else. */
  static readonly refusalOf = (error: unknown): Option.Option<PullRequestRefusal> => Schema.decodeUnknownOption(PullRequestRefusal)(error)

  /** The checks rollup and the review state in one line; unknown is said, never read as none. */
  static readonly checksText = (row: PullRequestRow): string => {
    const note = reviewNote(row)
    if (row.checks === 'passing') return `Checks pass${note}`
    if (row.checks === 'failing')
      return `${row.failingChecks.length > 0 ? `${row.failingChecks.length} failing check${row.failingChecks.length === 1 ? '' : 's'}: ${row.failingChecks.join(', ')}` : 'Checks failing'}${note}`
    if (row.checks === 'pending') return `Checks running${note}`
    if (row.checks === 'none') return `No checks${note}`

    return `Checks unknown${note}`
  }

  /** The forge in a sentence: its name when the host is one of the two public ones, else the host, else "The forge". */
  static readonly forgeName = (url: string): string => {
    try {
      const host = new URL(url).hostname
      if (host === 'github.com') return 'GitHub'
      return host === 'gitlab.com' ? 'GitLab' : host || 'The forge'
    } catch {
      return 'The forge'
    }
  }

  /** The forge link's words, named by the pull request URL's own host, else its forge without a host to name. */
  static readonly forgeLinkLabel = (url: string): string => {
    try {
      const host = new URL(url).hostname
      return host === '' ? 'Open on its forge' : `Open on ${host}`
    } catch {
      return 'Open on its forge'
    }
  }
}
