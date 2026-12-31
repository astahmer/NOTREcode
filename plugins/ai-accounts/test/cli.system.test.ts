import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Record, Ref, Schema, Stream, Tracer } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  accountsAdd,
  accountsList,
  accountsSignIn,
  accountsMarkRefused,
  accountsObserveRateLimits,
  accountsQuota,
  accountsRefresh,
  accountsSelect,
  accountsStatus,
} from '../src/contracts.ts'
import { accountsKernel, fakeCli, type FakeProfiles, type KernelOptions, recordingTracer, scratch, sentinel, withEnv, withStore } from './harness.ts'

// Each test spawns several Node processes (the fake CLIs, one per status or quota read); on a loaded machine a cold
// `node` start alone can take a few hundred milliseconds.
const spawns = { timeout: 15_000 }
// fleet.run goes through /bin/sh, which measured 0.5–9 s per start on the loaded development machine (macOS); two
// shell starts per test.
const shellSpawns = { timeout: 30_000 }

const resetsAt = '2030-01-01T00:00:00.000Z'

const profiles: FakeProfiles = {
  'claude-1': { loggedIn: true, method: 'claude.ai', fiveHour: 30, sevenDay: 50, resetsAt },
  'claude-2': { loggedIn: false },
  'claude-spent': { loggedIn: true, fiveHour: 100, sevenDay: 70, resetsAt },
  'claude-extra': {
    loggedIn: true,
    fiveHour: 100,
    sevenDay: 70,
    resetsAt,
    extra: { is_enabled: true, monthly_limit: 5000, used_credits: 100, utilization: 2 },
  },
  // Two entries signed in as one login whose provider bills past the plan.
  'claude-bills': { loggedIn: true, email: 'ana@example.test', fiveHour: 40, sevenDay: 10, resetsAt, extra: { is_enabled: true } },
  'claude-bills-too': { loggedIn: true, email: 'ana@example.test', fiveHour: 40, sevenDay: 10, resetsAt, extra: { is_enabled: true } },
  // Its provider billed 200.00 beyond the plan, far from a full window.
  'claude-billed': {
    loggedIn: true,
    fiveHour: 40,
    sevenDay: 10,
    resetsAt,
    extra: { is_enabled: true, monthly_limit: 20_000, used_credits: 20_000, utilization: 100 },
  },
  'claude-fresh': { loggedIn: true, fiveHour: 5, sevenDay: 10, resetsAt },
  'codex-1': { loggedIn: true, method: 'ChatGPT', primary: 12, secondary: 40, resetsAtSeconds: 1_900_000_000 },
  'codex-2': { loggedIn: false },
  'opencode-1': { loggedIn: true },
  'opencode-2': { loggedIn: false },
  'opencode-old': { loggedIn: true, usageEndpoint: 'missing' },
  'copilot-1': { loggedIn: true, premiumUsed: 180 },
  'claude-r': { loggedIn: true },
  // Answers get_usage well after a select's deadline in these tests.
  'claude-slow': { loggedIn: true, fiveHour: 20, sevenDay: 20, resetsAt, usageDelayMs: 1_500 },
}

const kernelWithFakes = (options: { readonly probeOnSelect?: boolean; readonly probeDeadlineMs?: number; readonly plugins?: KernelOptions['plugins'] } = {}) =>
  Effect.gen(function* () {
    const where = yield* scratch
    return yield* accountsKernel({
      accounts: {
        cli: fakeCli(where.fakeCli, profiles),
        cliTimeoutMs: 10_000,
        probeOnSelect: options.probeOnSelect ?? false,
        probeDeadlineMs: options.probeDeadlineMs ?? 2_000,
      },
      plugins: options.plugins ?? [],
    })
  })

const cliRuns = (spans: ReadonlyArray<Tracer.NativeSpan>) => spans.filter(span => span.name === 'account cli run').length

