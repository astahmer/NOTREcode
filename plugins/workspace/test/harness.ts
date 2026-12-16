import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { type Invocation } from '@notrecode/kernel/invocation'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { agentLoopPlugin } from '@notrecode/agent-loop'
import { modelsPlugin, scriptedModels } from '@notrecode/models'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { human } from '@notrecode/kernel-test/invocation'
import { Effect, FileSystem, Layer, Path } from 'effect'
import type { HttpClient } from 'effect/http'
import { vcsGraphPlugin, workspacePlugin } from '../src/index.ts'
import { makeGit } from '../src/git.ts'
import { makeJj } from '../src/jj.ts'

/** A fresh SQLite file per test. */
const database = temporaryDatabase('workspaces.db')

/** JJ has no identity on a fresh machine: the child processes get one explicitly instead of touching the user's config. */
/** No user config: a host template (such as a default description for a new change) must not change what jj records. */
const jjEnvironment = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local', JJ_CONFIG: '/dev/null' }

/** Git needs a committer too, and a local submodule needs the file protocol: both are set per child, never globally. */
const gitEnvironment = {
  ...jjEnvironment,
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
  GIT_ALLOW_PROTOCOL: 'file',
}

/** Where `workspace.root` falls back when the calling thread has no workspace. */
export const installationRoot = '/notrecode-installation'

/** Everything the kernel and the plugins need, provided once per test. */
export const services = Layer.mergeAll(NodeServices.layer, database, Workspace.layer(installationRoot), ShellJobs.layer)

/**
 * The absolute path of an installed binary, found on `PATH` without spawning a shell: a spawned command gets an absolute
 * executable, which is what keeps these tests fast on a Nix machine where a PATH exec can stall.
 */
export const executable = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    for (const directory of (globalThis.process.env.PATH ?? '').split(':')) {
      if (directory.length === 0) continue
      const candidate = path.join(directory, name)
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) return candidate
    }
    return yield* Effect.die(new Error(`${name} is not installed on PATH`))
  }).pipe(Effect.provide(NodeServices.layer))

/** The workspace plugin plus the tools-core default `workspace.root` implementation it falls back to. */
export const workspaceKernel = (
  options: {
    readonly environment?: Readonly<Record<string, string | undefined>>
    /** thread.pullRequest.*: absent keeps publishing off, as an installation without the config has it. */
    readonly pullRequests?: { readonly secret: string; readonly apiBase?: string | undefined; readonly http?: HttpClient.HttpClient | undefined } | undefined
    /** The VCS graph's jj backend; off reads a colocated checkout through git. */
    readonly vcsJj?: boolean | undefined
    /** Overrides the jj executable, for a test that wraps the real binary. */
    readonly command?: string | undefined
  } = {},
) =>
  Effect.gen(function* () {
    const jj = options.command ?? (yield* executable('jj'))
    const git = yield* executable('git')
    return yield* makeKernelWithBus([
      workspacePlugin({
        command: jj,
        git: { command: git },
        environment: options.environment ?? gitEnvironment,
        pullRequests: options.pullRequests,
        vcsJj: options.vcsJj,
      }),
      toolsCorePlugin(),
    ])
  })

/** A fixture with threads and the VCS graph alone, without file tools or workspaces. */
export const vcsGraphKernel = Effect.gen(function* () {
  const jj = yield* executable('jj')
  const git = yield* executable('git')
  return yield* makeKernelWithBus([threadsPlugin, vcsGraphPlugin({ command: jj, git: { command: git }, environment: gitEnvironment })])
})

/** Threads and workspaces in one kernel, with auto-workspace on when `projectRoot` is given. */
export const autoWorkspaceKernel = (projectRoot?: string) =>
  Effect.gen(function* () {
    const jj = yield* executable('jj')
    const git = yield* executable('git')
    return yield* makeKernelWithBus([
      threadsPlugin,
      workspacePlugin(
        projectRoot === undefined
          ? { command: jj, git: { command: git }, environment: gitEnvironment }
          : { command: jj, git: { command: git }, environment: gitEnvironment, autoWorkspace: { projectRoot } },
      ),
      toolsCorePlugin(),
    ])
  })

/** Threads, workspaces and the real agent loop in one kernel, with auto-workspace on: the first `agent.run` provisions. */
export const agentWorkspaceKernel = (projectRoot: string) =>
  Effect.gen(function* () {
    const jj = yield* executable('jj')
    const git = yield* executable('git')
    return yield* makeKernelWithBus([
      runsPlugin(),
      threadsPlugin,
      workspacePlugin({ command: jj, git: { command: git }, environment: gitEnvironment, autoWorkspace: { projectRoot } }),
      toolsCorePlugin(),
      modelsPlugin({ usage: false }),
      scriptedModels({ turns: [{ text: ['Done.'] }] }),
      agentLoopPlugin({ defaultModel: 'scripted/default' }),
    ])
  })

export const asThread = (thread: string): Invocation => human('alice', { scope: { thread }, correlationId: `corr-${thread}` })

/** A project repository with a `main` bookmark and an empty working-copy change on top of it. */
export const initRepo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const command = yield* executable('jj')
  const jj = yield* makeJj({ command, environment: jjEnvironment })
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-repo-' })
  yield* Effect.addFinalizer(() => fs.remove(`${root}-threads`, { recursive: true, force: true }).pipe(Effect.ignore))
  yield* jj.text(['git', 'init'], { cwd: root })
  yield* fs.writeFileString(path.join(root, 'README.md'), 'base\n')
  yield* jj.text(['describe', '-m', 'base'], { cwd: root })
  yield* jj.text(['bookmark', 'create', 'main', '-r', '@'], { cwd: root })
  yield* jj.text(['new'], { cwd: root })

  return { root, jj }
})

/** A jj repository at `root`: the same layout `initRepo` makes, for a folder-of-repositories project. */
export const initRepoAt = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const command = yield* executable('jj')
    const jj = yield* makeJj({ command, environment: jjEnvironment })
    yield* fs.makeDirectory(root, { recursive: true })
    yield* jj.text(['git', 'init'], { cwd: root })
    yield* fs.writeFileString(path.join(root, 'README.md'), `${path.basename(root)} base\n`)
    yield* jj.text(['describe', '-m', 'base'], { cwd: root })
    yield* jj.text(['bookmark', 'create', 'main', '-r', '@'], { cwd: root })
    yield* jj.text(['new'], { cwd: root })

    return { root, jj }
  })

/** The test's git adapter: an absolute executable and a committer identity in the child environment. */
export const testGit = Effect.gen(function* () {
  return yield* makeGit({ command: yield* executable('git'), environment: gitEnvironment })
})

/** A plain git repository with one commit on `main`; `fileProtocol` lets a test add it as a local submodule. */
export const initGitRepo = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const git = yield* testGit
    yield* fs.makeDirectory(root, { recursive: true })
    yield* git.text(['init', '-b', 'main'], { cwd: root })
    yield* fs.writeFileString(path.join(root, 'README.md'), `${path.basename(root)} base\n`)
    yield* git.text(['add', '-A'], { cwd: root })
    yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'base'], { cwd: root })

    return { root, git }
  })
