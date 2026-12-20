import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentInterrupt, agentRun } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsGet, runsRecord, runsRetry, runsWatch } from '@notrecode/runs'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Clock, ConfigProvider, Effect, FileSystem, Ref, Stream, type Scope } from 'effect'
import {
  agentExternalAccount,
  agentExternalAccountFailed,
  type ExternalAccountLease,
  ExternalAccountUnavailable,
} from '@notrecode/agent-runtime-contracts/accounts'
import { vibeProtocol } from '../src/index.ts'
import { messagesOf, type Scratch, scratch, session, textOf } from './harness.ts'
import { RunStates } from '@notrecode/runs/contracts'

/**
 * A kernel boot, a real SQLite database and one fake CLI process per case; the restart case boots two sessions on one
 * home. The budget covers a loaded machine, not the wait: every case waits on the run's own event feed.
 */
const timeout = 25_000

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

/** What one admission asked the account seam, in the run's own order. */
interface Asked {
  readonly strict: boolean
  /** The exact account a dispatch-time re-lease names; null for a pre-dispatch check. */
  readonly required: string | null
}

/**
 * What one strict check answers: an account that proves headroom, a plan spent until a reset, or a final refusal. A reset
 * `after` milliseconds is read off the clock when the seam answers, not when the case began: on a loaded machine the boot
 * alone can outlast a short margin, and a reset already due never parks the run.
 */
type Admission =
  | { readonly _tag: 'ready' }
  | { readonly _tag: 'spent'; readonly until: number }
  | { readonly _tag: 'spent'; readonly after: number }
  | { readonly _tag: 'refused' }

interface Script {
  /** The account the seam leases when a check proves headroom. */
  readonly account: string
  /** The host that account's CLI profile lives on; the default, `local`, is this machine. */
  readonly host?: string
  readonly quota?: 'unreported'
  /** What the dispatch-time re-lease of the proved account answers. Default: the same account, on the same host. */
  readonly recheck?: { readonly _tag: 'moved'; readonly host: string } | { readonly _tag: 'refused' }
}

/**
 * A stand-in for `@notrecode/ai-accounts` behind the seam this package defines, scripted per check: a strict check answers
 * `spent` as the reset `ExternalAccountUnavailable` carries, an exact account is re-leased as itself (or moved, or
 * refused), and every request is recorded so a case can prove what was never leased.
 */
