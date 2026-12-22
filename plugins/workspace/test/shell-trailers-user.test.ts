import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsCorePlugin } from '@notrecode/tools-core'
import { shellRun } from '@notrecode/tools-core/contracts'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { workspacesCreate } from '../src/contracts.ts'
import { workspacePlugin } from '../src/index.ts'
import { asThread, initRepo, services } from './harness.ts'

/**
 * A user sets `templates.commit_trailers` themselves — a `Signed-off-by` line, a `Co-authored-by`, a ticket id. The
 * trailer this plugin adds is a file appended to `JJ_CONFIG`, and a later entry wins: a file that sets the key outright
 * would silently drop the user's own template. So the plugin's file carries the user template, its trailing newline
 * trimmed, then the thread trailer on the next line; a user with nothing set gets only the thread trailer.
 */

/** The installation identity `plugins/federation` serves; workspace reads it by operation id. */
const installationInfo = defineOperation({
  id: 'federation.installation.info',
  kind: 'query',
  description: 'Stand-in for the federation operation of the same id: the installation key a trailer names.',
  input: Schema.Struct({}),
  output: Schema.Struct({ did: Schema.String, url: Schema.String }),
})

const did = 'did:key:z6MkShellTrailerInstallationKeyForTests'

/** The kernel this feature runs in: the workspace plugin, the tools that run the shell, and the installation identity. */
const trailerKernel = () =>
  Effect.gen(function* () {
    const standIns = definePlugin({
      id: 'shell-trailers-user-stand-ins',
      version: '1',
      operations: [installationInfo],
      setup: Effect.succeed([
        contribute(installationInfo).impl({
          name: 'installation',
          strength: 'default',
          run: () => Effect.succeed({ did, url: 'http://127.0.0.1:7340' }),
        }),
      ]),
    })
    // Git needs a committer and a local submodule needs the file protocol: both are set per child, never globally.
    const environment = {
      JJ_USER: 'Plugin Jj',
      JJ_EMAIL: 'plugin@notrecode.test',
      GIT_AUTHOR_NAME: 'Plugin Git',
      GIT_AUTHOR_EMAIL: 'git@notrecode.test',
      GIT_COMMITTER_NAME: 'Plugin Git',
      GIT_COMMITTER_EMAIL: 'git@notrecode.test',
      GIT_ALLOW_PROTOCOL: 'file',
    }
    return yield* makeKernel([standIns, workspacePlugin({ command: 'jj', git: { command: 'git' }, environment }), toolsCorePlugin()])
  })

/**
 * Set for the length of one test: `shell.run` starts from the host environment, which these tests have to steer — the
 * `JJ_CONFIG` a user's terminal carries. Restored after, so the next test starts clean.
 */
const withProcessEnv = (variables: Readonly<Record<string, string | undefined>>) => {
  const apply = Effect.sync(() => {
    const saved = new Map(Object.keys(variables).map(name => [name, globalThis.process.env[name]]))
    for (const [name, value] of Object.entries(variables)) {
      if (value === undefined) delete globalThis.process.env[name]
      else globalThis.process.env[name] = value
    }
    return saved
  })
  const restore = (saved: ReadonlyMap<string, string | undefined>) =>
    Effect.sync(() => {
      for (const [name, value] of saved) {
        if (value === undefined) delete globalThis.process.env[name]
        else globalThis.process.env[name] = value
      }
    })
  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | import('effect').Scope.Scope> =>
    Effect.acquireUseRelease(apply, () => effect, restore)
}

type TrailerKernel = Effect.Success<ReturnType<typeof trailerKernel>>

/** A user-level jj config at `config`, written beside the repository: what a person's own settings file holds. */
const userJjConfig = (config: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-jj-user-' })
    const file = path.join(directory, 'config.toml')
    yield* fs.writeFileString(file, config)

    return file
  })

