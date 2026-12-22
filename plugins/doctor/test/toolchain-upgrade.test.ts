import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Exit, FileSystem, Layer, Path, Schema } from 'effect'
import { local } from '@notrecode/runtime'
import { ToolchainPlan, ToolchainUpgrade } from '@notrecode/toolchain/contracts'
import { environment, platform, scratch } from './harness.ts'

/**
 * A host whose only `PATH` entry is a fixture directory: a `git` that prints the version a file next to it holds (2.43,
 * the release the fleet incident hit), a `brew` that raises that file to 2.50 on `brew upgrade git` and fails on anything
 * else, and an `apt-get` that only answers `--version`; with `aptOwnsGit`, a `dpkg -S` that claims that git. Shell builtins
 * only, so nothing outside the directory runs; the release puts the host's `PATH` back.
 */
const fixtureHost = (options: { readonly brewFails?: boolean; readonly aptOwnsGit?: boolean }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const bin = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-toolchain-host-' }))
    const versionFile = path.join(bin, 'git.version')
    const tool = (name: string, body: string) =>
      Effect.andThen(fs.writeFileString(path.join(bin, name), `#!/bin/sh\n${body}\n`), fs.chmod(path.join(bin, name), 0o755))
    yield* fs.writeFileString(versionFile, '2.43.0\n')
    yield* tool('git', `read version < "${versionFile}"\necho "git version $version"`)
    const upgrade =
      options.brewFails === true ? `echo "Error: git: no bottle available" >&2; exit 1` : `echo 2.50.0 > "${versionFile}"; echo "upgraded git"; exit 0`
    yield* tool(
      'brew',
      `if [ "$1" = --version ]; then echo 'Homebrew 4.4.0'; exit 0; fi\nif [ "$1 $2" = "upgrade git" ]; then ${upgrade}; fi\necho "unexpected: $*" >&2; exit 2`,
    )
    yield* tool('apt-get', `if [ "$1" = --version ]; then echo 'apt 2.7.14'; exit 0; fi\necho "apt-get must not run" >&2; exit 2`)
    if (options.aptOwnsGit === true) yield* tool('dpkg', `if [ "$1 $2" = "-S ${path.join(bin, 'git')}" ]; then echo "git: $2"; exit 0; fi\nexit 1`)
    const hostPath = process.env.PATH ?? ''
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.env.PATH = bin
      }),
      () =>
        Effect.sync(() => {
          process.env.PATH = hostPath
        }),
    )

    return { bin, gitVersion: Effect.map(fs.readFileString(versionFile), text => text.trim()) }
  })

/**
 * One runtime on a scratch home, with `toolchainUpgrade` set as the installation config says. `path` is the `PATH` its
 * environment holds, where the toolchain plugin looks an executable up to read who installed it.
 */
const onHost = <A, E>(options: {
  readonly upgrades: boolean
  readonly path?: string | undefined
  readonly use: (kernel: typeof Kernel.Service) => Effect.Effect<A, E>
}) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    if (options.upgrades) yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { toolchain: { config: { toolchainUpgrade: true } } } } })
    const variables = new Map([['NOTRECODE_HOME', dirs.home]])
    if (options.path !== undefined) variables.set('PATH', options.path)
    return yield* Effect.gen(function* () {
      return yield* options.use(yield* Kernel)
    }).pipe(Effect.provide(local({ project: dirs.project, pluginLoad: 'off' }).pipe(Layer.provide(environment(Object.fromEntries(variables))))))
  })

const upgradeOf = (kernel: typeof Kernel.Service, input: Record<string, Schema.Json>) =>
  Effect.map(kernel.invokeEncoded('toolchain.upgrade', input), Schema.decodeUnknownSync(ToolchainUpgrade))

/** The refusal a failed call carries, as a client prints it. */
const refusalOf = <A, E>(exit: Exit.Exit<A, E>) => {
  assert.isTrue(Exit.isFailure(exit), 'the call is refused')
  return JSON.stringify(exit)
}

// Each case boots the local runtime (SQLite, every built-in): ~0.4 s idle, over 2 s on a loaded machine.
const bootTimeout = 30_000