const quotaAccounts = (input: {
  readonly script: Script
  readonly profiles: string
  /** What the next check answers; the last element repeats, so a script never runs dry mid-case. */
  readonly probes: Ref.Ref<ReadonlyArray<Admission>>
  readonly asked: Ref.Ref<ReadonlyArray<Asked>>
  readonly refused: Ref.Ref<ReadonlyArray<string>>
  /** Every reset the seam named, in order. */
  readonly resets: Ref.Ref<ReadonlyArray<number>>
}) =>
  definePlugin({
    id: 'fixture-quota-accounts',
    version: '1.0.0',
    operations: [agentExternalAccount, agentExternalAccountFailed],
    setup: Effect.succeed([
      contribute(agentExternalAccount).impl({
        name: 'quota',
        run: request =>
          Effect.gen(function* () {
            yield* Ref.update(input.asked, list => [...list, { strict: request.strictQuota === true, required: request.requiredAccount ?? null }])
            const script = input.script
            const host = script.host ?? 'local'
            const lease = (account: string, on: string): ExternalAccountLease => {
              const environment = { CLAUDE_CONFIG_DIR: `${input.profiles}/${account}` }
              const lease = on === 'local' ? { account, environment } : { account, environment, host: on }
              return script.quota === undefined ? lease : { ...lease, quota: script.quota }
            }
            const refuse = (message: string, hint: string, resetAt: number | null) =>
              Effect.fail(
                resetAt === null
                  ? new ExternalAccountUnavailable({ agent: request.agent, message, hint })
                  : new ExternalAccountUnavailable({ agent: request.agent, message, hint, resetAt }),
              )
            if (request.exclude.includes(script.account)) return yield* refuse('no eligible account remains', 'Add another account with accounts.add.', null)
            if (request.strictQuota !== true) return lease(script.account, host)
            // A dispatch-time re-lease names the account the turn proved: as itself, moved to another host, or refused.
            if (request.requiredAccount !== undefined) {
              const recheck = script.recheck
              if (recheck?._tag === 'refused')
                return yield* refuse('the proved account is no longer eligible', 'Read it with accounts.quota, or add another account with accounts.add.', null)
              if (recheck?._tag === 'moved') return lease(request.requiredAccount, recheck.host)
              return lease(request.requiredAccount, host)
            }
            const scripted = yield* Ref.get(input.probes)
            const [next, ...rest] = scripted
            if (next === undefined) return yield* refuse('no account is configured', 'Add one with accounts.add, then retry the turn.', null)
            if (rest.length > 0) yield* Ref.set(input.probes, rest)
            if (next._tag === 'spent') {
              const until = 'until' in next ? next.until : (yield* Clock.currentTimeMillis) + next.after
              // The repeating last answer names the same instant every time, as a reading nobody refreshed does.
              if (rest.length === 0) yield* Ref.set(input.probes, [{ _tag: 'spent', until }])
              yield* Ref.update(input.resets, list => [...list, until])
              return yield* refuse(
                `the ${script.account} plan is spent until ${new Date(until).toISOString()}`,
                'Wait for that reset, or add another account with accounts.add.',
                until,
              )
            }
            if (next._tag === 'refused')
              return yield* refuse('the quota reading is unknown, so no headroom is proven', 'Read it once with accounts.quota, then retry the turn.', null)

            return lease(script.account, host)
          }),
      }),
      contribute(agentExternalAccountFailed).impl({
        name: 'refused',
        run: request =>
          Effect.as(
            Ref.update(input.refused, list => [...list, `${request.account}:${request.reason}`]),
            // A recorded CLI would move on to another account; a strict turn keeps the one it proved instead.
            { retry: true },
          ),
      }),
    ]),
  })

const post = (threadId: string, text: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] }))

/** The pids a CLI script appended: one line per process, for the one case whose fixture counts itself. */
const started = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, fs =>
    Effect.map(Effect.option(fs.readFileString(file)), text => (text._tag === 'None' ? [] : text.value.split('\n').filter(line => line !== ''))),
  )

/** The run's own event feed, up to its first terminal state, then its detail: no case sleeps on a timer. */
const settled = (runId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.stream(runsWatch, { runId }).pipe(
      Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
      Stream.runHead,
      Effect.andThen(kernel.invoke(runsGet, { runId })),
    ),
  )

const detailOf = (runId: string) => Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(runsGet, { runId }))

/** One turn on its own thread, started through `agent.run` exactly as a caller would. */
const startTurn = (text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title: 'quota wait' })
    yield* post(thread.id, text)
    const started = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })

    return { threadId: thread.id, started }
  })

/** The installation environment a boot sees: the one flag this order adds lives here, at installation scope. */
const installation = (home: string, strict: boolean) =>
  ConfigProvider.fromEnv({ env: strict ? { NOTRECODE_HOME: home, NOTRECODE_EXTERNAL_QUOTA_HOLDS: '1' } : { NOTRECODE_HOME: home } })

interface Fixture {
  readonly dirs: Scratch
  readonly probes: Ref.Ref<ReadonlyArray<Admission>>
  readonly asked: Ref.Ref<ReadonlyArray<Asked>>
  readonly refused: Ref.Ref<ReadonlyArray<string>>
  readonly resets: Ref.Ref<ReadonlyArray<number>>
}

/**
 * One scratch installation with this case's scripted seam and the fake Claude Code CLI: the same plugins a real boot
 * loads, nothing stubbed in what this package owns. `strict` (the default) puts the turn in strict quota mode, which is
 * frozen on the turn when it is claimed.
 */