describe('status through the official CLIs, one profile per account', () => {
  it.live(
    'each account answers for its own profile: the fake CLI only knows which one through the profile variable',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* kernelWithFakes()
        for (const input of [
          { id: 'claude-1', kind: 'claude' },
          { id: 'claude-2', kind: 'claude' },
          { id: 'codex-1', kind: 'codex' },
          { id: 'codex-2', kind: 'codex' },
          { id: 'opencode-1', kind: 'opencode' },
          { id: 'opencode-2', kind: 'opencode' },
          { id: 'copilot-1', kind: 'copilot' },
        ] as const)
          yield* kernel.invoke(accountsAdd, input)
        const states = yield* Effect.forEach(['claude-1', 'claude-2', 'codex-1', 'codex-2', 'opencode-1', 'opencode-2', 'copilot-1'], account =>
          Effect.map(kernel.invoke(accountsStatus, { account }), status => [account, status.state, status.method]),
        )
        assert.deepStrictEqual(states, [
          ['claude-1', 'authenticated', 'claude.ai'],
          ['claude-2', 'unauthenticated', null],
          ['codex-1', 'authenticated', 'chatgpt'],
          ['codex-2', 'unauthenticated', null],
          ['opencode-1', 'authenticated', 'opencode-console'],
          ['opencode-2', 'unauthenticated', null],
          ['copilot-1', 'unknown', null],
        ])
        const listed = yield* kernel.invoke(accountsList, { kind: 'claude' })
        assert.deepStrictEqual(
          listed.map(view => view.auth?.state),
          ['authenticated', 'unauthenticated'],
        )
      }),
    spawns,
  )

  it.live(
    'a missing binary fails with the binary name and how to point at it, never the output',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({ accounts: { cli: { codex: { binary: '/nonexistent/codex' } } } })
        yield* kernel.invoke(accountsAdd, { id: 'codex-1', kind: 'codex' })
        const failure = yield* Effect.flip(kernel.invoke(accountsStatus, { account: 'codex-1' }))
        assert(failure._tag === 'AccountCliFailure')
        assert.match(failure.message, /could not start \/nonexistent\/codex/)
        assert.match(failure.hint, /cli\.<kind>\.binary/)
      }),
    spawns,
  )
})

