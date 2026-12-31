import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { usageRecord, usageReport } from '@notrecode/runtime-contracts/usage'
import {
  agentExternalAccount,
  agentExternalPlanCheck,
  agentExternalSessionCarry,
  ExternalAccountUnavailable,
} from '@notrecode/agent-runtime-contracts/accounts'
import { agentRun, agentSteer, agentSteerDeliver } from '@notrecode/agent-loop'
import { agentQueueAdd } from '@notrecode/agent-loop/queue'
import { questionsList } from '@notrecode/agent-loop/questions'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import type { Runtime } from '@notrecode/runtime'
import { runsApprove, runsStop, runsGet, runsList, runsRecord, runsRecover, runsResume, runsRetry, runsSignal, runsStart, runsWatch } from '@notrecode/runs'
import { RunStates, runsDrive } from '@notrecode/runs/contracts'
import { inboxCounts, inboxList } from '@notrecode/inbox/contracts'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { threadsCounts, threadsFacts } from '@notrecode/threads/facts'
import { approvalsPlugin } from '@notrecode/tools-core'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { Deferred, Effect, Fiber, FileSystem, Option, Path, Ref, Schedule, Schema, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { sessionMarkerKind } from '@notrecode/agent-runtime-contracts/ids'
import { ExternalTurnInput, ExternalTurnOutput } from '@notrecode/agent-runtime-contracts/turn'
import { KeeperClient } from '../src/keeper/client.ts'
import { KeeperTurns } from '../src/keeper/turns.ts'
import { encodeKeeperRecord } from '../src/keeper/wire.ts'
import { Host } from '@notrecode/host'
import { ClaudeSessions } from '../src/claude-session.ts'
import { SessionLines } from '../src/session-lines.ts'
import { heldContinuation } from '../src/process.ts'
import { cacheWarmStep } from '../src/external-receipt.ts'
import { readCacheWarm } from '../src/cache-warm-facts.ts'
import { McpGatewayServers } from '../src/index.ts'
import { steeredPartKind } from '../src/history.ts'
import { agentExternalSessionsUnposted, agentExternalSessionsWake, WarmSpool } from '../src/warm-unposted.ts'
import {
  filesOf,
  messagesOf,
  partsOf,
  scratch,
  session,
  sessionKeeper,
  shim,
  textOf,
  turn,
  wakesNow,
  wakesUntil,
  type Scratch,
  type SessionOptions,
} from './harness.ts'
import { reapedAtEnd, sessionsOf } from './warm-sessions.ts'
// oxlint-disable-next-line no-restricted-imports -- a heap snapshot of this process: no Effect platform service takes one
import { writeHeapSnapshot } from 'node:v8'

/**
 * Claude Code's warm sessions (`agent-runtimes.claudeSessions`, plans/work/claude-runtime.md S8): one
 * `claude -p --input-format stream-json` per thread under its keeper, answering turn after turn on its stdin, reaped
 * when idle, and bounded only while idle. The recorded session (claude-live/two-turns.ndjson) proves two turns on one
 * process; the warm fake (fake-claude-warm.mjs, shaped after it) drives reaps, resumes and the idle cap.
 */
const timeout = 40_000

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

const spawnsOf = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.readFileString(file).pipe(
      Effect.map(text => text.split('\n').filter(Boolean)),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    )
  })

describe('warm Claude Code sessions', () => {
  live('two turns on one thread are answered by one claude (recorded session)', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const path = yield* Path.Path
      const spawns = path.join(path.dirname(dirs.home), 'spawns.log')
      const capture = yield* path.fromFileUrl(new URL('./fixtures/claude-live/two-turns.ndjson', import.meta.url))
      const claude = yield* shim(dirs, 'replay', { FAKE_CLAUDE_CAPTURE: capture, FAKE_CLI_SPAWNS: spawns })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'warm' })
          const first = yield* turn(thread.id, 'first message')
          assert.strictEqual(first.state, 'completed', first.reason ?? '')
          const second = yield* turn(thread.id, 'second message')
          assert.strictEqual(second.state, 'completed', second.reason ?? '')
          const text = textOf(yield* messagesOf(thread.id))
          assert.include(text, 'echo: first message')
          assert.include(text, 'echo: second message')
        }),
      )
      assert.lengthOf(yield* spawnsOf(spawns), 1, 'one claude answered both turns')
    }),
  )

  live('a warm CLI reporting its cumulative process ledger records each turn’s own spend, with cache writes, never the total again', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const claude = yield* shim(dirs, 'warm', { FAKE_WARM_LEDGER: '1' })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'ledger' })
          assert.strictEqual((yield* turn(thread.id, 'first message')).state, 'completed')
          assert.strictEqual((yield* turn(thread.id, 'second message')).state, 'completed')
          // Two turns of 10 uncached + 90 cache read + 4 cache write: the second result carries 208 cumulative, not 208 new.
          const usage = yield* kernel.invoke(usageReport, { groupBy: 'thread' })
          assert.deepInclude(
            usage.groups.find(entry => entry.key === thread.id),
            {
              calls: 2,
              inputTokens: 208,
              cachedTokens: 180,
              cacheWriteTokens: 8,
              outputTokens: 10,
            },
          )
        }),
      )
    }),
  )

  // The keeper appended the CLI's end and removed its files after the Exit frame reap waited on, so a teardown deleting
  // the home right after raced those writes (ENOTEMPTY on keepers/).
  live('a reaped warm session leaves no keeper writing into its home', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const claude = yield* shim(dirs, 'warm', {})
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'reaped' })
          assert.strictEqual((yield* turn(thread.id, 'first message')).state, 'completed')
        }),
      )
      const record = yield* sessionKeeper(dirs.home)
      yield* KeeperClient.reap(record)
      // The keeper writes into keepers/ until it removes its record: after that it only deletes and exits.
      assert.isTrue(Option.isNone(yield* KeeperClient.find({ home: dirs.home, runId: record.runId })), 'the keeper left before reap returned')
    }),
  )

  // QA 2026-12-11 row 11: with the MCP gateway on, every turn started a new keeper: the gateway's per-turn run id made
  // `--mcp-config` differ, and the keeper id hashes the launch arguments.
  live('with the MCP gateway, two turns on one thread still share one claude and one keeper', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const path = yield* Path.Path
      const spawns = path.join(path.dirname(dirs.home), 'spawns.log')
      const capture = yield* path.fromFileUrl(new URL('./fixtures/claude-live/two-turns.ndjson', import.meta.url))
      const claude = yield* shim(dirs, 'replay', { FAKE_CLAUDE_CAPTURE: capture, FAKE_CLI_SPAWNS: spawns })
      const mcpGateway = { name: 'notrecode', command: process.execPath, args: ['notre', 'mcp', 'serve'], env: { NOTRECODE_HOME: dirs.home } }
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, mcpGateway, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'warm with a gateway' })
          const first = yield* turn(thread.id, 'first message')
          assert.strictEqual(first.state, 'completed', first.reason ?? '')
          const second = yield* turn(thread.id, 'second message')
          assert.strictEqual(second.state, 'completed', second.reason ?? '')
        }),
      )
      const launched = yield* spawnsOf(spawns)
      assert.lengthOf(launched, 1, 'one claude answered both turns')
      assert.include(launched[0] ?? '', '--mcp-config', 'the gateway reached the launch')
      assert.lengthOf(yield* sessionsOf(dirs.home), 1, 'one keeper holds the session')
    }),
  )

  live('an idle session is reaped, and the next turn starts a claude that resumes the session', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const path = yield* Path.Path
      const spawns = path.join(path.dirname(dirs.home), 'spawns.log')
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: spawns })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true, claudeIdleMs: 200 } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'reaped' })
          assert.strictEqual((yield* turn(thread.id, 'before the reap')).state, 'completed')
          yield* sessionsOf(dirs.home).pipe(
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: names => names.length === 0 }),
            Effect.timeout('15 seconds'),
          )
          assert.strictEqual((yield* turn(thread.id, 'after the reap')).state, 'completed')
        }),
      )
      const started = yield* spawnsOf(spawns)
      assert.lengthOf(started, 2)
      assert.include(started[1] ?? '', '--resume warm-1', 'the new claude resumes the reaped session')
    }),
  )

  // 2026-12-19 18:17: twelve retried turns resent a message their resumed session already held; claude completed each
  // without a turn (resume-same-uuid.ndjson), and each run stayed running, its session answering, past every restart.
  live('a turn resending a message its resumed session already holds settles, and its session can be reaped', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const path = yield* Path.Path
      const spawns = path.join(path.dirname(dirs.home), 'spawns.log')
      const inputs = path.join(path.dirname(dirs.home), 'inputs.log')
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: spawns, FAKE_WARM_INPUTS: inputs, FAKE_WARM_HELD: inputs })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true, claudeIdleMs: 200 } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'resent' })
          const first = yield* turn(thread.id, 'answered once')
          assert.strictEqual(first.state, 'completed', first.reason ?? '')
          yield* sessionsOf(dirs.home).pipe(
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: names => names.length === 0 }),
            Effect.timeout('15 seconds'),
          )
          yield* Effect.forkChild(
            kernel.invoke(runsStart, {
              kind: 'agent.external.claude-code',
              runId: 'resent-run',
              input: Schema.decodeUnknownSync(ExternalTurnInput)({
                ...Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(first.input),
                sessionId: 'warm-1',
              }),
              threadId: thread.id,
            }),
          )
          const resent = yield* kernel
            .invoke(runsGet, { runId: 'resent-run' })
            .pipe(
              Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 100 }),
              Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: run => run.state !== 'queued' && run.state !== 'running' }),
              Effect.timeout('15 seconds'),
            )
          assert.strictEqual(resent.state, 'failed')
          assert.include(resent.reason ?? '', 'already holds')
          yield* sessionsOf(dirs.home).pipe(
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: names => names.length === 0 }),
            Effect.timeout('15 seconds'),
          )
        }),
      )
      const started = yield* spawnsOf(spawns)
      assert.lengthOf(started, 2)
      assert.include(started[1] ?? '', '--resume warm-1', 'the resent turn ran on a claude that resumed the session')
    }),
  )

  live('over the warm-idle cap the least recently used idle session stops before a new one starts', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const path = yield* Path.Path
      const spawns = path.join(path.dirname(dirs.home), 'spawns.log')
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: spawns })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true, maxWarmIdleSessions: 1 } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const a = yield* kernel.invoke(threadsCreate, { title: 'a' })
          const b = yield* kernel.invoke(threadsCreate, { title: 'b' })
          assert.strictEqual((yield* turn(a.id, 'on a')).state, 'completed')
          assert.lengthOf(yield* sessionsOf(dirs.home), 1, "a's session stays warm")
          assert.strictEqual((yield* turn(b.id, 'on b')).state, 'completed')
          assert.lengthOf(yield* sessionsOf(dirs.home), 1, "a's idle session stopped for b's")
        }),
      )
      assert.lengthOf(yield* spawnsOf(spawns), 2)
    }),
  )

  live('running turns over the warm-idle cap are never refused or queued', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawns = path.join(path.dirname(dirs.home), 'spawns.log')
      const gate = path.join(path.dirname(dirs.home), 'gate')
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: spawns, FAKE_WARM_GATE: gate })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true, maxWarmIdleSessions: 1 } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threads = yield* Effect.forEach(['a', 'b', 'c'], title => kernel.invoke(threadsCreate, { title }))
          const runs = yield* Effect.forEach(threads, thread => Effect.forkChild(turn(thread.id, `hold ${thread.title}`)))
          // Every turn's claude started while the others still run: the cap held none of them back.
          yield* spawnsOf(spawns).pipe(
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: started => started.length === 3 }),
            Effect.timeout('15 seconds'),
          )
          yield* fs.writeFileString(gate, '')
          const settled = yield* Effect.forEach(runs, run => Fiber.await(run))
          assert.deepStrictEqual(
            settled.map(exit => (exit._tag === 'Success' ? exit.value.state : 'failed')),
            ['completed', 'completed', 'completed'],
          )
        }),
      )
    }),
  )
})

describe('a background subagent between two turns of a warm Claude Code session', () => {
  // Incident 2026-12-14 (sub-thread 1ce3d28e, seq 28 to 29): a background subagent worked on while no parent turn read
  // the session, and nothing it printed then reached its own thread; the next turn read only from its own first line.
  live('what it printed while no turn read the session reaches its own thread once, with the next turn', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const gate = path.join(path.dirname(dirs.home), 'subagent-gate')
      const claude = yield* shim(dirs, 'warm', { FAKE_WARM_SUBAGENT_GATE: gate })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'background subagent' })
          const first = yield* turn(thread.id, 'SUBAGENT start a helper')
          assert.strictEqual(first.state, 'completed', first.reason ?? '')
          yield* fs.writeFileString(gate, '')
          // The subagent's line is in the session's spool: printed after the first turn settled, before the second.
          const [name] = yield* sessionsOf(dirs.home)
          yield* KeeperClient.readSpool({ home: dirs.home, runId: (name ?? '').slice(0, -'.json'.length) }).pipe(
            Effect.map(spool => Option.exists(spool, each => each.lines.some(line => line.text.includes('between turns')))),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: printed => printed }),
            Effect.timeout('15 seconds'),
          )
          const second = yield* turn(thread.id, 'second message')
          assert.strictEqual(second.state, 'completed', second.reason ?? '')
          const links = (yield* messagesOf(thread.id))
            .flatMap(message => message.parts)
            .flatMap(part => (part._tag === 'Extension' && part.kind === 'agent.subagent-thread' ? [part.data] : []))
          const own = Schema.decodeUnknownOption(Schema.Struct({ threadId: Schema.String }))(links[0])

          return { links: links.length, own: Option.isSome(own) ? textOf(yield* messagesOf(own.value.threadId)) : '' }
        }),
      )
      assert.strictEqual(outcome.links, 1, 'the subagent got one thread of its own')
      assert.strictEqual(outcome.own.split('subagent says hi between turns').length - 1, 1, 'its line between the turns reached its thread once')
    }),
  )
})

describe('pictures on a warm Claude Code turn', () => {
  // Incident 2026-12-14 (thread dbe0ea6f, seq 260 and 261): two messages with a picture each went out in one turn, and
  // only the last stdin line carried pictures, so the CLI read 260's "@Image1" as bare text.
  live('each message written to the CLI carries its own pictures', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const images = path.join(path.dirname(dirs.home), 'images.log')
      const claude = yield* shim(dirs, 'warm', { FAKE_WARM_IMAGES: images })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'two pictures' })
          const post = (text: string, base64: string) =>
            Effect.gen(function* () {
              const stored = Schema.decodeUnknownSync(Schema.Struct({ uri: Schema.String, size: Schema.Number }))(
                yield* kernel.invokeEncoded('artifacts.put', { base64, name: 'shot.png', thread: thread.id }),
              )
              return yield* kernel.invoke(messagesSend, {
                thread: thread.id,
                parts: [
                  { _tag: 'Text', text },
                  { _tag: 'AttachmentRef', uri: stored.uri, mediaType: 'image/png', name: 'shot.png', size: stored.size },
                ],
              })
            })
          const first = yield* post('first picture @Image1', 'AAEC')
          const second = yield* post('second picture @Image1', 'AwQF')
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })

          return { first: first.id, second: second.id, settled: yield* kernel.invoke(runsGet, { runId: run.runId }) }
        }),
      )
      assert.strictEqual(outcome.settled.state, 'completed', outcome.settled.reason ?? '')
      const lines = (yield* fs.readFileString(images)).split('\n').filter(Boolean)
      assert.deepStrictEqual(lines, [`${outcome.first} AAEC`, `${outcome.second} AwQF`], 'each stdin line carries its own message’s picture')
    }),
  )
})

/** Holds a steer's post from `posting` until `post`, so its turn moves on while the steer is between its check and its write. */
const heldSteerPost = Effect.gen(function* () {
  const posting = yield* Deferred.make<void>()
  const posted = yield* Deferred.make<void>()

  return {
    posting: Deferred.await(posting),
    post: Deferred.succeed(posted, undefined),
    plugin: definePlugin({
      id: 'test-held-steer-post',
      version: '1.0.0',
      setup: Effect.succeed([
        contribute(messagesSend).around({
          name: 'hold-steer-post',
          wrap: next => input =>
            input.parts.some(part => part._tag === 'Extension' && part.kind === steeredPartKind)
              ? Effect.andThen(Effect.andThen(Deferred.succeed(posting, undefined), Deferred.await(posted)), next(input))
              : next(input),
        }),
      ]),
    }),
  }
})

/** Another agent's `now` cuts the turn at once: only a person's moves the command first. */
const byAnAgent = withInvocation({ participant: { id: 'agent:lead', kind: 'agent' }, scope: {}, correlationId: 'by-an-agent' })

/** A recorded session replayed by the fake claude, a turn started on it, and a steer written while it runs. */
const steered = (input: { readonly capture: string; readonly prompt: string; readonly steer: string; readonly mode: 'next-step' | 'now' }) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    yield* reapedAtEnd(dirs.home)
    const path = yield* Path.Path
    const spawns = path.join(path.dirname(dirs.home), 'spawns.log')
    const capture = yield* path.fromFileUrl(new URL(`./fixtures/claude-live/${input.capture}.ndjson`, import.meta.url))
    const claude = yield* shim(dirs, 'replay', { FAKE_CLAUDE_CAPTURE: capture, FAKE_CLI_SPAWNS: spawns })
    const outcome = yield* session(
      { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: input.capture })
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: input.prompt }] })
        const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
        // The turn is live on its warm CLI: a steer can be written to it.
        yield* Effect.sync(() => ClaudeSessions.turnOf(run.runId)).pipe(
          Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn !== undefined }),
          Effect.timeout('15 seconds'),
        )
        const steer = yield* kernel
          .invoke(agentSteer, { runId: run.runId, text: input.steer, mode: input.mode })
          .pipe(effect => (input.mode === 'now' ? byAnAgent(effect) : effect))
        const settled = yield* kernel
          .invoke(runsGet, { runId: run.runId })
          .pipe(
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: detail => detail.state === 'completed' || detail.state === 'failed' }),
            Effect.timeout('20 seconds'),
          )

        const messages = yield* messagesOf(thread.id)

        return { steer, settled, text: textOf(messages), results: messages.flatMap(message => message.parts.filter(part => part._tag === 'ToolResult')) }
      }),
    )

    return { ...outcome, spawns: yield* spawnsOf(spawns) }
  })

describe('steering a warm Claude Code turn', () => {
  live('a next-step steer during a running tool joins the turn: one run, one result answers both', () =>
    Effect.gen(function* () {
      const outcome = yield* steered({
        capture: 'priority-next-during-running-tool',
        prompt: 'TOOL-GATED run the gated command',
        steer: 'STEER-NEXT also mention this',
        mode: 'next-step',
      })
      assert.strictEqual(outcome.steer.delivered, 'next-step', 'written to the running CLI, not queued for later')
      assert.strictEqual(outcome.settled.state, 'completed', outcome.settled.reason ?? '')
      assert.include(outcome.text, 'tool done; I also read STEER-NEXT')
      assert.lengthOf(outcome.spawns, 1)
    }),
  )

  live('a next-step steer during the final request becomes the next turn of the same run', () =>
    Effect.gen(function* () {
      const outcome = yield* steered({
        capture: 'priority-next-during-final-request',
        prompt: 'TOOL-READ please read the file',
        steer: 'STEER-NEXT also mention this',
        mode: 'next-step',
      })
      assert.strictEqual(outcome.steer.delivered, 'next-step')
      assert.strictEqual(outcome.settled.state, 'completed', outcome.settled.reason ?? '')
      assert.include(outcome.text, 'echo: STEER-NEXT also mention this', 'the run waited for the steer’s own answer')
      assert.lengthOf(outcome.spawns, 1)
    }),
  )

  live('an agent’s now steer interrupts the running tool, then the message is answered, and the turn does not fail', () =>
    Effect.gen(function* () {
      const outcome = yield* steered({
        capture: 'interrupt-running-tool-now',
        prompt: 'TOOL-SLEEP run the slow command',
        steer: 'after the interrupt',
        mode: 'now',
      })
      assert.strictEqual(outcome.steer.delivered, 'next-step')
      assert.strictEqual(outcome.settled.state, 'completed', outcome.settled.reason ?? '')
      assert.include(outcome.text, 'after the interrupt')
      assert.include(JSON.stringify(outcome.results), '"status":"interrupted"', 'the cut tool is reported interrupted, not failed')
      assert.lengthOf(outcome.spawns, 1)
    }),
  )
})

describe('a queued steer taken now', () => {
  // Owner 2026-12-22: a steer sat "queued for the next step" for an hour beside a long command. The press beside it takes
  // the message the CLI already holds, so the CLI must read that message once — never a second copy written beside it.
  live('the CLI reads the message it already holds, once, because its command is interrupted', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = path.dirname(dirs.home)
      const inputs = path.join(home, 'inputs.log')
      // Each result waits for this file, so the turn stays in its command until the test lets it end.
      const gate = path.join(home, 'gate')
      const claude = yield* shim(dirs, 'warm', { FAKE_WARM_INPUTS: inputs, FAKE_WARM_GATE: gate })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'steer now' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'run the long command' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
          // The turn is live on its warm CLI: a steer can be written to it.
          yield* Effect.sync(() => ClaudeSessions.turnOf(run.runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn !== undefined }),
            Effect.timeout('15 seconds'),
          )
          const steer = yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'STEER-NOW clean the bookmarks', mode: 'next-step' })
          const taken = yield* kernel.invoke(agentSteerDeliver, { runId: run.runId, messageId: steer.messageId ?? '' })
          // The command it interrupted was held on the gate: letting it open ends that turn and the steer's own.
          yield* fs.writeFileString(gate, '')
          const settled = yield* kernel
            .invoke(runsGet, { runId: run.runId })
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: detail => detail.state === 'completed' || detail.state === 'failed' }),
              Effect.timeout('20 seconds'),
            )
          const messages = yield* messagesOf(thread.id)

          return { steer, taken, settled, text: textOf(messages), messages }
        }),
      )
      assert.strictEqual(outcome.taken.delivered, true, 'the warm CLI took the message it already held')
      assert.strictEqual(outcome.settled.state, 'completed', outcome.settled.reason ?? '')
      assert.include(outcome.text, 'echo: STEER-NOW clean the bookmarks')
      // One message, read once: the interrupt delivered the copy the CLI queued, and wrote nothing beside it. The log also
      // names the turn's own prompt, written at spawn.
      const read = (yield* fs.readFileString(inputs)).split('\n').filter(Boolean)
      assert.deepStrictEqual(
        read.filter(id => id === outcome.steer.messageId),
        [outcome.steer.messageId],
        'the CLI read the steer’s message exactly once',
      )
      assert.lengthOf(
        read.filter(id => id === SessionLines.takenNow(outcome.steer.messageId ?? '')),
        1,
        'and got it once more under its second name, after it gave the first one back',
      )
      assert.lengthOf(
        outcome.messages.filter(message => message.parts.some(part => part._tag === 'Text' && part.text === 'STEER-NOW clean the bookmarks')),
        1,
      )
    }),
  )
})

describe('Send now on a message behind an older one', () => {
  // 2026-12-23: a bare interrupt started the oldest message the CLI held, an automatic reminder, as a turn of its own; the
  // owner's, the one they pressed, was read 12.1 s later.
  live('the pressed message is read first, the older one after it, and a CLI slow to answer says so', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = path.dirname(dirs.home)
      const gate = path.join(home, 'gate')
      const answers = path.join(home, 'withdraw-gate')
      const interrupts = path.join(home, 'interrupts.log')
      const claude = yield* shim(dirs, 'warm', { FAKE_WARM_GATE: gate, FAKE_WARM_WITHDRAW_GATE: answers, FAKE_WARM_INTERRUPTS: interrupts })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'send now' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'run the long command' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
          yield* Effect.sync(() => ClaudeSessions.turnOf(run.runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn !== undefined }),
            Effect.timeout('15 seconds'),
          )
          yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'OLDER reminder', mode: 'next-step' })
          const pressed = yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'PRESSED by a person', mode: 'next-step' })
          const press = kernel.invoke(agentSteerDeliver, { runId: run.runId, messageId: pressed.messageId ?? '' })
          const slow = yield* press
          yield* fs.writeFileString(answers, '')
          const second = yield* press
          // The command is stopped: only then may the CLI end its turns.
          yield* fs.exists(interrupts).pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: Boolean }), Effect.timeout('15 seconds'))
          yield* fs.writeFileString(gate, '')
          const settled = yield* kernel
            .invoke(runsGet, { runId: run.runId })
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: detail => detail.state === 'completed' || detail.state === 'failed' }),
              Effect.timeout('20 seconds'),
            )

          return { slow, second, settled, text: textOf(yield* messagesOf(thread.id)) }
        }),
      )
      assert.deepStrictEqual(outcome.slow, { delivered: false, reason: 'not-answering' }, 'the page can say why nothing moved yet')
      assert.deepStrictEqual(outcome.second, { delivered: true }, 'a second press joins the first')
      assert.strictEqual(outcome.settled.state, 'completed', outcome.settled.reason ?? '')
      assert.include(outcome.text, 'echo: PRESSED')
      assert.isBelow(outcome.text.indexOf('echo: PRESSED'), outcome.text.indexOf('echo: OLDER'))
      assert.lengthOf((yield* fs.readFileString(interrupts)).split('\n').filter(Boolean), 1, 'two presses stop one command')
    }),
  )
})

