import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { makePullRequestTarget } from '../support/pull-request-fixtures.ts'
import { parsePullRequestRemarkLink, parseRemarkAnchor, remarkAnchorOfUrl } from '../../src/domain/pull-request-remark-link.ts'

const target = makePullRequestTarget(7)
const base = 'https://github.com/octo-org/octo-repo/pull/7'

describe('links to pull requests and their remarks', () => {
  it('reads a plain pull request and its issue comment, review and discussion anchors', () => {
    expect(parsePullRequestRemarkLink(base)).toEqual({ target, remark: null })
    expect(parsePullRequestRemarkLink(`${base}/`)).toEqual({ target, remark: null })
    expect(parsePullRequestRemarkLink(`${base}#issuecomment-123`)).toEqual({ target, remark: 'issuecomment-123' })
    expect(parsePullRequestRemarkLink(`${base}#pullrequestreview-45`)).toEqual({ target, remark: 'pullrequestreview-45' })
    expect(parsePullRequestRemarkLink(`${base}#discussion_r67`)).toEqual({ target, remark: 'discussion_r67' })
    expect(parsePullRequestRemarkLink(`${base}/files#r89`)).toEqual({ target, remark: 'discussion_r89' })
    expect(parsePullRequestRemarkLink(`${base}/changes#r90`)).toEqual({ target, remark: 'discussion_r90' })
    expect(parsePullRequestRemarkLink('http://github.com/octo-org/octo-repo/pull/7')).toEqual({ target, remark: null })
    expect(parsePullRequestRemarkLink(`${base}?w=1`)).toEqual({ target, remark: null })
  })

  it('compares the host and names without case, and reads anchors without case', () => {
    expect(parsePullRequestRemarkLink('https://GitHub.Com/Octo-Org/Octo-Repo/pull/7#ISSUEcomment-123')).toEqual({
      target,
      remark: 'issuecomment-123',
    })
    expect(parsePullRequestRemarkLink(`${base}#Discussion_R67`)).toEqual({ target, remark: 'discussion_r67' })
    expect(parsePullRequestRemarkLink(`${base}/files#R89`)).toEqual({ target, remark: 'discussion_r89' })
  })

  it('never treats another site, lookalike host, issue, other tab or anchor as a pull request remark', () => {
    expect(parsePullRequestRemarkLink('https://gitlab.com/octo-org/octo-repo/pull/7')).toBeNull()
    expect(parsePullRequestRemarkLink('https://github.com.evil.test/octo-org/octo-repo/pull/7')).toBeNull()
    expect(parsePullRequestRemarkLink('https://evil.test/github.com/octo-org/octo-repo/pull/7')).toBeNull()
    expect(parsePullRequestRemarkLink('https://www.github.com/octo-org/octo-repo/pull/7')).toBeNull()
    expect(parsePullRequestRemarkLink('https://user@github.com/octo-org/octo-repo/pull/7')).toBeNull()
    expect(parsePullRequestRemarkLink('https://github.com:8443/octo-org/octo-repo/pull/7')).toBeNull()
    expect(parsePullRequestRemarkLink('javascript:alert(1)')).toBeNull()
    expect(parsePullRequestRemarkLink('https://github.com/octo-org/octo-repo/issues/7')).toBeNull()
    expect(parsePullRequestRemarkLink('https://github.com/octo-org/octo-repo/pull/7/commits')).toBeNull()
    expect(parsePullRequestRemarkLink('https://github.com/octo-org/octo-repo/pull/7/files')).toBeNull()
    expect(parsePullRequestRemarkLink('https://github.com/octo-org/octo-repo/pull/7/changes')).toBeNull()
    expect(parsePullRequestRemarkLink('https://github.com/octo-org/octo-repo/pull/7/files#diff-abc')).toBeNull()
    expect(parsePullRequestRemarkLink(`${base}#diff-abc`)).toBeNull()
    expect(parsePullRequestRemarkLink(`${base}#event-123`)).toBeNull()
    expect(parsePullRequestRemarkLink(`${base}#r89`)).toBeNull()
    expect(parsePullRequestRemarkLink(`${base}/files#discussion_r89`)).toBeNull()
  })

  it('refuses a broken or incomplete address', () => {
    for (const address of [
      '',
      'not a link',
      'https://github.com/octo-org/octo-repo/pull/',
      'https://github.com/octo-org/octo-repo/pull/0',
      'https://github.com/octo-org/octo-repo/pull/seven',
      'https://github.com/octo-org/octo-repo/pull/7/extra',
      'https://github.com/octo-org/pull/7',
      'https://github.com/octo-org/octo-repo/pull/7#issuecomment-',
      'https://github.com/octo-org/octo-repo/pull/7#discussion_r0',
      'https://github.com/octo-org/octo-repo/pull/7/files#r',
      'https://github.com/octo-org/octo-repo/pull/7/files#r0',
    ]) {
      expect(parsePullRequestRemarkLink(address)).toBeNull()
    }
  })

  it('recognises only the known remark anchors in a panel parameter, canonical lowercase', () => {
    expect(parseRemarkAnchor('discussion_r123')).toBe('discussion_r123')
    expect(parseRemarkAnchor('ISSUECOMMENT-4')).toBe('issuecomment-4')
    expect(parseRemarkAnchor('pullrequestreview-9')).toBe('pullrequestreview-9')
    expect(parseRemarkAnchor('r123')).toBeNull()
    expect(parseRemarkAnchor('#discussion_r123')).toBeNull()
    expect(parseRemarkAnchor('discussion_r0')).toBeNull()
    expect(parseRemarkAnchor('event-1')).toBeNull()
    expect(parseRemarkAnchor('')).toBeNull()
  })

  it('reads the anchor of a remark url, including diff line anchors', () => {
    expect(remarkAnchorOfUrl(`${base}#issuecomment-12`)).toBe('issuecomment-12')
    expect(remarkAnchorOfUrl(`${base}#pullrequestreview-34`)).toBe('pullrequestreview-34')
    expect(remarkAnchorOfUrl(`${base}#discussion_r56`)).toBe('discussion_r56')
    expect(remarkAnchorOfUrl(`${base}/files#r56`)).toBe('discussion_r56')
    expect(remarkAnchorOfUrl(`${base}/changes#r56`)).toBe('discussion_r56')
    expect(remarkAnchorOfUrl(`${base}#diff-abc`)).toBeNull()
    expect(remarkAnchorOfUrl('')).toBeNull()
  })
})
