import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { parsePullRequestLinkText } from '../../src/domain/pull-request-link-text.ts'

describe('parsePullRequestLinkText', () => {
  it('reads a bare number, with or without its #', () => {
    expect(parsePullRequestLinkText('42')).toEqual({ _tag: 'Number', number: 42 })
    expect(parsePullRequestLinkText('  #7 ')).toEqual({ _tag: 'Number', number: 7 })
  })

  it('reads a web address, with its host lower-cased', () => {
    expect(parsePullRequestLinkText(' https://GitHub.com/octo-org/octo-repo/pull/7/files ')).toEqual({
      _tag: 'Url',
      url: 'https://github.com/octo-org/octo-repo/pull/7/files',
      host: 'github.com',
    })
  })

  it('refuses empty text, a number that names no pull request, and anything else, saying what it takes', () => {
    const takes = 'Paste a pull request’s web address, or its number such as #42.'
    expect(parsePullRequestLinkText('   ')).toEqual({ _tag: 'Invalid', message: 'Paste a pull request’s web address, or type its number such as #42.' })
    expect(parsePullRequestLinkText('#0')).toEqual({ _tag: 'Invalid', message: 'A pull request number starts at 1.' })
    expect(parsePullRequestLinkText('fix the queue')).toEqual({ _tag: 'Invalid', message: takes })
    expect(parsePullRequestLinkText('ftp://github.com/o/r/pull/1')).toEqual({ _tag: 'Invalid', message: takes })
    expect(parsePullRequestLinkText('https://')).toEqual({ _tag: 'Invalid', message: takes })
  })
})