describe('a message sent to a run that reads nothing now', () => {
  /**
   * One slot for every turn: a turn (of this thread or another) stays in its command, and a wake run of `thread` waits in line
   * behind it. `ended` is the thread's first turn, over by then.
   */
  const besideWaitingWake = <A, E>(
    holds: 'the same thread' | 'another thread',
    use: (input: {
      readonly threadId: string
      readonly liveRunId: string
      readonly endedRunId: string
      readonly wakeRunId: string
      readonly letGo: Effect.Effect<void>
    }) => Effect.Effect<A, E, Kernel | Runtime | NodeServices.NodeServices>,
    command: 'can move' | 'cannot move' = 'cannot move',
  ) =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', {
        FAKE_WARM_GATE: files.gate,
        FAKE_WARM_INPUTS: files.inputs,
        FAKE_WARM_INTERRUPTS: files.interrupts,
        ...(command === 'can move' ? { FAKE_WARM_BACKGROUNDS: files.backgrounds } : {}),
      })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true }, runs: { maxRunningTurns: 1 } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'a wake in line' })
          yield* fs.writeFileString(files.gate, '')
          const ended = yield* turn(thread.id, 'first')
          assert.strictEqual(ended.state, 'completed', ended.reason ?? '')
          const record = yield* sessionKeeper(dirs.home)
          yield* fs.remove(files.gate)
          const held = holds === 'the same thread' ? thread : yield* kernel.invoke(threadsCreate, { title: 'holds the slot' })
          yield* kernel.invoke(messagesSend, { thread: held.id, parts: [{ _tag: 'Text', text: 'the long command' }] })
          const live = yield* kernel.invoke(agentRun, { threadId: held.id, agent: 'claude-code' })
          yield* Effect.sync(() => ClaudeSessions.turnOf(live.runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: each => each !== undefined }),
            Effect.timeout('15 seconds'),
          )
          const base = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(ended.input)
          const wakeRunId = 'wake-in-line'
          yield* Effect.forkChild(
            kernel.invoke(runsStart, {
              kind: 'agent.external.claude-code',
              runId: wakeRunId,
              input: Schema.decodeUnknownSync(ExternalTurnInput)({ ...base, wake: { keeperId: record.runId, after: 0 } }),
              threadId: thread.id,
            }),
          )
          yield* kernel
            .invoke(runsGet, { runId: wakeRunId })
            .pipe(Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 100 }), Effect.timeout('10 seconds'))
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: wakeRunId })).state, 'queued', 'the wake run waits in line')

          return yield* use({
            threadId: thread.id,
            liveRunId: live.runId,
            endedRunId: ended.runId,
            wakeRunId,
            letGo: Effect.orDie(fs.writeFileString(files.gate, '')),
          })
        }),
      )

      const linesOf = (file: string) =>
        fs.exists(file).pipe(
          Effect.flatMap(exists => (exists ? fs.readFileString(file) : Effect.succeed(''))),
          Effect.map(text => text.split('\n').filter(Boolean)),
        )

      return {
        outcome,
        read: yield* linesOf(files.inputs),
        interrupts: yield* linesOf(files.interrupts),
        moves: yield* linesOf(files.backgrounds),
      }
    })

  // Run 3614fdc7, 2026-12-23: mail sent to a wake run that waited in line was stored for the next turn, while the turn that
  // ran sat idle and never saw it.
  for (const target of ['wakeRunId', 'endedRunId'] as const)
    live(`${target === 'wakeRunId' ? 'one waiting in line' : 'one that ended'}: the thread's running turn reads it, once`, () =>
      Effect.gen(function* () {
        const { outcome, read } = yield* besideWaitingWake('the same thread', input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const steer = yield* kernel.invoke(agentSteer, { runId: input[target], text: 'MAIL for the running turn' })
            assert.strictEqual(steer.delivered, 'next-step')
            assert.strictEqual(steer.runId, input.liveRunId, 'the answer names the turn that took the message')
            yield* input.letGo
            const settled = yield* kernel
              .invoke(runsGet, { runId: input.liveRunId })
              .pipe(
                Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: run => run.state === 'completed' || run.state === 'failed' }),
                Effect.timeout('20 seconds'),
              )
            assert.strictEqual(settled.state, 'completed', settled.reason ?? '')

            return { messageId: steer.messageId, text: textOf(yield* messagesOf(input.threadId)) }
          }),
        )
        assert.strictEqual(outcome.text.split('echo: MAIL for the running turn').length - 1, 1)
        assert.lengthOf(
          read.filter(id => id === outcome.messageId),
          1,
        )
      }),
    )

  live("one waiting in line: a person's message moves the running turn's command to the background", () =>
    Effect.gen(function* () {
      // `letGo` is never called: only the move ends the wait of the command the turn is in.
      const { outcome, interrupts, moves } = yield* besideWaitingWake(
        'the same thread',
        input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const steer = yield* kernel.invoke(agentSteer, { runId: input.wakeRunId, text: 'HOW-IS-IT going', mode: 'next-step' })
            assert.strictEqual(steer.runId, input.liveRunId)

            return yield* messagesOf(input.threadId).pipe(
              Effect.map(messages => textOf(messages)),
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: found => found.includes('echo: HOW-IS-IT') }),
              Effect.timeout('20 seconds'),
            )
          }),
        'can move',
      )
      assert.include(outcome, 'echo: HOW-IS-IT going')
      assert.lengthOf(moves, 1, 'the command moved once')
      assert.lengthOf(interrupts, 0, 'nothing was cut')
    }),
  )

  live("a Claude Code too old to move a command: the thread says once why a person's message waits", () =>
    Effect.gen(function* () {
      const { outcome } = yield* besideWaitingWake('the same thread', input =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const told = 'too old to move a command to the background'
          const send = (text: string) => kernel.invoke(agentSteer, { runId: input.liveRunId, text, mode: 'next-step' })
          const textWith = (expected: string) =>
            messagesOf(input.threadId).pipe(
              Effect.map(messages => textOf(messages)),
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: found => found.includes(expected) }),
              Effect.timeout('20 seconds'),
            )
          yield* send('FIRST one')
          const waiting = yield* textWith(told)
          yield* send('SECOND one')
          yield* input.letGo
          yield* textWith('echo: SECOND one')
          const settled = yield* kernel
            .invoke(runsGet, { runId: input.liveRunId })
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: run => run.state === 'completed' || run.state === 'failed' }),
              Effect.timeout('20 seconds'),
            )

          return { told, waiting, settled, text: textOf(yield* messagesOf(input.threadId)) }
        }),
      )
      assert.notInclude(outcome.waiting, 'echo: FIRST one', 'the notice comes while the message still waits')
      assert.strictEqual(outcome.settled.state, 'completed', outcome.settled.reason ?? '')
      assert.strictEqual(outcome.text.split(outcome.told).length - 1, 1)
      assert.strictEqual(outcome.text.split('echo: FIRST one').length - 1, 1)
    }),
  )

  live('Send now pressed on the run waiting in line stops the command of the turn that holds the message', () =>
    Effect.gen(function* () {
      const { outcome, interrupts } = yield* besideWaitingWake('the same thread', input =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const unknown = yield* kernel.invoke(agentSteerDeliver, { runId: input.wakeRunId, messageId: 'never-sent' })
          const steer = yield* kernel.invoke(agentSteer, { runId: input.wakeRunId, text: 'PRESSED beside a wake' })
          const pressed = yield* kernel.invoke(agentSteerDeliver, { runId: input.wakeRunId, messageId: steer.messageId ?? '' })
          yield* input.letGo
          const settled = yield* kernel
            .invoke(runsGet, { runId: input.liveRunId })
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: run => run.state === 'completed' || run.state === 'failed' }),
              Effect.timeout('20 seconds'),
            )

          return { unknown, pressed, settled, text: textOf(yield* messagesOf(input.threadId)) }
        }),
      )
      assert.deepStrictEqual(outcome.unknown, { delivered: false, reason: 'turn-end' }, 'a message no turn holds stops no command')
      assert.deepStrictEqual(outcome.pressed, { delivered: true })
      assert.lengthOf(interrupts, 1, 'one press stops one command')
      assert.strictEqual(outcome.settled.state, 'completed', outcome.settled.reason ?? '')
      assert.strictEqual(outcome.text.split('echo: PRESSED').length - 1, 1)
    }),
  )

  // Two halves of one press: which turn it reaches (the one that holds the message), and what it does there (the command goes
  // on in the background).
  live('Send now pressed on the run waiting in line moves the command of the turn that holds the message, and cuts nothing', () =>
    Effect.gen(function* () {
      const { outcome, read, interrupts, moves } = yield* besideWaitingWake(
        'the same thread',
        input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const steer = yield* kernel.invoke(agentSteer, { runId: input.wakeRunId, text: 'MOVES the command', mode: 'next-step' })
            const pressed = yield* kernel.invoke(agentSteerDeliver, { runId: input.wakeRunId, messageId: steer.messageId ?? '' })
            // The gate stays shut: only the move ends the wait of the command the turn is in.
            const text = yield* messagesOf(input.threadId).pipe(
              Effect.map(messages => textOf(messages)),
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: found => found.includes('echo: MOVES') }),
              Effect.timeout('20 seconds'),
            )

            return { messageId: steer.messageId, takenBy: steer.runId, liveRunId: input.liveRunId, pressed, text }
          }),
        'can move',
      )
      assert.deepStrictEqual(outcome.pressed, { delivered: true })
      assert.strictEqual(outcome.takenBy, outcome.liveRunId)
      assert.lengthOf(moves, 1, 'the command moved once')
      assert.lengthOf(interrupts, 0, 'nothing was cut')
      assert.lengthOf(
        read.filter(id => id === outcome.messageId),
        1,
        'the message was read once',
      )
      assert.strictEqual(outcome.text.split('echo: MOVES').length - 1, 1)
    }),
  )

  live('one waiting in line, with no turn of the thread running: the message starts a turn', () =>
    besideWaitingWake('another thread', input =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const steer = yield* kernel.invoke(agentSteer, { runId: input.wakeRunId, text: 'MAIL with nobody running' })
        assert.notStrictEqual(steer.runId, input.liveRunId, 'a turn of another thread never takes it')
        const started = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId: input.threadId, limit: 20 }).pipe(
          Effect.map(runs => runs.filter(run => run.runId !== input.endedRunId && run.runId !== input.wakeRunId)),
          Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: runs => runs.length > 0 }),
          Effect.timeout('10 seconds'),
        )
        assert.lengthOf(started, 1)
      }),
    ),
  )
})

describe('a press that arrives after the CLI took the message', () => {
  // The page presses on what its last event said. A press whose message the CLI already reads (or answered) must write no
  // interrupt at all: the command in flight is not the one it waited for, and cutting it loses work nobody asked to lose.
  live('writes no interrupt on the CLI and lets the command it runs go on', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = path.dirname(dirs.home)
      const inputs = path.join(home, 'inputs.log')
      const interrupts = path.join(home, 'interrupts.log')
      // Each result waits for this file: the turn stays in its command until the test lets it end.
      const gate = path.join(home, 'gate')
      const claude = yield* shim(dirs, 'warm', { FAKE_WARM_INPUTS: inputs, FAKE_WARM_INTERRUPTS: interrupts, FAKE_WARM_GATE: gate })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'late press' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'run the long command' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
          yield* Effect.sync(() => ClaudeSessions.turnOf(run.runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn !== undefined }),
            Effect.timeout('15 seconds'),
          )
          const steer = yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'TAKE-ME-NOW clean the bookmarks', mode: 'next-step' })
          const messageId = steer.messageId ?? ''
          const first = yield* kernel.invoke(agentSteerDeliver, { runId: run.runId, messageId })
          // The CLI started the steer: its echo is posted once it reads the message, which is what the page's next event
          // would have said a moment too late.
          yield* messagesOf(thread.id).pipe(
            Effect.map(messages => textOf(messages)),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: text => text.includes('echo: TAKE-ME-NOW') }),
            Effect.timeout('20 seconds'),
          )
          const late = yield* kernel.invoke(agentSteerDeliver, { runId: run.runId, messageId })
          const unknown = yield* kernel.invoke(agentSteerDeliver, { runId: run.runId, messageId: 'not-a-message-of-this-turn' })
          // The command it runs goes on: the gate opens and the turn answers.
          yield* fs.writeFileString(gate, '')
          const settled = yield* kernel
            .invoke(runsGet, { runId: run.runId })
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: detail => detail.state === 'completed' || detail.state === 'failed' }),
              Effect.timeout('20 seconds'),
            )
          const messages = yield* messagesOf(thread.id)

          return { first, late, unknown, settled, text: textOf(messages) }
        }),
      )
      assert.strictEqual(outcome.first.delivered, true, 'the first press took the message the CLI held')
      assert.strictEqual(outcome.late.delivered, true, 'the message the CLI already reads needs no interrupt: it answers, and writes nothing')
      assert.strictEqual(outcome.unknown.delivered, true, 'a message this turn never held writes nothing either')
      assert.strictEqual(outcome.settled.state, 'completed', outcome.settled.reason ?? '')
      assert.include(outcome.text, 'echo: TAKE-ME-NOW clean the bookmarks')
      const cut = (yield* fs.readFileString(interrupts)).split('\n').filter(Boolean)
      assert.lengthOf(cut, 1, 'only the first press wrote an interrupt on the CLI')
    }),
  )
})

describe("a person's message behind a command of a warm Claude Code turn", () => {
  live('moves the command to the background and is read, with no press, no interrupt and the gate still closed', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = path.dirname(dirs.home)
      const interrupts = path.join(home, 'interrupts.log')
      const backgrounds = path.join(home, 'backgrounds.log')
      // Never written: only the move ends the wait of the command each turn is in.
      const gate = path.join(home, 'gate')
      const claude = yield* shim(dirs, 'warm', { FAKE_WARM_BACKGROUNDS: backgrounds, FAKE_WARM_INTERRUPTS: interrupts, FAKE_WARM_GATE: gate })
      const text = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'long merge' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'run the long merge' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
          yield* Effect.sync(() => ClaudeSessions.turnOf(run.runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn !== undefined }),
            Effect.timeout('15 seconds'),
          )
          yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'HOW-IS-IT going', mode: 'next-step' })

          return yield* messagesOf(thread.id).pipe(
            Effect.map(messages => textOf(messages)),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: found => found.includes('echo: HOW-IS-IT') }),
            Effect.timeout('20 seconds'),
          )
        }),
      )
      assert.include(text, 'echo: HOW-IS-IT going')
      assert.isNotEmpty((yield* fs.readFileString(backgrounds)).trim())
      assert.isFalse(yield* fs.exists(interrupts), 'nothing was cut')
    }),
  )
})

describe('Send now with and without a command to move', () => {
  /**
   * One message a person wants read now, on a warm turn whose gate never opens: `Send now` on a message the CLI holds, or
   * the composer's steer now. Whether it was delivered, what the thread reads, and the interrupts written.
   */
  const pressedOn = (prompt: string, by: 'send-now' | 'steer-now' = 'send-now') =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = path.dirname(dirs.home)
      const interrupts = path.join(home, 'interrupts.log')
      const claude = yield* shim(dirs, 'warm', {
        FAKE_WARM_BACKGROUNDS: path.join(home, 'backgrounds.log'),
        FAKE_WARM_INTERRUPTS: interrupts,
        FAKE_WARM_GATE: path.join(home, 'gate'),
      })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'press' })
          const reads = (words: string) =>
            messagesOf(thread.id).pipe(
              Effect.map(messages => textOf(messages)),
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: found => found.includes(`echo: ${words}`) }),
              Effect.timeout('20 seconds'),
            )
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: prompt }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
          // The CLI is in the turn, so the press meets what it does now.
          yield* reads(prompt)
          const steer = yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'PRESSED by a person', mode: by === 'steer-now' ? 'now' : 'next-step' })
          const taken =
            by === 'steer-now'
              ? { delivered: steer.delivered === 'next-step' }
              : yield* kernel.invoke(agentSteerDeliver, { runId: run.runId, messageId: steer.messageId ?? '' })

          return { taken, text: yield* reads('PRESSED') }
        }),
      )
      const written = (yield* fs.exists(interrupts)) ? (yield* fs.readFileString(interrupts)).split('\n').filter(Boolean) : []

      return { ...outcome, interrupts: written.length }
    })

  live('a command that can move goes on in the background, and nothing is cut', () =>
    Effect.gen(function* () {
      const outcome = yield* pressedOn('run the long command')
      assert.deepStrictEqual(outcome.taken, { delivered: true })
      assert.strictEqual(outcome.interrupts, 0)
    }),
  )

  live('a model that is writing has nothing to move: the turn is interrupted for the message', () =>
    Effect.gen(function* () {
      const outcome = yield* pressedOn('WRITES a long answer')
      assert.deepStrictEqual(outcome.taken, { delivered: true })
      assert.strictEqual(outcome.interrupts, 1)
    }),
  )

  // 2026-12-24: the page's Alt+Enter cut the command the plan says it moves.
  live('a person’s steer now moves the command too, and nothing is cut', () =>
    Effect.gen(function* () {
      const outcome = yield* pressedOn('run the long command', 'steer-now')
      assert.deepStrictEqual(outcome.taken, { delivered: true })
      assert.strictEqual(outcome.interrupts, 0)
    }),
  )

  live('a person’s steer now interrupts a model that is writing', () =>
    Effect.gen(function* () {
      const outcome = yield* pressedOn('WRITES a long answer', 'steer-now')
      assert.deepStrictEqual(outcome.taken, { delivered: true })
      assert.strictEqual(outcome.interrupts, 1)
    }),
  )
})

describe('background tasks of a warm Claude Code session', () => {
  live('a task that ends after the turn settled reaches the thread in a wake run, tied to its task id', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const path = yield* Path.Path
      const spawns = path.join(path.dirname(dirs.home), 'spawns.log')
      const capture = yield* path.fromFileUrl(new URL('./fixtures/claude-live/background-agent-late.ndjson', import.meta.url))
      const claude = yield* shim(dirs, 'replay', { FAKE_CLAUDE_CAPTURE: capture, FAKE_CLI_SPAWNS: spawns })
      const modelMs: Array<number | undefined> = []
      const meter = definePlugin({
        id: 'test-meter',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(usageRecord).observe({
            name: 'model-time',
            tap: event => Effect.sync(() => (event._tag === 'Succeeded' ? modelMs.push(event.input.outputMs) : 0)),
          }),
        ]),
      })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true }, plugins: [meter] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'background' })
          const first = yield* turn(thread.id, 'BG-AGENT start the background task')
          assert.strictEqual(first.state, 'completed', first.reason ?? '')
          // The subagent ends after the turn's result: a second run of the thread picks up what it reported.
          const wake = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code' }).pipe(
            Effect.map(runs => runs.find(run => run.runId !== first.runId && run.threadId === thread.id && run.state === 'completed')),
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: run => run !== undefined }),
            Effect.timeout('20 seconds'),
          )
          const record = yield* kernel.invoke(runsRecord, { runId: wake?.runId ?? '' })
          // While the task ran the thread had a run of its own saying so; the task's end settled it.
          const background = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code.background', threadId: thread.id }).pipe(
            Effect.repeat({
              schedule: Schedule.spaced('50 millis'),
              until: runs => runs.length > 0 && runs.every(run => run.state !== 'running'),
            }),
            Effect.timeout('20 seconds'),
          )
          const settledFirst = (yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId: thread.id })).find(
            run => run.runId === first.runId,
          )

          // Owner 2026-12-14: the subagent opens as any other thread, the one its work is mirrored into, linked under this one.
          const mirrored = (yield* messagesOf(thread.id))
            .flatMap(message => message.parts)
            .flatMap(part => (part._tag === 'Extension' && part.kind === 'agent.subagent-thread' ? [part.data] : []))
          const ownThread = Schema.decodeUnknownOption(Schema.Struct({ threadId: Schema.String }))(mirrored[0])
          const ownMessages = Option.isSome(ownThread) ? yield* messagesOf(ownThread.value.threadId) : []
          const posted = JSON.stringify(yield* messagesOf(thread.id))

          // The subagent's answer is the `Agent` call's tool result, posted by the wake run.
          return {
            posted,
            wakeEntry: record.entries.find(entry => entry.name === 'external-wake'),
            background: background.map(run => run.state),
            // A delegation report reads the thread's runs when a turn settles: the work must never look idle in between.
            backgroundBeforeTurnSettled: (background[0]?.createdAt ?? Infinity) <= (settledFirst?.updatedAt ?? -Infinity),
            wakeBeforeBackgroundSettled: (wake?.createdAt ?? Infinity) <= (background[0]?.updatedAt ?? -Infinity),
            mirrored: mirrored.length,
            ownMessages: ownMessages.length,
          }
        }),
      )
      assert.include(outcome.posted, 'subagent finished its task', "the subagent's late result is on the thread")
      assert.strictEqual(outcome.mirrored, 1, 'the subagent got one thread of its own')
      assert.isAbove(outcome.ownMessages, 0, 'its work reads in its own thread')
      // The wake turn says what started it, so the timeline draws it apart from the turn before (owner 2026-12-13).
      assert.include(outcome.posted, '"kind":"agent.turn-trigger","data":{"source":"task","text":"subagent finished its task"}')
      assert.deepInclude(outcome.wakeEntry?.data, { taskIds: ['a882e6aa1e60086d9'] })
      assert.deepStrictEqual(outcome.background, ['completed'], 'the background work showed as its own run until the task reported')
      assert.isTrue(outcome.backgroundBeforeTurnSettled, 'the background run exists before the turn that left it settles')
      assert.isTrue(outcome.wakeBeforeBackgroundSettled, 'the wake run exists before the background run settles')
      // The CLI said 78 ms, then 114 ms: each turn takes its own part.
      assert.deepStrictEqual(modelMs, [78, 36])
      assert.lengthOf(yield* spawnsOf(spawns), 1, 'the same claude answered both')
    }),
  )

  // Owner 2026-12-14: a subagent's own command ending woke the parent thread, whose wake turn read "Background task
  // finished" with that command, then "Working · Thinking" for minutes: the CLI starts no turn for a subagent's own task.
  live("a subagent's own command ending neither wakes the thread nor names the turn the subagent's end starts", () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const path = yield* Path.Path
      const spawns = path.join(path.dirname(dirs.home), 'spawns.log')
      const capture = yield* path.fromFileUrl(new URL('./fixtures/claude-live/subagent-own-command-late.ndjson', import.meta.url))
      const claude = yield* shim(dirs, 'replay', { FAKE_CLAUDE_CAPTURE: capture, FAKE_CLI_SPAWNS: spawns })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'subagent command' })
          const first = yield* turn(thread.id, 'BG-AGENT start the background task')
          assert.strictEqual(first.state, 'completed', first.reason ?? '')
          const wake = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code' }).pipe(
            Effect.map(runs => runs.find(run => run.runId !== first.runId && run.threadId === thread.id && run.state === 'completed')),
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: run => run !== undefined }),
            Effect.timeout('20 seconds'),
          )
          const record = yield* kernel.invoke(runsRecord, { runId: wake?.runId ?? '' })

          return { posted: JSON.stringify(yield* messagesOf(thread.id)), wakeEntry: record.entries.find(entry => entry.name === 'external-wake') }
        }),
      )
      assert.include(outcome.posted, '"kind":"agent.turn-trigger","data":{"source":"task","text":"subagent finished its task"}')
      assert.notInclude(outcome.posted, '"text":"jj workspace add --name legacy-config"', "the subagent's command is not the parent's trigger")
      // The wake is the subagent's end: the parent turn never waited on the subagent's own command.
      assert.deepInclude(outcome.wakeEntry?.data, { taskIds: ['a882e6aa1e60086d9'] })
    }),
  )

  // Incident 2026-12-12-warm-unposted: a wake run armed the next wake only for tasks it saw start itself, so the CLI's
  // later turns of its own, for tasks an earlier turn started, ran with no run and were never posted.
  live('each turn the CLI starts on its own, for any task still running, is a wake run that posts it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'two background tasks' })
          assert.strictEqual((yield* turn(thread.id, 'start BACKGROUND2 tasks')).state, 'completed')
          const postedUntil = (text: string) =>
            messagesOf(thread.id).pipe(
              Effect.map(messages => textOf(messages)),
              Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: posted => posted.includes(text) }),
              Effect.timeout('20 seconds'),
            )
          yield* fs.writeFileString(files.tasks, '')
          yield* postedUntil('noted the background result')
          yield* fs.writeFileString(`${files.tasks}-2`, '')
          assert.include(yield* postedUntil('noted the second background result'), 'noted the second background result')
          const runs = yield* kernel.invoke(runsList, { threadId: thread.id }).pipe(
            Effect.repeat({
              schedule: Schedule.spaced('100 millis'),
              until: each => each.every(run => ['completed', 'failed', 'cancelled'].includes(run.state)),
            }),
            Effect.timeout('10 seconds'),
          )
          // Two turns of the CLI's own, two wake runs; nothing left running once every task reported.
          assert.lengthOf(
            runs.filter(run => run.runId.startsWith('wake-')),
            2,
          )
        }),
      )
      assert.lengthOf(yield* spawnsOf(files.spawns), 1)
    }),
  )

  // A code-mode turn that joins the CLI another launch of its thread started (here one still holding a background task) runs
  // that CLI's launch, so it records no keep-warm facts; once the task ended, the next code-mode turn starts its own CLI with
  // the one-tool list and records its facts with `codeMode`.
  live('a code-mode turn that joins the busy CLI of its thread records no keep-warm facts; the turn after the task ended does', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      yield* session(
        {
          ...dirs,
          mode: 'claude',
          keepers: true,
          claudeBinary: claude,
          runtimeOptions: { claudeSessions: true },
          config: true,
          mcpGateway: McpGatewayServers.for({ home: dirs.home, host: { execPath: '/opt/notre/bin/notre', script: undefined } }),
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'a code-mode turn joins a busy CLI' })
          const setThread = (key: string, value: unknown) => kernel.invokeEncoded('config.set', { key, value, scope: 'thread', thread: thread.id })
          // Every turn names Opus 5.6 itself, so the measured pair never depends on a route.
          const turnOn = (text: string) =>
            Effect.gen(function* () {
              yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })
              return yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', model: 'claude-code/claude-opus-5-6', wait: true })
            })
          // Turn 1: normal list, and a background task that stays open until the gate file exists.
          yield* setThread('codemode.cliTurns', 'off')
          const first = yield* turnOn('start BACKGROUND task')
          assert.strictEqual(first.state, 'completed')
          const firstEntry = (yield* kernel.invoke(runsRecord, { runId: first.runId })).entries.find(entry => entry.name === cacheWarmStep)
          assert.isDefined(firstEntry, 'turn 1 keeps its keep-warm facts')
          assert.isUndefined(Option.getOrThrow(readCacheWarm(firstEntry?.data ?? null)).codeMode, 'turn 1 has the normal list')

          // Turn 2: code mode on, its launch differs and the CLI of turn 1 is busy: it joins that CLI, records no facts.
          yield* setThread('codemode.cliTurns', 'measured')
          const joined = yield* turnOn('say hello while the task runs')
          assert.strictEqual(joined.state, 'completed')
          assert.lengthOf(yield* spawnsOf(files.spawns), 1, 'turn 2 joins the CLI that holds the task: still one start')
          const joinedRecord = yield* kernel.invoke(runsRecord, { runId: joined.runId })
          assert.isUndefined(
            joinedRecord.entries.find(entry => entry.name === cacheWarmStep),
            'a code-mode turn that joined the busy CLI records no keep-warm facts',
          )

          // The task ends: the CLI reports it, and the thread says so once its own turn has noted it.
          yield* fs.writeFileString(files.tasks, '')
          yield* messagesOf(thread.id).pipe(
            Effect.map(messages => textOf(messages)),
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: posted => posted.includes('noted the background result') }),
            Effect.timeout('20 seconds'),
          )

          // Turn 3: no CLI is busy any more, so this turn starts its own, with the one-tool list, and records its facts.
          const third = yield* turnOn('say hello once the task ended')
          assert.strictEqual(third.state, 'completed')
          const spawns = yield* spawnsOf(files.spawns)
          assert.lengthOf(spawns, 2, 'turn 3 starts a new CLI')
          // The gateway's arguments sit in the --mcp-config JSON, where the pair is two quoted strings.
          assert.isTrue((spawns[1] ?? '').includes('"--only","codemode.run"'), 'the new CLI lists the one code tool')
          const thirdEntry = (yield* kernel.invoke(runsRecord, { runId: third.runId })).entries.find(entry => entry.name === cacheWarmStep)
          assert.strictEqual(Option.getOrThrow(readCacheWarm(thirdEntry?.data ?? null)).codeMode, true, 'turn 3 records its facts with codeMode')
        }),
      )
    }),
  )

  // Thread ae2be877 (2026-12-17): a wake run read the session from the line its watcher was armed at, so a turn the person
  // sent while the task ran was posted again, and its result's usage recorded again (1,476M stored against 1,249M spent).
  live('a wake run never posts or counts again a turn that ran while its task was running', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'a turn between' })
          assert.strictEqual((yield* turn(thread.id, 'start BACKGROUND task')).state, 'completed')
          assert.strictEqual((yield* turn(thread.id, 'a question meanwhile')).state, 'completed')
          yield* fs.writeFileString(files.tasks, '')
          yield* messagesOf(thread.id).pipe(
            Effect.map(messages => textOf(messages)),
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: posted => posted.includes('noted the background result') }),
            Effect.timeout('20 seconds'),
          )
          yield* kernel.invoke(runsList, { threadId: thread.id }).pipe(
            Effect.repeat({
              schedule: Schedule.spaced('100 millis'),
              until: each => each.every(run => ['completed', 'failed', 'cancelled'].includes(run.state)),
            }),
            Effect.timeout('10 seconds'),
          )
          const posted = textOf(yield* messagesOf(thread.id))
          assert.strictEqual(posted.split('echo: a question meanwhile').length - 1, 1, 'the turn in between is posted once')
          const usage = yield* kernel.invoke(usageReport, { groupBy: 'thread' })
          // Two results answer the two messages; the CLI's own turn for the task reports no usage of its own.
          assert.deepInclude(
            usage.groups.find(entry => entry.key === thread.id),
            { calls: 2, inputTokens: 20 },
          )
        }),
      )
    }),
  )
})