const boot = (
  options: { readonly script: Script; readonly strict?: boolean },
  use: (fixture: Fixture) => Effect.Effect<void, unknown, Kernel | NodeServices.NodeServices>,
) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const probes = yield* Ref.make<ReadonlyArray<Admission>>([])
    const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
    const refused = yield* Ref.make<ReadonlyArray<string>>([])
    const resets = yield* Ref.make<ReadonlyArray<number>>([])
    const accounts = quotaAccounts({ script: options.script, profiles: `${dirs.home}/profiles`, probes, asked, refused, resets })
    yield* session(
      { ...dirs, mode: 'claude', plugins: [accounts] },
      use({ dirs, probes, asked, refused, resets }).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, installation(dirs.home, options.strict !== false)),
      ),
    )
  })

describe.concurrent('a strict external turn waits for quota before it starts a CLI', () => {
  live('a spent turn waits on disk, then runs the one account it proved on the same run', () =>
    Effect.gen(function* () {
      yield* boot({ script: { account: 'claude-ok' } }, fixture =>
        Effect.gen(function* () {
          // A reset one second after the check: the turn parks on it, and the run's own timer ends the wait.
          yield* Ref.set(fixture.probes, [{ _tag: 'spent', after: 1_000 }, { _tag: 'ready' }])
          const { threadId, started: run } = yield* startTurn('first')
          const until = (yield* Ref.get(fixture.resets))[0] ?? null
          // Nothing is started while every account is spent: the run parks on the reset it was given.
          assert.strictEqual(run.state, 'waiting', (yield* detailOf(run.runId)).reason ?? '')
          const parked = yield* detailOf(run.runId)
          assert.deepInclude(parked.pendingWait, { key: 'quota-reset:1', kind: 'timer', until, event: null })
          assert.strictEqual(parked.pendingWait?.reason?.label, 'Quota spent', 'every surface explains the wait')
          // The strict bit is frozen on the journaled turn at claim, so a replay reads the same one.
          assert.deepInclude(parked.input, { agent: 'claude-code', strictQuota: true })
          assert.notInclude(textOf(yield* messagesOf(threadId)), 'prompt:first', 'no CLI process ran while the account was spent')
          assert.deepStrictEqual(yield* Ref.get(fixture.asked), [{ strict: true, required: null }])

          const done = yield* settled(run.runId)
          assert.strictEqual(done.state, 'completed')
          assert.strictEqual(done.runId, run.runId, 'the wait resumes the same run, never a second one')
          assert.deepStrictEqual(done.activities.map(activity => activity.name).join(','), 'quota-check:1,quota-reset:1,quota-check:2,external,settle')
          const text = textOf(yield* messagesOf(threadId))
          assert.strictEqual(text.split('prompt:first').length - 1, 1, 'one turn process, on the account it proved')
          assert.include(text, `profile:${fixture.dirs.home}/profiles/claude-ok`)
          // The check, the re-check after the reset, then one lease of exactly the account the check proved.
          assert.deepStrictEqual(yield* Ref.get(fixture.asked), [
            { strict: true, required: null },
            { strict: true, required: null },
            { strict: true, required: 'claude-ok' },
          ])
        }),
      )
    }),
  )

  live('keeps unreported quota in the journal and completed run output', () =>
    boot({ script: { account: 'cli-profile', quota: 'unreported' } }, fixture =>
      Effect.gen(function* () {
        yield* Ref.set(fixture.probes, [{ _tag: 'ready' }])
        const { started: run } = yield* startTurn('one admitted turn')
        const done = yield* settled(run.runId)
        assert.strictEqual(done.state, 'completed')
        assert.deepInclude(done.output, { quota: 'unreported', account: 'cli-profile' })
        const kernel = yield* Kernel
        const record = yield* kernel.invoke(runsRecord, { runId: run.runId })
        assert.deepInclude(record.entries.find(entry => entry.name === 'quota-admission')?.data, { quota: 'unreported' })
      }),
    ),
  )

  live('cancellation while held ends the run without ever starting a CLI', () =>
    Effect.gen(function* () {
      const until = (yield* Clock.currentTimeMillis) + 60_000
      yield* boot({ script: { account: 'claude-ok' } }, fixture =>
        Effect.gen(function* () {
          yield* Ref.set(fixture.probes, [{ _tag: 'spent', until }])
          const { threadId, started: run } = yield* startTurn('never')
          assert.strictEqual(run.state, 'waiting')
          const cancelled = yield* Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(agentInterrupt, { runId: run.runId }))
          assert.strictEqual(cancelled.state, 'cancelled')
          assert.notInclude(textOf(yield* messagesOf(threadId)), 'prompt:never')
          assert.deepStrictEqual(yield* Ref.get(fixture.asked), [{ strict: true, required: null }])
        }),
      )
    }),
  )

  live('a reset that leaves the account spent refuses the turn instead of spinning on it', () =>
    Effect.gen(function* () {
      yield* boot({ script: { account: 'claude-ok' } }, fixture =>
        Effect.gen(function* () {
          // The reset the seam names does not refresh the reading: the same instant comes back, already due.
          yield* Ref.set(fixture.probes, [{ _tag: 'spent', after: 1_000 }])
          const { threadId, started: run } = yield* startTurn('still spent')
          assert.strictEqual(run.state, 'waiting')
          const done = yield* settled(run.runId)
          assert.strictEqual(done.state, 'failed')
          assert.include(done.reason ?? '', 'not started')
          assert.strictEqual(done.activities.map(activity => activity.name).join(','), 'quota-check:1,quota-reset:1,quota-check:2')
          assert.notInclude(textOf(yield* messagesOf(threadId)), 'prompt:still spent')
        }),
      )
    }),
  )

  live('a reading nobody could refresh refuses the turn before anything starts', () =>
    Effect.gen(function* () {
      yield* boot({ script: { account: 'claude-ok' } }, fixture =>
        Effect.gen(function* () {
          yield* Ref.set(fixture.probes, [{ _tag: 'refused' }])
          const { threadId, started: run } = yield* startTurn('unknown reading')
          assert.strictEqual(run.state, 'failed', 'a final refusal never parks the run')
          const done = yield* detailOf(run.runId)
          assert.include(done.reason ?? '', 'no headroom is proven')
          assert.strictEqual(done.activities.map(activity => activity.name).join(','), 'quota-check:1')
          assert.notInclude(textOf(yield* messagesOf(threadId)), 'prompt:unknown reading')
        }),
      )
    }),
  )

  live('an account that moved to another host before launch is refused, never started', () =>
    Effect.gen(function* () {
      yield* boot({ script: { account: 'claude-ok', recheck: { _tag: 'moved', host: 'w1' } } }, fixture =>
        Effect.gen(function* () {
          yield* Ref.set(fixture.probes, [{ _tag: 'ready' }])
          const { threadId, started: run } = yield* startTurn('moved')
          const done = yield* detailOf(run.runId)
          assert.strictEqual(done.state, 'failed')
          assert.include(done.reason ?? '', 'w1')
          assert.notInclude(textOf(yield* messagesOf(threadId)), 'prompt:moved')
          assert.deepStrictEqual(yield* Ref.get(fixture.asked), [
            { strict: true, required: null },
            { strict: true, required: 'claude-ok' },
          ])
        }),
      )
    }),
  )

  live('an account the seam refuses at launch is not started either', () =>
    Effect.gen(function* () {
      yield* boot({ script: { account: 'claude-ok', recheck: { _tag: 'refused' } } }, fixture =>
        Effect.gen(function* () {
          yield* Ref.set(fixture.probes, [{ _tag: 'ready' }])
          const { threadId, started: run } = yield* startTurn('refused at launch')
          const done = yield* detailOf(run.runId)
          assert.strictEqual(done.state, 'failed')
          assert.include(done.reason ?? '', 'no longer eligible')
          assert.notInclude(textOf(yield* messagesOf(threadId)), 'prompt:refused at launch')
        }),
      )
    }),
  )

  live('retry preserves the quota refusal when no fallback account can take the turn', () =>
    boot({ strict: false, script: { account: 'exhausted' } }, fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const { started: run } = yield* startTurn('no fallback')
        const done = yield* detailOf(run.runId)
        const retried = yield* kernel.invoke(runsRetry, { runId: run.runId })
        assert.strictEqual(retried.state, 'failed')
        assert.include(retried.reason ?? '', 'usage limit')
        assert.strictEqual(retried.reason, done.reason)
        assert.deepStrictEqual(yield* Ref.get(fixture.refused), ['exhausted:quota'])
      }),
    ),
  )

  live('a live quota refusal records the account and starts no second CLI', () =>
    Effect.gen(function* () {
      // The fake Claude Code CLI answers a profile ending in `exhausted` with its usage limit, before any output.
      yield* boot({ script: { account: 'exhausted' } }, fixture =>
        Effect.gen(function* () {
          yield* Ref.set(fixture.probes, [{ _tag: 'ready' }])
          const { threadId, started: run } = yield* startTurn('spend it')
          const done = yield* detailOf(run.runId)
          assert.strictEqual(done.state, 'failed')
          assert.deepStrictEqual(yield* Ref.get(fixture.refused), ['exhausted:quota'], 'the refusal is recorded as it always was')
          // Two requests only: the check that proved the account and the lease that ran it. A strict turn does not drop
          // its pin for a second account inside the effect it already started.
          assert.deepStrictEqual(yield* Ref.get(fixture.asked), [
            { strict: true, required: null },
            { strict: true, required: 'exhausted' },
          ])
          assert.notInclude(textOf(yield* messagesOf(threadId)), 'prompt:spend it')
        }),
      )
    }),
  )
})

