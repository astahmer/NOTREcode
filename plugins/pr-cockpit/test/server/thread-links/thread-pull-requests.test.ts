import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect, Fiber, Stream } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import { ForgeSignInRequired } from '../../../src/forge/forge.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import type { InMemoryForgeOptions } from '../../support/in-memory-forge-strategy.ts'
import { makePullRequestDetail, makePullRequestTarget, makeRepositoryRef } from '../../support/pull-request-fixtures.ts'
import { makeThreadLinksTestServer } from '../../support/thread-links-test-server.ts'
import { CodeHostGuidance } from '../../../src/server/forge/code-host-guidance.ts'

const upstream = makeRepositoryRef({ owner: 'octo-org', name: 'octo-repo' })
const fork = makeRepositoryRef({ owner: 'grace', name: 'octo-repo' })
const threadId = ThreadId.make('t1')
const noProject = ThreadId.make('t2')
const created = Date.parse('2026-12-01T09:00:00Z')

const sevenUpstream = makePullRequestDetail({ number: 7, title: 'Add the merge queue', repository: upstream, updatedAt: '2026-12-13T10:00:00Z' })
const sevenInFork = makePullRequestDetail({ number: 7, title: 'A fork-only experiment', repository: fork })
const eightInFork = makePullRequestDetail({ number: 8, title: 'Fork-only fix', repository: fork })

const serverWith = (forge: Partial<InMemoryForgeOptions> = {}, origin = fork) =>
  makeThreadLinksTestServer({
    threads: [
      { id: 't1', project: '/work/octo-repo', createdAt: created, updatedAt: created },
      { id: 't2', project: null, createdAt: created, updatedAt: created },
    ],
    origins: { '/work/octo-repo': origin },
    forges: [
      makeInMemoryForgeStrategy({
        viewer: 'ada',
        forgeName: 'GitHub',
        details: [sevenUpstream, sevenInFork, eightInFork],
        forkParents: [{ fork, parent: upstream }],
        ...forge,
      }),
    ],
  })

