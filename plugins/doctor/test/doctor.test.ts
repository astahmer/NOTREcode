import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { healthReport } from '@notrecode/runtime-contracts/health'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Host } from '@notrecode/host'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { DoctorReport } from '@notrecode/runtime-contracts/doctor'
import { distributionBuiltins } from '@notrecode/runtime/builtins'
import { local, type ProfileOptions, Runtime } from '@notrecode/runtime'
import { PluginOperationFailed, pluginsList } from '@notrecode/runtime/plugin-switch-contracts'
import { environment, platform, scratch, toolchainOnPath } from './harness.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

/** One plugin whose exposed command claims a one-letter shortcut (`cli.aliases`), under a group of its own. */
const aliasPlugin = (options: { readonly id: string; readonly operation: string; readonly letter: string }) => {
  const operation = defineOperation({
    id: options.operation,
    kind: 'query',
    description: `${options.operation} lists one thing. Read-only.`,
    input: Schema.Struct({}),
    output: Schema.Struct({ id: Schema.String }),
  })
  return definePlugin({
    id: options.id,
    version: '1.0.0',
    operations: [operation],
    setup: Effect.succeed([
      contribute(operation).impl({ name: 'fixture', run: () => Effect.succeed({ id: options.id }) }),
      exposeTools({
        name: options.id,
        entries: [{ _tag: 'Tool', operation: options.operation, cli: { path: [options.id, 'list'], default: true, aliases: [options.letter] } }],
      }),
    ]),
  })
}

/** `<home>/config.json` with a `cli` section, as someone writes it with `notre config set`. */
const writeCliConfig = (home: string, cli: { readonly aliases?: Readonly<Record<string, string | null>> }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({ cli }))
  })

/** A broken accounts store: `accounts.list` fails with a real error, which the doctor check must report. */
class FixtureAccountsFailure extends Schema.TaggedError<FixtureAccountsFailure>()('FixtureAccountsFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const accountsListFixture = defineOperation({
  id: 'accounts.list',
  kind: 'query',
  description: 'A fixture accounts store that cannot be read. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Array(Schema.Unknown),
  error: FixtureAccountsFailure,
})

const brokenAccountsPlugin = definePlugin({
  id: 'fixture-broken-accounts',
  version: '1.0.0',
  operations: [accountsListFixture],
  setup: Effect.succeed([
    contribute(accountsListFixture).impl({
      name: 'broken',
      run: () => Effect.fail(new FixtureAccountsFailure({ message: 'the account store is unreadable', hint: 'Repair or replace the store.' })),
    }),
  ]),
})

/** An accounts store holding the one account the test profile declares and someone created: `claude-work`. */
const oneAccountPlugin = definePlugin({
  id: 'fixture-one-account',
  version: '1.0.0',
  operations: [accountsListFixture],
  setup: Effect.succeed([
    contribute(accountsListFixture).impl({
      name: 'one',
      run: () => Effect.succeed([{ account: { id: 'claude-work', enabled: true }, auth: { state: 'authenticated', detail: 'signed in' } }]),
    }),
  ]),
})

/**
 * `harness.versions` as the ai-accounts inventory answers it: one CLI newer than its recorded versions, one older, one
 * within. Asked without `recordedOnly`, it also answers a row doctor must never have paid for (a cold `--version` spawn).
 */
