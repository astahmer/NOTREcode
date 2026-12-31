import { definePlugin } from '@notrecode/kernel/plugin'
import { defineWorkBackend } from '@notrecode/workstream'
import { Effect, Schema } from 'effect'
import { GithubWorkBackend } from './backend.ts'
import { defaultRepo, WorkstreamGithubOptions } from './contracts.ts'

/**
 * The GitHub Issues plugin (plans/work/workstream-backends.md B9): it registers one tracker backend on the workstream seam,
 * so `workstream.sync --backend github:<repo>` reads and writes Issues through `gh`. Off by default, because it writes to a
 * real repository: a person turns it on and names the repository. Reading pull requests is `pull-requests-github`'s.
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

      return defineWorkBackend({
        backend: { ...backend.source, id },
        pull: input => backend.pull(input),
        write: input => backend.write(input.request),
      })
    }),
  })
