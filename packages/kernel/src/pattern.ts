import { Effect, Schema } from 'effect'

/**
 * A regular expression a person or an agent wrote, run in time that grows with the text only. The built-in engine tries
 * every way to match, so `(a+)+$` over thirty letters can hold the whole process; RE2 has no such pattern. What it cannot
 * do (look ahead or behind, repeat an earlier group) is refused with what to write instead.
 */

export interface PatternTest {
  /** Whether the pattern matches any part of the text. */
  readonly test: (text: string) => boolean
}

class PatternRefused extends Schema.TaggedError<PatternRefused>()('PatternRefused', { message: Schema.String, hint: Schema.String }) {}

/** Loaded with the first pattern: a start and a page without one never read it. */
const engine = Effect.promise(() => import('re2js'))

/** What the refused part is, and what to write instead: the engine names the pattern from that part on, `part` cuts it out. */
const refusals: ReadonlyArray<{ readonly part: RegExp; readonly says: string; readonly hint: string }> = [
  {
    part: /^\(\?<?[=!]/u,
    says: 'looks ahead or behind, which patterns here cannot do',
    hint: 'Write it without that part. In a filter, test it as a second condition, with `not: true` for what must be absent.',
  },
  { part: /^\\(?:[1-9]|k<[^>]*>)/u, says: 'repeats an earlier group, which patterns here cannot do', hint: 'Write the repeated text out.' },
  {
    part: /^\\p(?:\{[^}]*\})?/iu,
    says: 'is a character class name unknown here',
    hint: 'Use the short name, such as `\\p{L}` for letters or `\\p{N}` for digits.',
  },
]

/** Compiles `source`; a leading `(?i)` ignores case, as `i` in `flags` does. A refusal quotes the source as written. */
export const compilePattern = Effect.fnUntraced(function* (source: string, flags = '') {
  const { RE2JS, RE2JSSyntaxException } = yield* engine
  const prefix = flags === '' ? '' : `(?${flags})`

  return yield* Effect.try({
    try: (): PatternTest => RE2JS.compile(RE2JS.translateRegExp(prefix + source)),
    catch: cause => {
      const part = cause instanceof RE2JSSyntaxException ? (cause.input ?? source).replace(prefix, '') : source
      for (const { part: refused, says, hint } of refusals) {
        const [found] = refused.exec(part) ?? []
        if (found !== undefined) return new PatternRefused({ message: `/${source}/ cannot run: \`${found}\` ${says}`, hint })
      }
      const why = cause instanceof RE2JSSyntaxException ? `${cause.error}: \`${part}\`` : 'it is too large'

      return new PatternRefused({ message: `/${source}/ is not a valid regular expression: ${why}`, hint: 'Fix the pattern, or make it shorter.' })
    },
  })
})