describe('ThreadPullRequests.link', () => {
  it.effect('links a pull request from its address, read from its forge, and announces the thread on the badge feed', () =>
    Effect.gen(function* () {
      const server = yield* serverWith()
      const feed = yield* server.badges.feed.pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow

      const linked = yield* server.provideDirectory(server.threadPullRequests.link({ threadId, text: 'https://github.com/octo-org/octo-repo/pull/7/files' }))

      expect(linked).toMatchObject({
        _tag: 'Linked',
        revived: false,
        link: {
          threadId,
          pullRequest: makePullRequestTarget(7),
          source: 'manual',
          url: sevenUpstream.url,
          snapshot: { title: 'Add the merge queue', state: 'open' },
        },
      })
      const events = yield* Fiber.join(feed)
      expect(events[0]).toEqual({ _tag: 'Snapshot', badges: [] })
      expect(events[1]).toMatchObject({
        _tag: 'Changed',
        threadId,
        badge: { pullRequest: makePullRequestTarget(7), state: 'open', title: 'Add the merge queue' },
      })
    }),
  )

  it.effect('reads a bare number in the parent of the project’s fork first, then in the fork itself', () =>
    Effect.gen(function* () {
      const server = yield* serverWith()

      const seven = yield* server.provideDirectory(server.threadPullRequests.link({ threadId, text: '#7' }))
      expect(seven._tag === 'Linked' && seven.link.pullRequest.repository).toBe('octo-org/octo-repo')

      const eight = yield* server.provideDirectory(server.threadPullRequests.link({ threadId, text: '8' }))
      expect(eight._tag === 'Linked' && eight.link.pullRequest.repository).toBe('grace/octo-repo')
    }),
  )

  it.effect('says when the pull request is linked already, however it was written', () =>
    Effect.gen(function* () {
      const server = yield* serverWith({}, upstream)
      yield* server.provideDirectory(server.threadPullRequests.link({ threadId, text: 'https://github.com/Octo-Org/Octo-Repo/pull/7' }))

      const again = yield* server.provideDirectory(server.threadPullRequests.link({ threadId, text: '#7' }))
      expect(again).toMatchObject({ _tag: 'AlreadyLinked', message: '#7 in octo-org/octo-repo is already linked to this thread.' })
    }),
  )

  it.effect('refuses, in words the dialog shows, what it cannot link', () =>
    Effect.gen(function* () {
      const server = yield* serverWith()
      const link = (text: string, thread = threadId) => server.provideDirectory(server.threadPullRequests.link({ threadId: thread, text }))

      expect(yield* link('fix the queue')).toEqual({ _tag: 'InvalidText', message: 'Paste a pull request’s web address, or its number such as #42.' })
      expect(yield* link('https://gitlab.com/octo-org/octo-repo/-/merge_requests/7')).toEqual({
        _tag: 'UnsupportedHost',
        host: 'gitlab.com',
        message: 'PR Cockpit reads no forge on gitlab.com: link a pull request on github.com.',
      })
      expect(yield* link('https://github.com/octo-org/octo-repo/issues/7')).toEqual({
        _tag: 'InvalidText',
        message: 'That address is not a pull request on GitHub.',
      })
      expect(yield* link('#99')).toEqual({
        _tag: 'PullRequestNotFound',
        message: 'GitHub shows you no pull request #99 in octo-org/octo-repo or grace/octo-repo.',
      })
      expect(yield* link('#7', noProject)).toEqual({
        _tag: 'NoProjectRepository',
        message: 'This thread has no project to read #7 in: paste the pull request’s address instead.',
      })
      expect(yield* link('#7', ThreadId.make('deleted'))).toEqual({
        _tag: 'ThreadNotFound',
        message: 'NOTREcode has no thread deleted: it may have been deleted.',
      })
      expect(yield* server.store.listThreadLinks(threadId)).toEqual([])
    }),
  )

  it.effect('asks for a sign-in when the forge needs one, and links nothing', () =>
    Effect.gen(function* () {
      const host = ForgeHost.make('github.com')
      const server = yield* serverWith({
        viewer: new ForgeSignInRequired({
          host,
          reason: 'signed-out',
          message: 'No GitHub account is signed in',
          hint: 'Run `gh auth login --hostname github.com`.',
        }),
      })

      const refused = yield* server.provideDirectory(server.threadPullRequests.link({ threadId, text: 'https://github.com/octo-org/octo-repo/pull/7' }))
      expect(refused).toMatchObject({ _tag: 'SignInRequired', host: 'github.com', forgeName: 'GitHub', hint: 'Run `gh auth login --hostname github.com`.' })
    }),
  )

  it.effect('names the plugin to enable when no code host is registered, for an address and for a number', () =>
    Effect.gen(function* () {
      const server = yield* makeThreadLinksTestServer({
        threads: [{ id: 't1', project: '/work/octo-repo', createdAt: created, updatedAt: created }],
        origins: { '/work/octo-repo': upstream },
        forges: [],
      })
      const link = (text: string) => server.provideDirectory(server.threadPullRequests.link({ threadId, text }))

      expect(yield* link('https://forge.example/octo-org/octo-repo/pull/7')).toEqual({
        _tag: 'UnsupportedHost',
        host: 'forge.example',
        message: CodeHostGuidance.genericMessage,
      })
      expect(yield* link('#7')).toEqual({ _tag: 'NoProjectRepository', message: CodeHostGuidance.genericMessage })
    }),
  )
})

describe('ThreadPullRequests.list', () => {
  it.effect('lists the thread’s links, current one first, each with its forge, and the current pull request', () =>
    Effect.gen(function* () {
      const server = yield* serverWith()
      yield* server.provideDirectory(server.threadPullRequests.link({ threadId, text: '8' }))
      yield* server.provideDirectory(server.threadPullRequests.link({ threadId, text: '7' }))

      const listed = yield* server.provideDirectory(server.threadPullRequests.list(threadId))

      expect(listed._tag).toBe('Listed')
      if (listed._tag === 'Listed') {
        expect(listed.entries.map(entry => `${entry.link.pullRequest.repository}#${entry.link.pullRequest.number}`)).toEqual([
          'octo-org/octo-repo#7',
          'grace/octo-repo#8',
        ])
        expect(listed.entries[0]?.forge).toEqual({ forgeName: 'GitHub', capabilities: { actions: ['merge', 'ready'], mergeMethods: ['squash'] } })
        expect(listed.current).toEqual({ pullRequest: makePullRequestTarget(7), otherOpenCount: 1 })
        expect(listed.signIn).toEqual([])
      }
    }),
  )

  it.effect('names a forge that needs a sign-in, and answers a thread that does not exist', () =>
    Effect.gen(function* () {
      const host = ForgeHost.make('github.com')
      const server = yield* serverWith({
        viewer: new ForgeSignInRequired({ host, reason: 'signed-out', message: 'No GitHub account is signed in', hint: 'Run `gh auth login`.' }),
      })
      yield* server.store.linkManually({ threadId, pullRequest: makePullRequestTarget(7), url: sevenUpstream.url, linkedAt: DateTime.makeUnsafe(created) })

      const listed = yield* server.provideDirectory(server.threadPullRequests.list(threadId))
      expect(listed).toMatchObject({ _tag: 'Listed', signIn: [{ host: 'github.com', forgeName: 'GitHub', reason: 'signed-out' }] })

      expect(yield* server.provideDirectory(server.threadPullRequests.list(ThreadId.make('gone')))).toEqual({
        _tag: 'ThreadNotFound',
        message: 'NOTREcode has no thread gone: it may have been deleted.',
      })
    }),
  )
})