describe('quota through the official CLIs', () => {
  it.live(
    "Claude's get_usage, Codex's app-server rate limits and OpenCode's usage limits and Copilot's monthly allowance become windows",
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* kernelWithFakes()
        yield* kernel.invoke(accountsAdd, { id: 'claude-1', kind: 'claude' })
        yield* kernel.invoke(accountsAdd, { id: 'codex-1', kind: 'codex' })
        yield* kernel.invoke(accountsAdd, { id: 'opencode-1', kind: 'opencode' })
        yield* kernel.invoke(accountsAdd, { id: 'opencode-old', kind: 'opencode' })
        yield* kernel.invoke(accountsAdd, { id: 'copilot-1', kind: 'copilot' })
        const claude = yield* kernel.invoke(accountsQuota, { account: 'claude-1' })
        assert.deepInclude(claude, { state: 'known', exhausted: false, remainingPercent: 50 })
        assert.deepStrictEqual(
          claude.windows.map(window => [window.id, window.usedPercent]),
          [
            ['five_hour', 30],
            ['seven_day', 50],
            ['model:fable', 100],
          ],
          'a spent model-scoped window does not make the account exhausted',
        )
        const codex = yield* kernel.invoke(accountsQuota, { account: 'codex-1' })
        assert.deepInclude(codex, { state: 'known', remainingPercent: 60 })
        assert.strictEqual(codex.windows[0]?.resetsAt, 1_900_000_000_000)
        const opencode = yield* kernel.invoke(accountsQuota, { account: 'opencode-1' })
        assert.deepInclude(opencode, { state: 'known', exhausted: false, remainingPercent: 50 })
        assert.deepStrictEqual(
          opencode.windows.map(window => [window.id, window.kind, window.usedPercent, window.windowMinutes]),
          [
            ['rolling', 'session', 25, 300],
            ['weekly', 'weekly', 50, 10_080],
            ['monthly', 'monthly', 10, 43_200],
          ],
        )
        // An OpenCode before the endpoint answers 404: unknown with the minimum version to update to, never a failure.
        const old = yield* kernel.invoke(accountsQuota, { account: 'opencode-old' })
        assert.deepInclude(old, { state: 'unknown', remainingPercent: null })
        assert.match(old.reason ?? '', /2\.2\.0/)
        const copilot = yield* kernel.invoke(accountsQuota, { account: 'copilot-1' })
        assert.deepInclude(copilot, { state: 'known', exhausted: false, remainingPercent: 40 })
        assert.deepInclude(copilot.windows[0], { id: 'premium_interactions', used: 180, limit: 300, resetsAt: Date.UTC(2027, 0, 1) })
        // Signed in by a token reference: the CLI gets the token as a turn does, and nothing recorded carries it.
        yield* kernel.invoke(accountsAdd, { id: 'copilot-token', kind: 'copilot', secret: 'secret:COPILOT_TEST_TOKEN' })
        const byToken = yield* kernel.invoke(accountsQuota, { account: 'copilot-token' }).pipe(withEnv({ COPILOT_TEST_TOKEN: sentinel }))
        assert.deepInclude(byToken, { state: 'known', remainingPercent: 100 })
        assert.notInclude(JSON.stringify(byToken), sentinel)
        const unresolved = yield* kernel.invoke(accountsQuota, { account: 'copilot-token' }).pipe(withEnv({}))
        assert.deepInclude(unresolved, { state: 'unknown' })
        assert.match(unresolved.reason ?? '', /secret:COPILOT_TEST_TOKEN could not be resolved/)
      }),
    spawns,
  )

  it.live(
    'a spent plan window exhausts the account until its reset, unless the user allowed billed extra usage',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* kernelWithFakes()
        yield* kernel.invoke(accountsAdd, { id: 'claude-spent', kind: 'claude' })
        yield* kernel.invoke(accountsAdd, { id: 'claude-extra', kind: 'claude', allowExtraUsage: true })
        const spent = yield* kernel.invoke(accountsQuota, { account: 'claude-spent' })
        assert.deepInclude(spent, { exhausted: true, exhaustedUntil: Date.parse(resetsAt), reason: 'plan spent: Session' })
        const extra = yield* kernel.invoke(accountsQuota, { account: 'claude-extra' })
        assert.isFalse(extra.exhausted)
        assert.deepInclude(extra.extraUsage, { enabled: true, used: 1, monthlyLimit: 50 })
      }),
    spawns,
  )

  it.live(
    'a plan reset early routes again at the next reading, whether its limit came from the windows or from a refused turn',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* kernelWithFakes()
        // The fake CLI reads 30% and 50% for claude-1: what the provider answers once the plan was reset before its date.
        yield* kernel.invoke(accountsAdd, { id: 'claude-1', kind: 'claude' })
        const spend = kernel.invoke(accountsObserveRateLimits, {
          account: 'claude-1',
          windows: [{ id: 'seven_day', usedPercent: 100, resetsAt: Date.parse(resetsAt), status: 'rejected' }],
        })
        const readAgain = Effect.gen(function* () {
          const fresh = yield* kernel.invoke(accountsQuota, { account: 'claude-1' })
          assert.deepInclude(fresh, { state: 'known', exhausted: false, exhaustedUntil: null, remainingPercent: 50 })
          assert.strictEqual((yield* kernel.invoke(accountsSelect, { kind: 'claude' })).account.id, 'claude-1')
        })
        assert.deepInclude(yield* spend, { exhausted: true, reason: 'plan spent: Weekly' })
        yield* readAgain
        yield* spend
        yield* kernel.invoke(accountsMarkRefused, { account: 'claude-1', refusal: 'quota', message: 'usage limit reached' })
        yield* readAgain
      }),
    spawns,
  )

  it.live(
    'a refusal no spent window explains still holds after a reading with headroom',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* kernelWithFakes()
        yield* kernel.invoke(accountsAdd, { id: 'claude-1', kind: 'claude' })
        yield* kernel.invoke(accountsQuota, { account: 'claude-1' })
        yield* kernel.invoke(accountsMarkRefused, { account: 'claude-1', refusal: 'quota', message: 'usage limit reached' })
        const fresh = yield* kernel.invoke(accountsQuota, { account: 'claude-1' })
        assert.deepInclude(fresh, { exhausted: true, remainingPercent: 50, reason: 'usage limit reached' })
      }),
    spawns,
  )
})

