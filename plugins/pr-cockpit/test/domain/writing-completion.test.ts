import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import {
  completionWordAt,
  gitHubReferenceSearchQuery,
  localMentionSuggestions,
  matchesMention,
  referenceNumberFor,
  withoutGitHubSearchSyntax,
} from '../../src/domain/writing-completion.ts'

const after = (text: string, marker: string) => {
  const index = text.indexOf(marker)
  if (index === -1) {
    throw new Error(`missing ${marker} in ${text}`)
  }
  return index + marker.length
}

describe('completionWordAt', () => {
  const cases: ReadonlyArray<readonly [string, string, number, unknown]> = [
    ['an @ at the start', '@', after('@', '@'), { kind: 'mention', start: 0, wordEnd: 1, queryBeforeCaret: '' }],
    ['a mention login', '@gr', after('@gr', '@gr'), { kind: 'mention', start: 0, wordEnd: 3, queryBeforeCaret: 'gr' }],
    ['a mention after a space', 'hello @gr', after('hello @gr', '@gr'), { kind: 'mention', start: 6, wordEnd: 9, queryBeforeCaret: 'gr' }],
    [
      'a mention in the middle of a word with text after the caret',
      'hello @grace world',
      after('hello @grace', '@gr'),
      { kind: 'mention', start: 6, wordEnd: 12, queryBeforeCaret: 'gr' },
    ],
    ['a mention after an opening parenthesis', '(@gr', after('(@gr', '@gr'), { kind: 'mention', start: 1, wordEnd: 4, queryBeforeCaret: 'gr' }],
    ['a mention after an opening brace and quote', '{"@gr', after('{"@gr', '@gr'), { kind: 'mention', start: 2, wordEnd: 5, queryBeforeCaret: 'gr' }],
    ['a reference after an opening bracket', '[#12]', after('[#12]', '#12'), { kind: 'reference', start: 1, wordEnd: 4, queryBeforeCaret: '12' }],
    ['a reference on a new line', '\n#9', after('\n#9', '#9'), { kind: 'reference', start: 1, wordEnd: 3, queryBeforeCaret: '9' }],
    ['a reference with a hyphen', '#retry-cap', after('#retry-cap', '#retry-cap'), { kind: 'reference', start: 0, wordEnd: 10, queryBeforeCaret: 'retry-cap' }],
    ['an e-mail address', 'foo@bar', after('foo@bar', '@bar'), null],
    ['a URL mention', 'https://example.test/@user', after('https://example.test/@user', '@user'), null],
    ['after a full stop', 'done.@gr', after('done.@gr', '@gr'), null],
    ['a plain word', 'hello', after('hello', 'hello'), null],
    ['inside inline code', 'use `@gr`', after('use `@gr`', '@gr'), null],
    ['after inline code', 'use `x` @gr', after('use `x` @gr', '@gr'), { kind: 'mention', start: 8, wordEnd: 11, queryBeforeCaret: 'gr' }],
    ['inside a fenced block', '```ts\nconst x = "@gr"\n```\n@li', after('```ts\nconst x = "@gr"', '@gr'), null],
    [
      'after a closed fenced block',
      '```ts\nconst x = "@gr"\n```\n@li',
      after('```ts\nconst x = "@gr"\n```\n@li', '@li'),
      {
        kind: 'mention',
        start: after('```ts\nconst x = "@gr"\n```\n@li', '@li') - 3,
        wordEnd: after('```ts\nconst x = "@gr"\n```\n@li', '@li'),
        queryBeforeCaret: 'li',
      },
    ],
    ['inside a tilde fence', '~~~\n@gr\n~~~', after('~~~\n@gr', '@gr'), null],
    ['on an opening fence line', '```@gr', after('```@gr', '@gr'), null],
    ['a word of only a sign', 'hello #', after('hello #', '#'), { kind: 'reference', start: 6, wordEnd: 7, queryBeforeCaret: '' }],
  ]

  it('finds the mention or reference word at the caret only at a word boundary outside code', () => {
    for (const [label, text, caret, expected] of cases) {
      expect(completionWordAt(text, caret), label).toEqual(expected)
    }
  })

  it('clamps the caret to the text', () => {
    expect(completionWordAt('@gr', -5)).toBeNull()
    expect(completionWordAt('@gr', 99)).toEqual({ kind: 'mention', start: 0, wordEnd: 3, queryBeforeCaret: 'gr' })
  })
})

