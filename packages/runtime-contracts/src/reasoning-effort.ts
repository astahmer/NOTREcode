import { Schema } from 'effect'

/**
 * How long a model may think, from the least to the most, as every provider names its levels: Claude Code takes `low` to
 * `max`, Codex adds `ultra` and `persistent` on some models, Vibe and OpenCode turn thinking `off` on some. The one list:
 * a model says which of these it takes (`agents.list` `modelChoices[].efforts`, `models.list` `efforts`), and a level a
 * provider adds is added here.
 */
export const reasoningEfforts = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const

export const ReasoningEffort = Schema.Literals(reasoningEfforts)
export type ReasoningEffort = typeof ReasoningEffort.Type

const labels = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'X-High',
  max: 'Max',
  ultra: 'Ultra',
  persistent: 'Persistent',
} satisfies Record<ReasoningEffort, string>

/** How most providers spell `off`: Codex's config, OpenCode's variants, Vibe's model list. */
const noThinking = 'none'

const rank = (effort: ReasoningEffort) => reasoningEfforts.indexOf(effort)

export class Efforts {
  /** The levels among `names`, least first, a provider's `none` read as `off`; a name this build does not know is left out. */
  static among(names: Iterable<string>): ReadonlyArray<ReasoningEffort> {
    const named = new Set(Array.from(names, name => (name === noThinking ? 'off' : name)))
    return reasoningEfforts.filter(effort => named.has(effort))
  }

  /**
   * The level a model that takes `supported` runs at when asked for `effort`: that one, else the highest below it, else
   * the lowest it takes. A request to think never turns thinking off: `low` on a model that takes `off` and `high` runs
   * at `high`. `undefined` when no level fits: nothing is sent and the provider decides.
   */
  static within<Level extends ReasoningEffort>(effort: ReasoningEffort, supported: ReadonlyArray<Level>): Level | undefined {
    const ordered = supported.filter(level => effort === 'off' || level !== 'off').toSorted((left, right) => rank(left) - rank(right))
    return ordered.findLast(level => rank(level) <= rank(effort)) ?? ordered[0]
  }

  /** A level as the providers that call `off` `none` spell it. */
  static providerName(effort: ReasoningEffort): string {
    return effort === 'off' ? noThinking : effort
  }

  /** A level as a person reads it. */
  static label(effort: ReasoningEffort): string {
    return labels[effort]
  }
}
