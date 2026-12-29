import { Effect, Redacted } from 'effect'
import { ChildProcess } from 'effect/process'
import type { ChildProcessSpawner } from 'effect/process'
import type { ForgeHost } from '../../domain/forge-repository.ts'
import { runProcessToCompletion } from '../process/run-process.ts'
import { GitHubAuthUnavailable, GitHubRequestFailed } from './github-port.ts'

export const readGhAuthToken = (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  host: ForgeHost,
): Effect.Effect<Redacted.Redacted<string>, GitHubAuthUnavailable | GitHubRequestFailed> =>
  runProcessToCompletion(spawner, ChildProcess.make('gh', ['auth', 'token', '--hostname', host], { stdin: 'ignore', forceKillAfter: '1 second' })).pipe(
    Effect.catchTags({
      ProcessNotInstalled: () =>
        Effect.fail(new GitHubAuthUnavailable({ host, reason: 'cli-missing', message: 'GitHub CLI not installed: gh is not on the PATH' })),
      ProcessRunFailed: error => Effect.fail(new GitHubRequestFailed({ host, status: null, message: error.message })),
    }),
    Effect.flatMap(finished => {
      const token = finished.stdout.trim()
      return finished.exitCode === 0 && token !== ''
        ? Effect.succeed(Redacted.make(token))
        : Effect.fail(new GitHubAuthUnavailable({ host, reason: 'signed-out', message: `GitHub CLI not signed in to ${host}` }))
    }),
    Effect.withSpan('gh auth token', { attributes: { host } }),
  )