describe('selection with fresh CLI readings', () => {
  it.live(
    'probeOnSelect skips signed-out and exhausted accounts; most-remaining picks the emptiest window',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* kernelWithFakes({ probeOnSelect: true })
        yield* kernel.invoke(accountsAdd, { id: 'claude-2', kind: 'claude', priority: 0 })
        yield* kernel.invoke(accountsAdd, { id: 'claude-spent', kind: 'claude', priority: 1 })
        yield* kernel.invoke(accountsAdd, { id: 'claude-1', kind: 'claude', priority: 2 })
        yield* kernel.invoke(accountsAdd, { id: 'claude-fresh', kind: 'claude', priority: 3 })
        const byPriority = yield* kernel.invoke(accountsSelect, { kind: 'claude' })
        assert.strictEqual(byPriority.account.id, 'claude-1')
        assert.deepStrictEqual(
          byPriority.skipped.map(entry => entry.account),
          ['claude-2', 'claude-spent'],
        )
        assert.match(byPriority.skipped[0]?.reason ?? '', /signed out/)
        assert.match(byPriority.skipped[1]?.reason ?? '', /quota exhausted until 2030-01-01/)
        const emptiest = yield* kernel.invoke(accountsSelect, { kind: 'claude', strategy: 'most-remaining' })
        assert.strictEqual(emptiest.account.id, 'claude-fresh')
      }),
    spawns,
  )

  it.live(
    'a signed-in account costs one process per stale reading: the usage read proves the sign-in, a fresh one reads nothing',
    () =>
      Effect.gen(function* () {
        const { spans, tracer } = recordingTracer()
        const { kernel } = yield* kernelWithFakes({ probeOnSelect: true })
        yield* kernel.invoke(accountsAdd, { id: 'claude-1', kind: 'claude' })
        const select = kernel.invoke(accountsSelect, { kind: 'claude' }).pipe(Effect.provideService(Tracer.Tracer, tracer))
        yield* select
        assert.strictEqual(cliRuns(spans), 1, 'get_usage only; no separate auth status process')
        const [view] = yield* kernel.invoke(accountsList, {})
        assert.deepInclude(view?.quota, { state: 'known', remainingPercent: 50 })
        assert.strictEqual(view?.auth?.state, 'authenticated')
        yield* select
        assert.strictEqual(cliRuns(spans), 1, 'within the TTL the second select starts no process')
      }),
    spawns,
  )

  it.live(
    'an account whose provider bills past the plan is asked once who is signed in, so what one entry of a login reads stops the other',
    () =>
      Effect.gen(function* () {
        const { spans, tracer } = recordingTracer()
        const { kernel } = yield* kernelWithFakes({ probeOnSelect: true })
        yield* kernel.invoke(accountsAdd, { id: 'claude-bills', kind: 'claude' })
        yield* kernel.invoke(accountsAdd, { id: 'claude-bills-too', kind: 'claude' })
        const select = kernel.invoke(accountsSelect, { kind: 'claude' }).pipe(Effect.provideService(Tracer.Tracer, tracer))
        yield* select
        assert.strictEqual(cliRuns(spans), 4, 'a usage read and one status read for each')
        yield* select
        assert.strictEqual(cliRuns(spans), 4, 'nobody is asked twice')
        yield* kernel.invoke(accountsObserveRateLimits, {
          account: 'claude-bills',
          windows: [{ id: 'five_hour', usedPercent: 99, resetsAt: Date.parse(resetsAt), status: 'allowed' }],
        })
        const stopped = yield* Effect.flip(select)
        assert(stopped._tag === 'NoAccountAvailable')
        assert.deepStrictEqual(stopped.skipped.map(entry => entry.account).toSorted(), ['claude-bills', 'claude-bills-too'])
      }),
    spawns,
  )

  it.live(
    'a read that shows more extra usage billed than the one before stops the account, and the next read does not bring it back',
    () =>
      Effect.gen(function* () {
        const { kernel, database } = yield* kernelWithFakes()
        yield* kernel.invoke(accountsAdd, { id: 'claude-billed', kind: 'claude' })
        const read = kernel.invoke(accountsQuota, { account: 'claude-billed' })
        const first = yield* read
        assert.isFalse(first.exhausted, 'one amount alone says nothing about now')
        const billed = first.extraUsage
        assert(billed !== null)
        yield* withStore(database, store => store.saveQuota({ ...first, extraUsage: { ...billed, used: 199.5 } }))
        for (const _ of ['the rise', 'the same amount again']) {
          const quota = yield* read
          assert.isTrue(quota.exhausted)
          assert.strictEqual(quota.exhaustedUntil, Date.parse(resetsAt))
          assert.match(quota.reason ?? '', /the provider billed extra usage on this login/)
        }
      }),
    spawns,
  )

  it.live(
    'a read slower than the deadline: the select routes on the recorded reading, the read lands later and is shared',
    () =>
      Effect.gen(function* () {
        const { spans, tracer } = recordingTracer()
        const { kernel } = yield* kernelWithFakes({ probeOnSelect: true, probeDeadlineMs: 100 })
        yield* kernel.invoke(accountsAdd, { id: 'claude-slow', kind: 'claude' })
        const traced = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, Tracer.Tracer, tracer)
        const selection = yield* traced(kernel.invoke(accountsSelect, { kind: 'claude' }))
        assert.strictEqual(selection.account.id, 'claude-slow', 'an unread account stays usable')
        assert.isNull((yield* kernel.invoke(accountsList, {}))[0]?.quota, 'the select returned before the read answered')
        const selectSpan = spans.find(span => span.name === 'accounts select')
        assert.strictEqual(selectSpan?.attributes.get('reads.settled'), false)
        // A refresh while the read runs joins it instead of starting a second process.
        const [view] = yield* traced(kernel.invoke(accountsRefresh, {}))
        assert.deepInclude(view?.quota, { state: 'known', remainingPercent: 80 })
        assert.strictEqual(cliRuns(spans), 1)
      }),
    spawns,
  )
})