/** Holds each wake just before it reads its session, so that every watcher of one report has fired before the first reads. */
const holdsReaders = Effect.gen(function* () {
  const go = yield* Deferred.make<void>()
  const held: Array<string> = []

  return {
    held,
    go: Deferred.succeed(go, undefined),
    plugin: definePlugin({
      id: 'test-holds-readers',
      version: '1.0.0',
      setup: Effect.succeed([
        contribute(runsStart).around({
          name: 'held',
          wrap: next => input => {
            if (input.runId?.startsWith('wake-') !== true || input.deferDrive === true) return next(input)
            held.push(input.runId)
            return Effect.andThen(Deferred.await(go), next(input))
          },
        }),
      ]),
    }),
  }
})

/**
 * A server that stopped while `count` wakes of one session waited for the same report: each has its file on disk, reading
 * from a line of its own, and the next server follows them all again.
 */
const leftWakes = (options: { readonly dirs: Scratch; readonly claude: string; readonly message: string; readonly count: number }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const keepers = path.join(options.dirs.home, 'agent-runtimes', 'keepers')
    const threadId = yield* session(
      { ...options.dirs, mode: 'claude', keepers: true, claudeBinary: options.claude, runtimeOptions: { claudeSessions: true } },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'wakes left behind' })
        assert.strictEqual((yield* turn(thread.id, options.message)).state, 'completed')

        return thread.id
      }),
    )
    const [file] = (yield* fs.readDirectory(keepers)).filter(name => name.endsWith('.wake.json'))
    const found = /^(?<keeper>.+)\.(?<after>\d+)\.wake\.json$/u.exec(file ?? '')?.groups
    const [keeper, after] = [found?.keeper ?? '', Number(found?.after)]
    const text = yield* fs.readFileString(path.join(keepers, file ?? 'the wake was not written down'))
    for (let more = 1; more < options.count; more += 1)
      yield* fs.writeFileString(
        path.join(keepers, `${keeper}.${String(after + more)}.wake.json`),
        text.replace(`"after":${String(after)}`, `"after":${String(after + more)}`),
      )

    return threadId
  })

/** When a run started and ended, from its own events. */
const spanOf = (runId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const events = yield* kernel.stream(runsWatch, { runId }).pipe(
      Stream.takeUntil(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
      Stream.runCollect,
    )

    return { from: events[0]?.cursor ?? 0, to: events.at(-1)?.cursor ?? 0 }
  })

// 34 pairs of wake runs read one session at once in the days before 2026-12-24, up to 62 minutes, and 21 answers were
// stored twice: a session has one watcher per settled turn that left work running, and one report woke them all.
describe('wake runs of one session', () => {
  live('three wakes wait for the same tasks: they run one after the other, and each report is posted once, in order', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks, FAKE_WARM_REPORT_GATE: files.report })
      const threadId = yield* leftWakes({ dirs, claude, message: 'start BACKGROUND2 tasks', count: 3 })
      const readers = yield* holdsReaders
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true }, plugins: [readers.plugin] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(runsRecover, {})
          yield* fs.writeFileString(files.tasks, '')
          // The report is held after its first sign, which every watcher wakes on.
          const held = yield* wakesUntil(threadId, now => readers.held.length + now.aside.length >= 3)
          assert.lengthOf(readers.held, 1, 'one wake reads the session')
          assert.deepStrictEqual(
            held.aside.map(detail => detail.includes(readers.held[0] ?? 'none')),
            [true, true],
            'the two others say which run they wait for',
          )
          yield* readers.go
          yield* fs.writeFileString(files.report, '')
          yield* fs.writeFileString(`${files.tasks}-2`, '')
          const after = yield* wakesUntil(threadId, now => now.settled)
          // The third may find the second reading by then, and leaves its lines to it.
          assert.isAtLeast(after.wakes.length, 2, 'a wake that was put aside still ran')
          assert.isTrue(
            after.wakes.every(run => run.state === 'completed'),
            JSON.stringify(after.wakes.map(run => [run.runId, run.state, run.reason])),
          )
          const spans = (yield* Effect.forEach(after.wakes, run => spanOf(run.runId))).sort((a, b) => a.from - b.from)
          assert.isTrue(
            spans.every((span, at) => at === 0 || span.from > (spans[at - 1]?.to ?? 0)),
            'no wake started before the one ahead of it ended',
          )
          const posted = textOf(yield* messagesOf(threadId))
          const said = ['noted the background result', 'noted the second background result']
          assert.deepStrictEqual(
            said.map(text => posted.split(text).length - 1),
            [1, 1],
            'each report is posted once',
          )
          assert.deepStrictEqual(
            said.map(text => posted.indexOf(text)),
            said.map(text => posted.indexOf(text)).sort((a, b) => a - b),
            'in the order the CLI gave them',
          )
        }),
      )
    }),
  )

  live('a wake whose reader ends while it is being put aside still starts', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks, FAKE_WARM_REPORT_GATE: files.report })
      const threadId = yield* leftWakes({ dirs, claude, message: 'start a BACKGROUND task', count: 2 })
      const readers = yield* holdsReaders
      const told = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      // Between finding the reader and following it: the later wake tells its background run whom it waits for.
      const held = definePlugin({
        id: 'test-holds-aside',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(runsSignal).around({
            name: 'held',
            wrap: next => input =>
              JSON.stringify(input.data ?? null).includes('wake-')
                ? Effect.andThen(Effect.andThen(Deferred.succeed(told, undefined), Deferred.await(go)), next(input))
                : next(input),
          }),
        ]),
      })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true }, plugins: [held, readers.plugin] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(runsRecover, {})
          yield* fs.writeFileString(files.tasks, '')
          let isTold = false
          yield* Effect.forkChild(
            Effect.andThen(
              Deferred.await(told),
              Effect.sync(() => (isTold = true)),
            ),
          )
          yield* wakesUntil(threadId, () => isTold || readers.held.length > 1)
          assert.lengthOf(readers.held, 1, 'one wake reads the session')
          yield* readers.go
          yield* fs.writeFileString(files.report, '')
          yield* wakesUntil(threadId, now => now.wakes.length === 1 && now.open.length === 0)
          yield* Deferred.succeed(go, undefined)
          const after = yield* wakesUntil(threadId, now => now.settled)
          assert.deepStrictEqual(
            after.wakes.map(run => run.state),
            ['completed', 'completed'],
          )
          assert.strictEqual(textOf(yield* messagesOf(threadId)).split('noted the background result').length - 1, 1)
        }),
      )
    }),
  )

  live('a wake written down and never driven, its server gone, is read by the next server and does not block the wakes after it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      const threadId = yield* leftWakes({ dirs, claude, message: 'start a BACKGROUND task', count: 2 })
      const refused: Array<string> = []
      const refusesDrive = definePlugin({
        id: 'test-refuses-drive',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(runsStart).admit({
            name: 'refuses-drive',
            guard: input =>
              Effect.sync(() => {
                if (input.runId?.startsWith('wake-') !== true || input.deferDrive === true) return Verdict.allow
                refused.push(input.runId)
                return Verdict.deny('this server handed its port to a successor and starts no new run')
              }),
          }),
        ]),
      })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const left = yield* session(
        { ...options, plugins: [refusesDrive] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(runsRecover, {})
          yield* fs.writeFileString(files.tasks, '')

          return yield* wakesUntil(threadId, now => refused.length > 0 && now.aside.length === 1)
        }),
      )
      assert.deepStrictEqual(
        left.wakes.map(run => [run.runId, run.state]),
        [[refused[0], 'queued']],
        'one wake holds the session, driven by nobody',
      )
      yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(runsRecover, {})
          const after = yield* wakesUntil(threadId, now => now.settled && now.wakes.length === 2)
          assert.deepStrictEqual(
            after.wakes.map(run => run.state),
            ['completed', 'completed'],
          )
          assert.strictEqual(textOf(yield* messagesOf(threadId)).split('noted the background result').length - 1, 1)
        }),
      )
    }),
  )

  live('wakes of two sessions do not wait for each other', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks, FAKE_WARM_REPORT_GATE: files.report })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true, maxWarmIdleSessions: 4 } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threads = yield* Effect.forEach(['one', 'two'], title => kernel.invoke(threadsCreate, { title }))
          for (const thread of threads) assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
          yield* fs.writeFileString(files.tasks, '')
          for (const thread of threads) assert.deepStrictEqual((yield* wakesUntil(thread.id, now => now.open.length === 1)).aside, [])
          // The first still runs once the second does: both are held at the same gate.
          assert.lengthOf((yield* wakesNow(threads[0]?.id ?? '')).open, 1)
          yield* fs.writeFileString(files.report, '')
          for (const thread of threads) {
            yield* wakesUntil(thread.id, now => now.settled)
            assert.include(textOf(yield* messagesOf(thread.id)), 'noted the background result')
          }
        }),
      )
    }),
  )
})

describe('a wake run whose turn asks', () => {
  live('answers a permission request of the turn the CLI started on its own', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      yield* session(
        {
          ...dirs,
          mode: 'claude',
          keepers: true,
          claudeBinary: claude,
          runtimeOptions: { claudeSessions: true },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const fs = yield* FileSystem.FileSystem
          const thread = yield* kernel.invoke(threadsCreate, { title: 'wake that asks' })
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task, WAKE-ASK')).state, 'completed')
          yield* fs.writeFileString(files.tasks, '')
          const text = yield* messagesOf(thread.id).pipe(
            Effect.map(textOf),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: said => said.includes('noted the background result') }),
            Effect.timeoutOption('15 seconds'),
          )
          assert.isTrue(Option.isSome(text), 'the request of the wake turn was never answered')
          assert.include(
            Option.getOrElse(text, () => ''),
            'wake permission: ',
          )
        }),
      )
    }),
  )
})

describe('a permission request no turn was there to answer', () => {
  // Run 3614fdc7, 2026-12-23: a turn joined a session whose CLI had asked before it, and the thread waited 25 minutes.
  live('waits for the person on the next turn of a full-access thread, then lets it go on', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      const refused = Deferred.makeUnsafe<void>()
      const noWakes = definePlugin({
        id: 'test-no-wakes',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(runsStart).admit({
            name: 'no-wakes',
            guard: input =>
              Effect.sync(() => {
                if (input.runId?.startsWith('wake-') !== true) return Verdict.allow
                Deferred.doneUnsafe(refused, Effect.void)
                return Verdict.deny('no wake run starts in this test')
              }),
          }),
        ]),
      })
      yield* session(
        {
          ...dirs,
          mode: 'claude',
          keepers: true,
          claudeBinary: claude,
          runtimeOptions: { claudeSessions: true },
          plugins: [approvalsPlugin({ defaultMode: 'full-access' }), noWakes],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const fs = yield* FileSystem.FileSystem
          const thread = yield* kernel.invoke(threadsCreate, { title: 'asked between turns' })
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task, WAKE-ASK')).state, 'completed')
          yield* fs.writeFileString(files.tasks, '')
          assert.isTrue(Option.isSome(yield* Deferred.await(refused).pipe(Effect.timeoutOption('15 seconds'))), 'no wake run was started')
          // The request is on the keeper's record of open ones before the next turn joins.
          const printed = yield* Effect.gen(function* () {
            // The refused wake keeps its own file beside the session's record.
            const name = (yield* sessionsOf(dirs.home))[0]
            const spool = yield* KeeperClient.readSpool({ home: dirs.home, runId: (name ?? '').slice(0, -'.json'.length) })

            return Option.isSome(spool) && spool.value.lines.some(line => line.text.includes('can_use_tool'))
          }).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: asked => asked }), Effect.timeoutOption('15 seconds'))
          assert.isTrue(Option.isSome(printed), 'the CLI never asked')
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'are you there' }] })
          const runId = globalThis.crypto.randomUUID()
          const drive = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', runId, wait: true }))
          const waiting = yield* kernel.invoke(runsGet, { runId }).pipe(
            Effect.option,
            Effect.repeat({
              schedule: Schedule.spaced('50 millis'),
              until: run => Option.isSome(run) && run.value.state === 'waitingApproval',
            }),
            Effect.timeoutOption('10 seconds'),
          )
          assert.isTrue(Option.isSome(waiting), 'the person is never shown the request')
          assert.notInclude(textOf(yield* messagesOf(thread.id)), 'echo: are you there')
          // Nobody has to open the thread to learn of it: the inbox and the thread's place in the list say so.
          const outside = Effect.gen(function* () {
            const { items } = yield* kernel.invoke(inboxList, { thread: thread.id })
            const { facts } = yield* kernel.invoke(threadsFacts, { threads: [thread.id] })
            const counts = yield* kernel.invoke(threadsCounts, {})

            return {
              inbox: items.filter(item => item.kind === 'needsApproval' && item.runId === runId).length,
              inboxNeedsYou: (yield* kernel.invoke(inboxCounts, {})).needsYou,
              waitsOnPerson: facts[0]?.state === 'waiting' && facts[0].waitingOn !== '',
              attention: counts.attention,
              section: counts.sections['needs-you'],
            }
          })
          const asked = { inbox: 1, inboxNeedsYou: 1, waitsOnPerson: true, attention: 1, section: 1 }
          const shown = yield* outside.pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: seen => seen.inbox > 0, times: 100 }))
          assert.deepStrictEqual(shown, asked, 'the request shows outside its thread')
          yield* kernel.invoke(runsApprove, { runId })
          const ended = yield* Fiber.join(drive).pipe(Effect.timeoutOption('15 seconds'))
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId })).state, 'completed', Option.isSome(ended) ? 'the turn ended' : 'the turn never ended')
          assert.include(textOf(yield* messagesOf(thread.id)), 'echo: are you there')
          const cleared = yield* outside.pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: seen => seen.inbox === 0, times: 100 }))
          assert.deepStrictEqual(cleared, { inbox: 0, inboxNeedsYou: 0, waitsOnPerson: false, attention: 0, section: 0 }, 'the answer clears both')
        }),
      )
    }),
  )
})

describe('Now on a warm Claude Code turn', () => {
  live('an interrupt keeps a steer the CLI still queued: it runs after, once, and the run waits for it and the Now message', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawns = path.join(path.dirname(dirs.home), 'spawns.log')
      const gate = path.join(path.dirname(dirs.home), 'gate')
      const inputs = path.join(path.dirname(dirs.home), 'inputs.log')
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: spawns, FAKE_WARM_GATE: gate, FAKE_WARM_INPUTS: inputs })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'drain' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'held turn' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
          yield* Effect.sync(() => ClaudeSessions.turnOf(run.runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn !== undefined }),
            Effect.timeout('15 seconds'),
          )
          // A steer the running CLI queues, then Now: the interrupt answers it `still_queued`, so it drains after.
          const queued = yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'queued steer', mode: 'next-step' })
          const now = yield* byAnAgent(kernel.invoke(agentSteer, { runId: run.runId, text: 'now steer', mode: 'now' }))
          yield* fs.writeFileString(gate, '')
          const settled = yield* kernel
            .invoke(runsGet, { runId: run.runId })
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: detail => detail.state === 'completed' || detail.state === 'failed' }),
              Effect.timeout('20 seconds'),
            )

          return { queued, now, settled, text: textOf(yield* messagesOf(thread.id)) }
        }),
      )
      assert.strictEqual(outcome.now.delivered, 'next-step')
      assert.strictEqual(outcome.settled.state, 'completed', outcome.settled.reason ?? '')
      assert.include(outcome.text, 'echo: queued steer')
      assert.include(outcome.text, 'echo: [agent:lead] now steer')
      const read = (yield* fs.readFileString(inputs)).split('\n').filter(Boolean)
      assert.strictEqual(read.length, new Set(read).size, 'no message was written to the CLI twice')
      assert.lengthOf(read, 3)
      assert.lengthOf(yield* spawnsOf(spawns), 1)
    }),
  )
})

describe('a message for a warm turn whose CLI is not attached yet', () => {
  // 2026-12-24: mails sent in a turn's first seconds, or right after it moved to another server, were stored for the next
  // turn, and waited there for as long as the turn ran.
  live('it goes into the turn that runs, once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_WARM_GATE: files.gate, FAKE_WARM_INPUTS: files.inputs })
      const preparing = yield* Deferred.make<void>()
      const attach = yield* Deferred.make<void>()
      /** Holds the turn while it is prepared: it runs, and no CLI was started for it. */
      const holdsPreparation = definePlugin({
        id: 'fixture-holds-preparation',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(workspaceRoot).around({
            name: 'fixture-holds-preparation',
            wrap: next => input => Deferred.succeed(preparing, undefined).pipe(Effect.andThen(Deferred.await(attach)), Effect.andThen(next(input))),
          }),
        ]),
      })
      const outcome = yield* session(
        {
          ...dirs,
          mode: 'claude',
          keepers: true,
          claudeBinary: claude,
          runtimeOptions: { claudeSessions: true },
          plugins: [holdsPreparation],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'mail while it attaches' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'held turn' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
          yield* Deferred.await(preparing).pipe(Effect.timeout('10 seconds'))
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: run.runId })).state, 'running')
          const steer = yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'MAIL while it attaches' })
          assert.strictEqual(steer.delivered, 'queued')
          assert.strictEqual(steer.queuedFor, 'this-turn')
          yield* Deferred.succeed(attach, undefined)
          // Posted before the turn may end: the turn that runs took it.
          yield* messagesOf(thread.id).pipe(
            Effect.map(messages => JSON.stringify(messages)),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: each => each.includes('MAIL while it attaches') }),
            Effect.timeout('20 seconds'),
          )
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: run.runId })).state, 'running')
          yield* fs.writeFileString(files.gate, '')
          const settled = yield* kernel
            .invoke(runsGet, { runId: run.runId })
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: detail => detail.state === 'completed' || detail.state === 'failed' }),
              Effect.timeout('20 seconds'),
            )
          assert.strictEqual(settled.state, 'completed', settled.reason ?? '')
          const turns = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId: thread.id, limit: 10 })

          return { text: textOf(yield* messagesOf(thread.id)), turns }
        }),
      )
      assert.strictEqual(outcome.text.split('echo: MAIL while it attaches').length - 1, 1, 'answered once')
      assert.lengthOf(outcome.turns, 1, 'by the turn that ran')
    }),
  )
})

describe('a message that arrives as a warm Claude Code turn ends', () => {
  // Incident 2026-12-14 (thread dbe0ea6f, seq 260): the queue sent its row the moment the turn completed; agent.run found
  // the finished turn's claim still recorded, joined it and started nothing, so the message sat unanswered.
  live('a message the queue sends when the turn completes starts the next turn, answered once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate, FAKE_WARM_INPUTS: files.inputs })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'queued at the end' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'held turn' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
          yield* Effect.sync(() => ClaudeSessions.turnOf(run.runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn !== undefined }),
            Effect.timeout('15 seconds'),
          )
          const queued = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'queued while the turn ran' })
          assert.strictEqual(queued.queued.state, 'queued', 'the turn still ran: the message waits in the queue')
          yield* fs.writeFileString(files.gate, '')
          const text = yield* messagesOf(thread.id).pipe(
            Effect.map(textOf),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: each => each.includes('echo: queued while the turn ran') }),
            Effect.timeout('20 seconds'),
            Effect.catchTag('TimeoutError', () => Effect.map(messagesOf(thread.id), textOf)),
          )
          const turns = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId: thread.id, limit: 10 })

          return { text, turns }
        }),
      )
      assert.include(outcome.text, 'echo: queued while the turn ran', 'a turn answered the queued message')
      assert.strictEqual(outcome.text.split('echo: queued while the turn ran').length - 1, 1, 'its answer was posted once')
      assert.lengthOf(outcome.turns, 2, 'the queued message started a turn of its own')
      const read = (yield* fs.readFileString(files.inputs)).split('\n').filter(Boolean)
      assert.strictEqual(read.length, new Set(read).size, 'no message was written to the CLI twice')
    }),
  )

  live('a steer still posting when the turn reads its last result is answered by that turn, once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const steerPost = yield* heldSteerPost
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate, FAKE_WARM_INPUTS: files.inputs })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true }, plugins: [steerPost.plugin] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'steer at the end' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'held turn' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
          yield* Effect.sync(() => ClaudeSessions.turnOf(run.runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn !== undefined }),
            Effect.timeout('15 seconds'),
          )
          const steer = yield* Effect.forkChild(kernel.invoke(agentSteer, { runId: run.runId, text: 'late steer', mode: 'next-step' }))
          yield* steerPost.posting
          yield* fs.writeFileString(files.gate, '')
          // The turn has read its own answer; before the fix it then settled and stopped following its CLI.
          yield* messagesOf(thread.id).pipe(
            Effect.map(textOf),
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: each => each.includes('echo: held turn') }),
            Effect.timeout('15 seconds'),
          )
          const followedThrough = yield* Effect.sync(() => ClaudeSessions.turnOf(run.runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn === undefined }),
            Effect.timeout('2 seconds'),
            Effect.as(false),
            Effect.catchTag('TimeoutError', () => Effect.succeed(true)),
          )
          yield* steerPost.post
          // Before the fix the steer wrote to the connection the settled turn had closed, and never returned.
          const steered = yield* Fiber.join(steer).pipe(Effect.timeout('10 seconds'), Effect.option)
          assert.isTrue(Option.isSome(steered), 'the steer returned')
          const text = yield* messagesOf(thread.id).pipe(
            Effect.map(textOf),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: each => each.includes('echo: late steer') }),
            Effect.timeout('20 seconds'),
            Effect.catchTag('TimeoutError', () => Effect.map(messagesOf(thread.id), textOf)),
          )
          const settled = yield* kernel
            .invoke(runsGet, { runId: run.runId })
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: detail => detail.state === 'completed' || detail.state === 'failed' }),
              Effect.timeout('20 seconds'),
            )

          return { text, settled, followedThrough }
        }),
      )
      assert.isTrue(outcome.followedThrough, 'the turn kept following its CLI while the steer was posting')
      assert.strictEqual(outcome.settled.state, 'completed', outcome.settled.reason ?? '')
      assert.include(outcome.text, 'echo: late steer', 'a turn read and posted the steer’s answer')
      assert.strictEqual(outcome.text.split('echo: late steer').length - 1, 1, 'its answer was posted once')
      const read = (yield* fs.readFileString(files.inputs)).split('\n').filter(Boolean)
      assert.strictEqual(read.length, new Set(read).size, 'no message was written to the CLI twice')
    }),
  )
})

