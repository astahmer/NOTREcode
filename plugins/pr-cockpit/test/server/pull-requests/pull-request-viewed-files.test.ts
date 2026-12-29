import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import type { InMemoryForgeOptions } from '../../support/in-memory-forge-strategy.ts'
import { makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { ForgeRegistry, makeForgeRegistry } from '../../../src/server/forge/forge-registry.ts'
import { ForgeRequestFailed, ForgeSignInRequired } from '../../../src/server/forge/forge-strategy.ts'
import { makePullRequestViewedFiles } from '../../../src/server/pull-requests/pull-request-viewed-files.ts'

const target = makePullRequestTarget(7)
const head = 'f3c2a1b0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4'
const pushed = '9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d'

const serverWith = (forgeOptions: Partial<InMemoryForgeOptions> = {}) =>
  Effect.gen(function* () {
    const forge = makeInMemoryForgeStrategy({
      viewer: 'ada',
      forgeName: 'GitHub',
      details: [makePullRequestDetail({ number: 7, headSha: head })],
      ...forgeOptions,
    })
    const service = yield* makePullRequestViewedFiles.pipe(Effect.provideService(ForgeRegistry, makeForgeRegistry([forge.strategy])))

    return { forge, service }
  })

describe('PullRequestViewedFiles.viewedFiles', () => {
  it.effect('answers the head, the states by path and the time of the read, without sharing the answer', () =>
    Effect.gen(function* () {
      const { service, forge } = yield* serverWith({
        viewedFiles: [{ pullRequest: target, states: { 'src/a.ts': 'viewed', 'src/b.ts': 'changed-since-viewed' } }],
      })

      const first = yield* service.viewedFiles(target)
      const second = yield* service.viewedFiles(target)

      expect(first).toMatchObject({
        _tag: 'Found',
        viewedFiles: { headSha: head, states: { 'src/a.ts': 'viewed', 'src/b.ts': 'changed-since-viewed' }, truncated: false },
      })
      expect(first).toHaveProperty('fetchedAt')
      expect(second).toMatchObject({ _tag: 'Found', viewedFiles: { headSha: head } })
      expect(forge.viewedFilesReads()).toHaveLength(2)
    }),
  )

  it.effect('reads the first three pages of viewed states, then only the one page after the cursor', () =>
    Effect.gen(function* () {
      const states = Object.fromEntries(Array.from({ length: 430 }, (_, index) => [`f${index}.ts`, index < 2 ? 'viewed' : 'unviewed'] as const))
      const { service, forge } = yield* serverWith({ viewedFiles: [{ pullRequest: target, states }] })

      const first = yield* service.viewedFiles(target)
      expect(first).toMatchObject({ _tag: 'Found', viewedFiles: { headSha: head, truncated: true, nextCursor: '300' } })
      if (first._tag !== 'Found') {
        throw new Error('expected found')
      }
      expect(Object.keys(first.viewedFiles.states)).toHaveLength(300)

      const second = yield* service.viewedFiles({ ...target, after: first.viewedFiles.nextCursor! })
      expect(second).toMatchObject({ _tag: 'Found', viewedFiles: { headSha: head, truncated: true, nextCursor: '400' } })
      if (second._tag !== 'Found') {
        throw new Error('expected found')
      }
      expect(Object.keys(second.viewedFiles.states)).toHaveLength(100)
      expect(Object.keys(second.viewedFiles.states)).toContain('f399.ts')

      const third = yield* service.viewedFiles({ ...target, after: second.viewedFiles.nextCursor! })
      expect(third).toMatchObject({ _tag: 'Found', viewedFiles: { headSha: head, truncated: false } })
      if (third._tag !== 'Found') {
        throw new Error('expected found')
      }
      expect(Object.keys(third.viewedFiles.states)).toHaveLength(30)
      expect('nextCursor' in third.viewedFiles).toBe(false)
      expect(forge.viewedFilesReads()).toHaveLength(3)
    }),
  )

  it.effect('answers unsupported host, not found, sign-in and forge failures as read outcomes', () =>
    Effect.gen(function* () {
      const { service } = yield* serverWith()
      const host = ForgeHost.make('github.com')

      expect(yield* service.viewedFiles(PullRequestTarget.make({ ...target, host: ForgeHost.make('git.example.com') }))).toEqual({
        _tag: 'UnsupportedHost',
        host: ForgeHost.make('git.example.com'),
        message: 'No forge PR Cockpit knows serves git.example.com',
      })
      expect((yield* service.viewedFiles(makePullRequestTarget(99)))._tag).toBe('NotFound')

      const signedOut = yield* serverWith({
        viewer: new ForgeSignInRequired({ host, reason: 'signed-out', message: 'No GitHub account is signed in', hint: 'Run `gh auth login`.' }),
      })
      expect(yield* signedOut.service.viewedFiles(target)).toEqual({
        _tag: 'SignInRequired',
        host,
        forgeName: 'GitHub',
        reason: 'signed-out',
        message: 'No GitHub account is signed in',
        hint: 'Run `gh auth login`.',
      })

      const broken = yield* serverWith({ viewer: new ForgeRequestFailed({ host, message: 'GitHub did not answer' }) })
      expect(yield* broken.service.viewedFiles(target)).toEqual({
        _tag: 'ForgeRequestFailed',
        host,
        forgeName: 'GitHub',
        message: 'GitHub did not answer',
      })
    }),
  )
})

describe('PullRequestViewedFiles.setFileViewed', () => {
  it.effect('marks and unmarks a file, answers head moved and keeps the states after a write', () =>
    Effect.gen(function* () {
      const { service, forge } = yield* serverWith({
        viewedFiles: [{ pullRequest: target, states: { 'src/a.ts': 'unviewed', 'src/b.ts': 'viewed' } }],
      })

      expect(yield* service.setFileViewed({ pullRequest: target, path: 'src/a.ts', viewed: true, expectedHeadSha: head })).toEqual({
        _tag: 'Done',
      })
      expect(yield* service.viewedFiles(target)).toMatchObject({
        _tag: 'Found',
        viewedFiles: { states: { 'src/a.ts': 'viewed', 'src/b.ts': 'viewed' } },
      })

      expect(yield* service.setFileViewed({ pullRequest: target, path: 'src/b.ts', viewed: false, expectedHeadSha: head })).toEqual({
        _tag: 'Done',
      })
      expect(yield* service.viewedFiles(target)).toMatchObject({
        _tag: 'Found',
        viewedFiles: { states: { 'src/a.ts': 'viewed' } },
      })

      forge.updateDetail(makePullRequestDetail({ number: 7, headSha: pushed }))
      expect(yield* service.setFileViewed({ pullRequest: target, path: 'src/a.ts', viewed: true, expectedHeadSha: head })).toEqual({
        _tag: 'HeadMoved',
        headSha: pushed,
      })
    }),
  )

  it.effect('answers refused writes, missing pull requests and unsupported hosts as write outcomes', () =>
    Effect.gen(function* () {
      const { service } = yield* serverWith({ viewedFileWriteRefusal: 'In-memory forge: the viewer may not mark files as viewed' })
      expect(yield* service.setFileViewed({ pullRequest: target, path: 'src/a.ts', viewed: true, expectedHeadSha: head })).toEqual({
        _tag: 'NotPermitted',
        message: 'In-memory forge: the viewer may not mark files as viewed',
      })
      expect((yield* service.setFileViewed({ pullRequest: makePullRequestTarget(99), path: 'src/a.ts', viewed: true, expectedHeadSha: head }))._tag).toBe(
        'NotFound',
      )
      expect(
        yield* service.setFileViewed({
          pullRequest: PullRequestTarget.make({ ...target, host: ForgeHost.make('git.example.com') }),
          path: 'src/a.ts',
          viewed: true,
          expectedHeadSha: head,
        }),
      ).toMatchObject({ _tag: 'UnsupportedHost', host: 'git.example.com' })
    }),
  )
})