/**
 * The two diagnostics Vibe's export report normalizes a provider failure into (R14), which the turn must carry alone: the
 * report already dropped the page, and the CLI's stderr for that failure is the page itself.
 */
const malformedGateway =
  "Vibe's provider answered with an HTML page, not a model response, so this failure cannot be classified; inspect the preserved session with `vibe --resume <session-id>` in the turn's workspace before retrying."
/** A credential no page would echo if the runtime leaked one, and the gateway page that carries it. */
const fakeSecret = 'sk-gateway-FAKE-0000'
const gatewayPage = `<!DOCTYPE html>\n<html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1><p>token: ${fakeSecret}</p></body></html>`

/**
 * A stand-in for `vibe -p --output streaming --output-dir <dir>` on a provider failure: it writes the report Vibe writes
 * when the gateway answers instead of the model, and prints the gateway's own page on stderr, as the real CLI does. It
 * counts itself where the lease says, so a case proves how many processes the turn started.
 */
const gatewayCli = (startsFile: string) => `const argv = process.argv.slice(2)
const flag = name => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : null
}
const write = process.getBuiltinModule('fs')
write.appendFileSync(${JSON.stringify(startsFile)}, String(process.pid) + '\\n')
const page = ${JSON.stringify(gatewayPage)}
process.stderr.write(page + '\\n')
write.writeFileSync(
  flag('--output-dir') + '/export.json',
  JSON.stringify({
    schema_version: 1,
    vibe_version: '3.1.5',
    outcome: 'infrastructure_failure',
    exit_code: 1,
    session_id: 'vibe-sess-gateway',
    usage: null,
    cost_usd: null,
    error: { message: page },
  }),
)
process.exitCode = 1
`

