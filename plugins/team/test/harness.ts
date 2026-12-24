import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { KeyIdentities, LocalInstallation } from '@notrecode/federation'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation } from '@notrecode/kernel/invocation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { workspacePlugin } from '@notrecode/workspace'
import { human } from '@notrecode/kernel-test/invocation'
import { readyFolder, withoutMaintenance } from '@notrecode/kernel-test/ready-folder'
import { Effect, FileSystem, Layer, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { SecureRandom, Signature } from 'effect/crypto'
import { teamPlugin } from '../src/plugin.ts'
import { NotificationAudienceUnsupported, notificationsAudience } from '@notrecode/runtime-contracts/notifications'

/** JJ has no identity on a fresh machine: the child processes get one explicitly instead of touching the user's config. */
const jjEnvironment = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' }

const gitEnvironment = {
  ...jjEnvironment,
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
  GIT_ALLOW_PROTOCOL: 'file',
}

const cryptoLayer = KeyIdentities.layer.pipe(Layer.provide(Signature.layerWebCrypto), Layer.provideMerge(SecureRandom.layerWebCrypto))

/** Where `workspace.root` falls back when the calling thread has no workspace. */
const installationRoot = '/notrecode-installation'

/** A fresh directory per test file: its own database, its own repositories. Scoped to the layer's build. */
const temporaryDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-team-' })
}).pipe(Effect.provide(NodeServices.layer))

/** Everything the kernel and the plugins need, provided once per test. */
export const services = Layer.unwrap(
  Effect.map(temporaryDirectory, directory =>
    Layer.mergeAll(
      NodeServices.layer,
      SqlitePlatform.node({ filename: `${directory}/team.sqlite` }),
      Workspace.layer(installationRoot),
      ShellJobs.layer,
      cryptoLayer,
    ),
  ),
)

/**
 * The absolute path of an installed binary, found on `PATH` without spawning a shell: a spawned command gets an absolute
 * executable, which is what keeps these tests fast on a Nix machine where a PATH exec can stall.
 */
const executable = (name: string) =>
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

/** Runs one process and fails the test when it exits non-zero, so setup failures name the command. */
const run = (cwd: string, command: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd, stdin: 'ignore' }))
        // Drain stdout before waiting on the exit code: a full pipe would block the child.
        const stdout = yield* Stream.decodeText(handle.stdout).pipe(Stream.mkString)
        const exitCode = yield* handle.exitCode

        return { stdout, exitCode: Number(exitCode) }
      }),
    )
    if (result.exitCode !== 0) return yield* Effect.die(new Error(`${command} ${args.join(' ')}: ${result.stdout}`))

    return result.stdout
  })

export const asThread = (thread: string): Invocation => human('alice', { scope: { thread }, correlationId: `corr-${thread}` })

const copyRepository = readyFolder(
  root =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const jj = yield* executable('jj')
      yield* run(root, jj, ['git', 'init'])
      yield* withoutMaintenance(path.join(root, '.git', 'config'))
      yield* fs.writeFileString(path.join(root, 'README.md'), 'base\n')
      yield* run(root, jj, ['describe', '-m', 'base'])
      yield* run(root, jj, ['bookmark', 'create', 'main', '-r', '@'])
      yield* run(root, jj, ['new'])
    }),
  { onFirstUse: true },
)

/** A project repository with a `main` bookmark and an empty working-copy change on top of it (jj, like an agent's project). */
export const initRepo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const jj = yield* executable('jj')
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-team-repo-' })
  // A thread workspace defaults to the sibling `<root>-threads`, which the scoped temporary directory does not cover.
  yield* Effect.addFinalizer(() => fs.remove(`${root}-threads`, { recursive: true, force: true }).pipe(Effect.ignore))
  yield* copyRepository(root)

  return {
    root,
    /** The full description of a revision, as the commit carries it (`jj log -r <rev> -T description`). */
    description: (rev: string) => run(root, jj, ['log', '--no-graph', '-r', rev, '-T', 'description']),
    text: (args: ReadonlyArray<string>) => run(root, jj, args),
  }
})

/**
 * Threads, the team plugin and (when asked) the real workspace plugin, over one installation identity. The team plugin
 * signs rosters and computes commit links with this installation's key, so `did` is the owner key the trailer names.
 */
/** The runtime's part of `notifications.audience` (its core plugin): an audience no roster plugin decides is refused. */
export const undecidedAudience = definePlugin({
  id: 'notifications-audience-base',
  version: '0.0.0',
  operations: [notificationsAudience],
  setup: Effect.succeed([
    contribute(notificationsAudience).impl({
      name: 'undecided',
      run: request =>
        Effect.fail(
          new NotificationAudienceUnsupported({
            audience: request.audience._tag,
            message: `no loaded plugin decides the ${request.audience._tag} audience`,
            hint: 'Turn on the plugin that decides it.',
          }),
        ),
    }),
  ]),
})

export const makeTeamKernel = (options: { readonly workspaces?: boolean; readonly extraPlugins?: ReadonlyArray<Plugin<never>> } = {}) =>
  Effect.gen(function* () {
    const identities = yield* KeyIdentities
    const identity = yield* identities.generate
    const jj = yield* executable('jj')
    const git = yield* executable('git')
    const workspaces =
      options.workspaces === true ? [workspacePlugin({ command: jj, git: { command: git }, environment: gitEnvironment }), toolsCorePlugin()] : []
    const kernel = yield* makeKernelWithBus([threadsPlugin, teamPlugin, ...workspaces, ...(options.extraPlugins ?? [])]).pipe(
      Effect.provideService(LocalInstallation, { identity, url: 'http://127.0.0.1:9' }),
    )

    return { kernel, did: identity.did }
  })