/** One command in the thread's workspace, as an agent writes it: `shell.run` with no background flag, so it completes. */
const shell = (options: { readonly kernel: TrailerKernel; readonly command: string }) =>
  Effect.gen(function* () {
    const result = yield* options.kernel.invoke(shellRun, { command: options.command }).pipe(withInvocation(asThread('tr1')))
    if (result._tag !== 'Completed') return yield* Effect.die(new Error(`shell.run started a background job: ${result.jobId}`))

    assert.strictEqual(result.exitCode, 0, result.stderr)
    return result
  })

const trailer = `Notrecode-Thread: notre://${did.slice('did:key:'.length)}/thread/tr1`

describe("a user's own commit trailers", () => {
  it.live(
    'are kept, with the thread trailer appended after them',
    () =>
      Effect.gen(function* () {
        const repo = yield* initRepo
        const config = yield* userJjConfig(
          '[user]\nname = "Trailer User"\nemail = "trailer@notrecode.test"\n\n[templates]\ncommit_trailers = \'"Signed-off-by: x"\'\n',
        )
        const kernel = yield* trailerKernel()
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 'tr1', project: repo.root }).pipe(withInvocation(asThread('tr1')))
        yield* withProcessEnv({ JJ_CONFIG: config, NOTRECODE_NO_TRAILERS: undefined })(
          shell({ kernel, command: 'echo work > note.txt && jj commit -m "feat: a shell commit"' }),
        )
        const description = yield* repo.jj.text(['log', '-r', '@-', '-T', 'description'], { cwd: workspace.path })
        assert.include(description, 'Signed-off-by: x', "the user's own trailer is still written")
        assert.include(description, trailer, 'and the thread trailer follows it')
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    // `format_signed_off_by_trailer(self)` names the signer, so the signer is pinned here: `JJ_USER` and `JJ_EMAIL` beat
    // the config file in jj, and a host that exports its own identity (the fleet hosts do) signed it instead of the
    // `[user]` in `JJ_CONFIG`, which is the red this test gave on m1 and emi.
    'keep a valid trailer paragraph when the user template ends in a newline, as the jj helpers do',
    () =>
      Effect.gen(function* () {
        const repo = yield* initRepo
        const config = yield* userJjConfig(
          '[user]\nname = "Trailer User"\nemail = "trailer@notrecode.test"\n\n[templates]\ncommit_trailers = "format_signed_off_by_trailer(self)"\n',
        )
        const kernel = yield* trailerKernel()
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 'tr1', project: repo.root }).pipe(withInvocation(asThread('tr1')))
        yield* withProcessEnv({ JJ_CONFIG: config, JJ_USER: 'Trailer User', JJ_EMAIL: 'trailer@notrecode.test', NOTRECODE_NO_TRAILERS: undefined })(
          shell({ kernel, command: 'echo work > note.txt && jj commit -m "feat: a shell commit"' }),
        )
        const description = yield* repo.jj.text(['log', '--no-graph', '-r', '@-', '-T', 'description'], { cwd: workspace.path })
        assert.include(description, 'Signed-off-by: Trailer User <trailer@notrecode.test>\n' + trailer, 'both trailers form one paragraph')
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'leave the thread trailer alone when the user set none',
    () =>
      Effect.gen(function* () {
        const repo = yield* initRepo
        const config = yield* userJjConfig('[user]\nname = "Trailer User"\nemail = "trailer@notrecode.test"\n')
        const kernel = yield* trailerKernel()
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 'tr1', project: repo.root }).pipe(withInvocation(asThread('tr1')))
        yield* withProcessEnv({ JJ_CONFIG: config, NOTRECODE_NO_TRAILERS: undefined })(
          shell({ kernel, command: 'echo work > note.txt && jj commit -m "feat: a shell commit"' }),
        )
        const description = yield* repo.jj.text(['log', '-r', '@-', '-T', 'description'], { cwd: workspace.path })
        assert.include(description, trailer)
        assert.notInclude(description, '++', 'an unset user template adds no empty line and no stray operator')
      }).pipe(Effect.provide(services)),
    60_000,
  )
})