describe('accounts.signIn', () => {
  it.live(
    'instructions name the profile and the official command; interactive runs it, then checks the status',
    () =>
      Effect.gen(function* () {
        const { kernel, profilesRoot } = yield* kernelWithFakes()
        yield* kernel.invoke(accountsAdd, { id: 'claude-1', kind: 'claude' })
        const instructions = yield* kernel.invoke(accountsSignIn, { account: 'claude-1' })
        assert.deepStrictEqual(instructions.environment, { CLAUDE_CONFIG_DIR: `${profilesRoot}/claude/claude-1` })
        assert.deepStrictEqual(instructions.command.slice(-2), ['auth', 'login'])
        assert.match(instructions.shell, /^env -u ANTHROPIC_API_KEY .*CLAUDE_CONFIG_DIR=.*claude-1 .*auth login$/)
        assert.isNull(instructions.status)
        const interactive = yield* kernel.invoke(accountsSignIn, { account: 'claude-1', mode: 'interactive' })
        assert.strictEqual(interactive.status?.state, 'authenticated')
      }),
    spawns,
  )
})

/** The shape of the fleet plugin's `fleet.run`, which ai-accounts calls by id. */
const fleetRun = defineOperation({
  id: 'fleet.run',
  kind: 'mutation',
  input: Schema.Struct({
    command: Schema.String,
    workerId: Schema.optionalKey(Schema.String),
    placement: Schema.optionalKey(Schema.String),
    timeoutMs: Schema.optionalKey(Schema.Number),
  }),
  output: Schema.Struct({
    placement: Schema.Struct({ workerId: Schema.String }),
    result: Schema.Struct({ exitCode: Schema.NullOr(Schema.Number), stdout: Schema.String, stderr: Schema.String }),
  }),
})

