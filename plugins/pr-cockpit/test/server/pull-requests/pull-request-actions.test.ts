import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import type { InMemoryForgeOptions, InMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import { makePullRequestDetail, makePullRequestListEntry, makePullRequestTarget, makeRepositoryRef } from '../../support/pull-request-fixtures.ts'
import { ProjectDirectory } from '../../../src/server/projects/project-directory.ts'
import type { PullRequestDetailOverrides } from '../../support/pull-request-fixtures.ts'
import { makeThreadLinksTestServer } from '../../support/thread-links-test-server.ts'
import { ForgeRequestFailed, ForgeSignInRequired } from '../../../src/server/forge/forge-strategy.ts'

const target = makePullRequestTarget(7)
const head = 'f3c2a1b0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4'
const pushed = '9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d'
const threadId = ThreadId.make('t1')
const created = Date.parse('2026-12-01T09:00:00Z')

const squash = PullRequestAction.cases.merge.make({ method: 'squash', expectedHeadSha: head })
const ready = PullRequestAction.cases.ready.make({})
const close = PullRequestAction.cases.close.make({})
const reopen = PullRequestAction.cases.reopen.make({})

const sevenWith = (overrides: PullRequestDetailOverrides = {}) =>
  makePullRequestDetail({ number: 7, title: 'Add the merge queue', headSha: head, updatedAt: '2026-12-13T10:00:00Z', ...overrides })

const serverWith = (forgeOptions: Partial<InMemoryForgeOptions> = {}, options: { readonly linked?: boolean } = {}) =>
  Effect.gen(function* () {
    const forge = makeInMemoryForgeStrategy({
      viewer: 'ada',
      forgeName: 'GitHub',
      details: [sevenWith()],
      pullRequests: [makePullRequestListEntry({ number: 7, title: 'Add the merge queue' })],
      ...forgeOptions,
    })
    const server = yield* makeThreadLinksTestServer({
      threads: [{ id: 't1', title: 'Queue merges', project: '/work/octo-repo', createdAt: created, updatedAt: created }],
      origins: { '/work/octo-repo': makeRepositoryRef() },
      forges: [forge],
    })
    if (options.linked !== false) {
      yield* server.provideDirectory(server.threadPullRequests.link({ threadId, text: '#7' }))
    }

    return { server, forge }
  })

const nextSignals = (server: Effect.Success<ReturnType<typeof serverWith>>['server'], count: number) =>
  Effect.gen(function* () {
    const follower = yield* server.refetchSignals.signals.pipe(Stream.take(count), Stream.runCollect, Effect.forkScoped)
    yield* Effect.yieldNow

    return follower
  })

const push = (forge: InMemoryForgeStrategy, overrides: PullRequestDetailOverrides = {}) => forge.updateDetail(sevenWith({ headSha: pushed, ...overrides }))

describe('PullRequestActions.run', () => {
  it.effect('merges with the method and the head commit the person saw, then tells every open view and refreshes the thread links', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith()
      const feed = yield* server.badges.feed.pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped)
      const signals = yield* nextSignals(server, 1)
      yield* Effect.yieldNow

      const listPullRequests = server.pullRequestList
        .list({})
        .pipe(
          Effect.provideService(
            ProjectDirectory,
            ProjectDirectory.of({ listProjects: Effect.succeed({ projects: [{ path: '/work/octo-repo', name: 'octo-repo' }], workingFolders: [] }) }),
          ),
        )
      yield* listPullRequests
      const searchesBefore = forge.searches().length

      const outcome = yield* server.actions.run({ pullRequest: target, action: squash })

      expect(outcome).toEqual({ _tag: 'Done' })
      expect(forge.actionRuns()).toEqual([{ pullRequest: target, action: squash }])
      yield* listPullRequests
      expect(forge.searches().length).toBeGreaterThan(searchesBefore)
      expect((yield* Fiber.join(signals)).map(signal => [signal.reason, signal.pullRequest])).toEqual([['invalidated', target]])
      const events = yield* Fiber.join(feed)
      expect(events[1]).toMatchObject({ _tag: 'Changed', threadId, badge: { state: 'merged' } })
      const [link] = yield* server.store.listThreadLinks(threadId)
      expect(link?.snapshot).toMatchObject({ state: 'merged' })
    }),
  )

  it.effect('reads the pull request fresh from the forge first, whatever detail is shared', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith()
      forge.updateDetail(
        sevenWith({
          merge: { status: 'clean', allowedMergeMethods: ['squash'], defaultMergeMethod: 'squash', viewerPermissions: ['ready'], autoMergeAllowed: true },
        }),
      )

      const outcome = yield* server.actions.run({ pullRequest: target, action: squash })

      expect(outcome).toEqual({ _tag: 'NotPermitted', message: 'Your GitHub permissions do not let you merge #7.' })
      expect(forge.actionRuns()).toEqual([])
    }),
  )

  it.effect('refuses, without asking the forge, an action the forge cannot run or a method the repository does not allow', () =>
    Effect.gen(function* () {
      const readyOnly = yield* serverWith({ capabilities: { actions: ['ready'], mergeMethods: ['squash'] } }, { linked: false })
      expect(yield* readyOnly.server.actions.run({ pullRequest: target, action: squash })).toEqual({
        _tag: 'NotPermitted',
        message: 'GitHub cannot merge a pull request from PR Cockpit.',
      })

      const { server, forge } = yield* serverWith(
        { capabilities: { actions: ['merge', 'ready'], mergeMethods: ['merge', 'squash', 'rebase'] } },
        { linked: false },
      )
      const mergeCommit = PullRequestAction.cases.merge.make({ method: 'merge', expectedHeadSha: head })
      expect(yield* server.actions.run({ pullRequest: target, action: mergeCommit })).toEqual({
        _tag: 'NotPermitted',
        message: 'This repository does not allow merge commits: use squash or rebase.',
      })
      expect([...readyOnly.forge.actionRuns(), ...forge.actionRuns()]).toEqual([])
    }),
  )

  it.effect('answers the new head when commits were pushed since the person looked, merging nothing', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith()
      push(forge)

      expect(yield* server.actions.run({ pullRequest: target, action: squash })).toEqual({ _tag: 'HeadMoved', headSha: pushed })
      expect(forge.actionRuns()).toEqual([])
      expect((yield* server.details.detail(target))._tag === 'Found' && (yield* server.details.detail(target))).toMatchObject({ detail: { state: 'open' } })
    }),
  )

  it.effect('answers head moved when the forge itself refuses a merge whose head moved after the fresh read', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith()
      forge.answerNextAction({ _tag: 'HeadMoved', headSha: pushed })

      expect(yield* server.actions.run({ pullRequest: target, action: squash })).toEqual({ _tag: 'HeadMoved', headSha: pushed })
      expect(forge.actionRuns()).toHaveLength(1)
    }),
  )

  it.effect('reports a merge the forge blocks with the forge’s own reason', () =>
    Effect.gen(function* () {
      const { server } = yield* serverWith({
        details: [
          sevenWith({
            merge: { status: 'blocked', allowedMergeMethods: ['squash'], defaultMergeMethod: 'squash', viewerPermissions: ['merge'], autoMergeAllowed: true },
          }),
        ],
      })

      expect(yield* server.actions.run({ pullRequest: target, action: squash })).toEqual({
        _tag: 'Blocked',
        message: 'In-memory forge: the repository’s rules block this merge',
      })
    }),
  )

  it.effect('marks a draft ready for review, and the shared detail shows it ready afterwards', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith({ details: [sevenWith({ isDraft: true })] })

      expect(yield* server.actions.run({ pullRequest: target, action: ready })).toEqual({ _tag: 'Done' })
      expect(forge.actionRuns()).toEqual([{ pullRequest: target, action: ready }])
      const after = yield* server.details.detail(target)
      expect(after._tag === 'Found' && after.detail.isDraft).toBe(false)
      const [link] = yield* server.store.listThreadLinks(threadId)
      expect(link?.snapshot?.isDraft).toBe(false)
    }),
  )

  it.effect('closes and reopens through the operation, and an already closed or merged pull request is not a permission problem', () =>
    Effect.gen(function* () {
      const capabilities = { actions: ['merge', 'ready', 'close', 'reopen'] as const, mergeMethods: ['squash', 'rebase'] as const }
      const { server, forge } = yield* serverWith({ capabilities })
      expect(yield* server.actions.run({ pullRequest: target, action: close })).toEqual({ _tag: 'Done' })
      expect(forge.actionRuns().at(-1)).toEqual({ pullRequest: target, action: close })
      const closed = yield* server.details.detail(target)
      expect(closed._tag === 'Found' && closed.detail.state).toBe('closed')

      expect(yield* server.actions.run({ pullRequest: target, action: close })).toEqual({ _tag: 'Done' })
      expect(yield* server.actions.run({ pullRequest: target, action: reopen })).toEqual({ _tag: 'Done' })
      const opened = yield* server.details.detail(target)
      expect(opened._tag === 'Found' && opened.detail.state).toBe('open')

      const closedWithoutClosePermission = yield* serverWith({
        capabilities,
        details: [
          sevenWith({
            state: 'closed',
            closedAt: '2026-12-13T10:00:00Z',
            merge: { status: 'clean', allowedMergeMethods: ['squash'], defaultMergeMethod: 'squash', viewerPermissions: ['reopen'], autoMergeAllowed: true },
          }),
        ],
      })
      expect(yield* closedWithoutClosePermission.server.actions.run({ pullRequest: target, action: close })).toEqual({ _tag: 'Done' })
      expect(closedWithoutClosePermission.forge.actionRuns()).toHaveLength(1)

      const merged = yield* serverWith({
        capabilities,
        details: [
          sevenWith({
            state: 'merged',
            mergedAt: '2026-12-13T10:00:00Z',
            merge: { status: 'clean', allowedMergeMethods: ['squash'], defaultMergeMethod: 'squash', viewerPermissions: [], autoMergeAllowed: true },
          }),
        ],
      })
      expect(yield* merged.server.actions.run({ pullRequest: target, action: close })).toEqual({
        _tag: 'Blocked',
        message: 'octo-org/octo-repo#7 is already merged.',
      })
      expect(yield* merged.server.actions.run({ pullRequest: target, action: reopen })).toEqual({
        _tag: 'Blocked',
        message: 'octo-org/octo-repo#7 is already merged.',
      })
    }),
  )

  it.effect('checks the head commit every action carrying expectedHeadSha was pinned to, before asking the forge', () =>
    Effect.gen(function* () {
      const capabilities = {
        actions: ['merge', 'ready', 'close', 'reopen', 'enable-auto-merge', 'disable-auto-merge', 'delete-branch', 'revert'] as const,
        mergeMethods: ['squash', 'rebase'] as const,
      }
      const enableAutoMerge = PullRequestAction.cases['enable-auto-merge'].make({ method: 'squash', expectedHeadSha: head })
      const deleteBranch = PullRequestAction.cases['delete-branch'].make({ expectedHeadSha: head })
      const { server, forge } = yield* serverWith({
        capabilities,
        details: [
          sevenWith({
            merge: {
              status: 'blocked',
              allowedMergeMethods: ['squash'],
              defaultMergeMethod: 'squash',
              viewerPermissions: ['enable-auto-merge'],
              autoMergeAllowed: true,
            },
          }),
        ],
      })
      push(forge, {
        merge: {
          status: 'blocked',
          allowedMergeMethods: ['squash'],
          defaultMergeMethod: 'squash',
          viewerPermissions: ['enable-auto-merge'],
          autoMergeAllowed: true,
        },
      })
      expect(yield* server.actions.run({ pullRequest: target, action: enableAutoMerge })).toEqual({ _tag: 'HeadMoved', headSha: pushed })
      expect(forge.actionRuns()).toEqual([])

      const deleting = yield* serverWith({
        capabilities,
        details: [
          sevenWith({
            state: 'merged',
            mergedAt: '2026-12-13T10:00:00Z',
            merge: {
              status: 'clean',
              allowedMergeMethods: ['squash'],
              defaultMergeMethod: 'squash',
              viewerPermissions: ['delete-branch'],
              autoMergeAllowed: true,
            },
          }),
        ],
      })
      push(deleting.forge, {
        state: 'merged',
        mergedAt: '2026-12-13T10:00:00Z',
        merge: {
          status: 'clean',
          allowedMergeMethods: ['squash'],
          defaultMergeMethod: 'squash',
          viewerPermissions: ['delete-branch'],
          autoMergeAllowed: true,
        },
      })
      expect(yield* deleting.server.actions.run({ pullRequest: target, action: deleteBranch })).toEqual({ _tag: 'HeadMoved', headSha: pushed })
      expect(deleting.forge.actionRuns()).toEqual([])
    }),
  )

  it.effect('enables and disables auto-merge through the operation, and refuses a repository where auto-merge is not allowed', () =>
    Effect.gen(function* () {
      const capabilities = {
        actions: ['enable-auto-merge', 'disable-auto-merge'] as const,
        mergeMethods: ['squash', 'rebase'] as const,
      }
      const enableAutoMerge = PullRequestAction.cases['enable-auto-merge'].make({ method: 'squash', expectedHeadSha: head })
      const disableAutoMerge = PullRequestAction.cases['disable-auto-merge'].make({})
      const merge = {
        status: 'blocked' as const,
        allowedMergeMethods: ['squash', 'rebase'] as const,
        defaultMergeMethod: 'squash' as const,
        viewerPermissions: ['enable-auto-merge', 'disable-auto-merge'] as const,
        autoMergeAllowed: true,
      }
      const { server, forge } = yield* serverWith({
        capabilities,
        details: [sevenWith({ merge: { ...merge, viewerPermissions: [...merge.viewerPermissions], allowedMergeMethods: [...merge.allowedMergeMethods] } })],
      })

      expect(yield* server.actions.run({ pullRequest: target, action: enableAutoMerge })).toEqual({ _tag: 'Done' })
      const enabled = yield* server.details.detail(target)
      expect(enabled._tag === 'Found' && enabled.detail.autoMerge).toEqual({ method: 'squash' })
      expect(forge.actionRuns().at(-1)).toEqual({ pullRequest: target, action: enableAutoMerge })

      expect(yield* server.actions.run({ pullRequest: target, action: disableAutoMerge })).toEqual({ _tag: 'Done' })
      const disabled = yield* server.details.detail(target)
      expect(disabled._tag === 'Found' && disabled.detail.autoMerge).toBeNull()

      const disallowed = yield* serverWith({
        capabilities,
        details: [
          sevenWith({
            merge: {
              status: 'blocked',
              allowedMergeMethods: ['squash'],
              defaultMergeMethod: 'squash',
              viewerPermissions: ['enable-auto-merge'],
              autoMergeAllowed: false,
            },
          }),
        ],
      })
      expect(yield* disallowed.server.actions.run({ pullRequest: target, action: enableAutoMerge })).toEqual({
        _tag: 'NotPermitted',
        message: 'This repository does not allow auto-merge.',
      })
      expect(disallowed.forge.actionRuns()).toEqual([])
    }),
  )

  it.effect(
    'lets the forge answer Done when auto-merge is already on with the same method or already off, and already merged when disabling a merged pull request',
    () =>
      Effect.gen(function* () {
        const capabilities = {
          actions: ['enable-auto-merge', 'disable-auto-merge'] as const,
          mergeMethods: ['squash', 'rebase'] as const,
        }
        const enableAutoMerge = PullRequestAction.cases['enable-auto-merge'].make({ method: 'squash', expectedHeadSha: head })
        const enableRebase = PullRequestAction.cases['enable-auto-merge'].make({ method: 'rebase', expectedHeadSha: head })
        const disableAutoMerge = PullRequestAction.cases['disable-auto-merge'].make({})
        const merge = {
          status: 'blocked' as const,
          allowedMergeMethods: ['squash', 'rebase'] as const,
          defaultMergeMethod: 'squash' as const,
          viewerPermissions: ['enable-auto-merge', 'disable-auto-merge'] as const,
          autoMergeAllowed: true,
        }
        const withMerge = { ...merge, allowedMergeMethods: [...merge.allowedMergeMethods], viewerPermissions: [...merge.viewerPermissions] }

        const alreadyOn = yield* serverWith({ capabilities, details: [sevenWith({ autoMerge: { method: 'squash' }, merge: withMerge })] })
        expect(yield* alreadyOn.server.actions.run({ pullRequest: target, action: enableAutoMerge })).toEqual({ _tag: 'Done' })
        const heldOn = yield* alreadyOn.server.details.detail(target)
        expect(heldOn._tag === 'Found' && heldOn.detail.autoMerge).toEqual({ method: 'squash' })

        const anotherMethod = yield* serverWith({ capabilities, details: [sevenWith({ autoMerge: { method: 'squash' }, merge: withMerge })] })
        expect(yield* anotherMethod.server.actions.run({ pullRequest: target, action: enableRebase })).toEqual({ _tag: 'Done' })
        const rebased = yield* anotherMethod.server.details.detail(target)
        expect(rebased._tag === 'Found' && rebased.detail.autoMerge).toEqual({ method: 'rebase' })
        expect(anotherMethod.forge.actionRuns().at(-1)).toEqual({ pullRequest: target, action: enableRebase })

        const alreadyOff = yield* serverWith({ capabilities, details: [sevenWith({ autoMerge: null, merge: withMerge })] })
        expect(yield* alreadyOff.server.actions.run({ pullRequest: target, action: disableAutoMerge })).toEqual({ _tag: 'Done' })
        const heldOff = yield* alreadyOff.server.details.detail(target)
        expect(heldOff._tag === 'Found' && heldOff.detail.autoMerge).toBeNull()

        const merged = yield* serverWith({
          capabilities,
          details: [sevenWith({ state: 'merged', mergedAt: '2026-12-13T10:00:00Z', closedAt: '2026-12-13T10:00:00Z', autoMerge: null, merge: withMerge })],
        })
        expect(yield* merged.server.actions.run({ pullRequest: target, action: disableAutoMerge })).toEqual({
          _tag: 'Blocked',
          message: expect.stringContaining('already merged'),
        })
      }),
  )

  it.effect('answers Done for a retry when auto-merge is already on with the same method even if the pull request cannot wait any more', () =>
    Effect.gen(function* () {
      const capabilities = { actions: ['enable-auto-merge'] as const, mergeMethods: ['squash'] as const }
      const enableAutoMerge = PullRequestAction.cases['enable-auto-merge'].make({ method: 'squash', expectedHeadSha: head })
      for (const status of ['clean', 'conflicting'] as const) {
        const merge = {
          status,
          allowedMergeMethods: ['squash'] as const,
          defaultMergeMethod: 'squash' as const,
          viewerPermissions: ['enable-auto-merge'] as const,
          autoMergeAllowed: true,
        }
        const { server } = yield* serverWith({
          capabilities,
          details: [
            sevenWith({
              autoMerge: { method: 'squash' },
              merge: { ...merge, allowedMergeMethods: [...merge.allowedMergeMethods], viewerPermissions: [...merge.viewerPermissions] },
            }),
          ],
        })
        expect(yield* server.actions.run({ pullRequest: target, action: enableAutoMerge })).toEqual({ _tag: 'Done' })
      }
    }),
  )

  it.effect('deletes the head branch once the pull request is not open, reads a branch already gone as deleted, and refuses an open one', () =>
    Effect.gen(function* () {
      const capabilities = { actions: ['delete-branch'] as const, mergeMethods: ['squash'] as const }
      const deleteBranch = PullRequestAction.cases['delete-branch'].make({ expectedHeadSha: head })
      const merge = {
        status: 'clean' as const,
        allowedMergeMethods: ['squash'] as const,
        defaultMergeMethod: 'squash' as const,
        viewerPermissions: ['delete-branch'] as const,
        autoMergeAllowed: true,
      }
      const { server, forge } = yield* serverWith({
        capabilities,
        details: [
          sevenWith({
            state: 'merged',
            mergedAt: '2026-12-13T10:00:00Z',
            merge: { ...merge, viewerPermissions: [...merge.viewerPermissions], allowedMergeMethods: [...merge.allowedMergeMethods] },
          }),
        ],
      })
      expect(yield* server.actions.run({ pullRequest: target, action: deleteBranch })).toEqual({ _tag: 'Done' })
      const after = yield* server.details.detail(target)
      expect(after._tag === 'Found' && after.detail.headBranchExists).toBe(false)
      expect(yield* server.actions.run({ pullRequest: target, action: deleteBranch })).toEqual({ _tag: 'Done' })
      expect(forge.actionRuns()).toHaveLength(2)
      const again = yield* server.details.detail(target)
      expect(again._tag === 'Found' && again.detail.headBranchExists).toBe(false)

      const open = yield* serverWith({
        capabilities,
        details: [sevenWith({ merge: { ...merge, viewerPermissions: ['delete-branch'], allowedMergeMethods: ['squash'] } })],
      })
      expect(yield* open.server.actions.run({ pullRequest: target, action: deleteBranch })).toEqual({
        _tag: 'NotPermitted',
        message: '#7 is still open: close or merge it before deleting its branch.',
      })
    }),
  )

  it.effect('asks the forge even when the detail says the branch is gone, and answers Done when it is really gone', () =>
    Effect.gen(function* () {
      const capabilities = { actions: ['delete-branch'] as const, mergeMethods: ['squash'] as const }
      const deleteBranch = PullRequestAction.cases['delete-branch'].make({ expectedHeadSha: head })
      const merge = {
        status: 'clean' as const,
        allowedMergeMethods: ['squash'] as const,
        defaultMergeMethod: 'squash' as const,
        viewerPermissions: ['delete-branch'] as const,
        autoMergeAllowed: true,
      }
      const partial = yield* serverWith({
        capabilities,
        details: [sevenWith({ state: 'merged', mergedAt: '2026-12-13T10:00:00Z', headBranchExists: false, merge })],
      })
      partial.forge.answerNextAction({ _tag: 'Blocked', message: 'The branch still exists.' })
      expect(yield* partial.server.actions.run({ pullRequest: target, action: deleteBranch })).toEqual({
        _tag: 'Blocked',
        message: 'The branch still exists.',
      })
      expect(partial.forge.actionRuns()).toEqual([{ pullRequest: target, action: deleteBranch }])

      const gone = yield* serverWith({
        capabilities,
        details: [sevenWith({ state: 'merged', mergedAt: '2026-12-13T10:00:00Z', headBranchExists: false, merge })],
      })
      expect(yield* gone.server.actions.run({ pullRequest: target, action: deleteBranch })).toEqual({ _tag: 'Done' })
      expect(gone.forge.actionRuns()).toEqual([{ pullRequest: target, action: deleteBranch }])
      const after = yield* gone.server.details.detail(target)
      expect(after._tag === 'Found' && after.detail.headBranchExists).toBe(false)
    }),
  )

  it.effect('refuses through the fake forge when another repository uses the branch or the branch has commits not in the pull request', () =>
    Effect.gen(function* () {
      const capabilities = { actions: ['delete-branch'] as const, mergeMethods: ['squash'] as const }
      const deleteBranch = PullRequestAction.cases['delete-branch'].make({ expectedHeadSha: head })
      const merge = {
        status: 'clean' as const,
        allowedMergeMethods: ['squash'] as const,
        defaultMergeMethod: 'squash' as const,
        viewerPermissions: ['delete-branch'] as const,
        autoMergeAllowed: true,
      }
      const detail = sevenWith({ state: 'merged', mergedAt: '2026-12-13T10:00:00Z', merge })

      const usedElsewhere = yield* serverWith({
        capabilities,
        details: [detail],
        branchDeletions: [{ pullRequest: target, associatedUses: [{ number: 50, repository: 'octo-org/parent-repo' }] }],
      })
      expect(yield* usedElsewhere.server.actions.run({ pullRequest: target, action: deleteBranch })).toEqual({
        _tag: 'Blocked',
        message: 'Pull request octo-org/parent-repo#50 is still open and uses this branch.',
      })
      expect(usedElsewhere.forge.actionRuns()).toEqual([{ pullRequest: target, action: deleteBranch }])

      const newCommits = yield* serverWith({
        capabilities,
        details: [detail],
        branchDeletions: [{ pullRequest: target, headSha: pushed }],
      })
      expect(yield* newCommits.server.actions.run({ pullRequest: target, action: deleteBranch })).toEqual({
        _tag: 'Blocked',
        message: 'The source branch has new commits and was not deleted.',
      })
      const after = yield* newCommits.server.details.detail(target)
      expect(after._tag === 'Found' && after.detail.headBranchExists).toBe(true)
    }),
  )

  it.effect('retries a delete whose answer was lost at the pinned head, then deletes the branch', () =>
    Effect.gen(function* () {
      const capabilities = { actions: ['delete-branch'] as const, mergeMethods: ['squash'] as const }
      const deleteBranch = PullRequestAction.cases['delete-branch'].make({ expectedHeadSha: head })
      const { server, forge } = yield* serverWith({
        capabilities,
        details: [
          sevenWith({
            state: 'merged',
            mergedAt: '2026-12-13T10:00:00Z',
            merge: {
              status: 'clean',
              allowedMergeMethods: ['squash'],
              defaultMergeMethod: 'squash',
              viewerPermissions: ['delete-branch'],
              autoMergeAllowed: true,
            },
          }),
        ],
      })
      forge.answerNextAction(new ForgeRequestFailed({ host: target.host, message: 'the connection dropped' }))

      expect(yield* server.actions.run({ pullRequest: target, action: deleteBranch })).toEqual({
        _tag: 'ForgeRequestFailed',
        host: target.host,
        forgeName: 'GitHub',
        message: 'the connection dropped',
      })
      expect(yield* server.actions.run({ pullRequest: target, action: deleteBranch })).toEqual({ _tag: 'Done' })
      expect(forge.actionRuns()).toEqual([
        { pullRequest: target, action: deleteBranch },
        { pullRequest: target, action: deleteBranch },
      ])
      const after = yield* server.details.detail(target)
      expect(after._tag === 'Found' && after.detail.headBranchExists).toBe(false)
    }),
  )

  it.effect('reverts a merged pull request into a new open pull request titled Revert "<title>"', () =>
    Effect.gen(function* () {
      const capabilities = { actions: ['revert'] as const, mergeMethods: ['squash'] as const }
      const revert = PullRequestAction.cases.revert.make({})
      const { server, forge } = yield* serverWith({
        capabilities,
        details: [
          sevenWith({
            state: 'merged',
            mergedAt: '2026-12-13T10:00:00Z',
            merge: {
              status: 'clean',
              allowedMergeMethods: ['squash'],
              defaultMergeMethod: 'squash',
              viewerPermissions: ['revert'],
              autoMergeAllowed: true,
            },
          }),
        ],
      })

      expect(yield* server.actions.run({ pullRequest: target, action: revert })).toEqual({ _tag: 'Done' })
      const created = yield* forge.strategy.pullRequestDetail(makePullRequestTarget(8))
      expect(created).toMatchObject({ number: 8, title: 'Revert "Add the merge queue"', state: 'open', isDraft: false, autoMerge: null })
    }),
  )

  it.effect('passes the unknown mark of a revert answer through the action output', () =>
    Effect.gen(function* () {
      const host = ForgeHost.make('github.com')
      const revert = PullRequestAction.cases.revert.make({})
      const capabilities = { actions: ['revert'] as const, mergeMethods: ['squash'] as const }
      const message = 'GitHub did not confirm whether the revert pull request for octo-org/octo-repo#7 was opened.'
      const { server, forge } = yield* serverWith({
        capabilities,
        details: [
          sevenWith({
            state: 'merged',
            mergedAt: '2026-12-13T10:00:00Z',
            merge: {
              status: 'clean',
              allowedMergeMethods: ['squash'],
              defaultMergeMethod: 'squash',
              viewerPermissions: ['revert'],
              autoMergeAllowed: true,
            },
          }),
        ],
      })
      forge.answerNextAction(new ForgeRequestFailed({ host, message, unknown: true }))
      expect(yield* server.actions.run({ pullRequest: target, action: revert })).toEqual({
        _tag: 'ForgeRequestFailed',
        host,
        forgeName: 'GitHub',
        message,
        unknown: true,
      })

      forge.answerNextAction(new ForgeRequestFailed({ host, message: 'GitHub could not be read: answered 502' }))
      expect(yield* server.actions.run({ pullRequest: target, action: revert })).toEqual({
        _tag: 'ForgeRequestFailed',
        host,
        forgeName: 'GitHub',
        message: 'GitHub could not be read: answered 502',
      })
    }),
  )

  it.effect('finishes the action and announces it when the caller is interrupted during the write', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({ viewer: 'ada', forgeName: 'GitHub', details: [sevenWith()] })
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const wrapped = {
        ...forge,
        strategy: {
          ...forge.strategy,
          runAction: (pullRequest: Parameters<typeof forge.strategy.runAction>[0], action: Parameters<typeof forge.strategy.runAction>[1]) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(release)
              return yield* forge.strategy.runAction(pullRequest, action)
            }),
        },
      }
      const server = yield* makeThreadLinksTestServer({ threads: [], origins: {}, forges: [wrapped] })
      const signals = yield* server.refetchSignals.signals.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow
      const caller = yield* Effect.forkChild(server.actions.run({ pullRequest: target, action: squash }))
      yield* Deferred.await(started)
      yield* Fiber.interrupt(caller)
      yield* Deferred.succeed(release, undefined)
      const announced = yield* Fiber.join(signals).pipe(Effect.timeout('2 seconds'))
      expect(announced).toMatchObject([{ reason: 'invalidated', pullRequest: target }])
      expect(forge.actionRuns()).toEqual([{ pullRequest: target, action: squash }])
      const detail = yield* forge.strategy.pullRequestDetail(target)
      expect(detail.state).toBe('merged')
    }),
  )

  it.effect('finishes the action and announces it when the caller is interrupted during the fresh read', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({ viewer: 'ada', forgeName: 'GitHub', details: [sevenWith()] })
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const wrapped = {
        ...forge,
        strategy: {
          ...forge.strategy,
          pullRequestDetail: (pullRequest: Parameters<typeof forge.strategy.pullRequestDetail>[0]) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(release)
              return yield* forge.strategy.pullRequestDetail(pullRequest)
            }),
        },
      }
      const server = yield* makeThreadLinksTestServer({ threads: [], origins: {}, forges: [wrapped] })
      const signals = yield* server.refetchSignals.signals.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow
      const caller = yield* Effect.forkChild(server.actions.run({ pullRequest: target, action: squash }))
      yield* Deferred.await(started)
      yield* Fiber.interrupt(caller)
      yield* Deferred.succeed(release, undefined)
      const announced = yield* Fiber.join(signals).pipe(Effect.timeout('2 seconds'))
      expect(announced).toMatchObject([{ reason: 'invalidated', pullRequest: target }])
      expect(forge.actionRuns()).toEqual([{ pullRequest: target, action: squash }])
      const detail = yield* forge.strategy.pullRequestDetail(target)
      expect(detail.state).toBe('merged')
    }),
  )

  it.effect('answers a sign-in, a failed forge and a missing pull request as outcomes, and still tells views to read again after a failure', () =>
    Effect.gen(function* () {
      const host = ForgeHost.make('github.com')
      const signedOut = yield* serverWith(
        { viewer: new ForgeSignInRequired({ host, reason: 'signed-out', message: 'No GitHub account is signed in', hint: 'Run `gh auth login`.' }) },
        { linked: false },
      )
      expect(yield* signedOut.server.actions.run({ pullRequest: target, action: squash })).toEqual({
        _tag: 'SignInRequired',
        host,
        forgeName: 'GitHub',
        reason: 'signed-out',
        message: 'No GitHub account is signed in',
        hint: 'Run `gh auth login`.',
      })

      const { server, forge } = yield* serverWith()
      const signals = yield* nextSignals(server, 1)
      forge.answerNextAction(new ForgeRequestFailed({ host, message: 'GitHub did not confirm the merge of octo-org/octo-repo#7, which may have happened' }))
      expect(yield* server.actions.run({ pullRequest: target, action: squash })).toEqual({
        _tag: 'ForgeRequestFailed',
        host,
        forgeName: 'GitHub',
        message: 'GitHub did not confirm the merge of octo-org/octo-repo#7, which may have happened',
      })
      expect((yield* Fiber.join(signals)).map(signal => signal.reason)).toEqual(['invalidated'])

      const missing = yield* server.actions.run({ pullRequest: makePullRequestTarget(99), action: squash })
      expect(missing._tag).toBe('NotFound')
      const elsewhere = yield* server.actions.run({
        pullRequest: PullRequestTarget.make({ host: ForgeHost.make('gitlab.com'), repository: 'o/r', number: target.number }),
        action: squash,
      })
      expect(elsewhere).toEqual({ _tag: 'UnsupportedHost', host: 'gitlab.com', message: 'No forge PR Cockpit knows serves gitlab.com' })
    }),
  )
})