/**
 * A server that dies mid-turn: the drive stops with the turn handed over (as a draining or killed server leaves it), the
 * run stays running and the warm session's keeper keeps its CLI.
 */
const serverDiesMidTurn = (threadTitle: string, text: string, fresh = false, markedFirst = false) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title: threadTitle })
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })
    const runId = globalThis.crypto.randomUUID()
    // A fresh turn opens its session: its input names no session, the way a turn the drive replays names none.
    const drive = yield* Effect.forkChild(
      kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', runId, wait: true, ...(fresh ? { freshSession: true } : {}) }),
    )
    yield* Effect.sync(() => ClaudeSessions.turnOf(runId)).pipe(
      Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn !== undefined }),
      Effect.timeout('15 seconds'),
    )
    // The draining server waits on the runs it drives that were not handed over: a warm turn is named by its run, not by
    // its session's keeper, or the drain waits out its cap (incident 2026-12-12-stuck-warm).
    assert.include(KeeperTurns.handOver(), runId)
    // The restart comes once the session's init line wrote its marker, when the case asks for a marked session.
    if (markedFirst)
      yield* sessionMarkerCount(thread.id).pipe(
        Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: count => count > 0 }),
        Effect.timeout('15 seconds'),
      )
    yield* Fiber.interrupt(drive)

    return { threadId: thread.id, runId }
  })

describe('a warm Claude Code turn across a server crash', () => {
  live('an ordinary turn that spends its plan after reattachment continues once on the next account', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const files = yield* filesOf(dirs)
      const spent = yield* Ref.make<ReadonlySet<string>>(new Set())
      const claude = yield* shim(dirs, 'warm', {
        FAKE_CLI_SPAWNS: files.spawns,
        FAKE_WARM_GATE: files.gate,
        FAKE_WARM_INPUTS: files.inputs,
        FAKE_WARM_HELD: files.inputs,
        FAKE_WARM_PROFILES: files.profiles,
      })
      const options = {
        ...dirs,
        mode: 'claude' as const,
        keepers: true,
        claudeBinary: claude,
        runtimeOptions: { claudeSessions: true, quotaResume: true },
        plugins: [twoPlans(dirs.home, spent)],
      }
      const { threadId, runId } = yield* session(options, serverDiesMidTurn('restart', 'ordinary work', false, true))
      const keeper = yield* sessionKeeper(dirs.home)
      yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const drive = yield* Effect.forkChild(kernel.invoke(runsResume, { runId }))
          // Keep the first account usable until the successor is driving the same live turn.
          yield* Effect.sync(() => ClaudeSessions.turnOf(runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn !== undefined }),
            Effect.timeout('15 seconds'),
          )
          yield* messagesOf(threadId).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: messages => textOf(messages).includes('echo: ordinary work') }),
            Effect.timeout('15 seconds'),
          )
          assert.strictEqual((yield* sessionKeeper(dirs.home)).childPid, keeper.childPid)
          yield* Ref.set(spent, new Set(['claude-first']))
          const stopped = yield* Fiber.join(drive).pipe(Effect.timeout('20 seconds'))
          assert.strictEqual(stopped.state, 'failed')
          assert.match(stopped.reason ?? '', /plan spent.*goes on by itself/su)
          yield* openGate(files.gate)
          const followed = yield* settledRun(`quota-resume-1-${runId}`)
          assert.strictEqual(followed.state, 'completed', followed.reason ?? '')
          const said = textOf(yield* messagesOf(threadId))
          assert.strictEqual(timesIn(said, 'echo: ordinary work'), 1)
          assert.strictEqual(timesIn(said, `echo: ${heldContinuation}`), 1)
          assert.lengthOf(yield* kernel.invoke(runsList, { threadId, limit: 10 }), 2, 'one stop starts one follow-up')
        }),
      )
      assert.deepStrictEqual(yield* spawnsOf(files.profiles), [`${dirs.home}/claude-first`, `${dirs.home}/claude-second`])
      assert.include((yield* spawnsOf(files.spawns))[1] ?? '', '--resume warm-1')
    }),
  )

  live('the next drive re-attaches to the live session and settles the turn, answering once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const crashed = yield* session(options, serverDiesMidTurn('crash', 'answer after the crash'))
      // The CLI answers while no server listens.
      yield* fs.writeFileString(files.gate, '')
      const resumed = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const run = yield* kernel.invoke(runsResume, { runId: crashed.runId })

          return { run, text: textOf(yield* messagesOf(crashed.threadId)) }
        }),
      )
      assert.strictEqual(resumed.run.state, 'completed', resumed.run.reason ?? '')
      assert.strictEqual(resumed.text.split('echo: answer after the crash').length - 1, 1, 'the answer was posted once')
      assert.lengthOf(yield* spawnsOf(files.spawns), 1)
    }),
  )

  // Incident 2026-12-22 17:09: a command asked for permission while a restart was under way, the next server read the request
  // and had nobody to answer it with, and the turn froze for 59 minutes.
  live('the next drive answers a permission request the CLI made before or during the restart', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_START_GATE: files.gate })
      const options = {
        ...dirs,
        mode: 'claude' as const,
        keepers: true,
        claudeBinary: claude,
        runtimeOptions: { claudeSessions: true },
      }
      const crashed = yield* session(options, serverDiesMidTurn('ask across a restart', 'ASKS across the restart'))
      const fs = yield* FileSystem.FileSystem
      // The CLI asks while no server listens.
      yield* fs.writeFileString(files.gate, '')
      const resumed = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const run = yield* kernel.invoke(runsResume, { runId: crashed.runId }).pipe(Effect.timeoutOption('15 seconds'))

          return { run, text: textOf(yield* messagesOf(crashed.threadId)) }
        }),
      )
      assert.isTrue(Option.isSome(resumed.run), `the request was never answered; the thread reads ${resumed.text}`)
      assert.include(resumed.text, 'permission: ')
    }),
  )

  // Incident 2026-12-22 19:28 (run 12a11f76): the turn had called into a plugin the next server did not load. Recovery failed
  // the run without driving it, and its CLI ran on for 33 minutes with nobody to answer it.
  live('a server without a plugin the turn called into continues the turn on the same CLI, and answers what it asks', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_START_GATE: files.gate, FAKE_WARM_INPUTS: files.inputs })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const goneAtRestart = definePlugin({
        id: 'gone-at-restart',
        version: '1.0.0',
        setup: Effect.succeed([contribute(workspaceRoot).around({ name: 'passes-through', wrap: next => input => next(input) })]),
      })
      const crashed = yield* session({ ...options, plugins: [goneAtRestart] }, serverDiesMidTurn('plugin gone', 'ASKS after the plugin is gone'))
      const cli = yield* sessionKeeper(dirs.home)
      // The CLI asks while no server listens.
      yield* fs.writeFileString(files.gate, '')
      const recovered = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(runsRecover, {}).pipe(Effect.timeoutOption('15 seconds'))

          return { run: yield* kernel.invoke(runsGet, { runId: crashed.runId }), text: textOf(yield* messagesOf(crashed.threadId)) }
        }),
      )
      assert.strictEqual(recovered.run.state, 'completed', recovered.run.reason ?? '')
      assert.include(recovered.text, 'permission: ')
      assert.strictEqual((yield* sessionKeeper(dirs.home)).childPid, cli.childPid, 'the turn went on with the CLI the first server started')
      assert.lengthOf(yield* spawnsOf(files.spawns), 1, 'no second claude was started')
      assert.lengthOf(yield* spawnsOf(files.inputs), 1, 'the message reached the CLI once')
    }),
  )

  // A run past its redrive cap was failed without being driven, and its CLI ran on with no server to answer it.
  live('a turn past the redrive cap stops its CLI before it fails, says so, and Retry goes on', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const host = yield* Host
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_START_GATE: files.gate })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const crashed = yield* session(options, serverDiesMidTurn('cap', 'ASKS past the cap'))
      const cli = yield* sessionKeeper(dirs.home)
      // The CLI asks while no server listens. Its ask is waited for: the server above died as soon as the CLI's process
      // existed, and a CLI stopped before it ran its first line would not be in the list of starts counted below.
      yield* fs.writeFileString(files.gate, '')
      yield* KeeperClient.readSpool({ home: dirs.home, runId: cli.runId }).pipe(
        Effect.map(spool => Option.exists(spool, each => each.lines.some(line => line.text.includes('"type":"control_request"')))),
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: asked => asked }),
        Effect.timeout('15 seconds'),
      )
      const recovered = yield* session(
        { ...options, runs: { maxRedrives: 0 } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(runsRecover, {}).pipe(Effect.timeoutOption('15 seconds'))
          const failed = yield* kernel.invoke(runsGet, { runId: crashed.runId })
          const cliAlive = yield* host.isAlive(cli.childPid)
          const retried = yield* kernel.invoke(runsRetry, { runId: crashed.runId })

          return { failed, cliAlive, retried, text: textOf(yield* messagesOf(crashed.threadId)) }
        }),
      )
      assert.strictEqual(recovered.failed.state, 'failed')
      assert.include(recovered.failed.reason ?? '', 'maxRedrives 0')
      assert.isFalse(recovered.cliAlive, 'the CLI ended with its run')
      assert.include(recovered.failed.reason ?? '', 'its claude-code CLI was still open and was stopped')
      assert.include(recovered.failed.reason ?? '', `notre runs retry ${crashed.runId}`)
      assert.strictEqual(recovered.retried.state, 'completed', recovered.retried.reason ?? '')
      assert.include(recovered.text, 'permission: ')
      assert.lengthOf(yield* spawnsOf(files.spawns), 2, 'Retry started one new claude')
    }),
  )

  // No server may ever come back for the CLI (its plugin is off): the keeper alone ends one that waits for an answer.
  live('a CLI that asks while no server is left is ended by its keeper, and the turn still goes on when a server returns', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const host = yield* Host
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_START_GATE: files.gate })
      const options = {
        ...dirs,
        mode: 'claude' as const,
        keepers: true,
        claudeBinary: claude,
        runtimeOptions: { claudeSessions: true, claudeUnansweredMs: 300 },
      }
      const crashed = yield* session(options, serverDiesMidTurn('nobody left', 'ASKS with nobody left'))
      const cli = yield* sessionKeeper(dirs.home)
      yield* fs.writeFileString(files.gate, '')
      const left = yield* host
        .isAlive(cli.pid)
        .pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: alive => alive }), Effect.timeoutOption('10 seconds'))
      assert.isTrue(Option.isSome(left), 'the keeper still holds a CLI nobody can answer')
      assert.isFalse(yield* host.isAlive(cli.childPid), 'the CLI ended with its keeper')
      assert.include(yield* fs.readFileString(KeeperClient.endLogOf({ path, home: dirs.home, runId: cli.runId })), '"cause":"unanswered"')
      const resumed = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const run = yield* kernel.invoke(runsResume, { runId: crashed.runId })

          return { run, text: textOf(yield* messagesOf(crashed.threadId)) }
        }),
      )
      assert.strictEqual(resumed.run.state, 'completed', resumed.run.reason ?? '')
      assert.include(resumed.text, 'permission: ')
    }),
  )

  // A plain CLI got `--resume` and the whole prompt again: the CLI's work, done twice.
  live('a turn whose CLI dies after warm sessions were turned off fails, and its prompt is not sent again', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const host = yield* Host
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate })
      const options = (claudeSessions: boolean) => ({
        ...dirs,
        mode: 'claude' as const,
        keepers: true,
        claudeBinary: claude,
        runtimeOptions: { claudeSessions },
      })
      const crashed = yield* session(options(true), serverDiesMidTurn('turned off', 'half done'))
      const record = yield* sessionKeeper(dirs.home)
      yield* KeeperClient.readSpool({ home: dirs.home, runId: record.runId }).pipe(
        Effect.repeat({
          schedule: Schedule.spaced('50 millis'),
          until: spool => Option.exists(spool, each => each.lines.some(line => line.text.includes('echo: half done'))),
        }),
        Effect.timeout('10 seconds'),
      )
      const run = yield* session(
        options(false),
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const drive = yield* Effect.forkChild(kernel.invoke(runsResume, { runId: crashed.runId }))
          yield* Effect.sync(() => ClaudeSessions.turnOf(crashed.runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: each => each !== undefined }),
            Effect.timeout('15 seconds'),
          )
          yield* host.signalGroup({ pid: record.childPid, signal: 'SIGKILL' })

          return yield* Fiber.join(drive).pipe(Effect.timeoutOption('10 seconds'))
        }),
      )
      assert.lengthOf(yield* spawnsOf(files.spawns), 1, 'no second claude')
      assert.strictEqual(Option.getOrUndefined(run)?.state, 'failed')
    }),
  )

  live('a session keeper that died after the answer settles the turn from its spool, never as uncertain', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const host = yield* Host
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const crashed = yield* session(options, serverDiesMidTurn('spool', 'answer in the spool'))
      const record = yield* sessionKeeper(dirs.home)
      yield* fs.writeFileString(files.gate, '')
      // The result is in the spool, then keeper and CLI die (a reboot).
      yield* KeeperClient.readSpool({ home: dirs.home, runId: record.runId }).pipe(
        Effect.map(spool => Option.exists(spool, each => each.lines.some(line => line.text.includes('"type":"result"')))),
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: done => done }),
        Effect.timeout('15 seconds'),
      )
      yield* host.signalGroup({ pid: record.childPid, signal: 'SIGKILL' }).pipe(Effect.ignore)
      yield* host.signal({ pid: record.pid, signal: 'SIGKILL' })
      yield* host.isAlive(record.pid).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: alive => alive }), Effect.timeout('10 seconds'))
      const resumed = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const run = yield* kernel.invoke(runsResume, { runId: crashed.runId })

          return { run, text: textOf(yield* messagesOf(crashed.threadId)) }
        }),
      )
      assert.strictEqual(resumed.run.state, 'completed', resumed.run.reason ?? '')
      assert.strictEqual(resumed.text.split('echo: answer in the spool').length - 1, 1)
    }),
  )

  /** The server, then keeper and CLI, die before the answer (a reboot after a hand-over): the next drive resumes the run. */
  const keeperDiesBeforeAnswer = (
    dirs: Scratch,
    environment: Readonly<Record<string, string>>,
    accounts?: { readonly before: ReturnType<typeof leasingOnly>; readonly after: ReturnType<typeof leasingOnly> },
    more: {
      readonly quotaResume?: boolean
      /** What happens between the death of the CLI and the next server. */
      readonly between?: Effect.Effect<void>
      /** The run to wait for after the resumed one settled. */
      readonly followUp?: (runId: string) => string
    } = {},
  ) =>
    Effect.gen(function* () {
      const host = yield* Host
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate, FAKE_WARM_INPUTS: files.inputs, ...environment })
      const runtimeOptions = { claudeSessions: true, quotaResume: more.quotaResume === true }
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions }
      const crashed = yield* session({ ...options, plugins: accounts === undefined ? [] : [accounts.before] }, serverDiesMidTurn('lost', 'never answered'))
      const record = yield* sessionKeeper(dirs.home)
      // The CLI started the message and printed part of its answer before it died: its session holds it, and the
      // next drive replaces this keeper.
      yield* KeeperClient.readSpool({ home: dirs.home, runId: record.runId }).pipe(
        Effect.map(spool => Option.exists(spool, each => each.lines.some(line => line.text.includes('echo: never answered')))),
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: printed => printed }),
        Effect.timeout('10 seconds'),
      )
      yield* host.signalGroup({ pid: record.childPid, signal: 'SIGKILL' }).pipe(Effect.ignore)
      yield* host.signal({ pid: record.pid, signal: 'SIGKILL' })
      yield* host.isAlive(record.pid).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: alive => alive }), Effect.timeout('10 seconds'))
      yield* fs.writeFileString(files.gate, '')
      yield* more.between ?? Effect.void
      const resumed = yield* session(
        { ...options, plugins: accounts === undefined ? [] : [accounts.after] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const run = yield* kernel.invoke(runsResume, { runId: crashed.runId })
          const followed = more.followUp === undefined ? null : yield* settledRun(more.followUp(crashed.runId))

          return { run, followed, text: textOf(yield* messagesOf(crashed.threadId)) }
        }),
      )

      return { ...resumed, spawns: yield* spawnsOf(files.spawns) }
    })

  live('a session keeper that died before the answer resumes its session, which answers a message it does not hold', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const resumed = yield* keeperDiesBeforeAnswer(dirs, {})
      assert.strictEqual(resumed.run.state, 'completed', resumed.run.reason ?? '')
      assert.lengthOf(resumed.spawns, 2)
      assert.include(resumed.spawns[1] ?? '', '--resume warm-1', 'the next drive resumed the session, not a fresh one')
      assert.strictEqual(resumed.text.split('echo: never answered').length - 1, 2, "the dead CLI's partial answer, then the resumed session's one answer")
    }),
  )

  live('a session keeper that died before the answer resumes its session, and a message it holds gets a continuation, not a resend', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const files = yield* filesOf(dirs)
      const resumed = yield* keeperDiesBeforeAnswer(dirs, { FAKE_WARM_HELD: files.inputs })
      assert.strictEqual(resumed.run.state, 'completed', resumed.run.reason ?? '')
      assert.lengthOf(resumed.spawns, 2)
      assert.include(resumed.spawns[1] ?? '', '--resume warm-1')
      assert.strictEqual(
        resumed.text.split('echo: never answered').length - 1,
        1,
        "only the dead CLI's partial answer: the held message was not answered again",
      )
      assert.strictEqual(resumed.text.split(`echo: ${heldContinuation}`).length - 1, 1, 'the continuation was answered once')
    }),
  )

  live('a turn whose session keeper died before the answer resumes on the account its session lives in, in that profile', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const files = yield* filesOf(dirs)
      const both = ['claude-first', 'claude-second']
      const resumed = yield* keeperDiesBeforeAnswer(
        dirs,
        { FAKE_WARM_PROFILES: files.profiles },
        {
          before: leasingOnly({ home: dirs.home, leases: 'claude-first', admits: both }),
          after: leasingOnly({ home: dirs.home, leases: 'claude-second', admits: both }),
        },
      )
      assert.strictEqual(resumed.run.state, 'completed', resumed.run.reason ?? '')
      assert.include(resumed.spawns[1] ?? '', '--resume warm-1')
      const profile = `${dirs.home}/claude-first`
      assert.deepStrictEqual(yield* spawnsOf(files.profiles), [profile, profile], 'the session lives in the profile of the account that opened it')
    }),
  )

  live('a turn whose session keeper died before the answer starts no CLI when its account may not run now', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const resumed = yield* keeperDiesBeforeAnswer(
        dirs,
        {},
        {
          before: leasingOnly({ home: dirs.home, leases: 'claude-first', admits: ['claude-first'] }),
          after: leasingOnly({ home: dirs.home, leases: 'claude-second', admits: ['claude-second'] }),
        },
      )
      assert.strictEqual(resumed.run.state, 'failed')
      assert.include(resumed.run.reason ?? '', 'the warm session and its keeper ended before this turn was answered')
      assert.lengthOf(resumed.spawns, 1, 'no claude ran without the account its session lives in')
    }),
  )

  // 2026-12-24 14:28: the server stopped three CLIs for their spent plan and was replaced before it could end their turns,
  // which the next server failed as "delivery uncertain".
  live('a turn whose CLI was stopped for a spent plan as its server left goes on by itself on the next account', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const files = yield* filesOf(dirs)
      const spent = yield* Ref.make<ReadonlySet<string>>(new Set())
      const plans = twoPlans(dirs.home, spent)
      const resumed = yield* keeperDiesBeforeAnswer(
        dirs,
        { FAKE_WARM_HELD: files.inputs, FAKE_WARM_PROFILES: files.profiles },
        { before: plans, after: plans },
        { quotaResume: true, between: Ref.set(spent, new Set(['claude-first'])), followUp: runId => `quota-resume-1-${runId}` },
      )
      assert.strictEqual(resumed.run.state, 'failed')
      assert.match(resumed.run.reason ?? '', /plan spent.*goes on by itself/su)
      assert.strictEqual(resumed.followed?.state, 'completed', resumed.followed?.reason ?? '')
      assert.lengthOf(resumed.spawns, 2)
      assert.include(resumed.spawns[1] ?? '', '--resume warm-1')
      assert.deepStrictEqual(yield* spawnsOf(files.profiles), [`${dirs.home}/claude-first`, `${dirs.home}/claude-second`])
      assert.strictEqual(timesIn(resumed.text, 'echo: never answered'), 1, 'the message was not answered a second time')
      assert.strictEqual(timesIn(resumed.text, `echo: ${heldContinuation}`), 1, 'the session was asked to go on once')
    }),
  )

  live('a turn that had read a steer resumes its session too when CLI and keeper died with the server', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const host = yield* Host
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', {
        FAKE_CLI_SPAWNS: files.spawns,
        FAKE_WARM_GATE: files.gate,
        FAKE_WARM_INPUTS: files.inputs,
        FAKE_WARM_HELD: files.inputs,
      })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const crashed = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'steer, then a reboot' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const runId = globalThis.crypto.randomUUID()
          const drive = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', runId, wait: true }))
          yield* Effect.sync(() => ClaudeSessions.turnOf(runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn !== undefined }),
            Effect.timeout('15 seconds'),
          )
          yield* kernel.invoke(agentSteer, { runId, text: 'STEER also mention this', mode: 'next-step' })
          yield* spawnsOf(files.inputs).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: lines => lines.length === 2 }),
            Effect.timeout('15 seconds'),
          )
          assert.include(KeeperTurns.handOver(), runId)
          yield* Fiber.interrupt(drive)

          return { threadId: thread.id, runId }
        }),
      )
      const record = yield* sessionKeeper(dirs.home)
      yield* KeeperClient.readSpool({ home: dirs.home, runId: record.runId }).pipe(
        Effect.map(spool => Option.exists(spool, each => each.lines.filter(line => line.text.includes('"queued"')).length === 2)),
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: queued => queued }),
        Effect.timeout('10 seconds'),
      )
      yield* host.signalGroup({ pid: record.childPid, signal: 'SIGKILL' }).pipe(Effect.ignore)
      yield* host.signal({ pid: record.pid, signal: 'SIGKILL' })
      yield* host.isAlive(record.pid).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: alive => alive }), Effect.timeout('10 seconds'))
      yield* openGate(files.gate)
      const resumed = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const run = yield* kernel.invoke(runsResume, { runId: crashed.runId }).pipe(Effect.timeout('30 seconds'))

          return { run, text: textOf(yield* messagesOf(crashed.threadId)) }
        }),
      )
      assert.strictEqual(resumed.run.state, 'completed', resumed.run.reason ?? '')
      const starts = yield* spawnsOf(files.spawns)
      assert.lengthOf(starts, 2)
      assert.include(starts[1] ?? '', '--resume warm-1')
      assert.strictEqual(timesIn(resumed.text, `echo: ${heldContinuation}`), 1, 'the session was asked to go on once for both messages')
    }),
  )

  live('a steer during the turn survives a takeover: the next drive re-attaches and the turn settles, answering once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate, FAKE_WARM_INPUTS: files.inputs })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const crashed = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'steer across a takeover' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const runId = globalThis.crypto.randomUUID()
          const drive = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', runId, wait: true }))
          yield* Effect.sync(() => ClaudeSessions.turnOf(runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn !== undefined }),
            Effect.timeout('15 seconds'),
          )
          yield* kernel.invoke(agentSteer, { runId, text: 'STEER also mention this', mode: 'next-step' })
          // The CLI read the steer's line (it joined the running turn) before this server left.
          yield* fs.readFileString(files.inputs).pipe(
            Effect.map(text => text.split('\n').filter(Boolean)),
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: lines => lines.length === 2 }),
            Effect.timeout('15 seconds'),
          )
          assert.include(KeeperTurns.handOver(), runId)
          yield* Fiber.interrupt(drive)

          return { threadId: thread.id, runId }
        }),
      )
      // The CLI answers both lines while no server listens; the next server adopts the turn from its keeper.
      yield* fs.writeFileString(files.gate, '')
      const resumed = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const run = yield* kernel.invoke(runsResume, { runId: crashed.runId }).pipe(Effect.timeout('30 seconds'))

          return { run, text: textOf(yield* messagesOf(crashed.threadId)) }
        }),
      )
      assert.strictEqual(resumed.run.state, 'completed', resumed.run.reason ?? '')
      assert.strictEqual(resumed.text.split('echo: first').length - 1, 1, 'the answer was posted once')
      assert.strictEqual(resumed.text.split('echo: STEER also mention this').length - 1, 1, "the steer's answer was posted once")
    }),
  )

  // 2026-12-17 to 12-23: a turn driven again after a restart re-read its keeper's lines from the turn's start, and each model
  // call the first server had counted was counted again, up to 23 times.
  live('a model call counted before the server stopped is not counted again by the next server', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', {
        FAKE_CLI_SPAWNS: files.spawns,
        FAKE_WARM_GATE: files.gate,
        FAKE_WARM_LATE_GATE: files.report,
        FAKE_WARM_INPUTS: files.inputs,
      })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const usageOf = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const usage = yield* kernel.invoke(usageReport, { groupBy: 'thread' })

          return usage.groups.find(entry => entry.key === threadId)
        })
      const crashed = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'usage across a restart' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const runId = globalThis.crypto.randomUUID()
          const drive = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', runId, wait: true }))
          yield* Effect.sync(() => ClaudeSessions.turnOf(runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn !== undefined }),
            Effect.timeout('15 seconds'),
          )
          yield* kernel.invoke(agentSteer, { runId, text: 'STEER this one ends LATE', mode: 'next-step' })
          yield* fs.readFileString(files.inputs).pipe(
            Effect.map(text => text.split('\n').filter(Boolean)),
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: lines => lines.length === 2 }),
            Effect.timeout('15 seconds'),
          )
          // The first message's result is out and counted; the steer's waits while this server leaves.
          yield* fs.writeFileString(files.gate, '')
          const counted = yield* usageOf(thread.id).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: group => group !== undefined }),
            Effect.timeout('15 seconds'),
          )
          assert.include(KeeperTurns.handOver(), runId)
          yield* Fiber.interrupt(drive)

          return { threadId: thread.id, runId, counted }
        }),
      )
      assert.deepInclude(crashed.counted, { calls: 1, inputTokens: 10, outputTokens: 5 })
      yield* fs.writeFileString(files.report, '')
      const resumed = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const run = yield* kernel.invoke(runsResume, { runId: crashed.runId }).pipe(Effect.timeout('30 seconds'))

          return { run, usage: yield* usageOf(crashed.threadId) }
        }),
      )
      assert.strictEqual(resumed.run.state, 'completed', resumed.run.reason ?? '')
      assert.lengthOf(yield* spawnsOf(files.spawns), 1, 'the turn went on with the same claude')
      assert.deepInclude(resumed.usage, { calls: 2, inputTokens: 20, outputTokens: 10 }, 'two results, each counted once')
    }),
  )

  live('a wake pending when the server stopped is followed by the next server', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const keepers = path.join(dirs.home, 'agent-runtimes', 'keepers')
      const wakesOf = fs.readDirectory(keepers).pipe(
        Effect.map(names => names.filter(name => name.endsWith('.wake.json'))),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      )
      const { threadId, pending } = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'wake' })
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
          // The pending wake is written down before this server stops.
          const pending = yield* wakesOf.pipe(
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: names => names.length > 0 }),
            Effect.timeout('10 seconds'),
          )

          return { threadId: thread.id, pending }
        }),
      )
      // The task reports while no server runs.
      yield* fs.writeFileString(files.tasks, '')
      const posted = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(runsRecover, {})
          return yield* messagesOf(threadId).pipe(
            Effect.map(messages => JSON.stringify(messages)),
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: text => text.includes('background done') }),
            Effect.timeout('20 seconds'),
          )
        }),
      )
      assert.include(posted, 'background done')
      // The message is posted before the wake run's start is recorded, and only then the pending file goes.
      yield* wakesOf.pipe(
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: names => !names.some(name => pending.includes(name)) }),
        Effect.timeoutOrElse({ duration: '10 seconds', orElse: () => Effect.die(new Error('the followed wake is still pending')) }),
      )
    }),
  )

  // 2026-12-17 18:28: a handed-off server saw two background tasks end, its drain gate refused both wake runs, and the
  // successor re-armed them only when a recovery pass ended, which a pass that rides adopted turns does hours later.
  live('a wake whose start a draining server refused fires while the next recovery pass still rides its runs', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      const draining = { on: false, refused: 0 }
      const riding = Deferred.makeUnsafe<void>()
      // The refused follow ends only after the pass's own re-arm ran (AWK1): its last step, the background run's report,
      // waits for it, so that re-arm meets the wake still followed, as it did by chance under load.
      const reArmed = Deferred.makeUnsafe<void>()
      const handedOff = definePlugin({
        id: 'test-handed-off',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(runsStart).admit({
            name: 'handed-off',
            guard: input =>
              Effect.sync(() => {
                if (!draining.on) return Verdict.allow
                if (input.kind === 'agent.external.claude-code') draining.refused++
                return Verdict.deny('this server handed its port to a successor and starts no new run')
              }),
          }),
          // A pass that adopted a long turn: it ends only once this test lets it.
          contribute(runsRecover).around({ name: 'rides-adopted-turns', wrap: next => input => Effect.andThen(Deferred.await(riding), next(input)) }),
          contribute(runsSignal).around({
            name: 'holds-the-refused-follow',
            wrap: next => input => (draining.refused > 0 ? Effect.andThen(Deferred.await(reArmed), next(input)) : next(input)),
          }),
          // The observers of one event run one after another in the order they registered: this plugin's come after the
          // runtime's, so this one runs once the runtime's re-arm is done.
          contribute(runsRecover).observe({
            name: 'pass-re-armed',
            tap: event => (event._tag === 'Started' ? Deferred.succeed(reArmed, undefined) : Effect.void),
          }),
        ]),
      })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true }, plugins: [handedOff] }
      const posted = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'wake refused while draining' })
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
          yield* kernel
            .invoke(runsList, { threadId: thread.id, kind: 'agent.external.claude-code.background' })
            .pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: runs => runs.length > 0 }), Effect.timeout('10 seconds'))
          draining.on = true
          yield* fs.writeFileString(files.tasks, '')
          yield* Effect.sync(() => draining.refused).pipe(
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: refused => refused > 0 }),
            Effect.timeout('10 seconds'),
          )
          draining.on = false
          const pass = yield* Effect.forkChild(kernel.invoke(runsRecover, {}))
          const text = yield* messagesOf(thread.id).pipe(
            Effect.map(messages => JSON.stringify(messages)),
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: each => each.includes('background done') }),
            Effect.timeoutOption('10 seconds'),
          )
          yield* Deferred.succeed(riding, undefined)
          yield* Fiber.join(pass)

          return text
        }),
      )
      assert.isTrue(Option.isSome(posted), 'the wake fired while the pass still rode its runs')
    }),
  )

  // 2026-12-18 serve.log: during a restart's probation the old server, whose drain gate refuses every `runs.start`, re-armed
  // the same pending wakes on each recovery pass, attached to their sessions again and had each wake run refused, logging
  // "a background task of a warm Claude Code session was not followed to its end {Fail(OperationDenied)}" every time.
  live('a server that refuses run starts leaves a pending wake to the next one instead of re-following it into a refusal', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      const draining = { on: false, wakes: 0, backgrounds: 0 }
      const handedOff = definePlugin({
        id: 'test-handed-off',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(runsStart).admit({
            name: 'handed-off',
            guard: input =>
              Effect.sync(() => {
                if (!draining.on) return Verdict.allow
                if (input.kind === 'agent.external.claude-code') draining.wakes++
                if (input.kind === 'agent.external.claude-code.background') draining.backgrounds++
                return Verdict.deny('this server handed its port to a successor and starts no new run')
              }),
          }),
        ]),
      })
      const keepers = path.join(dirs.home, 'agent-runtimes', 'keepers')
      const wakesOf = fs.readDirectory(keepers).pipe(
        Effect.map(names => names.filter(name => name.endsWith('.wake.json'))),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      )
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true }, plugins: [handedOff] }
      const outcome = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'wake left to the next server' })
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
          yield* kernel
            .invoke(runsList, { threadId: thread.id, kind: 'agent.external.claude-code.background' })
            .pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: runs => runs.length > 0 }), Effect.timeout('10 seconds'))
          draining.on = true
          yield* fs.writeFileString(files.tasks, '')
          // The watcher that was already attached sees the task end and is refused once.
          yield* Effect.sync(() => draining.wakes).pipe(
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: refused => refused > 0 }),
            Effect.timeout('10 seconds'),
          )
          // Recovery passes while draining re-arm the wake: each re-armed watcher reaches its own start and is refused.
          yield* kernel
            .invoke(runsRecover, {})
            .pipe(
              Effect.andThen(Effect.sync(() => draining.backgrounds)),
              Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: refused => refused >= 2 }),
              Effect.timeout('10 seconds'),
            )
          // A re-armed watcher that followed the reported task asks for its wake run within this bound.
          const refollowed = yield* Effect.sync(() => draining.wakes).pipe(
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: refused => refused > 1 }),
            Effect.timeoutOption('3 seconds'),
          )
          const pending = yield* wakesOf
          draining.on = false
          yield* kernel.invoke(runsRecover, {})
          const posted = yield* messagesOf(thread.id).pipe(
            Effect.map(messages => JSON.stringify(messages)),
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: each => each.includes('background done') }),
            Effect.timeoutOption('10 seconds'),
          )

          return { refollowed, pending, posted }
        }),
      )
      assert.isTrue(Option.isNone(outcome.refollowed), 'a server that refuses run starts does not follow the wake into another refusal')
      assert.lengthOf(outcome.pending, 1, 'the refused wake stays pending for the server that starts runs')
      assert.isTrue(Option.isSome(outcome.posted), 'once starts are accepted again, the pending wake posts the late output')
    }),
  )

  // Thread 77c9093f (2026-12-15): a `notre mcp serve` booted beside the live server, re-armed the server's pending wake
  // and drove it with none of the server's live turns in view: it posted the live turn's lines a second time, and its run
  // failed when that process exited.
  live('a pending wake another live process watches is not re-armed here', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const keepers = path.join(dirs.home, 'agent-runtimes', 'keepers')
      const wakesOf = fs.readDirectory(keepers).pipe(
        Effect.map(names => names.filter(name => name.endsWith('.wake.json'))),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      )
      const threadId = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'wake watched elsewhere' })
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
          yield* wakesOf.pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: names => names.length > 0 }), Effect.timeout('10 seconds'))

          return thread.id
        }),
      )
      // The process that armed it (this test's parent stands in for the live server) still runs.
      const [name] = yield* wakesOf
      const file = path.join(keepers, name ?? '')
      const pending = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(yield* fs.readFileString(file))
      yield* fs.writeFileString(file, JSON.stringify({ ...pending, armedPid: process.ppid }))
      yield* fs.writeFileString(files.tasks, '')
      const posted = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(runsRecover, {})
          // A re-armed watcher reads the reported task at once and posts its output well within this bound.
          return yield* messagesOf(threadId).pipe(
            Effect.map(messages => JSON.stringify(messages)),
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: text => text.includes('background done') }),
            Effect.timeoutOption('3 seconds'),
          )
        }),
      )
      assert.isTrue(Option.isNone(posted), 'the live process that armed the wake posts its output, not this one')
      assert.lengthOf(yield* wakesOf, 1, 'the wake stays pending for the process that watches it')
    }),
  )

  // 2026-12-25: a server started while two older ones finished their turns left their wakes to them, and nobody followed
  // those once they ended: 20 texts of one thread waited half an hour, until the next start.
  for (const armed of ['before', 'after'] as const)
    live(`a pending wake of another process is followed once that process ended, armed ${armed} the recovery pass here`, () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* reapedAtEnd(dirs.home)
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const files = yield* filesOf(dirs)
        const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
        const options = {
          ...dirs,
          mode: 'claude' as const,
          keepers: true,
          claudeBinary: claude,
          runtimeOptions: { claudeSessions: true, claudeWakeCheckMs: 100 },
        }
        const keepers = path.join(dirs.home, 'agent-runtimes', 'keepers')
        const wakesOf = fs.readDirectory(keepers).pipe(Effect.map(names => names.filter(name => name.endsWith('.wake.json'))))
        const threadId = yield* session(
          options,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'wake of a server that ended later' })
            assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
            yield* wakesOf.pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: names => names.length > 0 }), Effect.timeout('10 seconds'))

            return thread.id
          }),
        )
        const [name] = yield* wakesOf
        const file = path.join(keepers, name ?? '')
        const pending = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(yield* fs.readFileString(file))
        yield* fs.remove(file)
        // A process of its own stands in for the older server: it ends when this test says so.
        const older = yield* ChildProcess.make(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
        const arm = fs.writeFileString(file, JSON.stringify({ ...pending, armedPid: older.pid }))
        yield* fs.writeFileString(files.tasks, '')
        const posted = yield* session(
          options,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            if (armed === 'before') yield* arm
            yield* kernel.invoke(runsRecover, {})
            if (armed === 'after') yield* arm
            // The passes end their own look at the wakes after they answered: the older server outlives those, as it did live.
            const early = yield* messagesOf(threadId).pipe(
              Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: messages => JSON.stringify(messages).includes('background done') }),
              Effect.timeoutOption('2 seconds'),
            )
            assert.isTrue(Option.isNone(early), 'left to the older server while it runs')
            yield* older.kill()

            // Followed to its end: its own file is gone and the text is there. The session keeps a quiet watch, with a file of
            // its own, for as long as it lives.
            const seen = Effect.all({ pending: wakesOf, text: Effect.map(messagesOf(threadId), textOf) })
            yield* seen.pipe(
              Effect.repeat({
                schedule: Schedule.spaced('100 millis'),
                until: now => !now.pending.includes(name ?? '') && now.text.includes('noted the background result'),
              }),
              Effect.timeoutOption('15 seconds'),
            )

            return yield* seen
          }),
        )
        assert.notInclude(posted.pending, name, 'the wake is followed to its end without another start')
        assert.lengthOf(posted.text.split('noted the background result'), 2, 'and its output reaches the thread once')
      }),
    )

  // Thread 77c9093f (2026-12-15): a message sent while a wake run read the session joined that run, which writes nothing to
  // the CLI: the message was posted and never answered.
  live('a message sent while a wake run reads the session starts a turn instead of joining the wake', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'message during a wake' })
          const first = yield* turn(thread.id, 'start a BACKGROUND task')
          assert.strictEqual(first.state, 'completed', first.reason ?? '')
          const record = yield* sessionKeeper(dirs.home)
          const after = Option.getOrElse(
            yield* KeeperClient.readSpool({ home: dirs.home, runId: record.runId }).pipe(Effect.map(spool => Option.map(spool, each => each.lines.length))),
            () => 0,
          )
          const base = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(first.input)
          // The task has not reported: this wake waits for a turn of the CLI's own and reads nothing meanwhile.
          const wakeRunId = 'wake-during-message'
          yield* Effect.forkChild(
            kernel.invoke(runsStart, {
              kind: 'agent.external.claude-code',
              runId: wakeRunId,
              input: Schema.decodeUnknownSync(ExternalTurnInput)({ ...base, wake: { keeperId: record.runId, after } }),
              threadId: thread.id,
            }),
          )
          yield* kernel
            .invoke(runsGet, { runId: wakeRunId })
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: run => run.state === 'running' }),
              Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 100 }),
              Effect.timeout('10 seconds'),
            )
          const second = yield* turn(thread.id, 'second message').pipe(Effect.timeout('20 seconds'))
          assert.notStrictEqual(second.runId, wakeRunId, 'the message did not join the wake run')
          assert.strictEqual(second.state, 'completed', second.reason ?? '')
          assert.include(textOf(yield* messagesOf(thread.id)), 'echo: second message')
        }),
      )
    }),
  )

  // Recovery for incident 2026-12-12-warm-unposted: answers a session printed that no run read are listed from its spool
  // and posted by a wake run from its last acknowledged line.
  live('answers no run read are listed from the spool, and a confirmed wake posts them', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const keepers = path.join(dirs.home, 'agent-runtimes', 'keepers')
      const wakesOf = fs.readDirectory(keepers).pipe(
        Effect.map(names => names.filter(name => name.endsWith('.wake.json'))),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      )
      const threadId = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'unposted' })
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
          yield* wakesOf.pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: names => names.length > 0 }), Effect.timeout('10 seconds'))

          return thread.id
        }),
      )
      // The wake is lost (as no wake was armed in the incident) and the CLI answers on its own while no server runs.
      yield* Effect.forEach(yield* wakesOf, name => fs.remove(path.join(keepers, name)), { discard: true })
      yield* fs.writeFileString(files.tasks, '')
      yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const listed = yield* kernel
            .invoke(agentExternalSessionsUnposted, {})
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: sessions => sessions.some(each => each.unposted.length > 0) }),
              Effect.timeout('10 seconds'),
            )
          const keeperId = listed[0]?.keeperId ?? ''
          assert.lengthOf(listed[0]?.unposted ?? [], 1)
          const preview = yield* kernel.invoke(agentExternalSessionsWake, { threadId, keeperId, confirm: false })
          assert.deepInclude(preview, { started: false, unposted: 1, reason: null })
          assert.notInclude(textOf(yield* messagesOf(threadId)), 'noted the background result', 'a preview posts nothing')
          const other = yield* kernel.invoke(threadsCreate, { title: 'another thread' })
          const refused = yield* kernel.invoke(agentExternalSessionsWake, { threadId: other.id, keeperId, confirm: true })
          assert.isFalse(refused.started, "another thread's session is never posted there")
          // Another wake of the session, written down and not driven yet: a second reader beside it would post its lines twice.
          const reading = `wake-${keeperId}-1`
          yield* kernel.invoke(runsStart, { kind: 'agent.external.claude-code', runId: reading, input: {}, threadId, deferDrive: true })
          const second = yield* kernel.invoke(agentExternalSessionsWake, { threadId, keeperId, confirm: true })
          assert.isFalse(second.started, 'one wake of a session at a time')
          assert.include(second.reason ?? '', reading, 'the answer names the run that reads the session')
          yield* kernel.invoke(runsStop, { runId: reading })
          assert.isTrue((yield* kernel.invoke(agentExternalSessionsWake, { threadId, keeperId, confirm: true })).started)
          yield* messagesOf(threadId).pipe(
            Effect.map(textOf),
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: text => text.includes('noted the background result') }),
            Effect.timeout('20 seconds'),
          )
        }),
      )
    }),
  )

  // The incident's keeper was gone by the time it was found: only a copy of its spool was left. Its unread answers are
  // posted from that copy as the agent's messages, once, and no model turn starts.
  live("a gone keeper's copied spool is recovered onto its thread: previewed, posted once, no new turn", () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'recovered' })
          assert.strictEqual((yield* turn(thread.id, 'hello')).state, 'completed')
          const keeperId = (yield* sessionsOf(dirs.home))[0]?.slice(0, -'.json'.length) ?? ''
          assert.match(keeperId, /^session-/u)
          const line = (seq: number, text: string) => JSON.stringify({ _tag: 'Line', seq, text })
          const said = (text: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
          const result = (text: string) => JSON.stringify({ type: 'result', result: text })
          const copy = path.join(path.dirname(dirs.home), 'incident', `${keeperId}.spool.jsonl`)
          yield* fs.makeDirectory(path.dirname(copy), { recursive: true })
          yield* fs.writeFileString(
            copy,
            [
              line(1, said('already read')),
              line(2, result('already read')),
              JSON.stringify({ _tag: 'Ack', seq: 2 }),
              line(3, said('RECOVERED one')),
              line(4, result('RECOVERED one')),
              line(5, result('RECOVERED two')),
            ].join('\n'),
          )
          const listed = yield* kernel.invoke(agentExternalSessionsUnposted, { spool: copy })
          assert.deepStrictEqual(
            listed.map(each => ({ keeperId: each.keeperId, seqs: each.unposted.map(result => result.seq) })),
            [{ keeperId, seqs: [4, 5] }],
          )
          const runsBefore = (yield* kernel.invoke(runsList, { threadId: thread.id })).length
          const preview = yield* kernel.invoke(agentExternalSessionsWake, { threadId: thread.id, spool: copy, confirm: false })
          assert.deepInclude(preview, { mode: 'recover', started: false, unposted: 2, recovered: 0, reason: null })
          assert.notInclude(textOf(yield* messagesOf(thread.id)), 'RECOVERED', 'a preview posts nothing')
          const other = yield* kernel.invoke(threadsCreate, { title: 'another thread' })
          const refused = yield* kernel.invoke(agentExternalSessionsWake, { threadId: other.id, spool: copy, confirm: true })
          assert.strictEqual(refused.recovered, 0, "another thread's session is never posted there")
          assert.isNotNull(refused.reason)
          const posted = yield* kernel.invoke(agentExternalSessionsWake, { threadId: thread.id, spool: copy, confirm: true })
          assert.deepInclude(posted, { mode: 'recover', started: false, recovered: 2 })
          const again = yield* kernel.invoke(agentExternalSessionsWake, { threadId: thread.id, spool: copy, confirm: true })
          assert.strictEqual(again.recovered, 0, 'a repeated recovery posts nothing twice')
          const messages = yield* messagesOf(thread.id)
          const recovered = messages.filter(message => textOf([message]).startsWith('RECOVERED'))
          assert.deepStrictEqual(
            recovered.map(message => ({ text: textOf([message]), author: message.author.id })),
            [
              { text: 'RECOVERED one', author: 'agent:claude-code' },
              { text: 'RECOVERED two', author: 'agent:claude-code' },
            ],
          )
          assert.strictEqual((yield* kernel.invoke(runsList, { threadId: thread.id })).length, runsBefore, 'no model turn started')
        }),
      )
    }),
  )
})

