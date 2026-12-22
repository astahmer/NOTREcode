import { Schema } from 'effect'

/**
 * How long a model may think, from the least to the most, as every provider names its levels: Claude Code takes `low` to
 * `max`, Codex adds `ultra` and `persistent` on some models. The one list: a model says which of these it takes
 * (`agents.list` `modelChoices[].efforts`, `models.list` `efforts`), and a level a provider adds is added here.
 */
export const reasoningEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const

export const ReasoningEffort = Schema.Literals(reasoningEfforts)
export type ReasoningEffort = typeof ReasoningEffort.Type

const labels = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'X-High',
  max: 'Max',
  ultra: 'Ultra',
  persistent: 'Persistent',
} satisfies Record<ReasoningEffort, string>

const rank = (effort: ReasoningEffort) => reasoningEfforts.indexOf(effort)

export class Efforts {
  /** The levels among `names`, least first; a name this build does not know (`none`, a new level) is left out. */
  static among(names: Iterable<string>): ReadonlyArray<ReasoningEffort> {
    const named = new Set(names)
    return reasoningEfforts.filter(effort => named.has(effort))
  }

  /**
   * The level a model that takes `supported` runs at when asked for `effort`: that one, else the highest below it, else
   * the lowest it takes. `undefined` when it takes none: nothing is sent and the provider decides.
   */
  static within<Level extends ReasoningEffort>(effort: ReasoningEffort, supported: ReadonlyArray<Level>): Level | undefined {
    const ordered = supported.toSorted((left, right) => rank(left) - rank(right))
    return ordered.findLast(level => rank(level) <= rank(effort)) ?? ordered[0]
  }

  /** A level as a person reads it. */
  static label(effort: ReasoningEffort): string {
    return labels[effort]
  }
}