/** The shape of the fleet plugin's `fleet.exec` subscription: one frame per output chunk, then exactly one exit. */
const fleetExecEvent = Schema.Union([
  Schema.TaggedStruct('Stdout', { text: Schema.String }),
  Schema.TaggedStruct('Stderr', { text: Schema.String }),
  Schema.TaggedStruct('Applied', { changed: Schema.Number, conflicts: Schema.Array(Schema.String), truncated: Schema.Boolean }),
  Schema.TaggedStruct('Exited', {
    exitCode: Schema.NullOr(Schema.Number),
    signal: Schema.NullOr(Schema.String),
    timedOut: Schema.Boolean,
    ranOn: Schema.String,
  }),
])
type FleetExecEvent = typeof fleetExecEvent.Type

/** The shape of the fleet plugin's `fleet.exec`, which ai-accounts streams by id for an exchange that keeps stdin open. */
const fleetExec = defineOperation({
  id: 'fleet.exec',
  kind: 'subscription',
  input: Schema.Struct({
    workerId: Schema.String,
    binary: Schema.String,
    args: Schema.Array(Schema.String),
    env: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
    stdin: Schema.optionalKey(Schema.String),
    returnEdits: Schema.optionalKey(Schema.Boolean),
    timeoutMs: Schema.optionalKey(Schema.Number),
  }),
  output: fleetExecEvent,
})

/**
 * A stand-in fleet worker for `fleet.exec`: runs the program here, writes the text it was given to its stdin, streams
 * its output back and then its exit. Stdin stays open after the write, as it does in a CLI waiting for its next control
 * request, so only the driver's answer line (or the caller's cancel) ends the exchange.
 */
const fakeExec = (pids: Ref.Ref<ReadonlyArray<number>>) =>
  definePlugin({
    id: 'fake-exec',
    version: '1.0.0',
    operations: [fleetExec],
    setup: Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

      return [
        contribute(fleetExec).impl({
          name: 'here',
          run: input =>
            Stream.scoped(
              Stream.unwrap(
                Effect.orDie(
                  Effect.gen(function* () {
                    const handle = yield* spawner.spawn(
                      ChildProcess.make(input.binary, [...input.args], {
                        env: Record.map(input.env ?? {}, value => value ?? undefined),
                        extendEnv: true,
                        stdin: 'pipe',
                        stdout: 'pipe',
                        stderr: 'pipe',
                        forceKillAfter: '1 second',
                      }),
                    )
                    yield* Ref.update(pids, kept => [...kept, Number(handle.pid)])
                    if (input.stdin !== undefined) yield* Stream.run(Stream.make(new TextEncoder().encode(input.stdin)), handle.stdin)

                    return Stream.orDie(
                      Stream.merge(
                        Stream.merge(
                          handle.stdout.pipe(
                            Stream.decodeText(),
                            Stream.map((text): FleetExecEvent => ({ _tag: 'Stdout', text })),
                          ),
                          handle.stderr.pipe(
                            Stream.decodeText(),
                            Stream.map((text): FleetExecEvent => ({ _tag: 'Stderr', text })),
                          ),
                        ),
                        Stream.fromEffect(handle.exitCode).pipe(
                          Stream.map((exitCode): FleetExecEvent => ({
                            _tag: 'Exited',
                            exitCode: Number(exitCode),
                            signal: null,
                            timedOut: false,
                            ranOn: input.workerId,
                          })),
                        ),
                      ),
                    )
                  }),
                ),
              ),
            ),
        }),
      ]
    }),
  })