// plans/work/runtime-hardening.md R3, the turn path: a recorded session replayed through agent.run in each mode reads
// every line it printed, so a turn's output names no unhandled line. A CLI whose lines drift shows up here first.
describe('recorded sessions on the turn path, in each mode', () => {
  live('a CLI per turn: the recorded background-agent turn completes and leaves no line unread', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const path = yield* Path.Path
      const capture = yield* path.fromFileUrl(new URL('./fixtures/claude-live/background-agent-stdin-closed.ndjson', import.meta.url))
      const claude = yield* shim(dirs, 'replay', { FAKE_CLAUDE_CAPTURE: capture })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'per turn' })
          const done = yield* turn(thread.id, 'BG-AGENT start the background task')
          assert.strictEqual(done.state, 'completed', done.reason ?? '')
          assert.notProperty(Schema.decodeUnknownSync(ExternalTurnOutput)(done.output), 'unhandledLines')
        }),
      )
    }),
  )

  live('a warm session: both recorded turns complete and leave no line unread', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const path = yield* Path.Path
      const capture = yield* path.fromFileUrl(new URL('./fixtures/claude-live/two-turns.ndjson', import.meta.url))
      const claude = yield* shim(dirs, 'replay', { FAKE_CLAUDE_CAPTURE: capture })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'warm' })
          for (const text of ['first message', 'second message']) {
            const done = yield* turn(thread.id, text)
            assert.strictEqual(done.state, 'completed', done.reason ?? '')
            assert.notProperty(Schema.decodeUnknownSync(ExternalTurnOutput)(done.output), 'unhandledLines', text)
          }
        }),
      )
    }),
  )
})

// plans/work/runtime-hardening.md R4.1 and R4.2: the chaos matrix's warm cells (chaos.system.test.ts names them).
/** What the thread was told of a background job whose report is lost, once the one turn that reads it has completed. */
const lostJobRead = (threadId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const turns = yield* kernel
      .invoke(runsList, { threadId, kind: 'agent.external.claude-code' })
      .pipe(
        Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: runs => runs.length > 1 && runs.every(run => RunStates.isTerminal(run.state)) }),
        Effect.timeout('15 seconds'),
      )
    assert.deepStrictEqual(
      turns.map(run => run.state),
      ['completed', 'completed'],
      'one turn reads it',
    )
    const told = (yield* messagesOf(threadId)).filter(message => message.author.id === 'agent-runtimes')
    assert.lengthOf(told, 1, 'its end is told once')

    return textOf(told)
  })

/**
 * What a wait that ran out saw: whether the CLI and its keeper live, their state and parent pid, the files in the keepers
 * folder and the last lines of each keeper log there.
 */
const timedOutWait = (input: {
  readonly wait: string
  readonly home: string
  readonly childPid?: number | undefined
  readonly keeperPid?: number | undefined
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const keepers = path.join(input.home, 'agent-runtimes', 'keepers')
    const names = yield* fs.readDirectory(keepers).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    const stateOf = (pid: number) =>
      Effect.gen(function* () {
        const alive = yield* host.isAlive(pid)
        const looked = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make('ps', ['-o', 'pid=,ppid=,stat=,command=', '-p', String(pid)], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }),
            )
            const [out, err, code] = yield* Effect.all(
              [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
              { concurrency: 'unbounded' },
            )

            return { out, err, code: Number(code) }
          }),
        ).pipe(Effect.option)
        if (Option.isNone(looked)) return `pid ${String(pid)}: alive=${String(alive)}, ps could not start`
        const line = looked.value.out.trim().replaceAll('\n', ' | ')

        return `pid ${String(pid)}: alive=${String(alive)}, ps exit ${String(looked.value.code)}${line === '' ? '' : `, ${line}`}${looked.value.err.trim() === '' ? '' : ` (stderr: ${looked.value.err.trim()})`}`
      })
    const processes = [
      ...(input.childPid === undefined ? ['CLI: not known'] : [`CLI: ${yield* stateOf(input.childPid)}`]),
      ...(input.keeperPid === undefined ? [] : [`keeper: ${yield* stateOf(input.keeperPid)}`]),
    ]
    const logs = yield* Effect.forEach(
      names.filter(name => name.endsWith('.end.jsonl') || name.endsWith('.spool.jsonl') || name.endsWith('.wake.json')),
      name =>
        fs.readFileString(path.join(keepers, name)).pipe(
          Effect.orElseSucceed(() => ''),
          Effect.map(text => {
            const lines = text.split('\n').filter(line => line !== '')
            const tail = lines.slice(-5).map(line => (line.length > 400 ? `${line.slice(0, 400)}…` : line))
            return `${name}: ${lines.length === 0 ? '(empty)' : `${String(lines.length)} line(s), last: ${tail.join(' | ')}`}`
          }),
        ),
    )

    return [
      `timed out after 10 seconds: ${input.wait}`,
      ...processes,
      `keepers folder (${keepers}): ${names.length === 0 ? '(missing or empty)' : names.join(', ')}`,
      ...logs,
    ].join('\n')
  })

