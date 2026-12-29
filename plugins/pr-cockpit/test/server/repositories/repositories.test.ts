import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Fiber } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import { makeScriptedChildProcessSpawner } from '../../support/scripted-child-process-spawner.ts'
import type { ScriptedProcess } from '../../support/scripted-child-process-spawner.ts'
import { ForgeRegistry, makeForgeRegistry } from '../../../src/server/forge/forge-registry.ts'
import { makeGitRepositories } from '../../../src/server/repositories/repositories.ts'

const originOf = (git: ScriptedProcess, ssh: ScriptedProcess = { _tag: 'NotInstalled' }) => {
  const scripted = makeScriptedChildProcessSpawner(({ command }) => (command === 'ssh' ? ssh : git))
  return Effect.flatMap(makeGitRepositories, repositories => repositories.originOf('/work/octo-repo')).pipe(
    Effect.map(repository => ({ repository, spawned: scripted.spawned() })),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, scripted.spawner),
    Effect.provideService(
      ForgeRegistry,
      makeForgeRegistry([makeInMemoryForgeStrategy({ host: 'github.com', sshOnlyHosts: ['ssh.github.com'], viewer: 'ada' }).strategy]),
    ),
  )
}

describe('Repositories.originOf', () => {
  it.effect("reads the repository from the project's origin remote", () =>
    Effect.gen(function* () {
      const { repository, spawned } = yield* originOf({ _tag: 'Exited', exitCode: 0, stdout: 'git@github.com:octo-org/octo-repo.git\n' })

      expect(repository).toEqual({ host: 'github.com', owner: 'octo-org', name: 'octo-repo' })
      expect(spawned).toEqual([{ command: 'git', args: ['-C', '/work/octo-repo', 'remote', 'get-url', 'origin'], cwd: undefined }])
    }),
  )

  it.effect('reports a folder that is not a git repository', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        originOf({ _tag: 'Exited', exitCode: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git' }),
      )

      expect(error).toMatchObject({ _tag: 'RepositoryUnreadable', projectPath: '/work/octo-repo', reason: 'not-a-repository' })
    }),
  )

  it.effect('reports a repository without an origin remote', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(originOf({ _tag: 'Exited', exitCode: 2, stderr: "error: No such remote 'origin'" }))

      expect(error.reason).toBe('no-origin')
    }),
  )

  it.effect('reports an origin that names no forge repository', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(originOf({ _tag: 'Exited', exitCode: 0, stdout: '/srv/git/octo-repo.git\n' }))

      expect(error.reason).toBe('unrecognized-remote')
    }),
  )

  it.effect('hides the user and password of a URL with a scheme in the unrecognized-remote message, while an scp-like remote stays readable', () =>
    Effect.gen(function* () {
      const remotes = [
        ['https://octo-user:invented-secret@git.example.test/only-a-name', 'https://git.example.test/only-a-name'],
        ['https://octo-user:invented/secret@git.example.test/only-a-name', 'https://git.example.test/only-a-name'],
        ['https://octo-user:invented@secret@git.example.test:bad/only-a-name', 'https://git.example.test:bad/only-a-name'],
      ] as const
      for (const [remote, shown] of remotes) {
        const url = yield* Effect.flip(originOf({ _tag: 'Exited', exitCode: 0, stdout: `${remote}\n` }))
        expect(url.reason).toBe('unrecognized-remote')
        expect(url.message).toContain(shown)
        expect(url.message).not.toContain('octo-user')
        expect(url.message).not.toContain('invented')
        expect(url.message).not.toContain('secret')
      }

      const scp = yield* Effect.flip(originOf({ _tag: 'Exited', exitCode: 0, stdout: 'git@octo-host.invalid:only-a-name\n' }))
      expect(scp.reason).toBe('unrecognized-remote')
      expect(scp.message).toContain('git@octo-host.invalid:only-a-name')
    }),
  )

  it.effect('reports git missing from the PATH', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(originOf({ _tag: 'NotInstalled' }))

      expect(error.reason).toBe('git-unavailable')
    }),
  )

  it.effect('reads the real host of an SSH host alias from the ssh configuration', () =>
    Effect.gen(function* () {
      const ssh: ScriptedProcess = { _tag: 'Exited', exitCode: 0, stdout: 'host GitHub-Work\nuser git\nhostname github.com\nport 22\n' }

      for (const remote of ['git@GitHub-Work:octo-org/octo-repo.git', 'ssh://git@GitHub-Work/octo-org/octo-repo.git']) {
        const { repository, spawned } = yield* originOf({ _tag: 'Exited', exitCode: 0, stdout: `${remote}\n` }, ssh)

        expect(repository).toEqual({ host: 'github.com', owner: 'octo-org', name: 'octo-repo' })
        expect(spawned[1]).toEqual({ command: 'ssh', args: ['-G', '--', 'git@GitHub-Work'], cwd: undefined })
      }
    }),
  )

  it.effect('asks ssh nothing about a host a forge serves, nor about an HTTPS remote', () =>
    Effect.gen(function* () {
      const ssh: ScriptedProcess = { _tag: 'Exited', exitCode: 0, stdout: 'hostname ssh.github.com\n' }
      const served = yield* originOf({ _tag: 'Exited', exitCode: 0, stdout: 'git@github.com:octo-org/octo-repo.git\n' }, ssh)
      const https = yield* originOf({ _tag: 'Exited', exitCode: 0, stdout: 'https://gitlab.com/octo-org/octo-repo.git\n' }, ssh)

      expect(served.repository.host).toBe('github.com')
      expect(https.repository.host).toBe('gitlab.com')
      expect([...served.spawned, ...https.spawned].map(({ command }) => command)).toEqual(['git', 'git'])
    }),
  )

  it.effect('reads a host that serves a forge over SSH only as that forge, behind an alias or not', () =>
    Effect.gen(function* () {
      const ssh: ScriptedProcess = { _tag: 'Exited', exitCode: 0, stdout: 'user git\nhostname ssh.github.com\nport 443\n' }
      const aliased = yield* originOf({ _tag: 'Exited', exitCode: 0, stdout: 'git@github-work:octo-org/octo-repo.git\n' }, ssh)
      const direct = yield* originOf({ _tag: 'Exited', exitCode: 0, stdout: 'ssh://git@ssh.github.com:443/octo-org/octo-repo.git\n' }, ssh)

      expect(aliased.repository).toEqual({ host: 'github.com', owner: 'octo-org', name: 'octo-repo' })
      expect(direct.repository).toEqual({ host: 'github.com', owner: 'octo-org', name: 'octo-repo' })
      expect(direct.spawned.map(({ command }) => command)).toEqual(['git'])
    }),
  )

  it.effect('waits 5 seconds at most for ssh, then keeps the host of the remote', () =>
    Effect.gen(function* () {
      const reading = yield* Effect.forkChild(
        originOf({ _tag: 'Exited', exitCode: 0, stdout: 'git@github-work:octo-org/octo-repo.git\n' }, { _tag: 'NeverExits' }),
      )
      yield* TestClock.adjust('5 seconds')
      const { repository } = yield* Fiber.join(reading)

      expect(repository.host).toBe('github-work')
    }),
  )

  it.effect('keeps the host of the remote when ssh is missing, fails or names no host', () =>
    Effect.gen(function* () {
      const answers: ReadonlyArray<ScriptedProcess> = [
        { _tag: 'NotInstalled' },
        { _tag: 'Exited', exitCode: 255, stderr: 'Bad configuration option' },
        { _tag: 'Exited', exitCode: 0, stdout: 'user git\n' },
      ]
      for (const ssh of answers) {
        const { repository } = yield* originOf({ _tag: 'Exited', exitCode: 0, stdout: 'git@github-work:octo-org/octo-repo.git\n' }, ssh)

        expect(repository).toEqual({ host: 'github-work', owner: 'octo-org', name: 'octo-repo' })
      }
    }),
  )
})