const harnessVersionsFixture = defineOperation({
  id: 'harness.versions',
  kind: 'query',
  description: 'A fixture CLI version inventory. Read-only.',
  input: Schema.Struct({ recordedOnly: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Array(Schema.Unknown),
})

const driftedClisPlugin = definePlugin({
  id: 'fixture-drifted-clis',
  version: '1.0.0',
  operations: [harnessVersionsFixture],
  setup: Effect.succeed([
    contribute(harnessVersionsFixture).impl({
      name: 'drifted',
      run: input =>
        Effect.succeed([
          ...(input.recordedOnly === true
            ? []
            : [{ provider: 'copilot', executable: 'copilot', installedState: 'installed', version: '9.0.0', tested: 'newer', testedAgainst: '1.0.0' }]),
          { provider: 'claude', executable: 'claude', installedState: 'installed', version: '2.9.0', tested: 'newer', testedAgainst: '2.1.332' },
          { provider: 'codex', executable: 'codex', installedState: 'installed', version: '0.100.0', tested: 'older', testedAgainst: '0.174.0' },
          { provider: 'opencode', executable: 'opencode', installedState: 'installed', version: '2.4.2', tested: 'within' },
          { provider: 'vibe', executable: 'vibe', installedState: 'missing' },
        ]),
    }),
  ]),
})

/** A plugin manager whose list cannot be read: it replaces the core runtime's own `plugins.list`. */
const brokenPluginListPlugin = definePlugin({
  id: 'fixture-broken-plugin-list',
  version: '1.0.0',
  operations: [pluginsList],
  setup: Effect.succeed([
    contribute(pluginsList).impl({
      name: 'broken',
      run: () => Effect.fail(new PluginOperationFailed({ message: 'the plugin index is unreadable', hint: 'Repair the plugin index.' })),
    }),
  ]),
})

const unknownAccountPlugin = definePlugin({
  id: 'fixture-unknown-account',
  version: '1.0.0',
  operations: [accountsListFixture],
  setup: Effect.succeed([
    contribute(accountsListFixture).impl({
      name: 'unknown',
      run: () => Effect.succeed([{ account: { id: 'vibe-default', enabled: true }, auth: { state: 'unknown', detail: 'No status probe' } }]),
    }),
  ]),
})

/** `models.recommend` for a subscription-only installation: no model id, and the route that does answer, as data. */
const recommendFixture = defineOperation({
  id: 'models.recommend',
  kind: 'query',
  description: 'A fixture model recommendation. Read-only.',
  input: Schema.Struct({ vision: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({
    recommended: Schema.NullOr(Schema.String),
    fallback: Schema.Boolean,
    usable: Schema.Boolean,
    answering: Schema.Array(Schema.String),
  }),
})

const subscriptionOnlyPlugin = definePlugin({
  id: 'fixture-subscription-only',
  version: '1.0.0',
  operations: [recommendFixture],
  setup: Effect.succeed([
    contribute(recommendFixture).impl({
      name: 'subscription',
      run: () =>
        Effect.succeed({
          recommended: null,
          fallback: false,
          usable: true,
          answering: ['codex-default (codex) answers via the Codex CLI'],
        }),
    }),
  ]),
})

/** The built-in checks a plugin may only append to; `skills` is what skills appends, `secrets` secret-stores, `inhibitor` keep-awake. */
const builtinChecks = [
  'home',
  'database',
  'server',
  'config',
  'plugins',
  'trust',
  'lkg',
  'accounts',
  'clis',
  'model',
  'health',
  'disk',
  'queries',
  'tools',
  'network',
  'aliases',
  // The workspace plugin appends `jj-fetch` (a fetch that would drop commits) and `git-lock` (a stale lock a crashed git left behind), and the landing queue ships on, so
  // the workspace plugin is part of a default installation now.
  'jj-fetch',
  'git-lock',
  'skills',
  'secrets',
  'inhibitor',
] as const

/** `config.get` for `agent-loop.defaultAgent`, as the config plugin answers it, in a profile that leaves that plugin off. */
const configGetFixture = defineOperation({
  id: 'config.get',
  kind: 'query',
  description: 'A fixture settings store serving the default agent. Read-only.',
  input: Schema.Struct({ key: Schema.String }),
  output: Schema.Struct({ settings: Schema.Array(Schema.Struct({ value: Schema.Json })) }),
})

/** `agents.get` for the agent a runtime would serve, or a failure when no plugin serves it. */
const agentsGetFixture = defineOperation({
  id: 'agents.get',
  kind: 'query',
  description: 'A fixture agent registry. Read-only.',
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({ id: Schema.String }),
  error: FixtureAccountsFailure,
})

/** `agent-loop.defaultAgent: <id>` (and `agent-loop.agents` when given), with an agent registry that answers it only when `served`. */
const selectedAgentPlugin = (options: { readonly agent: string | null; readonly served: boolean; readonly agents?: Schema.Json }) =>
  definePlugin({
    id: 'fixture-selected-agent',
    version: '1.0.0',
    operations: [configGetFixture, agentsGetFixture],
    setup: Effect.succeed([
      contribute(configGetFixture).impl({
        name: 'fixture',
        run: input => Effect.succeed({ settings: [{ value: input.key === 'agent-loop.agents' ? (options.agents ?? null) : options.agent }] }),
      }),
      contribute(agentsGetFixture).impl({
        name: 'fixture',
        run: input =>
          options.served && input.id === options.agent
            ? Effect.succeed({ id: input.id })
            : Effect.fail(new FixtureAccountsFailure({ message: `no plugin serves agent ${input.id}`, hint: 'Load its runtime.' })),
      }),
    ]),
  })

/** The built-ins without the real model registry and agent loop, whose operations the model-check fixtures stand in for. */
const withoutModelBuiltins = builtinPlugins.filter(entry => entry.id !== 'models' && entry.id !== 'agent-loop')

/** One process lifetime on `home`, as an entry point runs it: `use` runs inside the runtime layer, closed when it ends. */
const session = <A, E>(options: {
  readonly home: string
  readonly profile?: ProfileOptions
  readonly env?: Readonly<Record<string, string>>
  readonly use: Effect.Effect<A, E, Kernel | Runtime>
}) => options.use.pipe(Effect.provide(local(options.profile).pipe(Layer.provide(environment({ NOTRECODE_HOME: options.home, ...options.env })))))

describe('installation.doctor', () => {
  it.live(
    'is an operation: the twenty built-in checks, a check set a plugin only appends to, and a hint on every warn or fail',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            // The encoded boundary answers JSON: decode it into the report a client reads.
            const report = Schema.decodeUnknownSync(DoctorReport)(yield* kernel.invokeEncoded('installation.doctor', {}))
            assert.deepStrictEqual(
              report.findings.map(finding => finding.check),
              [...builtinChecks],
            )
            const problems = report.findings.filter(finding => finding.status === 'warn' || finding.status === 'fail')
            for (const finding of problems) {
              assert.isString(finding.hint, `${finding.check} carries a recovery hint`)
              assert.isAbove(finding.hint?.length ?? 0, 0, `${finding.check} hint is non-empty`)
            }
            const statuses = report.findings.map(finding => finding.status)
            const expectedWorst = statuses.includes('fail') ? 'fail' : statuses.includes('warn') ? 'warn' : 'ok'
            assert.strictEqual(report.worst, expectedWorst, 'worst is the worst finding, with skipped counting as ok')
            // A fresh home has no last known good build: a warning, and ai-accounts is opt-in in this profile.
            assert.strictEqual(report.findings.find(finding => finding.check === 'lkg')?.status, 'warn')
            assert.strictEqual(report.findings.find(finding => finding.check === 'accounts')?.status, 'skipped')
            // A fresh installation includes the REPL and its file and shell tools. Asking for the package name
            // instead of the plugin id used to send people to install a plugin that does not exist.
            const plugins = report.findings.find(finding => finding.check === 'plugins')
            assert.notInclude(plugins?.summary ?? '', 'cli-repl')
            assert.notInclude(plugins?.hint ?? '', 'tools-core')
            // `tools` reads this machine's own versions through the process service the runtime boots with, so it names a
            // tool and the version that tool printed here rather than skipping. Which tool stands for this machine is the
            // host's business: one below a floor is named with the floor it misses and the hint that raises it.
            const tools = report.findings.find(finding => finding.check === 'tools')
            assert.notStrictEqual(tools?.status, 'skipped')
            assert.match(`${tools?.summary ?? ''}\n${tools?.hint ?? ''}`, /\b(?:node|pnpm|git|jj) \d+\.\d+\.\d+/u, 'tools names a version it read on this host')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // The first boot of the whole set, which is what doctor checks: 15.1 s on the Linux host (load 18, module cache off,
    // 2026-12-23) when this file is the first of its worker. The later cases find the modules loaded.
    30_000,
  )

  it.live(
    '`server` warns with the one next step when the server this home records runs at a lowered priority',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const servers = path.join(dirs.home, 'servers')
        const host = yield* Host
        const at = (niceness: number) =>
          session({
            home: dirs.home,
            profile: { project: dirs.project, pluginLoad: 'off' },
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const report = Schema.decodeUnknownSync(DoctorReport)(yield* kernel.invokeEncoded('installation.doctor', {}))

              return report.findings.find(finding => finding.check === 'server')
            }),
          }).pipe(Effect.provideService(Host, { ...host, platform: 'darwin', niceness: () => Effect.succeed(niceness) }))
        assert.strictEqual((yield* at(10))?.summary, 'no `notre serve` runs for this home')
        // `darwin`: a Linux machine may put this very process in its idle class, which is another warning.
        // This process stands for the server: a live pid both files name.
        yield* fs.makeDirectory(servers, { recursive: true })
        for (const file of ['served.json', 'serve.lock']) yield* fs.writeFileString(path.join(servers, file), JSON.stringify({ pid: host.pid }))
        assert.strictEqual((yield* at(0))?.status, 'ok')
        const lowered = yield* at(10)
        assert.strictEqual(lowered?.status, 'warn')
        assert.include(lowered?.summary ?? '', 'nice 10')
        assert.include(lowered?.hint ?? '', 'notre serve --restart')
        // Files a server left before the machine went down: their number is another program's now.
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const other = yield* spawner.spawn(ChildProcess.make(globalThis.process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdin: 'ignore' }))
        for (const file of ['served.json', 'serve.lock']) yield* fs.writeFileString(path.join(servers, file), JSON.stringify({ pid: Number(other.pid) }))
        yield* fs.utimes(path.join(servers, 'serve.lock'), 1_000_000_000, 1_000_000_000)
        assert.strictEqual((yield* at(10))?.summary, 'no `notre serve` runs for this home')
      }).pipe(Effect.provide(platform)),
    30_000,
  )

  it.live(
    '`queries` names which path served the last one-shot query, and warns only when the daemon did not answer',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const record = (route: string) =>
          Effect.andThen(
            fs.makeDirectory(path.join(dirs.home, 'servers'), { recursive: true }),
            fs.writeFileString(path.join(dirs.home, 'servers', 'last-query.json'), JSON.stringify({ operation: 'threads.list', route, at: 1 })),
          )
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const queries = Effect.map(kernel.invokeEncoded('installation.doctor', {}), encoded =>
              Schema.decodeUnknownSync(DoctorReport)(encoded).findings.find(finding => finding.check === 'queries'),
            )
            assert.deepInclude(yield* queries, { status: 'ok', summary: 'no one-shot query recorded yet' })
            yield* record('daemon')
            assert.deepInclude(yield* queries, { status: 'ok', summary: 'the last query (threads.list) was served by the shared daemon' })
            yield* record('serve')
            assert.deepInclude(yield* queries, { status: 'ok', summary: 'the last query (threads.list) was served by `notre serve`' })
            yield* record('no-daemon')
            assert.deepInclude(yield* queries, { status: 'ok', summary: 'the last query (threads.list) ran in-process: no shared daemon was running' })
            yield* record('fallback')
            const fallback = yield* queries
            assert.strictEqual(fallback?.status, 'warn')
            assert.include(fallback?.hint ?? '', 'notre server status')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime once and asks the doctor five times.
    15_000,
  )

  it.live(
    'a CLI newer or older than the versions notrecode recorded is a warning that names both versions and the next step',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off', plugins: [driftedClisPlugin] },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const report = Schema.decodeUnknownSync(DoctorReport)(yield* kernel.invokeEncoded('installation.doctor', {}))
            const clis = report.findings.find(finding => finding.check === 'clis')
            assert.strictEqual(clis?.status, 'warn')
            assert.include(clis?.summary ?? '', 'claude 2.9.0 is newer than 2.1.332')
            assert.include(clis?.summary ?? '', 'codex 0.100.0 is older than 0.174.0')
            assert.notInclude(clis?.summary ?? '', 'opencode')
            assert.notInclude(clis?.summary ?? '', 'copilot', 'doctor reads only the CLIs a runtime recorded versions for')
            assert.include(clis?.hint ?? '', 'notre harness plan')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime (SQLite, every built-in), like the accounts cases.
    15_000,
  )

  it.live(
    'an unknown account is not reported as signed in',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off', plugins: [unknownAccountPlugin] },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const report = Schema.decodeUnknownSync(DoctorReport)(yield* kernel.invokeEncoded('installation.doctor', {}))
            const accounts = report.findings.find(finding => finding.check === 'accounts')
            assert.strictEqual(accounts?.status, 'warn')
            assert.include(accounts?.summary ?? '', 'vibe-default')
            assert.include(accounts?.summary ?? '', 'unknown')
          }),
        })
      }).pipe(Effect.provide(platform)),
    15_000,
  )

  it.live(
    'a broken accounts store is a fail finding with its cause and a hint, not "ai-accounts is off"',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off', plugins: [brokenAccountsPlugin] },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            // The encoded boundary answers JSON: decode it into the report a client reads.
            const report = Schema.decodeUnknownSync(DoctorReport)(yield* kernel.invokeEncoded('installation.doctor', {}))
            const accounts = report.findings.find(finding => finding.check === 'accounts')
            assert.strictEqual(accounts?.status, 'fail', 'a failed accounts.list is not skipped')
            assert.include(accounts?.summary ?? '', 'the account store is unreadable')
            assert.include(accounts?.hint ?? '', 'notre accounts list')
            assert.strictEqual(report.worst, 'fail')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime (SQLite, every built-in): ~0.4 s idle, over 2 s at load 30.
    15_000,
  )

  it.live(
    'doctor respects a deliberate removal even when the active profile still declares the account',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { 'ai-accounts': { enabled: true } } } })
        yield* dirs.writeJson(path.join(dirs.home, 'profiles', 'mine.json'), {
          format: 'notrecode.profile',
          version: 1,
          name: 'mine',
          accounts: [{ provider: 'codex', name: 'codex-work' }],
        })
        yield* session({
          home: dirs.home,
          env: { HOME: dirs.home, NOTRECODE_PROFILE: 'mine' },
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            // First use reconciles the profile. Removing its one account leaves the declaration in place.
            yield* kernel.invokeEncoded('accounts.list', {})
            yield* kernel.invokeEncoded('accounts.remove', { account: 'codex-work', confirm: true })
            const report = Schema.decodeUnknownSync(DoctorReport)(yield* kernel.invokeEncoded('installation.doctor', {}))
            const accounts = report.findings.find(finding => finding.check === 'accounts')
            assert.strictEqual(accounts?.status, 'ok')
            assert.isNull(accounts?.hint)
            assert.deepStrictEqual(yield* kernel.invokeEncoded('accounts.list', {}), [])
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime and the real account store, as the adjacent doctor cases do.
    15_000,
  )

  it.live(
    'an account the active profile declares but the store does not have is a warn with the command that creates it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.makeDirectory(path.join(dirs.home, 'profiles'), { recursive: true })
        yield* fs.writeFileString(
          path.join(dirs.home, 'profiles', 'mine.json'),
          JSON.stringify({
            format: 'notrecode.profile',
            version: 1,
            name: 'mine',
            accounts: [
              { provider: 'claude', name: 'claude-work' },
              { provider: 'codex', name: 'codex-work' },
            ],
          }),
        )
        yield* session({
          home: dirs.home,
          env: { NOTRECODE_PROFILE: 'mine' },
          profile: { project: dirs.project, pluginLoad: 'off', plugins: [oneAccountPlugin] },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const report = Schema.decodeUnknownSync(DoctorReport)(yield* kernel.invokeEncoded('installation.doctor', {}))
            const accounts = report.findings.find(finding => finding.check === 'accounts')
            assert.strictEqual(accounts?.status, 'warn')
            // The store already holds claude-work: only the declared account nobody created is named.
            assert.include(accounts?.summary ?? '', 'codex-work')
            assert.notInclude(accounts?.summary ?? '', 'claude-work are not')
            assert.include(accounts?.hint ?? '', 'notre accounts declare')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime (SQLite, every built-in): ~0.4 s idle, over 2 s at load 30.
    15_000,
  )

  it.live(
    'a plugin list that cannot be read is a fail finding with its cause, not "no unmet requirements"',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off', plugins: [brokenPluginListPlugin] },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const report = Schema.decodeUnknownSync(DoctorReport)(yield* kernel.invokeEncoded('installation.doctor', {}))
            const plugins = report.findings.find(finding => finding.check === 'plugins')
            assert.strictEqual(plugins?.status, 'fail', 'a failed plugins.list is not read as nothing unmet')
            assert.include(plugins?.summary ?? '', 'the plugin index is unreadable')
            assert.include(plugins?.hint ?? '', 'notre plugins list')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime (SQLite, every built-in): ~0.4 s idle, over 2 s at load 30.
    15_000,
  )

  it.live(
    'the health check reports a recorded background failure and carries its own recovery hint',
    () =>
      Effect.gen(function* () {
        yield* toolchainOnPath
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(healthReport, {
              source: 'fixture.doctor',
              problem: 'the fixture could not write',
              hint: 'Run `notre health` and fix the fixture.',
            })
            // The encoded boundary answers JSON: decode it into the report a client reads.
            const report = Schema.decodeUnknownSync(DoctorReport)(yield* kernel.invokeEncoded('installation.doctor', {}))
            const health = report.findings.find(finding => finding.check === 'health')
            assert.strictEqual(health?.status, 'warn')
            assert.strictEqual(health?.summary, 'the fixture could not write (1 background failure)')
            assert.strictEqual(health?.hint, 'Run `notre health` and fix the fixture.')
            assert.strictEqual(report.worst, 'warn')
            yield* kernel.invoke(healthReport, { source: 'fixture.read', problem: 'the fixture could not read', hint: 'Check the fixture.' })
            const next = Schema.decodeUnknownSync(DoctorReport)(yield* kernel.invokeEncoded('installation.doctor', {}))
            assert.match(
              next.findings.find(finding => finding.check === 'health')?.summary ?? '',
              /^the fixture could not (read|write) \(2 background failures\)$/,
            )
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime twice (the health store and the doctor call): ~0.4 s idle, over 2 s at load 30.
    15_000,
  )

  it.live(
    'the disk check warns on a database over the size it is given, never by running `df`',
    () =>
      Effect.gen(function* () {
        yield* toolchainOnPath
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            // Grow the database past 1 MB with one large message: the check measures the file, not a disk-wide `df`.
            const thread = yield* kernel.invoke(threadsCreate, { title: 'disk' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'x'.repeat(2 * 1024 * 1024) }] })
            const report = Schema.decodeUnknownSync(DoctorReport)(yield* kernel.invokeEncoded('installation.doctor', { diskWarnMegabytes: 1 }))
            const disk = report.findings.find(finding => finding.check === 'disk')
            assert.strictEqual(disk?.status, 'warn')
            assert.include(disk?.summary ?? '', 'MB')
            assert.include(disk?.hint ?? '', 'notre runs prune')
            assert.strictEqual(report.worst, 'warn')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime (SQLite, every built-in): ~0.4 s idle, over 2 s at load 30.
    15_000,
  )

  it.live(
    'a saved config the next boot would reject is a fail finding naming the file and what it holds',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            // The running process keeps what it booted with; a hand-edited file is what the next boot reads.
            yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ server: { port: 'nope' } }))
            const report = Schema.decodeUnknownSync(DoctorReport)(yield* kernel.invokeEncoded('installation.doctor', {}))
            const config = report.findings.find(finding => finding.check === 'config')
            assert.strictEqual(config?.status, 'fail', 'a config the next boot rejects is never "every saved setting applies"')
            assert.include(config?.summary ?? '', 'config.json')
            assert.include(config?.summary ?? '', 'port')
            assert.include(config?.hint ?? '', 'next restart')
            assert.strictEqual(report.worst, 'fail')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime (SQLite, every built-in): ~0.4 s idle, over 2 s at load 30.
    15_000,
  )

  it.live(
    'the model check warns about a saved agent-loop.defaultAgent: it is retired, and the hint names how to pick a route',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile: {
            project: dirs.project,
            pluginLoad: 'off',
            builtins: () => withoutModelBuiltins,
            plugins: [selectedAgentPlugin({ agent: 'codex', served: true })],
          },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const report = Schema.decodeUnknownSync(DoctorReport)(yield* kernel.invokeEncoded('installation.doctor', {}))
            const model = report.findings.find(finding => finding.check === 'model')
            assert.strictEqual(model?.status, 'warn', 'no turn runs on it any more, served or not')
            assert.include(model?.summary ?? '', 'agent-loop.defaultAgent (codex) is retired')
            assert.include(model?.hint ?? '', 'Use for new threads')
            assert.include(model?.hint ?? '', 'notre config unset agent-loop.defaultAgent')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime (SQLite, every built-in): ~0.4 s idle, over 2 s at load 30.
    15_000,
  )

  it.live(
    'the model check names a saved agent with no model, native or on a CLI harness, since a turn that names it is refused',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const agents = [
          { id: 'default' },
          { id: 'reviewer' },
          { id: 'coder', model: 'scripted/default' },
          { id: 'cli', harness: 'codex' },
          { id: 'tuned', harness: 'codex', model: 'codex/gpt-6.1-sol' },
        ]
        yield* session({
          home: dirs.home,
          profile: {
            project: dirs.project,
            pluginLoad: 'off',
            builtins: () => withoutModelBuiltins,
            plugins: [selectedAgentPlugin({ agent: null, served: true, agents })],
          },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const report = Schema.decodeUnknownSync(DoctorReport)(yield* kernel.invokeEncoded('installation.doctor', {}))
            const model = report.findings.find(finding => finding.check === 'model')
            assert.strictEqual(model?.status, 'warn')
            assert.include(model?.summary ?? '', '@reviewer has no model')
            assert.notInclude(model?.summary ?? '', '@coder')
            // Owner 2026-12-16 (option b): a harness agent with no model would run its CLI's own default, so it is named too.
            assert.include(model?.summary ?? '', '@cli (codex) runs on a CLI harness with no model of its own')
            assert.notInclude(model?.summary ?? '', '@tuned')
            assert.include(model?.hint ?? '', 'notre agents save --agent.handle reviewer --agent.model')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime (SQLite, every built-in): ~0.4 s idle, over 2 s at load 30.
    15_000,
  )

  it.live(
    'the model check counts a subscription-only installation as answered, naming the CLI it answers through',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off', builtins: () => withoutModelBuiltins, plugins: [subscriptionOnlyPlugin] },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const report = Schema.decodeUnknownSync(DoctorReport)(yield* kernel.invokeEncoded('installation.doctor', {}))
            const model = report.findings.find(finding => finding.check === 'model')
            // `recommended` is null because a subscription is not a model: the check used to read that alone and warn
            // `no model account` while `notre -p` answered through Codex (QA 2026-12-09, finding 3).
            assert.strictEqual(model?.status, 'ok')
            assert.strictEqual(model?.summary, 'codex-default (codex) answers via the Codex CLI')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime (SQLite, every built-in): ~0.4 s idle, over 2 s at load 30.
    15_000,
  )

  it.live(
    'a shortcut two plugins claim is a warning naming both and the setting that settles it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // The session provides only Kernel and Runtime: the file write rides in with the outer services.
        const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
        yield* session({
          home: dirs.home,
          profile: {
            project: dirs.project,
            pluginLoad: 'off',
            plugins: [aliasPlugin({ id: 'notes', operation: 'notes.list', letter: 'n' }), aliasPlugin({ id: 'nectar', operation: 'nectar.list', letter: 'n' })],
          },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const aliases = Effect.map(kernel.invokeEncoded('installation.doctor', {}), encoded =>
              Schema.decodeUnknownSync(DoctorReport)(encoded).findings.find(finding => finding.check === 'aliases'),
            )
            const warned = yield* aliases
            assert.strictEqual(warned?.status, 'warn', 'neither plugin keeps the letter, so the doctor names the clash')
            assert.include(warned?.summary ?? '', 'notes.list')
            assert.include(warned?.summary ?? '', 'nectar.list')
            assert.match(warned?.hint ?? '', /notre config set cli\.aliases '\{"n":"(?:notes|nectar)\.list"\}'/u)
            // The setting hands the letter to one operation: the clash is settled, and the check says so.
            yield* writeCliConfig(dirs.home, { aliases: { n: 'notes.list' } }).pipe(Effect.provideContext(services))
            const settled = yield* aliases
            assert.strictEqual(settled?.status, 'ok')
            assert.include(settled?.summary ?? '', 'cli.aliases')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime (SQLite, every built-in): ~0.4 s idle, over 2 s at load 30.
    15_000,
  )
})
