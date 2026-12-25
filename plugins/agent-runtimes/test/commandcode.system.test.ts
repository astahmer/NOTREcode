import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe } from '@effect/vitest'
import { agentLoopPlugin, agentRun } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'

import { builtin, local, type Runtime, type RuntimeServices } from '@notrecode/runtime'
import { messagesList, messagesSend, threadsArchive, threadsCreate, threadsFork, type Message } from '@notrecode/threads/contracts'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { agentExternalAccount, agentExternalAccountFailed } from '@notrecode/agent-runtime-contracts/accounts'
import { commandcodeAgentId, commandcodeRuntime } from '../src/index.ts'
import { detailOf, live, scratch, spawns, threadWith, type Scratch } from './harness.ts'

const NoConfig = Schema.Struct({})

const agentLoop = builtin({
  id: 'agent-loop',
  description: 'Native agent loop operations; no model is called in these tests.',
  enabledByDefault: true,
  config: NoConfig,
  plugins: () => [agentLoopPlugin()],
})

/** Provides a plugin's spawner and file system from the test entry point, as the real CLI does at boot. */
const withServices = <R, Provided>(plugin: Plugin<R>, services: Layer.Layer<Provided>): Plugin<Exclude<R, Provided>> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

/** Like a per-thread workspace plugin: the thread's directory only when the call carries the thread in its scope. */
const fixtureWorkspace = (options: { readonly root: string; readonly withoutThread: string }) =>
  definePlugin({
    id: 'fixture-workspace',
    version: '1.0.0',
    operations: [workspaceRoot],
    setup: Effect.succeed([
      contribute(workspaceRoot).impl({
        name: 'fixture-root',
        strength: 'default',
        run: () =>
          Effect.map(Effect.service(CurrentInvocation), invocation => ({ root: invocation.scope.thread === undefined ? options.withoutThread : options.root })),
      }),
    ]),
  })

/**
 * The account one `accounts.list` answers, in the fields this runtime reads. The real store belongs to
 * `@notrecode/ai-accounts`, which this package does not depend on: the fixture declares the same operation id and answers it
 * the way that package's list does, so the routing facts (kind, provider, host, enabled, secret) are the ones under test.
 */
const AccountView = Schema.Struct({
  account: Schema.Struct({
    id: Schema.String,
    kind: Schema.String,
    host: Schema.String,
    provider: Schema.NullOr(Schema.String),
    secret: Schema.NullOr(Schema.String),
    enabled: Schema.Boolean,
    priority: Schema.Int,
  }),
  auth: Schema.optionalKey(Schema.NullOr(Schema.Struct({ state: Schema.String, detail: Schema.String }))),
})
type AccountView = typeof AccountView.Type