/** Whether a process this test started still exists: a killed program leaves nothing to signal. */
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** A stand-in fleet worker: runs the command here through /bin/sh, as a worker would in its own environment. */
const fakeFleet = definePlugin({
  id: 'fake-fleet',
  version: '1.0.0',
  operations: [fleetRun],
  setup: Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const run = (command: string) =>
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(ChildProcess.make('/bin/sh', ['-c', command], { stdin: 'ignore' }))
          const [exitCode, stdout, stderr] = yield* Effect.all(
            [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
            { concurrency: 'unbounded' },
          )

          return { exitCode: Number(exitCode), stdout, stderr }
        }),
      ).pipe(Effect.orDie)
    return [
      contribute(fleetRun).impl({
        name: 'here',
        run: input => Effect.map(run(input.command), result => ({ placement: { workerId: input.workerId ?? 'here' }, result })),
      }),
    ]
  }),
})

describe('accounts on a remote host', () => {
  it.live(
    'the profile is created and the status is read through fleet.run',
    () =>
      Effect.gen(function* () {
        const { kernel, profilesRoot } = yield* kernelWithFakes({ plugins: [fakeFleet] })
        const remoteDir = `${profilesRoot}-worker/claude-r`
        const account = yield* kernel.invoke(accountsAdd, { id: 'claude-r', kind: 'claude', host: 'worker-1', profileDir: remoteDir })
        assert.strictEqual(account.host, 'worker-1')
        const status = yield* kernel.invoke(accountsStatus, { account: 'claude-r' })
        assert.strictEqual(status.state, 'authenticated')
        // A quota read keeps the CLI's stdin open, which `fleet.run`'s one shell command cannot: without `fleet.exec`
        // loaded the read names the server that hosts the fleet instead of answering.
        const quota = yield* Effect.flip(kernel.invoke(accountsQuota, { account: 'claude-r' }))
        assert.strictEqual(quota._tag, 'AccountCliFailure')
        assert.match(quota.hint ?? '', /--remote.*notre serve/)
        const login = yield* kernel.invoke(accountsSignIn, { account: 'claude-r' })
        assert.match(login.instructions, /on worker worker-1/)
        assert.strictEqual((yield* Effect.flip(kernel.invoke(accountsSignIn, { account: 'claude-r', mode: 'interactive' })))._tag, 'InvalidAccount')
        // Local turns never pick a remote account.
        assert.strictEqual((yield* Effect.flip(kernel.invoke(accountsSelect, { kind: 'claude' })))._tag, 'NoAccountAvailable')
        assert.strictEqual((yield* kernel.invoke(accountsSelect, { kind: 'claude', host: 'worker-1' })).account.id, 'claude-r')
      }),
    shellSpawns,
  )

  it.live(
    "reads a remote account's quota over fleet.exec",
    () =>
      Effect.gen(function* () {
        const pids = yield* Ref.make<ReadonlyArray<number>>([])
        const { kernel, profilesRoot } = yield* kernelWithFakes({ plugins: [fakeFleet, fakeExec(pids)] })
        const remoteDir = `${profilesRoot}-worker/claude-r`
        yield* kernel.invoke(accountsAdd, { id: 'claude-r', kind: 'claude', host: 'worker-1', profileDir: remoteDir })
        const quota = yield* kernel.invoke(accountsQuota, { account: 'claude-r' })
        assert.deepInclude(quota, { state: 'known', remainingPercent: 100 })
        assert.deepStrictEqual(
          quota.windows.map(window => window.id),
          ['five_hour', 'seven_day', 'model:fable'],
        )
        // The exchange ends at the first line the driver accepts: the program the worker started is gone, not left
        // blocked on the stdin the answer never needed.
        const started = yield* Ref.get(pids)
        assert.lengthOf(started, 1)
        assert.isFalse(alive(started[0] ?? 0), 'the CLI the exchange started is still running')
      }),
    shellSpawns,
  )

  it.live(
    'without the fleet plugin, a remote account fails with the way out',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* kernelWithFakes()
        const failure = yield* Effect.flip(kernel.invoke(accountsAdd, { id: 'claude-r', kind: 'claude', host: 'worker-1', profileDir: '/srv/p/claude-r' }))
        assert(failure._tag === 'InvalidAccount')
        assert.match(failure.hint, /--remote.*notre serve/)
      }),
    spawns,
  )
})
