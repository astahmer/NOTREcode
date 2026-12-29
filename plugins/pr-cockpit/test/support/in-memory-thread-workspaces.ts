import { Effect } from 'effect'
import { ThreadId } from '../../src/domain/thread-pull-request-link.ts'
import { ThreadWorkspaceFailed, ThreadWorkspaces } from '../../src/server/workspaces/thread-workspaces.ts'
import type { ProjectVcs, ThreadWorkspacesShape } from '../../src/server/workspaces/thread-workspaces.ts'
import type { InMemoryThreadKernel } from './in-memory-thread-kernel.ts'

type ThreadWorkspaceCall =
  | { readonly _tag: 'ProjectVcs'; readonly project: string }
  | { readonly _tag: 'FetchRemote'; readonly project: string; readonly remote: string }
  | { readonly _tag: 'StartThread'; readonly title: string; readonly project: string; readonly base: string }

export interface InMemoryThreadWorkspacesOptions {
  readonly threadKernel: InMemoryThreadKernel
  readonly vcs: Readonly<Record<string, ProjectVcs>>
  readonly fetchFailure?: string
  readonly startFailure?: string
  readonly createdAt?: number
}

export interface InMemoryThreadWorkspaces {
  readonly workspaces: ThreadWorkspacesShape
  readonly calls: () => ReadonlyArray<ThreadWorkspaceCall>
}

export const makeInMemoryThreadWorkspaces = (options: InMemoryThreadWorkspacesOptions): InMemoryThreadWorkspaces => {
  const calls: Array<ThreadWorkspaceCall> = []
  let started = 0
  const workspaces = ThreadWorkspaces.of({
    projectVcs: project =>
      Effect.sync(() => {
        calls.push({ _tag: 'ProjectVcs', project })
        return options.vcs[project] ?? null
      }),
    fetchRemote: ({ project, remote }) =>
      Effect.suspend(() => {
        calls.push({ _tag: 'FetchRemote', project, remote })
        if (options.fetchFailure !== undefined) {
          return Effect.fail(new ThreadWorkspaceFailed({ message: options.fetchFailure }))
        }
        return Effect.void
      }),
    startThread: ({ title, project, base }) =>
      Effect.suspend(() => {
        calls.push({ _tag: 'StartThread', title, project, base })
        if (options.startFailure !== undefined) {
          return Effect.fail(new ThreadWorkspaceFailed({ message: options.startFailure }))
        }
        started += 1
        const id = `started-${started}`
        const at = options.createdAt ?? Date.parse('2026-12-14T09:00:00Z')
        options.threadKernel.upsertThread({ id, title, project, createdAt: at, updatedAt: at })
        return Effect.succeed({ threadId: ThreadId.make(id), title, workspacePath: `${project}-threads/thread-${id}`, base })
      }),
  })
  return { workspaces, calls: () => [...calls] }
}
