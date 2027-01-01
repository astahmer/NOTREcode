import { assert, describe, it } from '@effect/vitest'
import type { SuggestionCandidate } from '../src/contracts.ts'
import { Ranking } from '../src/rank.ts'

const day = 86_400_000
const now = 100 * day
const options = { now, minScore: 0.35, maxLength: 80 }
const line = (text: string, at = now, count = 1): SuggestionCandidate => ({ text, reach: 'line', source: 'prompts', at, count })

describe('suggestion ranking', () => {
  it('reads the line and word before the caret, and nothing mid-line or on a blank line', () => {
    assert.deepStrictEqual(Ranking.typedAt('one\n  fix the log', 17), { line: 'fix the log', word: 'log' })
    assert.deepStrictEqual(Ranking.typedAt('fix the \nnext', 8), { line: 'fix the ', word: '' })
    assert.isNull(Ranking.typedAt('fix the log', 3))
    assert.isNull(Ranking.typedAt('fix\n', 4))
    assert.isNull(Ranking.typedAt('   ', 3))
  })

  it('prefers the recent and frequent sentence, and shows nothing below the bar', () => {
    const typed = { line: 'please run the ', word: '' }
    const old = line('please run the old suite', now - 60 * day)
    const fresh = line('please run the unit tests', now, 3)

    assert.strictEqual(Ranking.best([old, fresh], typed, options)?.text, 'unit tests')
    assert.isNull(Ranking.best([fresh], typed, { ...options, minScore: 0.99 }))
  })

  it('keeps the suggestion to its line and cuts a long one at a space', () => {
    const typed = { line: 'write ', word: '' }
    const long = line(`write ${'word '.repeat(30)}\nsecond line`)

    const text = Ranking.best([long], typed, { ...options, maxLength: 12 })?.text

    assert.strictEqual(text, 'word word')
  })

  it('matches without case and keeps the candidate’s own spelling after the typed part', () => {
    assert.strictEqual(Ranking.best([line('Fix the Login page')], { line: 'fix the l', word: 'l' }, options)?.text, 'ogin page')
  })

  it('knows the shapes of keys and tokens, and leaves plain words alone', () => {
    for (const secret of [
      'sk-abcdefghijklmnopqrstuvwx',
      'ghp_abcdefghijklmnopqrstuvwxyz0123',
      'AKIAABCDEFGHIJKLMNOP',
      'password = hunter22',
      'Authorization: Bearer abcdefghijklmnopqrstu',
      'eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0',
      'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8',
    ])
      assert.isTrue(Ranking.looksSecret(secret), secret)
    for (const plain of ['the token expiration logic', 'plugins/composer-suggest/src/contracts.ts', 'composerSuggestCandidates'])
      assert.isFalse(Ranking.looksSecret(plain), plain)
  })
})