describe('warm sessions with a process killed', () => {
  /** A warm turn on `text` whose CLI prints its first line; `under` then ends that CLI. The run, the thread and what was started. */
  const cliEndsUnder = <E>(
    text: string,
    under: (at: {
      readonly record: Effect.Success<ReturnType<typeof sessionKeeper>>
      readonly files: Effect.Success<ReturnType<typeof filesOf>>
    }) => Effect.Effect<void, E, Kernel | Runtime | NodeServices.NodeServices>,
  ) =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', {
        FAKE_CLI_SPAWNS: files.spawns,
        FAKE_WARM_GATE: files.gate,
        FAKE_WARM_INPUTS: files.inputs,
        FAKE_WARM_HELD: files.inputs,
        FAKE_WARM_TOOL: files.tool,
      })
      return yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'a CLI that ends mid-turn' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })
          const drive = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true }))
          const record = yield* sessionKeeper(dirs.home)
          yield* messagesOf(thread.id).pipe(
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: messages => textOf(messages).includes(`echo: ${text}`) }),
            Effect.timeout('10 seconds'),
          )
          yield* under({ record, files })
          const run = yield* Fiber.join(drive).pipe(
            Effect.flatMap(each => kernel.invoke(runsGet, { runId: each.runId })),
            Effect.timeout('20 seconds'),
          )
          const said = textOf(yield* messagesOf(thread.id))
          // The person's next message still finds the session, however this turn ended.
          yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.writeFileString(files.gate, ''))
          const next = yield* turn(thread.id, 'second')

          return { run, said, next, starts: yield* spawnsOf(files.spawns) }
        }),
      )
    })

  /** Waits until the shim started its claude `count` times. */
  const started = (file: string, count: number) =>
    spawnsOf(file).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: each => each.length >= count }), Effect.timeout('10 seconds'))
  const times = (text: string, part: string) => text.split(part).length - 1

  // Owner, 2026-12-22 (3xg3jv0r): a turn whose claude ended before its result line stayed failed until a person retried it.
  live('a warm CLI killed mid-turn is resumed once by the same run, which completes', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* Host
      const outcome = yield* cliEndsUnder('first', ({ record, files }) =>
        Effect.andThen(
          host.signalGroup({ pid: record.childPid, signal: 'SIGKILL' }),
          Effect.andThen(started(files.spawns, 2), fs.writeFileString(files.gate, '')),
        ),
      )
      assert.strictEqual(outcome.run.state, 'completed', outcome.run.reason ?? '')
      assert.lengthOf(outcome.starts, 2, 'one claude after the killed one')
      assert.include(outcome.starts[1] ?? '', '--resume warm-1', 'it resumes the session')
      assert.strictEqual(times(outcome.said, 'echo: first'), 1, 'what the killed CLI said is posted once')
      assert.strictEqual(times(outcome.said, `echo: ${heldContinuation}`), 1, 'the session already held the message: it is asked to go on')
      assert.strictEqual(outcome.next.state, 'completed', outcome.next.reason ?? '')
    }),
  )

  live('a warm CLI that exits with code 0 before its result line is resumed once by the same run', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const outcome = yield* cliEndsUnder('EXITS here', ({ files }) => Effect.andThen(started(files.spawns, 2), fs.writeFileString(files.gate, '')))
      assert.strictEqual(outcome.run.state, 'completed', outcome.run.reason ?? '')
      assert.lengthOf(outcome.starts, 2)
      assert.include(outcome.starts[1] ?? '', '--resume warm-1')
    }),
  )

  live('a warm CLI killed again after its resume fails the turn, and the next turn resumes the session', () =>
    Effect.gen(function* () {
      const host = yield* Host
      const outcome = yield* cliEndsUnder('first', ({ record, files }) =>
        Effect.gen(function* () {
          yield* host.signalGroup({ pid: record.childPid, signal: 'SIGKILL' })
          const second = Number((yield* started(files.spawns, 2))[1]?.split(' ')[0])
          assert.isAbove(second, 1, 'the resumed claude wrote its pid')
          yield* host.signalGroup({ pid: second, signal: 'SIGKILL' })
        }),
      )
      assert.strictEqual(outcome.run.state, 'failed', outcome.run.reason ?? '')
      assert.lengthOf(outcome.starts, 3, 'the first, its one resume, and the next turn')
      assert.strictEqual(outcome.next.state, 'completed', outcome.next.reason ?? '')
      assert.include(outcome.starts[2] ?? '', '--resume warm-1')
    }),
  )

  // Claude runs each command in a process group of its own: killed, it left the command working beside the resumed CLI.
  live('a tool the killed CLI left running is ended before the session is resumed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const host = yield* Host
      let seen = ''
      const outcome = yield* cliEndsUnder('TOOL first', ({ record, files }) =>
        Effect.gen(function* () {
          const tool = Number(
            yield* fs.readFileString(files.tool).pipe(
              Effect.orElseSucceed(() => ''),
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: text => text !== '' }),
              Effect.timeout('10 seconds'),
            ),
          )
          assert.isAbove(tool, 1, 'the tool wrote its pid')
          yield* Effect.addFinalizer(() => Effect.ignore(host.signalGroup({ pid: tool, signal: 'SIGKILL' })))
          // The keeper noted the tool: its record names the group.
          yield* fs
            .readFileString(KeeperClient.recordOf({ path, home: record.owner.home, runId: record.runId }))
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: text => text.includes(`"toolGroups":[${String(tool)}]`) }),
              Effect.timeoutOption('5 seconds'),
            )
          yield* host.signalGroup({ pid: record.childPid, signal: 'SIGKILL' })
          yield* started(files.spawns, 2)
          seen = yield* fs.readFileString(`${files.tool}.seen`).pipe(
            Effect.orElseSucceed(() => ''),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: text => text !== '' }),
            Effect.timeout('5 seconds'),
          )
          yield* fs.writeFileString(files.gate, '')
        }).pipe(Effect.scoped),
      )
      assert.strictEqual(outcome.run.state, 'completed', outcome.run.reason ?? '')
      assert.strictEqual(seen, 'gone', 'the resumed CLI started with the tool still running')
    }),
  )

  /** An account seam that leases one account, and holds the next lease after `arm` until `free`. */
  const heldLease = (home: string) =>
    Effect.gen(function* () {
      const held = yield* Deferred.make<void>()
      const freed = yield* Deferred.make<void>()
      let armed = false
      let count = 0
      const lease = { account: 'claude-only', environment: { CLAUDE_CONFIG_DIR: `${home}/claude-only` } }

      return {
        arm: Effect.sync(() => {
          armed = true
        }),
        held: Deferred.await(held),
        free: Deferred.succeed(freed, undefined),
        count: () => count,
        plugin: definePlugin({
          id: 'test-claude-code-account',
          version: '1.0.0',
          operations: [agentExternalAccount],
          setup: Effect.succeed([
            contribute(agentExternalAccount).impl({
              name: 'claude-code-account',
              strength: 'normal',
              run: () =>
                Effect.suspend(() => {
                  count += 1
                  if (!armed) return Effect.succeed(lease)
                  armed = false
                  return Effect.andThen(Deferred.succeed(held, undefined), Effect.as(Deferred.await(freed), lease))
                }),
            }),
          ]),
        }),
      }
    })

  /** A run started beside whatever the thread already runs, by its id. */
  const startedBeside = (threadId: string, text: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] })
      const runId = globalThis.crypto.randomUUID()
      const drive = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId, agent: 'claude-code', runId, wait: true }))

      return { settled: Effect.andThen(Fiber.await(drive), kernel.invoke(runsGet, { runId })).pipe(Effect.timeout('15 seconds')) }
    })

  // One post, held on its way: the CLI ends while the steer is between its check and its write.
  live('a steer still posting when the CLI is killed is answered by the resumed CLI, with its picture', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const host = yield* Host
      const files = yield* filesOf(dirs)
      const images = path.join(path.dirname(dirs.home), 'images.log')
      const steerPost = yield* heldSteerPost
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate, FAKE_WARM_IMAGES: images })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true }, plugins: [steerPost.plugin] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'steer under a killed CLI' })
          const stored = Schema.decodeUnknownSync(Schema.Struct({ uri: Schema.String, size: Schema.Number }))(
            yield* kernel.invokeEncoded('artifacts.put', { base64: 'AAEC', name: 'shot.png', thread: thread.id }),
          )
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'held turn' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
          const record = yield* sessionKeeper(dirs.home)
          yield* messagesOf(thread.id).pipe(
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: messages => textOf(messages).includes('echo: held turn') }),
            Effect.timeout('10 seconds'),
          )
          const steer = yield* Effect.forkChild(
            kernel.invoke(agentSteer, {
              runId: run.runId,
              text: 'late steer',
              attachments: [{ _tag: 'AttachmentRef', uri: stored.uri, mediaType: 'image/png', name: 'shot.png', size: stored.size }],
              mode: 'next-step',
            }),
          )
          yield* steerPost.posting
          yield* host.signalGroup({ pid: record.childPid, signal: 'SIGKILL' })
          // The turn stopped following the dead CLI.
          yield* Effect.sync(() => ClaudeSessions.turnOf(run.runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('5 millis'), until: each => each === undefined }),
            Effect.timeout('10 seconds'),
          )
          yield* steerPost.post
          const steered = yield* Fiber.join(steer).pipe(Effect.timeoutOption('10 seconds'))
          yield* fs.writeFileString(files.gate, '')
          const settled = yield* kernel
            .invoke(runsGet, { runId: run.runId })
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: each => each.state === 'completed' || each.state === 'failed' }),
              Effect.timeout('15 seconds'),
            )

          return { steered, settled, said: textOf(yield* messagesOf(thread.id)) }
        }),
      )
      assert.strictEqual(outcome.settled.state, 'completed', outcome.settled.reason ?? '')
      assert.strictEqual(times(outcome.said, 'echo: late steer'), 1, 'the steer was answered once')
      assert.isTrue(Option.isSome(outcome.steered), 'the steer returned')
      const steerId = Option.getOrUndefined(outcome.steered)?.messageId ?? 'none'
      const lines = (yield* fs.readFileString(images)).split('\n').filter(line => line.startsWith(steerId))
      assert.deepStrictEqual(lines, [`${steerId} AAEC`], 'the resumed CLI got the steer once, with its picture')
      assert.lengthOf(yield* spawnsOf(files.spawns), 2)
    }),
  )

  live('a warm CLI somebody stopped is not resumed by its run', () =>
    Effect.gen(function* () {
      const outcome = yield* cliEndsUnder('first', ({ record }) => KeeperClient.stop(record))
      assert.notStrictEqual(outcome.run.state, 'completed')
      assert.lengthOf(outcome.starts, 2, 'only the next turn started a claude')
    }),
  )

  /** A finished turn whose background task reports: its wake run, once it runs, then settled after `under`. */
  const wakeUnder = <E>(
    options: {
      readonly wakeIdleMs: number
      readonly environment: (files: Effect.Success<ReturnType<typeof filesOf>>) => Readonly<Record<string, string>>
      readonly plugins?: SessionOptions['plugins']
      readonly spawner?: SessionOptions['spawner']
    },
    under: (at: {
      readonly threadId: string
      readonly wakeId: string
      readonly record: Effect.Success<ReturnType<typeof sessionKeeper>>
      readonly files: Effect.Success<ReturnType<typeof filesOf>>
    }) => Effect.Effect<void, E, Kernel | Runtime | NodeServices.NodeServices>,
  ) =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks, ...options.environment(files) })
      return yield* session(
        {
          ...dirs,
          mode: 'claude',
          keepers: true,
          claudeBinary: claude,
          runtimeOptions: { claudeSessions: true, claudeWakeIdleMs: options.wakeIdleMs },
          plugins: options.plugins ?? [],
          ...(options.spawner === undefined ? {} : { spawner: options.spawner }),
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          // Open for the turn that starts the task: `under` closes it.
          yield* fs.writeFileString(files.gate, '')
          const thread = yield* kernel.invoke(threadsCreate, { title: 'a wake' })
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
          const record = yield* sessionKeeper(dirs.home)
          yield* fs.writeFileString(files.tasks, '')
          const wake = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId: thread.id, limit: 20 }).pipe(
            Effect.map(runs => runs.find(run => run.runId.startsWith('wake-'))),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: found => found !== undefined }),
            Effect.timeout('15 seconds'),
          )
          const wakeId = wake?.runId ?? ''
          yield* under({ threadId: thread.id, wakeId, record, files })
          const run = yield* kernel
            .invoke(runsGet, { runId: wakeId })
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: each => each.state !== 'queued' && each.state !== 'running' }),
              Effect.timeout('15 seconds'),
            )

          return { run, said: textOf(yield* messagesOf(thread.id)), starts: yield* spawnsOf(files.spawns) }
        }),
      )
    })

  live('a wake run whose CLI starts no turn for the report completes quietly after its wait', () =>
    Effect.gen(function* () {
      const outcome = yield* wakeUnder({ wakeIdleMs: 300, environment: files => ({ FAKE_WARM_REPORT_GATE: files.report }) }, () => Effect.void)
      assert.strictEqual(outcome.run.state, 'completed', outcome.run.reason ?? '')
      assert.lengthOf(outcome.starts, 1, 'the session stays warm')
    }),
  )

  // Runs wake-session-139226adb986cb00-3684 and -3705, 2026-12-24: a keep-alive every 35 s restarted their 10 minutes.
  live('a wake run whose idle CLI only prints keep-alives completes quietly after its wait', () =>
    Effect.gen(function* () {
      const environment = (files: { readonly report: string }) => ({ FAKE_WARM_REPORT_GATE: files.report, FAKE_WARM_ALIVE_MS: '50' })
      const outcome = yield* wakeUnder({ wakeIdleMs: 300, environment }, () => Effect.void)
      assert.strictEqual(outcome.run.state, 'completed', outcome.run.reason ?? '')
      assert.lengthOf(outcome.starts, 1, 'the session stays warm')
    }),
  )
  // The report's own turn never starts here, so only the message can end the wait: far shorter than `wakeIdleMs`.
  for (const way of ['steered into the wake run', 'queued on the thread'] as const)
    live(`a message ${way} while the CLI has no turn of its own is answered at once, and once`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const outcome = yield* wakeUnder(
          { wakeIdleMs: 60_000, environment: files => ({ FAKE_WARM_REPORT_GATE: files.report, FAKE_WARM_INPUTS: files.inputs }) },
          ({ threadId, wakeId, files }) =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* Effect.sync(() => ClaudeSessions.turnOf(wakeId)).pipe(
                Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: each => each !== undefined }),
                Effect.timeout('10 seconds'),
              )
              const before = (yield* spawnsOf(files.inputs)).length
              if (way === 'queued on the thread') yield* kernel.invoke(agentQueueAdd, { threadId, text: 'while it waits' })
              else yield* kernel.invoke(agentSteer, { runId: wakeId, text: 'while it waits', mode: 'next-step' })
              yield* messagesOf(threadId).pipe(
                Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: messages => textOf(messages).includes('echo: while it waits') }),
                Effect.timeout('10 seconds'),
              )
              assert.lengthOf(yield* spawnsOf(files.inputs), before + 1, 'the CLI read the message once')
              assert.isFalse(yield* fs.exists(files.report), 'the report still waits')
            }),
        )
        assert.strictEqual(outcome.run.state, 'completed', outcome.run.reason ?? '')
        assert.strictEqual(times(outcome.said, 'echo: while it waits'), 1, 'its answer was posted once')
        assert.lengthOf(outcome.starts, 1, 'the session stays warm')
      }),
    )

  // Run wake-session-20c976df2534c5e3-1861, 2026-12-22: 10 quiet minutes in one tool call failed it, its CLI still working.
  live('a wake run whose CLI is silent in the middle of its own turn waits for it, and posts its answer', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const outcome = yield* wakeUnder({ wakeIdleMs: 300, environment: files => ({ FAKE_WARM_WORK_GATE: files.report }) }, ({ wakeId, files }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          // Past several waits: the run may settle in this window only by giving up on its CLI.
          const settled = yield* kernel
            .invoke(runsGet, { runId: wakeId })
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: each => each.state !== 'queued' && each.state !== 'running' }),
              Effect.timeoutOption('2 seconds'),
            )
          assert.isTrue(Option.isNone(settled), `the run left its working CLI: ${Option.getOrUndefined(settled)?.reason ?? ''}`)
          yield* fs.writeFileString(files.report, '')
        }),
      )
      assert.strictEqual(outcome.run.state, 'completed', outcome.run.reason ?? '')
      assert.strictEqual(times(outcome.said, 'noted the background result'), 1)
    }),
  )

  live('a wake run whose CLI is killed in the middle of its own turn resumes the session once and completes', () =>
    Effect.gen(function* () {
      const host = yield* Host
      const outcome = yield* wakeUnder({ wakeIdleMs: 60_000, environment: files => ({ FAKE_WARM_WORK_GATE: files.report }) }, ({ wakeId, record }) =>
        Effect.gen(function* () {
          // The wake reads the session: its CLI printed the `init` of its own turn right after the report.
          yield* Effect.sync(() => ClaudeSessions.turnOf(wakeId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: each => each !== undefined }),
            Effect.timeout('10 seconds'),
          )
          yield* host.signalGroup({ pid: record.childPid, signal: 'SIGKILL' })
        }),
      )
      assert.strictEqual(outcome.run.state, 'completed', outcome.run.reason ?? '')
      assert.lengthOf(outcome.starts, 2)
      assert.include(outcome.starts[1] ?? '', '--resume warm-1')
      assert.strictEqual(times(outcome.said, `echo: ${heldContinuation}`), 1)
    }),
  )

  live('a message sent while a killed wake run is being resumed joins the resumed CLI: one keeper, one claude', () =>
    Effect.gen(function* () {
      const host = yield* Host
      const accounts = yield* heldLease(yield* Effect.map(scratch, dirs => dirs.home))
      const holding = yield* Deferred.make<void>()
      const third = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let keepers = 0
      const outcome = yield* wakeUnder(
        {
          wakeIdleMs: 60_000,
          environment: files => ({ FAKE_WARM_WORK_GATE: files.report }),
          plugins: [accounts.plugin],
          // The resumed session's keeper, held between the old one's end and its own start.
          spawner: real =>
            ChildProcessSpawner.make(command => {
              const isKeeper = command._tag === 'StandardCommand' && command.args.some(arg => typeof arg === 'string' && arg.endsWith('keeper-main.ts'))
              if (!isKeeper) return real.spawn(command)
              keepers += 1
              if (keepers === 2) return Effect.andThen(Effect.andThen(Deferred.succeed(holding, undefined), Deferred.await(release)), real.spawn(command))
              return keepers < 3 ? real.spawn(command) : Effect.andThen(Deferred.succeed(third, undefined), real.spawn(command))
            }),
        },
        ({ threadId, wakeId, record, files }) =>
          Effect.gen(function* () {
            yield* Effect.sync(() => ClaudeSessions.turnOf(wakeId)).pipe(
              Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: each => each !== undefined }),
              Effect.timeout('10 seconds'),
            )
            yield* host.signalGroup({ pid: record.childPid, signal: 'SIGKILL' })
            yield* Deferred.await(holding).pipe(Effect.timeout('15 seconds'))
            const leases = accounts.count()
            const live = yield* startedBeside(threadId, 'meanwhile')
            yield* Effect.sync(accounts.count).pipe(
              Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: count => count > leases }),
              Effect.timeout('10 seconds'),
            )
            // The message's turn is about to look for the session's keeper: it may start one of its own now, or wait.
            yield* Deferred.await(third).pipe(Effect.timeoutOption('2 seconds'))
            yield* Deferred.succeed(release, undefined)
            yield* started(files.spawns, 2)
            const answered = yield* live.settled
            assert.strictEqual(keepers, 2, 'the first keeper and the resumed one')
            assert.strictEqual(answered.state, 'completed', answered.reason ?? '')
          }),
      )
      assert.strictEqual(outcome.run.state, 'completed', outcome.run.reason ?? '')
      assert.strictEqual(times(outcome.said, 'echo: meanwhile'), 1)
      assert.lengthOf(outcome.starts, 2)
    }),
  )

  live('a wake run whose CLI was killed gives way to a message sent meanwhile: the session is not asked twice', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* Host
      const accounts = yield* heldLease(yield* Effect.map(scratch, dirs => dirs.home))
      const outcome = yield* wakeUnder(
        {
          wakeIdleMs: 60_000,
          environment: files => ({ FAKE_WARM_WORK_GATE: files.report, FAKE_WARM_GATE: files.gate }),
          plugins: [accounts.plugin],
        },
        ({ threadId, wakeId, record, files }) =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Effect.sync(() => ClaudeSessions.turnOf(wakeId)).pipe(
              Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: each => each !== undefined }),
              Effect.timeout('10 seconds'),
            )
            yield* fs.remove(files.gate)
            yield* accounts.arm
            yield* host.signalGroup({ pid: record.childPid, signal: 'SIGKILL' })
            yield* accounts.held.pipe(Effect.timeout('10 seconds'))
            const live = yield* startedBeside(threadId, 'meanwhile')
            yield* messagesOf(threadId).pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: messages => textOf(messages).includes('echo: meanwhile') }),
              Effect.timeout('15 seconds'),
            )
            // The message's turn runs, held on its gate; only now may the wake go on.
            yield* accounts.free
            const settled = yield* kernel
              .invoke(runsGet, { runId: wakeId })
              .pipe(
                Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: each => each.state !== 'queued' && each.state !== 'running' }),
                Effect.timeoutOption('5 seconds'),
              )
            yield* fs.writeFileString(files.gate, '')
            const answered = yield* live.settled
            assert.strictEqual(answered.state, 'completed', answered.reason ?? '')
            assert.isTrue(Option.isSome(settled), 'the wake settled while the message was still being answered')
          }),
      )
      assert.strictEqual(outcome.run.state, 'completed', outcome.run.reason ?? '')
      assert.strictEqual(times(outcome.said, `echo: ${heldContinuation}`), 0)
      assert.lengthOf(outcome.starts, 2)
    }),
  )

  /** Kills the session's keeper (not its CLI) under a turn this server drives, once `ready`; the run as it settled, if it did in 10 s. */
  const keeperKilledUnder = (text: string, ready: (threadId: string, runId: string) => Effect.Effect<boolean, unknown, Kernel>) =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const host = yield* Host
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate })
      return yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'keeper killed under a turn' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })
          const runId = globalThis.crypto.randomUUID()
          const drive = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', runId, wait: true }))
          const record = yield* sessionKeeper(dirs.home)
          yield* ready(thread.id, runId).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: done => done }), Effect.timeout('15 seconds'))
          yield* host.signal({ pid: record.pid, signal: 'SIGKILL' })
          const settled = yield* Fiber.await(drive).pipe(Effect.timeoutOption('10 seconds'))
          const run = yield* kernel.invoke(runsGet, { runId })
          const questions = yield* kernel.invoke(questionsList, { threadId: thread.id })
          // The turn sent the CLI a SIGKILL before it settled; the system takes a moment to end the process.
          const cliGone = yield* host
            .isAlive(record.childPid)
            .pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: alive => alive }), Effect.timeoutOption('5 seconds'))

          return { settled: Option.isSome(settled), run, questions, cliAlive: Option.isNone(cliGone) }
        }),
      )
    })

  live('a keeper killed under a working turn ends the turn within seconds', () =>
    Effect.gen(function* () {
      const outcome = yield* keeperKilledUnder('first', threadId => Effect.map(messagesOf(threadId), messages => textOf(messages).includes('echo: first')))
      assert.isTrue(outcome.settled, `the run is still ${outcome.run.state} 10 s after its keeper died`)
      assert.strictEqual(outcome.run.state, 'failed', outcome.run.reason ?? '')
      assert.isFalse(outcome.cliAlive, 'no claude is left without a keeper')
    }),
  )

  // Takeover 2026-12-22 01:01: a keeper died at 01:10:28 and its run read "running" until 01:36:41.
  live('a keeper killed while its CLI waits on a question ends the turn within seconds and withdraws the question', () =>
    Effect.gen(function* () {
      const outcome = yield* keeperKilledUnder('QUESTIONS for the person', (_, runId) =>
        Effect.flatMap(Kernel, kernel => Effect.map(kernel.invoke(runsGet, { runId }), run => run.state === 'waitingApproval')),
      )
      assert.isTrue(outcome.settled, `the run is still ${outcome.run.state} 10 s after its keeper died`)
      assert.strictEqual(outcome.run.state, 'failed', outcome.run.reason ?? '')
      assert.lengthOf(outcome.questions, 0, 'no question is left open that no CLI can read the answer of')
      assert.isFalse(outcome.cliAlive, 'no claude is left without a keeper')
    }),
  )

  live('the first background card after restart finds a keeper command older than 300 messages', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      const options: SessionOptions = {
        ...dirs,
        mode: 'claude',
        keepers: true,
        tools: true,
        claudeBinary: claude,
        runtimeOptions: { claudeSessions: true },
      }
      const callId = 'toolu-task-1'
      const { threadId, childPid } = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const { id } = yield* kernel.invoke(threadsCreate, { title: 'An old command still running' })
          // POLLS emits the Bash launch before task_started. The closed task gate keeps it running across both boots.
          assert.strictEqual((yield* turn(id, 'BACKGROUND POLLS')).state, 'completed')
          const keeper = yield* sessionKeeper(dirs.home)
          assert.include(keeper.background?.callIds ?? [], callId)
          const launch = (yield* messagesOf(id)).find(message => message.parts.some(part => part._tag === 'ToolCall' && part.callId === callId))
          assert.isDefined(launch)
          for (let index = 0; index < 301; index++)
            yield* kernel.invoke(messagesSend, { thread: id, parts: [{ _tag: 'Text', text: `Later note ${String(index)}` }] })

          return { threadId: id, childPid: keeper.childPid }
        }),
      )

      // Reopen the scratch store with a fresh card cache. Only the surviving keeper can identify the old launch.
      yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.strictEqual((yield* sessionKeeper(dirs.home)).childPid, childPid)
          const recent = yield* kernel.invoke(messagesList, { thread: threadId, order: 'desc', limit: 300 })
          assert.lengthOf(recent.messages, 300)
          assert.isFalse(partsOf(recent.messages).some(part => part._tag === 'ToolCall' && part.callId === callId))
          const card = Schema.Struct({ rows: Schema.Array(Schema.Struct({ callId: Schema.NullOr(Schema.String), mark: Schema.String })) })
          const { rows } = Schema.decodeUnknownSync(card)(yield* kernel.invokeEncoded('delegation.threadBackgroundJobs', { threadId }))
          assert.deepStrictEqual(rows, [{ callId, mark: 'running' }])
        }),
      )
    }),
  )

  // 2026-12-26: a `cat` of its own output file wrote 5.67 GB in minutes, with nobody told.
  live('a background command whose output grows too large is told in its thread while it runs', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const files = yield* filesOf(dirs)
      const output = path.join(dirs.home, 'task-1.output')
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks, FAKE_WARM_TASK_OUTPUT: output })
      yield* session(
        {
          ...dirs,
          mode: 'claude',
          keepers: true,
          claudeBinary: claude,
          runtimeOptions: { claudeSessions: true, backgroundOutputLimitMb: 1, backgroundOutputCheckMs: 50 },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'large output' })
          yield* fs.writeFileString(output, 'small')
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
          yield* fs.writeFileString(output, 'x'.repeat(2 * 1024 * 1024))
          // The answer of the claude that still holds the command: it read the notice.
          const read = yield* Effect.map(messagesOf(thread.id), textOf).pipe(
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: text => text.includes('echo: ') && text.split('has written 2.0 MiB').length > 2 }),
            Effect.timeout('15 seconds'),
          )
          assert.include(read, `to \`${output}\``)
        }),
      )
    }),
  )

  live('a session keeper killed while a background task is pending leaves no claude running and no wake pending forever', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const host = yield* Host
      const files = yield* filesOf(dirs)
      const output = path.join(dirs.home, 'task-1.output')
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks, FAKE_WARM_TASK_OUTPUT: output })
      const keepers = path.join(dirs.home, 'agent-runtimes', 'keepers')
      const wakesOf = fs.readDirectory(keepers).pipe(
        Effect.map(names => names.filter(name => name.endsWith('.wake.json'))),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      )
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'wake keeper killed' })
          yield* fs.writeFileString(output, '12 passed')
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
          yield* wakesOf.pipe(
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: names => names.length > 0 }),
            Effect.timeout('10 seconds'),
            Effect.catchTag('TimeoutError', () =>
              Effect.gen(function* () {
                const records = yield* Effect.forEach(yield* sessionsOf(dirs.home), name =>
                  KeeperClient.recorded({ home: dirs.home, runId: name.slice(0, -'.json'.length) }),
                )
                const childPid = records.find(Option.isSome)?.value.childPid ?? undefined
                const keeperPid = records.find(Option.isSome)?.value.pid
                const detail = yield* timedOutWait({
                  wait: 'the first wait, for a pending wake file in agent-runtimes/keepers',
                  home: dirs.home,
                  ...(childPid === null || childPid === undefined ? {} : { childPid }),
                  ...(keeperPid === undefined ? {} : { keeperPid }),
                })
                return yield* Effect.die(new Error(detail))
              }),
            ),
          )
          const record = yield* sessionKeeper(dirs.home)
          yield* host.signal({ pid: record.pid, signal: 'SIGKILL' })
          yield* host.isAlive(record.childPid).pipe(
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: alive => alive }),
            Effect.timeout('10 seconds'),
            Effect.catchTag('TimeoutError', () =>
              Effect.gen(function* () {
                const detail = yield* timedOutWait({
                  wait: 'the second wait, for the CLI to end after its session keeper was killed with SIGKILL',
                  home: dirs.home,
                  childPid: record.childPid,
                  keeperPid: record.pid,
                })
                return yield* Effect.die(new Error(detail))
              }),
            ),
          )
          yield* wakesOf.pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: names => names.length === 0 }), Effect.timeout('15 seconds'))
          // Its CLI ended with the keeper, and the job with the CLI: the turn that reads so runs before the session closes.
          const read = yield* lostJobRead(thread.id)
          assert.include(read, 'has ended, and no report was received')
          assert.include(read, `Its output is in \`${output}\`.`)
        }),
      )
    }),
  )

  // A watcher that arms after its keeper died found no live keeper to attach to, and left its CLI running on under a task.
  live('a wake re-armed after its keeper died stops the CLI its record left running', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const host = yield* Host
      const keepers = path.join(dirs.home, 'agent-runtimes', 'keepers')
      yield* fs.makeDirectory(keepers, { recursive: true })
      const child = yield* ChildProcess.make('sleep', ['120'], { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
      yield* Effect.addFinalizer(() => host.signalGroup({ pid: child.pid, signal: 'SIGKILL' }).pipe(Effect.ignore))
      const keeperId = 'session-0000000000000001'
      const goneKeeper = 9_999_999
      yield* fs.writeFileString(
        path.join(keepers, `${keeperId}.json`),
        encodeKeeperRecord({
          runId: keeperId,
          pid: goneKeeper,
          port: 1,
          token: 'token',
          childPid: child.pid,
          owner: { home: dirs.home, pid: host.pid },
          account: null,
          background: { tasks: 1, polls: 0 },
        }),
      )
      const wake = path.join(keepers, WarmSpool.wakeFileOf({ keeperId, cli: goneKeeper, after: 0 }))
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: '/bin/false', runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'a wake re-armed after its keeper died' })
          yield* fs.writeFileString(
            wake,
            JSON.stringify({
              turn: { threadId: thread.id, agent: 'claude-code', user: { id: 'user:local', kind: 'human' }, after: 0, through: 0, sessionId: 'cli-session' },
              keeperId,
              cli: goneKeeper,
              after: 0,
              taskIds: [],
              names: [],
              armedPid: goneKeeper,
            }),
          )
          yield* kernel.invoke(runsRecover, {})
          yield* fs.exists(wake).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: exists => !exists }), Effect.timeout('10 seconds'))
        }),
      )
      yield* host.isAlive(child.pid).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: alive => alive }), Effect.timeout('10 seconds'))
    }),
  )

  // 2026-12-25: five of ten helpers idled for hours, each held by the wake of an earlier helper of its session.
  live('an idle session closes although a background task of an earlier claude of it was left unreported', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const claude = yield* shim(dirs, 'warm', {})
      yield* session(
        // Long enough to leave the wake while the session is open.
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true, claudeIdleMs: 3_000, claudeWakeCheckMs: 500 } },
        // The job is a process of this test: it ends with it.
        Effect.scoped(
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'held by an earlier wake' })
            const first = yield* turn(thread.id, 'answered')
            assert.strictEqual(first.state, 'completed', first.reason ?? '')
            const record = yield* sessionKeeper(dirs.home)
            // No process has this pid: macOS stops at 99,998 and Linux at 4,194,304.
            const place = { keeperId: record.runId, cli: 9_999_999, after: 1 }
            const job = yield* ChildProcess.make('sleep', ['120'], { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
            const file = path.join(dirs.home, 'agent-runtimes', 'keepers', WarmSpool.wakeFileOf(place))
            yield* fs.writeFileString(
              file,
              JSON.stringify({ turn: first.input, ...place, groups: [job.pid], taskIds: ['task-1'], names: ['tests'], armedPid: place.cli }),
            )
            yield* kernel.invoke(runsRecover, {})
            const waiting = yield* kernel
              .invoke(runsList, { threadId: thread.id, kind: 'agent.external.claude-code.background' })
              .pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: runs => runs.length > 0 }), Effect.timeout('5 seconds'))
            assert.lengthOf(waiting, 1, 'the earlier wake is followed')
            assert.lengthOf(yield* sessionsOf(dirs.home), 1, 'the session was still open then')
            yield* sessionsOf(dirs.home).pipe(
              Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: names => names.length === 0 }),
              Effect.timeout('15 seconds'),
            )
            assert.isTrue(yield* fs.exists(file), 'a task that still runs keeps its wake')
            assert.notInclude(textOf(yield* messagesOf(thread.id)), 'The background job "tests"')
            yield* job.kill({ killSignal: 'SIGKILL' })
            yield* fs.exists(file).pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), while: exists => exists }), Effect.timeout('15 seconds'))
            assert.include(yield* lostJobRead(thread.id), 'The background job "tests" has ended, and no report was received')
          }),
        ),
      )
    }),
  )

  // Incident 2026-12-12-stuck-warm, fixed 2026-12-15: a second reader (a wake turn's attach) cut off the live turn's
  // connection, failing it. Several readers now share the session's lines; the live turn completes, answering once.
  live('a reader attaching beside a live turn reads the same lines without cutting the turn off', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_START_GATE: files.gate, FAKE_WARM_INPUTS: files.inputs })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'read beside a live turn' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const runId = globalThis.crypto.randomUUID()
          const drive = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', runId, wait: true }))
          yield* Effect.sync(() => ClaudeSessions.turnOf(runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: each => each !== undefined }),
            Effect.timeout('15 seconds'),
          )
          const record = yield* sessionKeeper(dirs.home)
          // Another reader attaches beside the turn and reads to the result while opening the gate.
          const reader = yield* KeeperClient.attach({
            record,
            authorize: Effect.void,
            launch: { input: null, end: false },
            after: null,
            control: false,
            onLine: () => Effect.void,
            onAttached: () => Effect.void,
            onConnected: () => fs.writeFileString(files.gate, '').pipe(Effect.orDie),
            until: text => Effect.succeed(text.includes('"type":"result"')),
          }).pipe(Effect.scoped)
          assert.strictEqual(reader.exitCode, 0)
          const done = yield* Fiber.join(drive).pipe(Effect.flatMap(run => kernel.invoke(runsGet, { runId: run.runId })))
          assert.strictEqual(done.state, 'completed', done.reason ?? '')
          assert.strictEqual(textOf(yield* messagesOf(thread.id)).split('echo: first').length - 1, 1, 'the answer was posted once')
        }),
      )
      assert.lengthOf(yield* spawnsOf(files.spawns), 1, 'the session kept its one claude')
      assert.lengthOf(yield* spawnsOf(files.inputs), 1, 'the message was written to claude once')
    }),
  )

  // Bug B (2026-12-15 11:12): a background task of the session reported while a live turn of the thread was attached;
  // the wake run that started attached over that turn and failed it. The live turn already reads the session, so the
  // wake does not start beside it, and the background result reaches the thread through the live turn.
  live('a background task that reports during a live turn folds into that turn: no wake run and no failure', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', {
        FAKE_CLI_SPAWNS: files.spawns,
        FAKE_WARM_GATE: files.gate,
        FAKE_WARM_TASK_GATE: files.tasks,
        FAKE_WARM_INPUTS: files.inputs,
      })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'background during a live turn' })
          yield* fs.writeFileString(files.gate, '')
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
          // The next turn is held before its result, while the background task still runs.
          yield* fs.remove(files.gate)
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'second' }] })
          const runId = globalThis.crypto.randomUUID()
          const live = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', runId, wait: true }))
          yield* Effect.sync(() => ClaudeSessions.turnOf(runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: each => each !== undefined }),
            Effect.timeout('15 seconds'),
          )
          yield* Effect.sync(() => spawnsOf(files.inputs)).pipe(
            Effect.flatten,
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: lines => lines.length >= 2 }),
            Effect.timeout('15 seconds'),
          )
          // The background task reports while the live turn is attached.
          yield* fs.writeFileString(files.tasks, '')
          yield* messagesOf(thread.id).pipe(
            Effect.map(messages => textOf(messages)),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: text => text.includes('noted the background result') }),
            Effect.timeout('15 seconds'),
          )
          yield* fs.writeFileString(files.gate, '')
          const done = yield* Fiber.join(live).pipe(Effect.flatMap(run => kernel.invoke(runsGet, { runId: run.runId })))
          assert.strictEqual(done.state, 'completed', done.reason ?? '')
          const wakes = (yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', limit: 50 })).filter(run => run.runId.startsWith('wake-'))
          assert.deepStrictEqual(
            wakes.map(run => run.runId),
            [],
            'a wake run started beside the live turn on the same session',
          )
          const text = textOf(yield* messagesOf(thread.id))
          assert.strictEqual(text.split('echo: second').length - 1, 1)
          assert.strictEqual(text.split('noted the background result').length - 1, 1)
        }),
      )
    }),
  )

  // Bug B, a wake run started while a live turn already reads the session (2026-12-15 11:12: wake-session-…-366): the
  // wake attached over the live turn's connection and one of them failed. A wake now folds into the live turn: it
  // completes quietly, the live turn posts what is left once, and no connection is closed under anyone.
  live('a wake run started while a live turn reads the session folds into it, nothing failing and nothing twice', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', {
        FAKE_CLI_SPAWNS: files.spawns,
        FAKE_WARM_GATE: files.gate,
        FAKE_WARM_TASK_GATE: files.tasks,
        FAKE_WARM_REPORT_GATE: files.report,
        FAKE_WARM_INPUTS: files.inputs,
      })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'wake run beside a live turn' })
          yield* fs.writeFileString(files.gate, '')
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
          const record = yield* sessionKeeper(dirs.home)
          const first = (yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId: thread.id, limit: 20 })).find(
            run => !run.runId.startsWith('wake-'),
          )
          const firstDetail = yield* kernel.invoke(runsGet, { runId: first?.runId ?? '' })
          const after = Option.getOrElse(
            yield* KeeperClient.readSpool({ home: dirs.home, runId: record.runId }).pipe(Effect.map(spool => Option.map(spool, each => each.lines.length))),
            () => 0,
          )
          // The live turn starts and is held before its result.
          yield* fs.remove(files.gate)
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'second' }] })
          const runId = globalThis.crypto.randomUUID()
          const live = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', runId, wait: true }))
          yield* Effect.sync(() => ClaudeSessions.turnOf(runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: each => each !== undefined }),
            Effect.timeout('15 seconds'),
          )
          // A wake run for the session starts while the live turn is attached: it folds instead of attaching over it.
          const base = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(firstDetail.input)
          const wakeInput = Schema.decodeUnknownSync(ExternalTurnInput)({ ...base, wake: { keeperId: record.runId, after } })
          const wakeRun = yield* kernel.invoke(runsStart, {
            kind: 'agent.external.claude-code',
            runId: 'wake-while-live',
            input: wakeInput,
            threadId: thread.id,
          })
          assert.strictEqual(wakeRun.state, 'completed', wakeRun.reason ?? '')
          // The background task reports while the live turn is attached; its answer reaches the thread once.
          yield* fs.writeFileString(files.tasks, '')
          yield* fs.writeFileString(files.report, '')
          yield* messagesOf(thread.id).pipe(
            Effect.map(messages => textOf(messages)),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: text => text.includes('noted the background result') }),
            Effect.timeout('15 seconds'),
          )
          yield* fs.writeFileString(files.gate, '')
          const done = yield* Fiber.join(live).pipe(Effect.flatMap(run => kernel.invoke(runsGet, { runId: run.runId })))
          assert.strictEqual(done.state, 'completed', done.reason ?? '')
          const text = textOf(yield* messagesOf(thread.id))
          assert.strictEqual(text.split('echo: second').length - 1, 1)
          assert.strictEqual(text.split('noted the background result').length - 1, 1)
        }),
      )
    }),
  )
})