const accountsListFixture = defineOperation({
  id: 'accounts.list',
  kind: 'query',
  description: 'Lists the AI accounts this fixture holds; the real one is @notrecode/ai-accounts.',
  input: Schema.Struct({ kind: Schema.optionalKey(Schema.String), host: Schema.optionalKey(Schema.String), enabled: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Array(AccountView),
})

const RefusalRecord = Schema.Struct({ account: Schema.String, refusal: Schema.String, message: Schema.String })

const accountsMarkRefusedFixture = defineOperation({
  id: 'accounts.markRefused',
  kind: 'mutation',
  description: 'Records a refused account in this fixture; the real one is @notrecode/ai-accounts.',
  input: RefusalRecord,
  output: Schema.Struct({}),
})

/** The keys an ambient shell could carry into the child: the documented one and the spelling an earlier port read. */
const commandcodeKey = 'COMMAND_CODE_API_KEY'
const legacyKey = 'COMMANDCODE_API_KEY'

/** One `settings.json`-free `cmd` stand-in: it answers the documented NDJSON stream, and says what it was given. */
const fakeCmd = String.raw`
const argv = process.argv.slice(2)
const flag = name => {
  const at = argv.indexOf(name)
  return at === -1 ? null : (argv[at + 1] ?? '')
}
const mode = flag('--fake') ?? 'ok'
const key = process.env.COMMAND_CODE_API_KEY ?? 'none'
const legacy = process.env.COMMANDCODE_API_KEY ?? 'none'
const home = process.env.HOME ?? 'none'
const line = object => process.stdout.write(JSON.stringify(object) + '\n')
if (mode === 'text') {
  process.stdout.write('this release printed its answer as text, not as JSON\n')
} else if (mode === 'events-only') {
  line({ type: 'event', event: { type: 'tool_running', toolCallId: 'call-1', toolName: 'read_file', description: 'README.md' } })
} else if (mode === 'expired-key') {
  line({ type: 'event', event: { type: 'run_error', error: { name: 'TransportError', message: 'POST /alpha/generate → 401 error: Your API key has expired.' } } })
  line({ type: 'result', subtype: 'error', usage: {}, durationMs: 3, finalText: '', error: 'Error: Authentication failed. Please run "cmd login" first.' })
  process.stderr.write('Error: Authentication failed. Please run "cmd login" first.\n')
  process.exitCode = 1
} else if (mode === 'error-result') {
  line({ type: 'result', subtype: 'error', usage: {}, durationMs: 3, finalText: '', error: 'the API key was rejected' })
} else {
  line({ type: 'event', event: { type: 'tool_running', toolCallId: 'call-1', toolName: 'read_file', description: 'README.md' } })
  line({
    type: 'result',
    subtype: 'success',
    sessionId: 'cc-session-1',
    stopReason: 'end_turn',
    usage: {},
    durationMs: 12,
    finalText: [
      'prompt:' + promptOf(flag('-p') ?? ''),
      'model:' + (flag('--model') ?? 'none'),
      'resume:' + (flag('--resume') ?? 'none'),
      'format:' + (flag('--output-format') ?? 'none'),
      'home:' + home,
      'keyPrefix:' + key.slice(0, 9),
      'keyLength:' + key.length,
      'legacy:' + legacy,
      'argv:' + argv.join(' '),
    ].join(' '),
  })
}
`

/** A `cmd` on PATH that is not installed here: a turn that spawns it fails with "could not start", not with an account. */
const notInstalled = {}

interface BootOptions {
  readonly dirs: Scratch
  /** The runtime under test: the fake CLI, or the bare one (its binary is `cmd`, which is not installed here). */
  readonly runtime: Plugin<RuntimeServices>
  readonly accounts?: ReadonlyArray<AccountView>
  readonly plugins?: ReadonlyArray<Plugin<RuntimeServices>>
}

/**
 * One process lifetime on the scratch home: the built-ins, the native agent-loop operations, a workspace root and the
 * runtime under test. `NOTRECODE_HOME` is the scratch home, so the secrets the runtime resolves are that installation's.
 */
const boot = <A, E>(options: BootOptions, use: Effect.Effect<A, E, Kernel | Runtime | NodeServices.NodeServices>) => {
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => [...distribution, agentLoop],
    plugins: [
      fixtureWorkspace({ root: options.dirs.workspace, withoutThread: options.dirs.home }),
      options.runtime,
      ...(options.accounts === undefined ? [] : [accountsFixture(options.accounts)]),
      ...(options.plugins ?? []),
    ],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.dirs.home } })))
  return use.pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
}

/** An accounts plugin that declares the account seams but answers no `accounts.list`. */
const accountSeamsOnly = definePlugin({
  id: 'fixture-account-seams',
  version: '1.0.0',
  operations: [agentExternalAccount, agentExternalAccountFailed],
  setup: Effect.succeed([]),
})