describe('ThreadPullRequests.unlink and forgetting threads', () => {
  it.effect('unlinks a link made by hand, and says when it was not linked', () =>
    Effect.gen(function* () {
      const server = yield* serverWith({}, upstream)
      yield* server.provideDirectory(server.threadPullRequests.link({ threadId, text: '#7' }))

      expect(yield* server.threadPullRequests.unlink({ threadId, pullRequest: makePullRequestTarget(7) })).toEqual({ _tag: 'Unlinked', source: 'manual' })
      expect(yield* server.threadPullRequests.unlink({ threadId, pullRequest: makePullRequestTarget(7) })).toEqual({
        _tag: 'NotLinked',
        message: '#7 in octo-org/octo-repo is not linked to this thread.',
      })
    }),
  )

  it.effect('forgets the links of a thread NOTREcode deleted, and keeps an archived thread’s', () =>
    Effect.gen(function* () {
      const server = yield* serverWith({}, upstream)
      yield* server.provideDirectory(server.threadPullRequests.link({ threadId, text: '#7' }))
      yield* server.store.linkManually({
        threadId: noProject,
        pullRequest: makePullRequestTarget(7),
        url: sevenUpstream.url,
        linkedAt: DateTime.makeUnsafe(created),
      })
      server.threadKernel.upsertThread({ id: 't2', project: null, createdAt: created, updatedAt: created, archivedAt: created })
      server.threadKernel.purgeThread('t1')

      expect(yield* server.provideDirectory(server.threadPullRequests.forgetDeletedThreads)).toEqual([threadId])
      expect(yield* server.store.linkedThreadIds).toEqual([noProject])

      yield* server.threadPullRequests.forgetThread(noProject)
      expect(yield* server.store.linkedThreadIds).toEqual([])
    }),
  )
})

const at = (time: string) => DateTime.makeUnsafe(`2026-12-13T${time}:00Z`)

describe('ThreadPullRequests.linkedThreads', () => {
  it.effect('names the threads linking a pull request, most recently linked first, leaving out dismissed links and archived or deleted threads', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({ viewer: 'ada', forgeName: 'GitHub', details: [sevenUpstream] })
      const threads = ['t1', 't2', 't3', 't4', 't5'].map((id, index) => ({
        id,
        title: `Thread ${index + 1}`,
        project: '/work/octo-repo',
        createdAt: created,
        updatedAt: created,
        archivedAt: id === 't4' ? created : null,
      }))
      const server = yield* makeThreadLinksTestServer({ threads, origins: { '/work/octo-repo': upstream }, forges: [forge] })
      const link = (id: string, time: string) =>
        server.store.linkManually({ threadId: ThreadId.make(id), pullRequest: makePullRequestTarget(7), url: 'https://x', linkedAt: at(time) })
      yield* link('t1', '09:00')
      yield* link('t2', '11:00')
      yield* server.store.linkFromBranch({ threadId: ThreadId.make('t3'), pullRequest: makePullRequestTarget(7), url: 'https://x', linkedAt: at('12:00') })
      yield* server.store.unlink(ThreadId.make('t3'), makePullRequestTarget(7))
      yield* link('t4', '13:00')
      yield* link('t5', '14:00')
      server.threadKernel.purgeThread('t5')

      const answer = yield* server.provideDirectory(server.threadPullRequests.linkedThreads(makePullRequestTarget(7)))

      expect(answer.threads.map(thread => [thread.threadId, thread.title, thread.linkedAt.epochMilliseconds])).toEqual([
        ['t2', 'Thread 2', at('11:00').epochMilliseconds],
        ['t1', 'Thread 1', at('09:00').epochMilliseconds],
      ])
    }),
  )
})