describe('a wake run across a server stop', () => {
  /** Starts a BACKGROUND task, lets it report through `task_notification`, and leaves its wake run waiting for the result. */
  const wakeWaitingAtStop = (options: { readonly dirs: Scratch; readonly claude: string; readonly fs: FileSystem.FileSystem; readonly tasks: string }) =>
    session(
      {
        ...options.dirs,
        mode: 'claude' as const,
        keepers: true,
        claudeBinary: options.claude,
        runtimeOptions: { claudeSessions: true },
      },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'wake across a stop' })
        assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
        yield* options.fs.writeFileString(options.tasks, '')
        const wake = yield* Effect.repeat(
          Effect.gen(function* () {
            const runs = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId: thread.id, limit: 20 })

            return runs.find(run => run.runId.startsWith('wake-'))
          }),
          { schedule: Schedule.spaced('50 millis'), until: found => found !== undefined },
        ).pipe(Effect.timeout('15 seconds'))
        // The run lists before its drive holds the keeper turn: a hand-over in between marks nothing and the stop kills
        // the CLI, taking the keeper with it.
        yield* Effect.sync(() => KeeperTurns.handOver()).pipe(
          Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: runIds => runIds.includes(wake?.runId ?? '') }),
          Effect.timeout('10 seconds'),
        )

        return thread.id
      }),
    )

  // Bug A (2026-12-15 01:43): the keeper outlived the server, yet the next server failed the wake run instead of
  // re-attaching to the live session from the wake's `after` line.
  live('the next server adopts a wake run running at the stop from its live keeper, answering once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks, FAKE_WARM_REPORT_GATE: files.report })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const threadId = yield* wakeWaitingAtStop({ dirs, claude, fs, tasks: files.tasks })
      // The CLI prints the late answer while no server listens; the live keeper holds it.
      yield* fs.writeFileString(files.report, '')
      const adopted = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* messagesOf(threadId).pipe(
            Effect.map(messages => textOf(messages)),
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: text => text.includes('noted the background result') }),
            Effect.timeout('20 seconds'),
          )
          const runs = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId, limit: 20 })
          const wake = runs.find(run => run.runId.startsWith('wake-'))
          const detail = yield* Effect.repeat(
            Effect.gen(function* () {
              const found = yield* kernel.invoke(runsGet, { runId: wake?.runId ?? '' }).pipe(Effect.option)

              return Option.getOrUndefined(found)
            }),
            { schedule: Schedule.spaced('50 millis'), until: run => run !== undefined && run.state !== 'running' },
          ).pipe(Effect.timeout('20 seconds'))

          return { detail, text: textOf(yield* messagesOf(threadId)) }
        }),
      )
      assert.strictEqual(adopted.detail?.state, 'completed', adopted.detail?.reason ?? '')
      assert.strictEqual(adopted.text.split('noted the background result').length - 1, 1, 'the late answer was posted once')
      assert.lengthOf(yield* spawnsOf(files.spawns), 1, 'the adopted wake read the session keeper, not a second claude')
    }),
  )

  // Bug A, keeper gone too: the wake settles quietly from its spool's unposted lines, never a scary failure.
  live('a wake run whose keeper is gone settles quietly and posts the spool answer once, not failed', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const host = yield* Host
      const path = yield* Path.Path
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks, FAKE_WARM_REPORT_GATE: files.report })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const threadId = yield* wakeWaitingAtStop({ dirs, claude, fs, tasks: files.tasks })
      const record = yield* sessionKeeper(dirs.home)
      // The CLI prints the late answer into the spool while no server reads; then keeper and CLI die (a reboot).
      yield* fs.writeFileString(files.report, '')
      yield* KeeperClient.readSpool({ home: dirs.home, runId: record.runId }).pipe(
        Effect.map(spool => Option.exists(spool, each => each.lines.some(line => line.text.includes('noted the background result')))),
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: done => done }),
        Effect.timeout('15 seconds'),
      )
      yield* host.signalGroup({ pid: record.childPid, signal: 'SIGKILL' }).pipe(Effect.ignore)
      yield* host.signal({ pid: record.pid, signal: 'SIGKILL' })
      yield* host.isAlive(record.pid).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: alive => alive }), Effect.timeout('10 seconds'))
      const settled = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* messagesOf(threadId).pipe(
            Effect.map(messages => textOf(messages)),
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: text => text.includes('noted the background result') }),
            Effect.timeout('20 seconds'),
          )
          const runs = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId, limit: 20 })
          const wake = runs.find(run => run.runId.startsWith('wake-'))
          const detail = yield* Effect.repeat(
            Effect.gen(function* () {
              const found = yield* kernel.invoke(runsGet, { runId: wake?.runId ?? '' }).pipe(Effect.option)

              return Option.getOrUndefined(found)
            }),
            { schedule: Schedule.spaced('50 millis'), until: run => run !== undefined && run.state !== 'running' },
          ).pipe(Effect.timeout('20 seconds'))

          return { detail, text: textOf(yield* messagesOf(threadId)) }
        }),
      )
      assert.strictEqual(settled.detail?.state, 'completed', settled.detail?.reason ?? '')
      assert.strictEqual(settled.text.split('noted the background result').length - 1, 1, 'the spool answer was posted once')
      assert.isFalse(yield* fs.exists(KeeperClient.spoolOf({ path, home: dirs.home, runId: record.runId })), 'the settled wake cleaned its keeper spool')
    }),
  )

  /**
   * Two unsettled turns on one session whose keeper is gone: a wake (the first turn's background task ended) and the live
   * turn after it, which a stopped server left running. The spool holds both answers; `first` settles before the other starts.
   */
  const twoTurnsOneSpool = (first: 'wake' | 'live') =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const host = yield* Host
      const path = yield* Path.Path
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', {
        FAKE_CLI_SPAWNS: files.spawns,
        FAKE_WARM_INPUTS: files.inputs,
        FAKE_WARM_START_GATE: files.gate,
        FAKE_WARM_TASK_GATE: files.tasks,
      })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      yield* fs.writeFileString(files.gate, '')
      const left = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'two turns, one spool' })
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
          yield* fs.remove(files.gate)
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'second' }] })
          const runId = globalThis.crypto.randomUUID()
          const drive = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', runId, wait: true }))
          yield* Effect.suspend(() => spawnsOf(files.inputs)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: read => read.length === 2 }),
            Effect.timeout('15 seconds'),
          )
          assert.include(KeeperTurns.handOver(), runId)
          yield* Fiber.interrupt(drive)

          return { threadId: thread.id, runId }
        }),
      )
      const record = yield* sessionKeeper(dirs.home)
      const answersSpooled = (count: number) =>
        KeeperClient.readSpool({ home: dirs.home, runId: record.runId }).pipe(
          Effect.map(spool =>
            Option.match(spool, { onNone: () => 0, onSome: each => each.lines.filter(line => line.text.includes('"type":"result"')).length }),
          ),
          Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: found => found === count }),
          Effect.timeout('15 seconds'),
        )
      // While no server listens the CLI answers the live turn, then its background task reports; then both die (a reboot).
      yield* fs.writeFileString(files.gate, '')
      yield* answersSpooled(2)
      yield* fs.writeFileString(files.tasks, '')
      yield* answersSpooled(3)
      yield* host.signalGroup({ pid: record.childPid, signal: 'SIGKILL' }).pipe(Effect.ignore)
      yield* host.signal({ pid: record.pid, signal: 'SIGKILL' }).pipe(Effect.ignore)
      yield* host.isAlive(record.pid).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: alive => alive }), Effect.timeout('10 seconds'))
      // Both runs are started before the first one settles, and the second one drives only after that.
      const wakeStarted = yield* Deferred.make<void>()
      const firstSettled = yield* Deferred.make<void>()
      const ordered = definePlugin({
        id: 'ordered-drives',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(runsDrive).around({
            name: 'ordered-drives',
            wrap: next => input => {
              const which = input.runId === left.runId ? 'live' : input.runId.startsWith('wake-') ? 'wake' : null
              if (which === null) return next(input)
              return Effect.gen(function* () {
                if (which === 'wake') yield* Deferred.succeed(wakeStarted, undefined)
                yield* Deferred.await(which === first ? wakeStarted : firstSettled)
                return yield* next(input)
              }).pipe(Effect.ensuring(which === first ? Deferred.succeed(firstSettled, undefined) : Effect.void))
            },
          }),
        ]),
      })
      const outcome = yield* session(
        { ...options, plugins: [ordered] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const settled = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId: left.threadId, limit: 20 }).pipe(
            Effect.map(runs => ({ live: runs.find(run => run.runId === left.runId), wake: runs.find(run => run.runId.startsWith('wake-')) })),
            Effect.repeat({
              schedule: Schedule.spaced('50 millis'),
              until: ({ live, wake }) => live !== undefined && wake !== undefined && RunStates.isTerminal(live.state) && RunStates.isTerminal(wake.state),
            }),
            Effect.timeout('20 seconds'),
          )

          return { ...settled, text: textOf(yield* messagesOf(left.threadId)) }
        }),
      )
      assert.strictEqual(outcome.live?.state, 'completed', outcome.live?.reason ?? '')
      assert.strictEqual(outcome.wake?.state, 'completed', outcome.wake?.reason ?? '')
      assert.strictEqual(outcome.text.split('echo: second').length - 1, 1, 'the live turn posted its answer once')
      assert.strictEqual(outcome.text.split('noted the background result').length - 1, 1, 'the wake posted its answer once')
      assert.lengthOf(yield* spawnsOf(files.spawns), 1, 'both settled from the spool, no claude was started again')
      assert.isFalse(yield* fs.exists(KeeperClient.spoolOf({ path, home: dirs.home, runId: record.runId })), 'the last turn to settle removed the spool')
    })

  // Takeover 2026-12-22 01:01: a wake run found its session's keeper gone and removed the spool, and the live turn on that
  // session, not driven again yet, lost the answer the spool held.
  live('a wake that settles from a dead session’s spool leaves it for the live turn that still needs it', () => twoTurnsOneSpool('wake'))

  live('a live turn that settles from a dead session’s spool leaves it for the wake that still needs it', () => twoTurnsOneSpool('live'))

  // Owner 2026-12-20: keepers die (restarts, reaps, OOM). A task that ended while no server watched, its keeper gone
  // before the next server re-armed the wake, left its answer in the spool and no wake run ever posted it.
  live('a wake re-armed after its keeper died posts the task end the spool holds, once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const host = yield* Host
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const threadId = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'wake after its keeper died' })
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
          const keepers = (yield* Path.Path).join(dirs.home, 'agent-runtimes', 'keepers')
          yield* fs
            .readDirectory(keepers)
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: names => names.some(name => name.endsWith('.wake.json')) }),
              Effect.timeout('10 seconds'),
            )
          KeeperTurns.handOver()

          return thread.id
        }),
      )
      const record = yield* sessionKeeper(dirs.home)
      // The task ends while no server runs; then keeper and CLI die before the next server boots.
      yield* fs.writeFileString(files.tasks, '')
      yield* KeeperClient.readSpool({ home: dirs.home, runId: record.runId }).pipe(
        Effect.map(spool => Option.exists(spool, each => each.lines.some(line => line.text.includes('noted the background result')))),
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: done => done }),
        Effect.timeout('15 seconds'),
      )
      yield* host.signalGroup({ pid: record.childPid, signal: 'SIGKILL' }).pipe(Effect.ignore)
      yield* host.signal({ pid: record.pid, signal: 'SIGKILL' }).pipe(Effect.ignore)
      yield* host.isAlive(record.pid).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: alive => alive }), Effect.timeout('10 seconds'))
      const outcome = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const text = yield* messagesOf(threadId).pipe(
            Effect.map(messages => textOf(messages)),
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: posted => posted.includes('noted the background result') }),
            Effect.timeout('20 seconds'),
          )
          const wake = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId, limit: 20 }).pipe(
            Effect.map(runs => runs.find(run => run.runId.startsWith('wake-') && run.state !== 'running')),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: run => run !== undefined }),
            Effect.timeout('20 seconds'),
          )
          const record = yield* kernel.invoke(runsRecord, { runId: wake?.runId ?? '' })

          return { text, posted: JSON.stringify(yield* messagesOf(threadId)), wakeEntry: record.entries.find(entry => entry.name === 'external-wake') }
        }),
      )
      assert.strictEqual(outcome.text.split('noted the background result').length - 1, 1, 'the spool answer was posted once')
      // Owner 2026-12-20: the timeline shows what woke it, as a live wake turn does.
      assert.include(outcome.posted, '"kind":"agent.turn-trigger","data":{"source":"task","text":"background done"}')
      assert.deepInclude(outcome.wakeEntry?.data, { taskIds: ['task-1'] })
    }),
  )
})