/** The `accounts.list` answer ai-accounts gives, over the rows this test names. */
const accountsFixture = (accounts: ReadonlyArray<AccountView>) =>
  definePlugin({
    id: 'fixture-ai-accounts',
    version: '1.0.0',
    // The real ai-accounts plugin declares the account seams; the Command Code runtime only contributes their impls.
    operations: [accountsListFixture, agentExternalAccount, agentExternalAccountFailed],
    setup: Effect.succeed([
      contribute(accountsListFixture).impl({
        name: 'fixture',
        run: filter =>
          Effect.succeed(
            accounts.filter(
              view =>
                (filter.kind === undefined || view.account.kind === filter.kind) &&
                (filter.host === undefined || view.account.host === filter.host) &&
                (filter.enabled === undefined || view.account.enabled === filter.enabled),
            ),
          ),
      }),
    ]),
  })

const apiAccount = (options: {
  readonly id?: string
  readonly host?: string
  readonly enabled?: boolean
  readonly provider?: string
  readonly secret?: string | null
  readonly auth?: { readonly state: string; readonly detail: string }
}): AccountView => ({
  ...(options.auth === undefined ? {} : { auth: options.auth }),
  account: {
    id: options.id ?? 'commandcode-1',
    kind: 'api',
    host: options.host ?? 'local',
    provider: options.provider ?? 'commandcode',
    secret: options.secret === undefined ? 'secret:COMMANDCODE_KEY' : options.secret,
    enabled: options.enabled ?? true,
    priority: 0,
  },
})

/** The key this installation stores for `secret:COMMANDCODE_KEY`: written where `notre secrets set` writes it. */
const storedKey = 'synthetic-commandcode-key-4f1c'

const writeKey = (dirs: Scratch) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(path.join(dirs.home, 'secrets'), { recursive: true, mode: 0o700 })
    yield* fs.writeFileString(path.join(dirs.home, 'secrets', 'COMMANDCODE_KEY'), `${storedKey}\n`, { mode: 0o600 })
  })

const writeFake = (dirs: Scratch) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const promptFile = new URL('./fixtures/prompt-file.mjs', import.meta.url).href
    yield* fs.makeDirectory(dirs.home, { recursive: true })
    const file = path.join(dirs.home, 'fake-cmd.mjs')
    yield* fs.writeFileString(file, `import { promptOf } from ${JSON.stringify(promptFile)}\n${fakeCmd}`)

    return { binary: process.execPath, args: [file] }
  })

const textOf = (messages: ReadonlyArray<Message>) =>
  messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : []))).join('\n')

const messagesOf = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(kernel.invoke(messagesList, { thread: threadId, limit: 500 }), page => page.messages))

const reasonOf = (runId: string) => Effect.map(detailOf(runId), run => run.reason ?? '')

