import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Redacted } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { makeScriptedChildProcessSpawner } from '../../support/scripted-child-process-spawner.ts'
import type { ScriptedProcess } from '../../support/scripted-child-process-spawner.ts'
import { readGhAuthToken } from '../../../src/server/github/gh-auth-token.ts'

const read = (answer: ScriptedProcess) => {
  const scripted = makeScriptedChildProcessSpawner(() => answer)
  return readGhAuthToken(scripted.spawner, ForgeHost.make('github.com')).pipe(Effect.map(token => ({ token, spawned: scripted.spawned() })))
}

describe('readGhAuthToken', () => {
  it.effect("reads the token of the host's gh login and keeps it redacted", () =>
    Effect.gen(function* () {
      const { token, spawned } = yield* read({ _tag: 'Exited', exitCode: 0, stdout: 'gho_secret\n' })

      expect(Redacted.value(token)).toBe('gho_secret')
      expect(String(token)).not.toContain('gho_secret')
      expect(spawned.map(command => [command.command, ...command.args])).toEqual([['gh', 'auth', 'token', '--hostname', 'github.com']])
    }),
  )

  it.effect('reports gh missing from the PATH as cli-missing', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(read({ _tag: 'NotInstalled' }))

      expect(error).toMatchObject({ _tag: 'GitHubAuthUnavailable', host: 'github.com', reason: 'cli-missing' })
    }),
  )

  it.effect('reports no gh login for the host as signed-out', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(read({ _tag: 'Exited', exitCode: 1, stderr: 'no oauth token found for github.com' }))

      expect(error).toMatchObject({ _tag: 'GitHubAuthUnavailable', reason: 'signed-out' })
    }),
  )
})