/**
 * The account seam of a restart: it leases `leases` to an open request and, asked for one exact account, leases it while
 * `admits` names it and refuses it otherwise (spent, refused or disabled).
 */
const leasingOnly = (options: { readonly home: string; readonly leases: string; readonly admits: ReadonlyArray<string>; readonly pinned?: boolean }) =>
  definePlugin({
    id: 'test-claude-code-account',
    version: '1.0.0',
    operations: [agentExternalAccount],
    setup: Effect.succeed([
      contribute(agentExternalAccount).impl({
        name: 'claude-code-account',
        strength: 'normal',
        run: request => {
          const warm = request.warmAccount
          const preferred = !options.pinned && warm !== undefined && options.admits.includes(warm) ? warm : options.leases
          const account = request.requiredAccount ?? preferred
          if (request.requiredAccount !== undefined && !options.admits.includes(account))
            return Effect.fail(new ExternalAccountUnavailable({ agent: request.agent, message: `${account} is spent`, hint: 'Sign another account in.' }))
          return Effect.succeed({ account, environment: { CLAUDE_CONFIG_DIR: `${options.home}/${account}` } })
        },
      }),
    ]),
  })

/**
 * Two accounts, `claude-first` before `claude-second`, and the plans in `spent`: a spent account stops its running CLI, a
 * strict lease passes over it, and a session is carried from one profile to the other.
 */
const twoPlans = (home: string, spent: Ref.Ref<ReadonlySet<string>>) =>
  definePlugin({
    id: 'test-two-plans',
    version: '1.0.0',
    operations: [agentExternalAccount, agentExternalPlanCheck, agentExternalSessionCarry],
    setup: Effect.succeed([
      contribute(agentExternalAccount).impl({
        name: 'two-plans',
        run: request =>
          Effect.gen(function* () {
            const out = yield* Ref.get(spent)
            const allowed = request.requiredAccount === undefined ? ['claude-first', 'claude-second'] : [request.requiredAccount]
            const account = allowed.find(each => !request.exclude.includes(each) && !out.has(each))
            if (account === undefined) return yield* new ExternalAccountUnavailable({ agent: request.agent, message: 'spent', hint: 'Wait for the reset.' })

            return { account, environment: { CLAUDE_CONFIG_DIR: `${home}/${account}` } }
          }),
      }),
      contribute(agentExternalPlanCheck).impl({
        name: 'two-plans',
        run: request =>
          Effect.map(Ref.get(spent), out => ({
            stop: out.has(request.account) ? { message: `stopped on account ${request.account}: plan spent`, until: null } : null,
            nextCheckMs: 50,
          })),
      }),
      contribute(agentExternalSessionCarry).impl({ name: 'two-plans', run: () => Effect.succeed({ carried: true, detail: 'copied' }) }),
    ]),
  })

/** The run once it settled; its row may not exist yet. */
const settledRun = (runId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel
      .invoke(runsGet, { runId })
      .pipe(
        Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 200 }),
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: run => RunStates.isTerminal(run.state) }),
        Effect.timeout('20 seconds'),
      ),
  )

const openGate = (file: string) => Effect.flatMap(FileSystem.FileSystem, fs => fs.writeFileString(file, ''))

const timesIn = (text: string, part: string) => text.split(part).length - 1

/**
 * A warm turn on `claude-first` stopped because that plan was spent, after the CLI read its message: `next` is what runs
 * after it, on a session that holds the message. A `silent` one is a thread's second turn, stopped before it said anything.
 */
const planSpentMidTurn = <A, E>(
  options: { readonly quotaResume: boolean; readonly silent?: 'room' | 'no room' },
  next: (at: {
    readonly threadId: string
    readonly runId: string
    readonly reason: string
    readonly files: Effect.Success<ReturnType<typeof filesOf>>
    readonly spent: Ref.Ref<ReadonlySet<string>>
    readonly home: string
  }) => Effect.Effect<A, E, Kernel | Runtime | NodeServices.NodeServices>,
) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    yield* reapedAtEnd(dirs.home)
    const files = yield* filesOf(dirs)
    const spent = yield* Ref.make<ReadonlySet<string>>(new Set())
    const claude = yield* shim(dirs, 'warm', {
      FAKE_CLI_SPAWNS: files.spawns,
      FAKE_WARM_PROFILES: files.profiles,
      [options.silent !== undefined ? 'FAKE_WARM_START_GATE' : 'FAKE_WARM_GATE']: files.gate,
      FAKE_WARM_INPUTS: files.inputs,
      FAKE_WARM_HELD: files.inputs,
    })
    const outcome = yield* session(
      {
        ...dirs,
        mode: 'claude',
        keepers: true,
        claudeBinary: claude,
        runtimeOptions: { claudeSessions: true, quotaResume: options.quotaResume },
        plugins: [twoPlans(dirs.home, spent)],
      },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'a long job' })
        if (options.silent !== undefined) {
          yield* openGate(files.gate)
          yield* turn(thread.id, 'hello')
          yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.remove(files.gate))
        }
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'long job' }] })
        const { runId } = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
        yield* options.silent !== undefined
          ? spawnsOf(files.inputs).pipe(
              Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: lines => lines.length === 2 }),
              Effect.timeout('15 seconds'),
            )
          : messagesOf(thread.id).pipe(
              Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: messages => textOf(messages).includes('echo: long job') }),
              Effect.timeout('15 seconds'),
            )
        yield* Ref.set(spent, new Set(options.silent === 'no room' ? ['claude-first', 'claude-second'] : ['claude-first']))
        if (options.silent === 'room') {
          yield* spawnsOf(files.spawns).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: lines => lines.length === 2 }),
            Effect.timeout('15 seconds'),
          )
          yield* openGate(files.gate)
        }
        const stopped = yield* settledRun(runId)
        assert.strictEqual(stopped.state, options.silent === 'room' ? 'completed' : 'failed', stopped.reason ?? '')
        if (options.silent === undefined) assert.match(stopped.reason ?? '', /plan spent/u)
        const after = yield* next({ threadId: thread.id, runId, reason: stopped.reason ?? '', files, spent, home: dirs.home })

        return { after, said: textOf(yield* messagesOf(thread.id)), runs: yield* kernel.invoke(runsList, { threadId: thread.id, limit: 10 }) }
      }),
    )

    return { ...outcome, home: dirs.home, spawns: yield* spawnsOf(files.spawns), profiles: yield* spawnsOf(files.profiles) }
  })

// Claude drops a message its session already holds. A turn tried again sent the same message, and failed with "the resumed
// session already holds message" (runs 5867adfe and d8ab966a, 2026-12-24).
describe('a stopped turn tried again in a session that holds its message', () => {
  live('the follow-up of a spent plan asks the session to go on, on the next account', () =>
    Effect.gen(function* () {
      const outcome = yield* planSpentMidTurn({ quotaResume: true }, ({ runId, reason, files }) =>
        Effect.gen(function* () {
          assert.match(reason, /goes on by itself/u)
          yield* openGate(files.gate)

          return yield* settledRun(`quota-resume-1-${runId}`)
        }),
      )
      assert.strictEqual(outcome.after.state, 'completed', outcome.after.reason ?? '')
      assert.lengthOf(outcome.spawns, 2)
      assert.include(outcome.spawns[1] ?? '', '--resume warm-1')
      assert.deepStrictEqual(outcome.profiles, [`${outcome.home}/claude-first`, `${outcome.home}/claude-second`])
      assert.strictEqual(timesIn(outcome.said, 'echo: long job'), 1, 'the message was not answered a second time')
      assert.strictEqual(timesIn(outcome.said, `echo: ${heldContinuation}`), 1, 'the session was asked to go on once')
      assert.lengthOf(outcome.runs, 2, 'one stop starts one follow-up')
    }),
  )

  live('a follow-up whose CLI dies goes on once more in the same session', () =>
    Effect.gen(function* () {
      const host = yield* Host
      const outcome = yield* planSpentMidTurn({ quotaResume: true }, ({ threadId, runId, files }) =>
        Effect.gen(function* () {
          yield* messagesOf(threadId).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: messages => textOf(messages).includes(`echo: ${heldContinuation}`) }),
            Effect.timeout('15 seconds'),
          )
          const second = Number((yield* spawnsOf(files.spawns))[1]?.split(' ')[0])
          assert.isAbove(second, 1, 'the follow-up CLI wrote its pid')
          yield* host.signalGroup({ pid: second, signal: 'SIGKILL' })
          yield* openGate(files.gate)

          return yield* settledRun(`quota-resume-1-${runId}`)
        }),
      )
      assert.strictEqual(outcome.after.state, 'completed', outcome.after.reason ?? '')
      assert.lengthOf(outcome.spawns, 3)
      assert.include(outcome.spawns[2] ?? '', '--resume warm-1')
      assert.strictEqual(timesIn(outcome.said, 'echo: long job'), 1, 'the message was not answered a second time')
    }),
  )

  live('a retry asks the session to go on', () =>
    Effect.gen(function* () {
      const outcome = yield* planSpentMidTurn({ quotaResume: false }, ({ threadId, files, spent }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* Ref.set(spent, new Set())
          yield* openGate(files.gate)
          const again = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', retry: true, wait: true })

          return yield* kernel.invoke(runsGet, { runId: again.runId })
        }),
      )
      assert.strictEqual(outcome.after.state, 'completed', outcome.after.reason ?? '')
      assert.strictEqual(timesIn(outcome.said, 'echo: long job'), 1)
      assert.strictEqual(timesIn(outcome.said, `echo: ${heldContinuation}`), 1)
    }),
  )

  live('a turn stopped before it said anything asks its session to go on, on the next account of the same run', () =>
    Effect.gen(function* () {
      const outcome = yield* planSpentMidTurn({ quotaResume: false, silent: 'room' }, () => Effect.void)
      assert.deepStrictEqual(outcome.profiles, [`${outcome.home}/claude-first`, `${outcome.home}/claude-second`])
      assert.include(outcome.spawns[1] ?? '', '--resume warm-1')
      assert.strictEqual(timesIn(outcome.said, `echo: ${heldContinuation}`), 1, 'the session was asked to go on once')
      assert.lengthOf(outcome.runs, 2, 'the same run went on')
    }),
  )

  live('a new message is answered, and its turn does not fail over the older one the session holds', () =>
    Effect.gen(function* () {
      const outcome = yield* planSpentMidTurn({ quotaResume: false, silent: 'no room' }, ({ threadId, files, spent }) =>
        Effect.gen(function* () {
          yield* Ref.set(spent, new Set())
          yield* openGate(files.gate)

          return yield* turn(threadId, 'go on please')
        }),
      )
      assert.strictEqual(outcome.after.state, 'completed', outcome.after.reason ?? '')
      assert.strictEqual(timesIn(outcome.said, 'echo: go on please'), 1)
      assert.strictEqual(timesIn(outcome.said, 'echo: long job'), 0, 'the CLI drops the message it holds')
    }),
  )
})

/**
 * The turn that took a thread's unread message after a restart: the one just asked for, or the one the server's own
 * recovery pass started a moment earlier, which the asked turn joins.
 */
const takenTurn = Effect.fn('the turn that took the message')(function* (input: { readonly threadId: string; readonly ended: string }) {
  const kernel = yield* Kernel
  const taken = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId: input.threadId, limit: 20 }).pipe(
    Effect.map(runs => runs.find(run => run.runId !== input.ended && ClaudeSessions.turnOf(run.runId) !== undefined)?.runId),
    Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: runId => runId !== undefined }),
    Effect.timeout('15 seconds'),
  )

  return taken ?? (yield* Effect.die('no turn took the message'))
})

/** A run once it is over: a turn that joined another may answer before that one ends. */
const overRun = Effect.fn('the run once it is over')(function* (runId: string) {
  const kernel = yield* Kernel

  return yield* kernel
    .invoke(runsGet, { runId })
    .pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: run => RunStates.isTerminal(run.state) }), Effect.timeout('15 seconds'))
})

/**
 * A warm session on `claude-first` whose run a restart ended, then a second message whose turn leases `claude-second`
 * while the seam still leases `claude-first` only if `admits` names it.
 */
const afterRestart = (admits: ReadonlyArray<string>, pinned = false) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    yield* reapedAtEnd(dirs.home)
    const fs = yield* FileSystem.FileSystem
    const files = yield* filesOf(dirs)
    const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate })
    const leasing = (account: string, admitted: ReadonlyArray<string>) => ({
      ...dirs,
      mode: 'claude' as const,
      keepers: true,
      claudeBinary: claude,
      runtimeOptions: { claudeSessions: true },
      plugins: [leasingOnly({ home: dirs.home, leases: account, admits: admitted, pinned })],
    })
    const crashed = yield* session(leasing('claude-first', ['claude-first']), serverDiesMidTurn('drift', 'first message'))
    // The turn is named before its keeper has started the CLI: the first claude is running before the restart is played.
    yield* spawnsOf(files.spawns).pipe(
      Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: spawns => spawns.length === 1 }),
      Effect.timeout('15 seconds'),
    )
    const after = yield* session(
      leasing('claude-second', admits),
      Effect.gen(function* () {
        const kernel = yield* Kernel
        // A restart onto new plugins fails the stranded run (pin drift) without its drive: the session keeper and its
        // CLI, still answering it, are left running. Force-cancelling it here ends the run the same way.
        yield* kernel.invoke(runsStop, { runId: crashed.runId, force: true })
        yield* kernel.invoke(messagesSend, { thread: crashed.threadId, parts: [{ _tag: 'Text', text: 'second message' }] })
        const next = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: crashed.threadId, agent: 'claude-code', wait: true }))
        const runId = yield* takenTurn({ threadId: crashed.threadId, ended: crashed.runId })
        yield* fs.writeFileString(files.gate, '')
        yield* Fiber.join(next)
        const run = yield* overRun(runId)
        const usage = yield* kernel
          .invoke(usageReport, { groupBy: 'account' })
          .pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: report => report.groups.length > 0 }), Effect.timeout('15 seconds'))

        return { run, accounts: usage.groups.map(group => group.key) }
      }),
    )
    const names = yield* sessionsOf(dirs.home)
    const keepers = yield* Effect.forEach(names, name => KeeperClient.find({ home: dirs.home, runId: name.replace(/\.json$/, '') }))

    return { ...after, keepers: keepers.flatMap(record => (Option.isSome(record) ? [record.value.account] : [])), names, spawns: yield* spawnsOf(files.spawns) }
  })

describe('a warm Claude Code session whose run a restart ended', () => {
  live('the next turn, leased on another account, joins the live session and is counted on its account: one keeper, one claude', () =>
    Effect.gen(function* () {
      const after = yield* afterRestart(['claude-first'])
      assert.strictEqual(after.run.state, 'completed', after.run.reason ?? '')
      assert.deepStrictEqual(after.keepers, ['claude-first'], `one keeper on the thread's session: ${after.names.join(', ')}`)
      assert.lengthOf(after.spawns, 1, 'one claude answered both runs')
      assert.notInclude(after.accounts, 'claude-second', 'the joined turn is counted on the account its session runs on')
    }),
  )

  live('a thread pin wins over a still usable live session on another account', () =>
    Effect.gen(function* () {
      const after = yield* afterRestart(['claude-first', 'claude-second'], true)
      assert.strictEqual(after.run.state, 'completed', after.run.reason ?? '')
      assert.deepStrictEqual(after.keepers, ['claude-second'])
      assert.include(after.accounts, 'claude-second')
    }),
  )

  live('a live session whose account is now refused makes way for a fresh one on the leased account: still one keeper', () =>
    Effect.gen(function* () {
      const after = yield* afterRestart([])
      assert.strictEqual(after.run.state, 'completed', after.run.reason ?? '')
      assert.deepStrictEqual(after.keepers, ['claude-second'], `one keeper, on the leased account: ${after.names.join(', ')}`)
      assert.lengthOf(after.spawns, 2, 'the refused session was stopped and one fresh claude answered')
      assert.include(after.accounts, 'claude-second')
    }),
  )
})

/** The session markers a thread holds. */
const sessionMarkerCount = (thread: string) =>
  Effect.map(messagesOf(thread), messages => partsOf(messages).filter(part => part._tag === 'Extension' && part.kind === sessionMarkerKind).length)

/** The skill-names flag of each session marker a thread holds, in order: false for a marker that says none. */
const skillNamesOfMarkers = (thread: string) =>
  Effect.map(messagesOf(thread), messages =>
    partsOf(messages).flatMap(part =>
      part._tag === 'Extension' && part.kind === sessionMarkerKind
        ? [
            Option.getOrElse(
              Option.map(
                Schema.decodeUnknownOption(Schema.Struct({ skillNamesOnly: Schema.optional(Schema.Boolean) }))(part.data),
                marker => marker.skillNamesOnly === true,
              ),
              () => false,
            ),
          ]
        : [],
    ),
  )

/** Stops the keepers of a home and waits until their CLIs are gone: the restart lost the keeper and its session. */
const keepersStopped = (home: string) =>
  Effect.gen(function* () {
    const names = yield* sessionsOf(home)
    yield* Effect.forEach(
      names,
      name =>
        Effect.gen(function* () {
          const record = yield* KeeperClient.find({ home, runId: name.replace(/\.json$/, '') })
          if (Option.isNone(record)) return
          yield* KeeperClient.stop(record.value).pipe(Effect.timeout('15 seconds'), Effect.ignore)
          yield* KeeperClient.waitLeft(record.value)
        }),
      { discard: true },
    )
  })

describe('a restart in the middle of a turn that opened a fresh session', () => {
  live('the replayed turn joins the live keeper and writes no second session marker', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const crashed = yield* session(options, serverDiesMidTurn('fresh turn, live keeper', 'first message', true))
      yield* spawnsOf(files.spawns).pipe(
        Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: spawns => spawns.length === 1 }),
        Effect.timeout('15 seconds'),
      )
      const replayed = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* openGate(files.gate)
          const run = yield* kernel.invoke(runsResume, { runId: crashed.runId })

          return { run, markers: yield* sessionMarkerCount(crashed.threadId) }
        }),
      )
      assert.strictEqual(replayed.run.state, 'completed', replayed.run.reason ?? '')
      assert.strictEqual(replayed.markers, 1, 'the fresh turn’s one marker: the replayed turn wrote no second one')
      assert.lengthOf(yield* spawnsOf(files.spawns), 1, 'one claude answered both drives')
    }),
  )

  /**
   * A fresh turn the restart cut, its keeper and CLI then stopped, and the replay: the session resumes on a new launch. The
   * cut comes before the session's marker (`markedFirst` false) or after it (true).
   */
  const lostKeeperReplay = (title: string, markedFirst: boolean) =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const crashed = yield* session(options, serverDiesMidTurn(title, 'first message', true, markedFirst))
      yield* spawnsOf(files.spawns).pipe(
        Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: spawns => spawns.length === 1 }),
        Effect.timeout('15 seconds'),
      )
      const replayed = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* keepersStopped(dirs.home)
          yield* openGate(files.gate)
          const run = yield* kernel.invoke(runsResume, { runId: crashed.runId })

          return { run, flags: yield* skillNamesOfMarkers(crashed.threadId) }
        }),
      )
      assert.strictEqual(replayed.run.state, 'completed', replayed.run.reason ?? '')
      const starts = yield* spawnsOf(files.spawns)
      assert.lengthOf(starts, 2, 'the replay launched one claude for the session its lost keeper held')
      assert.include(starts[1] ?? '', '--resume warm-1', 'the new launch resumes the session')
      assert.include(starts[1] ?? '', 'skillOverrides', 'the resumed launch keeps the skill names the session was opened with')
      assert.isNotEmpty(replayed.flags, 'the thread holds a session marker')
      assert.isTrue(replayed.flags.every(Boolean), 'every marker of the thread says the skill names are on')
    })

  live('a lost keeper before its session wrote a marker: the replay resumes it on a new launch that lists the skills by name', () =>
    lostKeeperReplay('fresh turn, lost keeper', false),
  )

  live('a lost keeper after its session wrote a marker: the replay resumes it on a new launch that lists the skills by name', () =>
    lostKeeperReplay('fresh turn, marked', true),
  )
})

/** A warm fake for a scratch home and the boot options of a server that prunes Claude Code's unused tools or not: its argv, so its keeper id. */
const driftingLaunch = Effect.gen(function* () {
  const dirs = yield* scratch
  yield* reapedAtEnd(dirs.home)
  const files = yield* filesOf(dirs)
  const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate })
  const launching = (claudePruneTools: boolean) => ({
    ...dirs,
    mode: 'claude' as const,
    keepers: true,
    claudeBinary: claude,
    runtimeOptions: { claudeSessions: true, claudePruneTools },
  })
  const liveKeepers = Effect.gen(function* () {
    const names = yield* sessionsOf(dirs.home)
    const found = yield* Effect.forEach(names, name => KeeperClient.find({ home: dirs.home, runId: name.replace(/\.json$/, '') }))

    return { names, live: found.filter(Option.isSome).length }
  })

  return { dirs, files, launching, liveKeepers }
})

describe('a warm Claude Code session that outlived its server, under a server whose launch differs', () => {
  // Incident 2026-12-18: a restarted serve hashed the same thread's launch into another keeper id (the account had left the
  // hash), missed the keeper its predecessor left and started a second `claude --resume` on the same session and workspace.
  live('a session still answering is re-adopted by the next turn: one keeper, one claude', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const setup = yield* driftingLaunch
      const crashed = yield* session(setup.launching(true), serverDiesMidTurn('drift', 'first message'))
      yield* spawnsOf(setup.files.spawns).pipe(
        Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: spawns => spawns.length === 1 }),
        Effect.timeout('15 seconds'),
      )
      const run = yield* session(
        setup.launching(false),
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(runsStop, { runId: crashed.runId, force: true })
          yield* kernel.invoke(messagesSend, { thread: crashed.threadId, parts: [{ _tag: 'Text', text: 'second message' }] })
          const next = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: crashed.threadId, agent: 'claude-code', wait: true }))
          const runId = yield* takenTurn({ threadId: crashed.threadId, ended: crashed.runId })
          yield* fs.writeFileString(setup.files.gate, '')
          yield* Fiber.join(next)

          return yield* overRun(runId)
        }),
      )
      const keepers = yield* setup.liveKeepers
      assert.strictEqual(run.state, 'completed', run.reason ?? '')
      assert.strictEqual(keepers.live, 1, `one live keeper on the thread: ${keepers.names.join(', ')}`)
      assert.lengthOf(yield* spawnsOf(setup.files.spawns), 1, 'one claude answered both runs')
    }),
  )

  live('an idle session makes way for one on the new launch: still one keeper', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const setup = yield* driftingLaunch
      yield* fs.writeFileString(setup.files.gate, '')
      const first = yield* session(
        setup.launching(true),
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'idle drift' })

          return { threadId: thread.id, run: yield* turn(thread.id, 'first message') }
        }),
      )
      assert.strictEqual(first.run.state, 'completed', first.run.reason ?? '')
      const second = yield* session(setup.launching(false), turn(first.threadId, 'second message'))
      const keepers = yield* setup.liveKeepers
      assert.strictEqual(second.state, 'completed', second.reason ?? '')
      assert.strictEqual(keepers.live, 1, `one live keeper on the thread: ${keepers.names.join(', ')}`)
      assert.lengthOf(yield* spawnsOf(setup.files.spawns), 2, 'the idle session was stopped and one claude on the new launch answered')
    }),
  )
})

describe('a turn on a warm Claude Code session that printed earlier turns', () => {
  // Heap of serve 16131 (2026-12-18): a warm turn's frame kept every line its session's spool held until the turn ended,
  // 10 MB over two live turns and growing with each session's length.
  live("keeps none of the session's earlier lines while it runs", () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const gate = path.join(path.dirname(dirs.home), 'gate')
      const snapshot = path.join(path.dirname(dirs.home), 'turn.heapsnapshot')
      const marker = 'earlier-line-7f3a9c'
      yield* fs.writeFileString(gate, '')
      const claude = yield* shim(dirs, 'warm', { FAKE_WARM_GATE: gate })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'spool held' })
          const first = yield* turn(thread.id, marker)
          assert.strictEqual(first.state, 'completed', first.reason ?? '')
          yield* fs.remove(gate)
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'held second turn' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
          yield* Effect.sync(() => ClaudeSessions.turnOf(run.runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: each => each !== undefined }),
            Effect.timeout('15 seconds'),
          )
          yield* Effect.sync(() => writeHeapSnapshot(snapshot))
          // The CLI's raw lines are JSON objects; the thread's own copy of the first answer is a message part, not one.
          const heap = yield* fs.readFileString(snapshot)
          yield* fs.remove(snapshot)
          const rawLines = heap.split(/",\s*"/).filter(text => text.startsWith('{\\"type\\":') && text.includes(marker))
          yield* fs.writeFileString(gate, '')
          const settled = yield* kernel
            .invoke(runsGet, { runId: run.runId })
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: detail => detail.state === 'completed' || detail.state === 'failed' }),
              Effect.timeout('20 seconds'),
            )
          assert.strictEqual(settled.state, 'completed', settled.reason ?? '')
          assert.deepStrictEqual(
            rawLines.map(text => text.slice(0, 40)),
            [],
            'the running turn holds no line its session printed before it',
          )
        }),
      )
    }),
  )
})