describe('Command Code (`cmd -p --output-format json`)', () => {
  live(
    'a message longer than a command line reaches the CLI whole, in a file that is removed after the turn',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const runtime = withServices(commandcodeRuntime(yield* writeFake(dirs)), NodeServices.layer)
        yield* writeKey(dirs)
        yield* boot(
          { dirs, runtime, accounts: [apiAccount({})] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const fs = yield* FileSystem.FileSystem
            const path = yield* Path.Path
            const text = `${'x'.repeat(2_000_000)}<the end>`
            const threadId = yield* threadWith(text)
            const run = yield* kernel.invoke(agentRun, { threadId, agent: commandcodeAgentId, wait: true })
            assert.strictEqual(run.state, 'completed')
            assert.include(textOf((yield* messagesOf(threadId)).slice(1)), `prompt:[from file, ${text.length} characters, ends with xxx<the end>]`)
            assert.isFalse(yield* fs.exists(path.join(dirs.workspace, '.tmp', 'notrecode-prompt', run.runId)))
          }),
        )
      }),
    spawns(1),
  )

  live(
    'runs with an isolated home, exact model and no leaked key',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fake = yield* writeFake(dirs)
        yield* writeKey(dirs)
        // A competing credential in the environment every child inherits: neither may reach the CLI.
        const ambient = { key: process.env[commandcodeKey], legacy: process.env[legacyKey] }
        process.env[commandcodeKey] = 'ambient-shell-key-must-not-run'
        process.env[legacyKey] = 'ambient-legacy-key-must-not-run'
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (ambient.key === undefined) delete process.env[commandcodeKey]
            else process.env[commandcodeKey] = ambient.key
            if (ambient.legacy === undefined) delete process.env[legacyKey]
            else process.env[legacyKey] = ambient.legacy
          }),
        )
        const runtime = withServices(commandcodeRuntime(fake), NodeServices.layer)
        yield* boot(
          { dirs, runtime, accounts: [apiAccount({})] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('explain the readme')
            const first = yield* kernel.invoke(agentRun, { threadId, agent: commandcodeAgentId, model: 'deepseek/deepseek-v4.1-flash', wait: true })
            assert.strictEqual(first.state, 'completed')
            assert.strictEqual((yield* detailOf(first.runId)).kind, 'agent.external.commandcode')
            const text = textOf(yield* messagesOf(threadId))
            // The exact id the caller asked for, on the CLI's own `--model`, and the documented output format.
            assert.include(text, 'model:deepseek/deepseek-v4.1-flash')
            assert.include(text, 'format:json')
            assert.include(text, 'prompt:explain the readme')
            // The account's key, and only that: an isolated home, no competing credential, and never in argv.
            assert.include(text, 'keyPrefix:synthetic')
            assert.include(text, `keyLength:${storedKey.length}`)
            assert.include(text, 'legacy:none')
            assert.include(text, `home:${dirs.home}/agent-runtimes/commandcode/commandcode-1`)
            assert.notInclude(text, storedKey)
            assert.notInclude(text, 'ambient-shell-key-must-not-run')
            assert.notInclude(text, 'ambient-legacy-key-must-not-run')
            // The stream's session is the thread's to resume.
            assert.include(JSON.stringify(yield* messagesOf(threadId)), 'cc-session-1')

            yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'and the second readme' }] })
            yield* kernel.invoke(agentRun, { threadId, agent: commandcodeAgentId, model: 'claude-sonnet-5', wait: true })
            const second = textOf(yield* messagesOf(threadId))
            assert.include(second, 'model:claude-sonnet-5')
            assert.include(second, 'resume:cc-session-1')

            // The lease names the reference, never the key, and the run's journal holds neither.
            const lease = yield* kernel.invoke(agentExternalAccount, { agent: commandcodeAgentId, threadId, exclude: [] })
            assert.deepStrictEqual(lease, {
              account: 'commandcode-1',
              environment: {
                HOME: `${dirs.home}/agent-runtimes/commandcode/commandcode-1`,
                [commandcodeKey]: 'secret:COMMANDCODE_KEY',
                [legacyKey]: null,
              },
              host: 'local',
            })
            const journal = JSON.stringify(yield* detailOf(first.runId))
            assert.notInclude(journal, storedKey)
            assert.notInclude(journal, 'secret:COMMANDCODE_KEY')
            assert.notInclude(JSON.stringify(yield* messagesOf(threadId)), storedKey)
          }),
        )
      }),
    spawns(2),
  )

  live(
    'a fork starts from the messages, not in the session of its parent',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fake = yield* writeFake(dirs)
        yield* writeKey(dirs)
        const runtime = withServices(commandcodeRuntime(fake), NodeServices.layer)
        yield* boot(
          { dirs, runtime, accounts: [apiAccount({})] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* threadWith('explain the readme')
            const run = (threadId: string) => kernel.invoke(agentRun, { threadId, agent: commandcodeAgentId, model: 'claude-sonnet-5', wait: true })
            yield* run(parent)
            const fork = yield* kernel.invoke(threadsFork, { threadId: parent })
            yield* kernel.invoke(messagesSend, { thread: fork.id, parts: [{ _tag: 'Text', text: 'aside' }] })
            assert.strictEqual((yield* run(fork.id)).state, 'completed')
            const text = textOf(yield* messagesOf(fork.id))
            assert.include(text, '</conversation-context>\n\naside')
            assert.notInclude(text, 'resume:cc-session-1')
          }),
        )
      }),
    spawns(2),
  )

  live(
    'a missing, disabled, wrong-provider or remote account launches nothing',
    () =>
      Effect.gen(function* () {
        const where = [
          { cases: undefined, expected: /no api account for commandcode is configured/ },
          { cases: [apiAccount({ enabled: false })], expected: /disabled/ },
          { cases: [apiAccount({ provider: 'deepseek' })], expected: /no api account for commandcode is configured/ },
          { cases: [apiAccount({ host: 'builder-1' })], expected: /local profile home/ },
        ] as const
        // Sequential on purpose: each case boots its own installation, and the point is one refusal at a time.
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
        for (const each of where) {
          const dirs = yield* scratch
          const runtime = withServices(commandcodeRuntime(notInstalled), NodeServices.layer)
          yield* boot(
            { dirs, runtime, accounts: each.cases === undefined ? [] : [...each.cases] },
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const threadId = yield* threadWith('go')
              const started = yield* kernel.invoke(agentRun, { threadId, agent: commandcodeAgentId, wait: true })
              assert.strictEqual(started.state, 'failed')
              const reason = yield* reasonOf(started.runId)
              assert.match(reason, each.expected)
              // The CLI was never started: a spawn would have failed on a binary that is not on PATH.
              assert.notInclude(reason, 'could not start cmd')
            }),
          )
        }
      }),
    spawns(0) + 20_000,
  )

  live(
    'an accounts plugin that answers no list refuses instead of running with the ambient login',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const runtime = withServices(commandcodeRuntime(notInstalled), NodeServices.layer)
        yield* boot(
          { dirs, runtime, plugins: [accountSeamsOnly] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('go')
            const started = yield* kernel.invoke(agentRun, { threadId, agent: commandcodeAgentId, wait: true })
            assert.strictEqual(started.state, 'failed')
            const reason = yield* reasonOf(started.runId)
            assert.match(reason, /accounts.list/)
            assert.notInclude(reason, 'could not start cmd')
          }),
        )
      }),
    spawns(0),
  )

  live(
    'no accounts plugin at all refuses instead of running with the ambient login',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const runtime = withServices(commandcodeRuntime(notInstalled), NodeServices.layer)
        yield* boot(
          { dirs, runtime },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('go')
            const started = yield* kernel.invoke(agentRun, { threadId, agent: commandcodeAgentId, wait: true })
            assert.strictEqual(started.state, 'failed')
            const reason = yield* reasonOf(started.runId)
            assert.match(reason, /accounts.list/)
            assert.notInclude(reason, 'could not start cmd')
          }),
        )
      }),
    spawns(0),
  )

  live(
    'a denied thread launches nothing',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fake = yield* writeFake(dirs)
        yield* writeKey(dirs)
        const runtime = withServices(commandcodeRuntime(fake), NodeServices.layer)
        yield* boot(
          { dirs, runtime, accounts: [apiAccount({})] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('go')
            yield* kernel.invoke(threadsCreate, { title: 'other' })
            yield* kernel.invoke(threadsArchive, { thread: threadId })
            const refused = yield* Effect.flip(kernel.invoke(agentRun, { threadId, agent: commandcodeAgentId, wait: true }))
            assert.strictEqual(refused._tag, 'ThreadArchived')
            const messages = yield* messagesOf(threadId)
            assert.notInclude(textOf(messages), 'model:', 'the archived thread ran no turn')
          }),
        )
      }),
    spawns(0),
  )

  live(
    'output the protocol cannot read, and a stream with no result line, are typed failures',
    () =>
      Effect.gen(function* () {
        // A CLI that prints text, and one whose stream stops before the result line: neither is a green turn.
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
        for (const mode of ['text', 'events-only']) {
          const dirs = yield* scratch
          const fake = yield* writeFake(dirs)
          yield* writeKey(dirs)
          const runtime = withServices(commandcodeRuntime({ binary: fake.binary, args: [...fake.args, '--fake', mode] }), NodeServices.layer)
          yield* boot(
            { dirs, runtime, accounts: [apiAccount({})] },
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const threadId = yield* threadWith('go')
              const started = yield* kernel.invoke(agentRun, { threadId, agent: commandcodeAgentId, wait: true })
              assert.strictEqual(started.state, 'failed', mode)
              assert.strictEqual((yield* detailOf(started.runId)).state, 'failed')
              const reason = yield* reasonOf(started.runId)
              assert.match(reason, /--output-format json/, mode)
              assert.strictEqual(textOf(yield* messagesOf(threadId)).trim(), 'go', `${mode}: the agent posted no answer`)
            }),
          )
        }
      }),
    spawns(0) + 20_000,
  )

  live(
    "a refused key is recorded through accounts.markRefused, and the turn names the server's reason",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fake = yield* writeFake(dirs)
        yield* writeKey(dirs)
        const runtime = withServices(commandcodeRuntime({ binary: fake.binary, args: [...fake.args, '--fake', 'expired-key'] }), NodeServices.layer)
        const refusals: Array<typeof RefusalRecord.Type> = []
        const refusalStore = definePlugin({
          id: 'fixture-account-refusals',
          version: '1.0.0',
          operations: [accountsMarkRefusedFixture],
          setup: Effect.succeed([
            contribute(accountsMarkRefusedFixture).impl({
              name: 'fixture',
              run: input =>
                Effect.sync(() => {
                  refusals.push(input)
                  return {}
                }),
            }),
          ]),
        })
        yield* boot(
          { dirs, runtime, accounts: [apiAccount({})], plugins: [refusalStore] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('go')
            const started = yield* kernel.invoke(agentRun, { threadId, agent: commandcodeAgentId, wait: true })
            assert.strictEqual(started.state, 'failed')
            const reason = yield* reasonOf(started.runId)
            assert.include(reason, 'Your API key has expired.')
            assert.include(reason, 'Authentication failed')
            assert.deepStrictEqual(
              refusals.map(each => ({ account: each.account, refusal: each.refusal })),
              [{ account: 'commandcode-1', refusal: 'auth' }],
            )
            assert.include(refusals[0]?.message ?? '', 'Your API key has expired.')
          }),
        )
      }),
    spawns(1),
  )

  live(
    'an account the provider already refused is not run again',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fake = yield* writeFake(dirs)
        yield* writeKey(dirs)
        const runtime = withServices(commandcodeRuntime({ binary: fake.binary, args: fake.args }), NodeServices.layer)
        const refused = apiAccount({ auth: { state: 'unauthenticated', detail: 'refused by the provider: Your API key has expired.' } })
        yield* boot(
          { dirs, runtime, accounts: [refused] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('go')
            const started = yield* kernel.invoke(agentRun, { threadId, agent: commandcodeAgentId, wait: true })
            assert.strictEqual(started.state, 'failed')
            const reason = yield* reasonOf(started.runId)
            assert.include(reason, 'commandcode-1 for commandcode cannot run')
            assert.include(reason, 'Your API key has expired.')
          }),
        )
      }),
    spawns(1),
  )

  live(
    'a result line that reports an error fails the turn with the CLI wording',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fake = yield* writeFake(dirs)
        yield* writeKey(dirs)
        const runtime = withServices(commandcodeRuntime({ binary: fake.binary, args: [...fake.args, '--fake', 'error-result'] }), NodeServices.layer)
        yield* boot(
          { dirs, runtime, accounts: [apiAccount({})] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('go')
            const started = yield* kernel.invoke(agentRun, { threadId, agent: commandcodeAgentId, wait: true })
            assert.strictEqual(started.state, 'failed')
            const reason = yield* reasonOf(started.runId)
            assert.include(reason, 'the API key was rejected')
            // The way out names the CLI's own model listing and the account, never a credential.
            assert.include(reason, 'cmd --list-models')
            assert.notInclude(reason, storedKey)
          }),
        )
      }),
    spawns(1),
  )
})