describe('toolchain.plan', () => {
  it.live(
    'reads the old git, the managers this host has, and the argv each would run to raise it',
    () =>
      Effect.gen(function* () {
        yield* fixtureHost({})
        const plan = yield* onHost({
          upgrades: false,
          use: kernel => Effect.map(kernel.invokeEncoded('toolchain.plan', {}), Schema.decodeUnknownSync(ToolchainPlan)),
        })
        assert.isFalse(plan.skipped)
        assert.deepStrictEqual(plan.managers, ['brew', 'apt-get'])
        assert.deepInclude(
          plan.tools.find(row => row.tool === 'git'),
          { version: '2.43.0', status: 'below' },
        )
        assert.deepInclude(
          plan.tools.find(row => row.tool === 'jj'),
          { version: null, status: 'missing' },
        )
        const git = plan.plans.find(each => each.tool === 'git')
        assert.deepStrictEqual(
          git?.steps.map(step => [step.manager, step.command, step.needsRoot]),
          [
            ['brew', ['brew', 'upgrade', 'git'], false],
            ['apt-get', ['apt-get', 'install', '--only-upgrade', 'git'], true],
          ],
        )
        assert.deepStrictEqual(git?.recheck, ['git', '--version'])
        // An absent optional tool is not a problem, so it gets no plan.
        assert.isUndefined(plan.plans.find(each => each.tool === 'jj'))
        assert.isFalse(plan.upgrades, 'toolchain.upgrade only previews until the installation turns it on')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    bootTimeout,
  )
})

describe('toolchain.upgrade', () => {
  it.live(
    'previews the first step that needs no root and runs nothing without apply',
    () =>
      Effect.gen(function* () {
        const host = yield* fixtureHost({})
        const preview = yield* onHost({ upgrades: true, path: host.bin, use: kernel => upgradeOf(kernel, { tool: 'git' }) })
        assert.deepInclude(preview, { tool: 'git', before: '2.43.0', applied: false, exitCode: null, met: false })
        assert.deepStrictEqual(preview.step.command, ['brew', 'upgrade', 'git'])
        assert.include(preview.why, 'no package manager claims', 'nothing claims the fixture git, so the fixed order decided')
        assert.include(preview.next, 'notre toolchain upgrade git --apply')
        assert.strictEqual(yield* host.gitVersion, '2.43.0')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    bootTimeout,
  )

  it.live(
    'refuses to apply while the installation keeps upgrades off, naming the setting that turns them on',
    () =>
      Effect.gen(function* () {
        const host = yield* fixtureHost({})
        const exit = yield* onHost({ upgrades: false, use: kernel => Effect.exit(upgradeOf(kernel, { tool: 'git', apply: true })) })
        assert.include(refusalOf(exit), 'notre config set toolchain.toolchainUpgrade true')
        assert.strictEqual(yield* host.gitVersion, '2.43.0')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    bootTimeout,
  )

  it.live(
    'runs the step and proves it by reading the version again',
    () =>
      Effect.gen(function* () {
        const host = yield* fixtureHost({})
        const done = yield* onHost({ upgrades: true, use: kernel => upgradeOf(kernel, { tool: 'git', apply: true }) })
        assert.deepInclude(done, { before: '2.43.0', after: '2.50.0', applied: true, exitCode: 0, met: true, minimum: '2.45.0' })
        assert.strictEqual(yield* host.gitVersion, '2.50.0')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    bootTimeout,
  )

  it.live(
    'reports a manager that fails with its own words, and the version it left',
    () =>
      Effect.gen(function* () {
        yield* fixtureHost({ brewFails: true })
        const done = yield* onHost({ upgrades: true, use: kernel => upgradeOf(kernel, { tool: 'git', apply: true }) })
        assert.deepInclude(done, { applied: true, exitCode: 1, after: '2.43.0', met: false })
        assert.include(done.output, 'no bottle available')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    bootTimeout,
  )

  it.live(
    'never elevates: a step that writes the system tree is refused with the command to run yourself',
    () =>
      Effect.gen(function* () {
        yield* fixtureHost({})
        const exit = yield* onHost({ upgrades: true, use: kernel => Effect.exit(upgradeOf(kernel, { tool: 'git', manager: 'apt-get', apply: true })) })
        assert.include(refusalOf(exit), 'sudo apt-get install --only-upgrade git')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    bootTimeout,
  )

  it.live(
    'picks the manager that installed the tool: an apt-owned git is raised by apt-get, so the call names sudo',
    () =>
      Effect.gen(function* () {
        const host = yield* fixtureHost({ aptOwnsGit: true })
        const plan = yield* onHost({
          upgrades: true,
          path: host.bin,
          use: kernel => Effect.map(kernel.invokeEncoded('toolchain.plan', {}), Schema.decodeUnknownSync(ToolchainPlan)),
        })
        const git = plan.plans.find(each => each.tool === 'git')
        assert.deepInclude(git?.choice, { manager: 'apt-get', basis: 'installer' })
        assert.include(git?.choice.why, `\`dpkg -S ${host.bin}/git\` answers \`git: ${host.bin}/git\``)
        assert.strictEqual(git?.steps[0]?.manager, 'apt-get', 'the chosen step comes first')
        const exit = yield* onHost({ upgrades: true, path: host.bin, use: kernel => Effect.exit(upgradeOf(kernel, { tool: 'git', apply: true })) })
        assert.include(refusalOf(exit), 'sudo apt-get install --only-upgrade git')
        assert.strictEqual(yield* host.gitVersion, '2.43.0', 'brew, which did not install this git, never ran')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    bootTimeout,
  )

  it.live(
    'refuses an agent: only a person at this installation changes its tools',
    () =>
      Effect.gen(function* () {
        const host = yield* fixtureHost({})
        const exit = yield* onHost({
          upgrades: true,
          use: kernel =>
            Effect.exit(
              upgradeOf(kernel, { tool: 'git', apply: true }).pipe(
                withInvocation({ participant: { id: 'agent-1', kind: 'agent' }, scope: {}, correlationId: 'agent-1' }),
              ),
            ),
        })
        assert.include(refusalOf(exit), 'only a person at this installation')
        assert.strictEqual(yield* host.gitVersion, '2.43.0')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    bootTimeout,
  )
})