describe.concurrent('a normalized gateway failure', () => {
  live("carries Vibe's one fixed message, never the page, and is never restarted", () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const startsFile = `${dirs.home}/starts.log`
      const cli = `${dirs.workspace}/gateway-cli.mjs`
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(cli, gatewayCli(startsFile))
      yield* session(
        {
          ...dirs,
          mode: 'protocols',
          providers: [
            {
              definition: { id: 'vibe', description: 'Vibe, on a provider that failed', protocol: 'vibe', binary: process.execPath, args: [cli] },
              protocols: [vibeProtocol],
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'gateway' })
          yield* post(thread.id, 'ask the model')
          const startedTurn = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'vibe', wait: true })
          const done = yield* kernel.invoke(runsGet, { runId: startedTurn.runId })
          assert.strictEqual(done.state, 'failed')
          // Exactly the diagnostic the report normalized to: no prefix of the turn's own, no stderr, no page, no credential.
          assert.include(done.reason ?? '', malformedGateway)
          assert.notInclude(done.reason ?? '', 'reported a failure')
          assert.notInclude(done.reason ?? '', 'stderr')
          assert.notInclude(done.reason ?? '', fakeSecret)
          assert.notInclude(done.reason ?? '', 'DOCTYPE')
          // One process: a provider failure is not retried inside the turn that already started it.
          assert.strictEqual((yield* started(startsFile)).length, 1)
          assert.notInclude(textOf(yield* messagesOf(thread.id)), 'prompt:ask the model')
        }),
      )
    }),
  )
})

