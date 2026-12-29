import { makeGithubGh } from '@notrecode/host/github-cli'
import { definePlugin } from '@notrecode/kernel/plugin'
import { defineWorkBackend } from '@notrecode/workstream'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { makeGit } from '@notrecode/workspace/git'
import { pullRequestLedger } from '@notrecode/workspace/pull-request-fetch'
import { GithubWorkBackend } from './backend.ts'
import { defaultRepo, WorkstreamGithubOptions } from './contracts.ts'
import { pullRequestRefsContributions } from './pull-request-refs.ts'

/**
 * The GitHub plugin (plans/work/workstream-backends.md B9, plans/work/code-viewer.md slice 5): it registers one tracker
 * backend on the workstream seam, so `workstream.sync --backend github:<repo>` reads and writes Issues, and answers
 * `vcs.pullRequest.refs` and `vcs.pullRequest.list` for GitHub remotes through `gh`, so the code viewer and the Pull
 * requests page read without a token. Off by default, because it writes to a real repository: a person turns it on and names the repository.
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

      return [
        ...defineWorkBackend({
          backend: { id, kind: 'github' },
          pull: input => backend.pull(input),
          write: input => backend.write(input.request),
        }),
        ...(yield* pullRequestRefsContributions({
          fs,
          path,
          git: yield* makeGit(),
          ledgerFile: yield* pullRequestLedger,
          gh: yield* makeGithubGh(),
          source: {
            ...(settings.command === undefined ? {} : { command: settings.command }),
            ...(settings.args === undefined ? {} : { args: settings.args }),
          },
        })),
      ]
    }),
  })
