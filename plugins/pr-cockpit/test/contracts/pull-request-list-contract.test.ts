import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Result, Schema } from 'effect'
import { ForgeHost } from '../../src/domain/forge-repository.ts'
import { makePullRequestListEntry, makeRepositoryRef } from '../support/pull-request-fixtures.ts'
import { PullRequestListInput, PullRequestListOutput } from '../../src/contracts/pull-request-list-contract.ts'
import type { PullRequestListOutput as PullRequestListOutputType } from '../../src/contracts/pull-request-list-contract.ts'

// The kernel encodes every operation's input and output with `Schema.toCodecJson` (`Codecs.json` in packages/kernel).
const outputJson = Schema.toCodecJson(PullRequestListOutput)
const inputJson = Schema.toCodecJson(PullRequestListInput)

describe('prCockpit.pullRequests.list contract', () => {
  it('sends a list answer as plain JSON, dates as ISO strings, and reads it back unchanged', () => {
    const repository = makeRepositoryRef()
    const listed: PullRequestListOutputType = {
      _tag: 'Listed',
      entries: [makePullRequestListEntry({ number: 3, updatedAt: '2026-12-12T15:30:00Z' })],
      repositories: [{ repository, projects: [{ path: '/work/octo-repo', name: 'octo-repo' }], forkParent: null }],
      problems: [{ _tag: 'RateLimited', host: ForgeHost.make('github.com'), forgeName: 'GitHub', resetAt: DateTime.makeUnsafe('2026-12-13T12:00:00Z') }],
      totalCount: 1,
      hasMore: true,
      cursor: { 'github.com': 'opaque' },
      rateLimits: [],
      fetchedAt: DateTime.makeUnsafe('2026-12-13T11:00:00Z'),
      readEnds: [
        { read: 'list', repositories: [repository], end: { _tag: 'Everything' } },
        {
          read: 'reviewing',
          repositories: [repository],
          end: { _tag: 'UpdatedAt', updatedAt: DateTime.makeUnsafe('2026-12-12T15:30:00Z') },
        },
      ],
    }

    const text = JSON.stringify(Schema.encodeSync(outputJson)(listed))
    const wire: unknown = JSON.parse(text)

    expect(wire).toMatchObject({
      _tag: 'Listed',
      entries: [{ number: 3, updatedAt: '2026-12-12T15:30:00.000Z' }],
      problems: [{ _tag: 'RateLimited', resetAt: '2026-12-13T12:00:00.000Z' }],
      cursor: '{"github.com":"opaque"}',
      fetchedAt: '2026-12-13T11:00:00.000Z',
      readEnds: [
        { read: 'list', repositories: [{ host: 'github.com', owner: 'octo-org', name: 'octo-repo' }], end: { _tag: 'Everything' } },
        {
          read: 'reviewing',
          repositories: [{ host: 'github.com', owner: 'octo-org', name: 'octo-repo' }],
          end: { _tag: 'UpdatedAt', updatedAt: '2026-12-12T15:30:00.000Z' },
        },
      ],
    })
    expect(Schema.decodeUnknownSync(outputJson)(wire)).toEqual(listed)
  })

  it('takes one author and up to ten labels of any name, and refuses anything else before the list runs', () => {
    const decode = Schema.decodeUnknownSync(inputJson)
    const labels = ['area: core', 'say "hi"', 'a,b']
    for (const author of ['', '@me', 'ada', 'app/dependabot']) {
      expect(decode({ author, labels })).toEqual({ author, labels })
    }
    for (const author of ['ada repo:other/private', '@ada', 'team/ada']) {
      expect(() => decode({ author })).toThrow()
    }
    expect(() => decode({ labels: Array.from({ length: 11 }, (_, index) => `label ${index}`) })).toThrow()
  })

  it('takes an empty input, and refuses a malformed cursor before the list runs', () => {
    const decodeInput = Schema.decodeSync(inputJson)
    expect(decodeInput({})).toEqual({})
    expect(decodeInput({ cursor: '{"github.com":"opaque"}' })).toEqual({ cursor: { 'github.com': 'opaque' } })
    expect(() => decodeInput({ cursor: 'not json' })).toThrow()
    expect(() => decodeInput({ limit: 501 })).toThrow()
  })

  it('refuses the former `project` by name, rather than answering for every project', () => {
    const read = Schema.decodeUnknownResult(inputJson)
    expect(read({ projects: ['/work/octo-repo'] })).toMatchObject({ _tag: 'Success', success: { projects: ['/work/octo-repo'] } })
    expect(String(Result.getOrThrow(Result.flip(read({ project: '/work/octo-repo' }))))).toContain('`project` is now `projects`')
  })
})