describe('withoutGitHubSearchSyntax and reference search queries', () => {
  it('removes quotes, backslashes, colons and control characters and collapses spaces', () => {
    expect(withoutGitHubSearchSyntax('  fix "retry" is:pr\\draft\nnow  ')).toBe('fix retry is pr draft now')
    expect(withoutGitHubSearchSyntax('"unclosed OR repo:evil/x')).toBe('unclosed OR repo evil/x')
    expect(withoutGitHubSearchSyntax('  \n\t ')).toBe('')
  })

  it('quotes a title search and never lets it add qualifiers', () => {
    expect(gitHubReferenceSearchQuery('acme/demo', '')).toBe('repo:acme/demo sort:updated-desc')
    expect(gitHubReferenceSearchQuery('acme/demo', '   ')).toBe('repo:acme/demo sort:updated-desc')
    expect(gitHubReferenceSearchQuery('acme/demo', 'retry cap')).toBe('repo:acme/demo in:title "retry cap"')
    expect(gitHubReferenceSearchQuery('acme/demo', 'Retry "cap": draft\\')).toBe('repo:acme/demo in:title "Retry cap draft"')
    expect(gitHubReferenceSearchQuery('acme/demo', '123')).toBe('repo:acme/demo in:title "123"')
  })

  it('reads a positive reference number only from digits that fit an issue number', () => {
    expect(referenceNumberFor('123')).toBe(123)
    expect(referenceNumberFor(' 42 ')).toBe(42)
    expect(referenceNumberFor('007')).toBe(7)
    expect(referenceNumberFor('2147483647')).toBe(2_147_483_647)
    expect(referenceNumberFor('2147483648')).toBeNull()
    expect(referenceNumberFor('99999999999999999999')).toBeNull()
    expect(referenceNumberFor('0')).toBeNull()
    expect(referenceNumberFor('-1')).toBeNull()
    expect(referenceNumberFor('1e3')).toBeNull()
    expect(referenceNumberFor('abc')).toBeNull()
  })
})

describe('mention and reference matching', () => {
  it('matches a mention by login or display name, case-insensitively', () => {
    const grace = { login: 'grace', name: 'Grace Hopper' }
    expect(matchesMention(grace, '')).toBe(true)
    expect(matchesMention(grace, 'GRA')).toBe(true)
    expect(matchesMention(grace, 'hopper')).toBe(true)
    expect(matchesMention(grace, 'linus')).toBe(false)
    expect(matchesMention({ login: 'dependabot', name: null }, 'bot')).toBe(true)
  })

  it('puts the pull request author first and the people already in the conversation after, once each', () => {
    const people = localMentionSuggestions(
      { login: 'grace' },
      {
        comments: [{ author: { login: 'ada' } }, { author: { login: 'Grace' } }, { author: { login: 'ada' } }, { author: null }],
        reviews: [{ author: { login: 'linus' } }, { author: { login: 'ada' } }],
        threads: [{ comments: [{ author: { login: 'katherine' } }, { author: { login: 'grace' } }] }, { comments: [{ author: { login: 'linus' } }] }],
      },
    )
    expect(people).toEqual([
      { login: 'grace', name: null },
      { login: 'ada', name: null },
      { login: 'linus', name: null },
      { login: 'katherine', name: null },
    ])
  })

  it('offers only the author when no conversation is loaded', () => {
    expect(localMentionSuggestions({ login: 'grace' }, null)).toEqual([{ login: 'grace', name: null }])
    expect(localMentionSuggestions(null, null)).toEqual([])
  })
})