describe.concurrent('a wait recorded on disk', () => {
  live('survives a restart and the next process runs the account that became ready', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const probes = yield* Ref.make<ReadonlyArray<Admission>>([])
      const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
      const refused = yield* Ref.make<ReadonlyArray<string>>([])
      const resets = yield* Ref.make<ReadonlyArray<number>>([])
      const accounts = quotaAccounts({ script: { account: 'claude-ok' }, profiles: `${dirs.home}/profiles`, probes, asked, refused, resets })
      const plugins = [accounts]
      const parked = yield* session(
        { ...dirs, mode: 'claude', plugins },
        Effect.gen(function* () {
          // A reset two seconds after the check: the wait is journaled before this process ends and fires in the next one.
          yield* Ref.set(probes, [{ _tag: 'spent', after: 2_000 }])
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'restart' })
          yield* post(thread.id, 'after a restart')
          const startedTurn = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })

          return { threadId: thread.id, startedTurn }
        }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, installation(dirs.home, true))),
      )
      assert.strictEqual(parked.startedTurn.state, 'waiting', 'the first process parked the turn instead of starting a CLI')

      // The reset passes while the installation is down; the next process reads the wait from disk and runs it. The
      // account is ready before that process boots: a reset already due fires its check while the boot resumes the run,
      // before any code inside the session runs (CircleCI #878 read the spent answer the first process left).
      yield* Ref.set(probes, [{ _tag: 'ready' }])
      const raised = yield* session(
        { ...dirs, mode: 'claude', plugins },
        Effect.gen(function* () {
          const done = yield* settled(parked.startedTurn.runId)

          return { done, asked: yield* Ref.get(asked), messages: yield* messagesOf(parked.threadId) }
        }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, installation(dirs.home, true))),
      )
      assert.strictEqual(raised.done.state, 'completed', raised.done.reason ?? '')
      assert.strictEqual(raised.done.runId, parked.startedTurn.runId)
      // One turn process, in the process that resumed it: the CLI echoed the prompt once and nothing else started one.
      assert.strictEqual(textOf(raised.messages).split('prompt:after a restart').length - 1, 1)
      // One check in the process that parked the turn, then one in the process that resumed it, then its launch: the
      // journal answered the parked check, so the second process never asked it again.
      assert.deepStrictEqual(raised.asked, [
        { strict: true, required: null },
        { strict: true, required: null },
        { strict: true, required: 'claude-ok' },
      ])
    }),
  )
})
