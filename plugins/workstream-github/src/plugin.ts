import { makeGithubGh } from '@notrecode/backlog/trackers/github'
import { definePlugin } from '@notrecode/kernel/plugin'
import { defineWorkBackend } from '@notrecode/workstream'
import { Config, Effect, FileSystem, Option, Path, Schema, Semaphore } from 'effect'
import { makeGit } from '@notrecode/workspace/git'
import { GithubWorkBackend } from './backend.ts'
import { defaultRepo, WorkstreamGithubOptions } from './contracts.ts'
import { pullRequestRefsContributions } from './pull-request-refs.ts'

/** `NOTRECODE_HOME`, else `$HOME/.notrecode`: where the pull request refs ledger lives, as the leftovers ledger does. */
const resolveHome = Effect.gen(function* () {
  const explicit = yield* Config.option(Config.String('NOTRECODE_HOME'))
  if (Option.isSome(explicit)) return explicit.value
  const userHome = yield* Config.option(Config.String('HOME'))

  return Option.isSome(userHome) ? `${userHome.value}/.notrecode` : undefined
})

/**
 * The GitHub plugin (plans/work/workstream-backends.md B9, plans/work/code-viewer.md slice 5): it registers one tracker
 * backend on the workstream seam, so `workstream.sync --backend github:<repo>` reads and writes Issues, and answers
 * `vcs.pullRequest.refs` for GitHub remotes, so the code viewer reads a pull request. Off by default, because it writes to
 * a real repository: a person turns it on and names the repository.
 */
export const workstreamGithubPlugin = (options: WorkstreamGithubOptions = {}) =>
  definePlugin({
    id: 'workstream-github',
    version: '0.1.0',
    operations: [],
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(WorkstreamGithubOptions)(options)
      const repo = settings.repo ?? defaultRepo
      const id = settings.id ?? `github:${repo}`
      const backend = yield* GithubWorkBackend({ repo, command: settings.command, args: settings.args })
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* resolveHome.pipe(Effect.orElseSucceed(() => undefined))

      return [
        ...defineWorkBackend({
          backend: { id, kind: 'github' },
          pull: input => backend.pull(input),
          write: input => backend.write(input.request),
        }),
        ...(yield* pullRequestRefsContributions({
          fs,
          path,
          // A fetch must never wait on a password prompt nobody sees.
          git: yield* makeGit({ environment: { GIT_TERMINAL_PROMPT: '0' }, timeoutMs: 120_000 }),
          gh: yield* makeGithubGh(),
          source: {
            ...(settings.command === undefined ? {} : { command: settings.command }),
            ...(settings.args === undefined ? {} : { args: settings.args }),
          },
          ledgerFile: home === undefined ? undefined : path.join(home, 'github', 'pull-request-refs.json'),
          ledgerLock: yield* Semaphore.make(1),
        })),
      ]
    }),
  })
