import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { Schema } from 'effect'
import { OperationFailed, ResolutionError } from '@notrecode/kernel/errors'
import type { WireError } from '@notrecode/kernel/errors'
import { makeKernelThreadWorkspaces } from '../../../src/server/workspaces/thread-workspaces.ts'

const unknownOperation = (operationId: string): Effect.Effect<Schema.Json, WireError> =>
  Effect.fail(new ResolutionError({ operationId, kind: 'UnknownOperation', involved: [], message: `no ${operationId}` }))

const kernelAnswering = (answers: Readonly<Record<string, Effect.Effect<Schema.Json, WireError>>>) => {
  const calls: Array<{ readonly operation: string; readonly input: unknown }> = []
  const workspaces = makeKernelThreadWorkspaces({
    invokeEncoded: (operationId, input) =>
      Effect.suspend(() => {
        calls.push({ operation: operationId, input })
        return answers[operationId] ?? unknownOperation(operationId)
      }),
  })
  return { workspaces, calls }
}

describe('makeKernelThreadWorkspaces', () => {
  it.effect('reads the project’s version control, fetches one remote and starts a thread with its workspace through NOTREcode', () =>
    Effect.gen(function* () {
      const { workspaces, calls } = kernelAnswering({
        'workspaces.startOptions': Effect.succeed({
          project: '/work/octo-repo',
          vcs: 'jj',
          bases: [],
          workspaces: [],
          base: 'main',
          checkout: null,
          mode: 'folder',
        }),
        'vcs.fetch': Effect.succeed({ root: '/work/octo-repo', vcs: 'jj', output: 'bookmark: merge-queue@origin [new] tracked' }),
        'workspaces.startThread': Effect.succeed({
          thread: { id: 't9', title: '#7 Add the merge queue', project: '/work/octo-repo' },
          workspace: { path: '/work/octo-repo-threads/thread-t9', base: 'merge-queue@origin', name: 'thread-t9' },
        }),
      })

      expect(yield* workspaces.projectVcs('/work/octo-repo')).toBe('jj')
      yield* workspaces.fetchRemote({ project: '/work/octo-repo', remote: 'origin' })
      const started = yield* workspaces.startThread({ title: '#7 Add the merge queue', project: '/work/octo-repo', base: 'merge-queue@origin' })

      expect(started).toEqual({
        threadId: 't9',
        title: '#7 Add the merge queue',
        workspacePath: '/work/octo-repo-threads/thread-t9',
        base: 'merge-queue@origin',
      })
      expect(calls).toEqual([
        { operation: 'workspaces.startOptions', input: { project: '/work/octo-repo' } },
        { operation: 'vcs.fetch', input: { root: '/work/octo-repo', remote: 'origin' } },
        { operation: 'workspaces.startThread', input: { title: '#7 Add the merge queue', project: '/work/octo-repo', base: 'merge-queue@origin' } },
      ])
    }),
  )

  it.effect('words a failed operation with what the repository said and what to do next', () =>
    Effect.gen(function* () {
      const { workspaces } = kernelAnswering({
        'workspaces.startThread': Effect.fail(
          new OperationFailed({
            operationId: 'workspaces.startThread',
            error: {
              _tag: 'GitCommandFailed',
              command: 'git worktree add',
              exitCode: 128,
              stderr: 'fatal: invalid reference: origin/merge-queue\n',
              hint: 'Read the stderr message.',
            },
          }),
        ),
      })

      const failed = yield* Effect.flip(workspaces.startThread({ title: '#7', project: '/work/octo-repo', base: 'origin/merge-queue' }))
      expect(failed.message).toBe(
        'NOTREcode could not start a thread in a new workspace from origin/merge-queue: fatal: invalid reference: origin/merge-queue Read the stderr message.',
      )

      const refused = yield* Effect.flip(workspaces.fetchRemote({ project: '/work/octo-repo', remote: 'origin' }))
      expect(refused.message).toBe('NOTREcode could not fetch origin in /work/octo-repo: ResolutionError: no vcs.fetch')
    }),
  )
})
