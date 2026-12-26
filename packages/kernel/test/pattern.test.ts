import { assert, describe, it } from '@effect/vitest'
import { compilePattern } from '@notrecode/kernel/pattern'
import { Effect } from 'effect'

/** What a person or an agent may write as a pattern, and what a refused one says to write instead. */
const matches = (source: string, text: string) => Effect.map(compilePattern(source), pattern => pattern.test(text))

describe('patterns', () => {
  it.effect('reads the everyday JavaScript forms, matching any part of the text', () =>
    Effect.gen(function* () {
      const held = [
        ['^(feat|fix)(\\(.+\\))?:', 'fix(web): x'],
        ['(?<kind>feat|fix)', 'a feat'],
        ['\\bred\\b', 'main is red now'],
        ['(?i)REFUSED', 'was refused'],
        ['\\u0041\\s\\d{2,3}', 'xA\u00a0123'],
        ['\\p{L}+', 'é'],
        ['a.*?c', 'abc'],
      ] as const
      for (const [source, text] of held) assert.isTrue(yield* matches(source, text), source)
      assert.isFalse(yield* matches('^REFUSED$', 'refused'))
    }),
  )

  it.effect('a refused pattern names the part and what to write instead', () =>
    Effect.gen(function* () {
      const refused = [
        ['^(?!draft).*', '/^(?!draft).*/ cannot run: `(?!` looks ahead or behind', '`not: true`'],
        ['(?<=v)\\d+', '`(?<=` looks ahead or behind', '`not: true`'],
        ['(a)\\1b', '`\\1` repeats an earlier group', 'Write the repeated text out.'],
        ['(?<x>a)\\k<x>b', '`\\k<x>` repeats an earlier group', 'Write the repeated text out.'],
        ['\\p{Lettre}+', '`\\p{Lettre}` is a character class name unknown here', '`\\p{L}`'],
        ['(', '/(/ is not a valid regular expression', 'Fix the pattern'],
        ['(?:a{1000}){1000}', 'is not a valid regular expression', 'make it shorter'],
      ] as const
      for (const [source, message, hint] of refused) {
        const error = yield* Effect.flip(compilePattern(source))
        assert.include(error.message, message, source)
        assert.include(error.hint, hint, source)
      }
    }),
  )
})
