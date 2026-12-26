import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentInterrupt, agentRun } from '@notrecode/agent-loop'
import type { ApprovalGrant } from '@notrecode/kernel/approval'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { ProposedChange } from '@notrecode/kernel/errors'
import { CardApprovals } from '@notrecode/mcp/card-approvals'
import { runsApprove, runsGet, runsReject, runsWatch } from '@notrecode/runs'
import { approvalsPlugin } from '@notrecode/tools-core'
import { Deferred, Effect, Fiber, FileSystem, Path, Schedule, type Scope, Stream } from 'effect'
import { scratch, session, threadWith } from './harness.ts'

/**
 * A NOTREcode call a Codex or Claude Code turn made over MCP that needs a person, from the parked call to the card and
 * back. The test plays the MCP server (`CardApprovals.approve`, whose own side is
 * `plugins/mcp/test/card-approvals.test.ts`); the fake CLI passes the call's form on, as the real one does.
 */
type Cli = 'codex' | 'claude-code'

const call = { operationId: 'notes.add', input: { text: 'my note' }, shown: { text: 'my note' }, reason: 'presets need a person' }

const change: ProposedChange = {
  title: 'Add a note',
  target: 'notes:my-note',
  stamp: 'my note',
  rows: [{ label: 'Text', now: 'Does not exist', after: 'my note' }],
  notes: [],
}

const byAnAgent = withInvocation({ participant: { id: 'agent:other', kind: 'agent' }, scope: {}, correlationId: 'by-an-agent' })

interface Parked {
  readonly runId: string
  readonly threadId: string
  /** The grant the call got, once the program answered or the turn ended. */
  readonly grant: Effect.Effect<ApprovalGrant | undefined>
  /** The turn makes the call once more, for another version of the same change. */
  readonly again: (change: ProposedChange) => Effect.Effect<ApprovalGrant | undefined, unknown>
  /** What the program was told last, as it wrote it down. */
  readonly answer: Effect.Effect<object, unknown>
}

const stateOf = Effect.fn('state of')(function* (runId: string, state: string) {
  const kernel = yield* Kernel
  yield* kernel.stream(runsWatch, { runId }).pipe(
    Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === state),
    Stream.take(1),
    Stream.runDrain,
  )
})

/** One turn of `cli` whose call waits on the run's card, handed to `use`; the turn ends afterwards. */
const parkedTurn = (cli: Cli, use: (parked: Parked) => Effect.Effect<void, unknown, Kernel>, asks?: ProposedChange) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const fixture = yield* path.fromFileUrl(new URL('./fixtures/codex-app-server/fake-app-server.mjs', import.meta.url))
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-parked-call-' })
    const answerFile = path.join(directory, 'answer')
    // Asked again and again: a second answer can be written before a watcher of the directory is ready.
    const answered = fs.exists(answerFile).pipe(Effect.repeat({ until: exists => exists, schedule: Schedule.spaced('10 millis') }), Effect.asVoid, Effect.orDie)
    const parks = `--fake-parked-call=${directory}`
    yield* session(
      {
        ...dirs,
        plugins: [approvalsPlugin({ defaultMode: 'ask' })],
        ...(cli === 'claude-code'
          ? { mode: 'claude' as const, claudeArgs: [parks] }
          : {
              mode: 'protocols' as const,
              providers: [
                { definition: { id: 'codex', description: 'Codex.', protocol: 'codex', binary: process.execPath, args: [fixture, parks] }, protocols: [] },
              ],
            }),
      },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const threadId = yield* threadWith('make a preset')
        const told = yield* Deferred.make<void>()
        const ask = (id: string) =>
          Effect.andThen(Effect.orDie(fs.writeFileString(path.join(directory, 'call'), id)), Effect.andThen(Deferred.succeed(told, undefined), answered))
        const { runId } = yield* kernel.invoke(agentRun, { threadId, agent: cli })
        // A call finds its turn only once the turn listens, which no event says.
        const approved = yield* Effect.forkChild(
          CardApprovals.approve({ threadId, call: Effect.succeed({ ...call, ...(asks === undefined ? {} : { change: asks }) }), ask }).pipe(
            Effect.repeat({ while: grant => grant === undefined && !Deferred.isDoneUnsafe(told), schedule: Schedule.spaced('10 millis') }),
          ),
        )
        yield* stateOf(runId, 'waitingApproval')
        yield* use({
          runId,
          threadId,
          grant: Fiber.join(approved),
          again: other => Effect.andThen(fs.remove(answerFile), CardApprovals.approve({ threadId, call: Effect.succeed({ ...call, change: other }), ask })),
          answer: Effect.map(fs.readFileString(answerFile), text => JSON.parse(text)),
        })
        yield* fs.writeFileString(path.join(directory, 'end'), '')
      }),
    )
  })

/** Each case boots a runtime and one fake CLI process. */
const live = (name: string, test: Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(test).pipe(Effect.provide(NodeServices.layer)), 20_000)

describe.each<Cli>(['codex', 'claude-code'])('a call a %s turn made over MCP that needs a person', cli => {
  live(
    'is shown on the run\u2019s card, and a person\u2019s yes covers that call with that input',
    parkedTurn(cli, ({ runId, grant, answer }) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const { pendingApproval } = yield* kernel.invoke(runsGet, { runId })
        assert.deepInclude(pendingApproval?.request ?? {}, { tool: 'notes.add', agent: cli, once: true })
        // The run keeps no arguments: the card's sentence is where the person reads them.
        assert.strictEqual(pendingApproval?.reason, `${cli} wants to run notes.add — {"text":"my note"} · presets need a person`)

        yield* kernel.invoke(runsApprove, { runId, approval: pendingApproval?.key ?? '' })
        const granted = yield* grant
        assert.strictEqual(granted?.operationId, 'notes.add')
        assert.strictEqual(granted?.input, '{"text":"my note"}')
        assert.deepInclude(yield* answer, { action: 'accept' })
      }),
    ),
  )

  live(
    'stays waiting when an agent answers it, and is refused when the person rejects it',
    parkedTurn(cli, ({ runId, grant, answer }) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const refused = yield* kernel.invoke(runsApprove, { runId }).pipe(byAnAgent, Effect.flip)
        assert.strictEqual(refused._tag, 'OperationDenied')
        assert.strictEqual((yield* kernel.invoke(runsGet, { runId })).state, 'waitingApproval')

        yield* kernel.invoke(runsReject, { runId })
        assert.isUndefined(yield* grant)
        assert.deepInclude(yield* answer, { action: 'decline' })
      }),
    ),
  )

  live(
    'that would change something shows the change, and after a no the same change is not asked for again',
    parkedTurn(
      cli,
      ({ runId, grant, answer, again }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const { pendingApproval } = yield* kernel.invoke(runsGet, { runId })
          assert.deepStrictEqual(pendingApproval?.request?.change, change)
          assert.strictEqual(pendingApproval?.reason.split('\n')[0], `${cli} asks: Add a note`)
          yield* kernel.invoke(runsReject, { runId })
          assert.isUndefined(yield* grant)
          assert.isUndefined(yield* again({ ...change, stamp: 'other text' }))
          assert.deepInclude(yield* answer, { action: 'decline' }, 'answered at once, without a second card')
          assert.notStrictEqual((yield* kernel.invoke(runsGet, { runId })).state, 'waitingApproval')
        }),
      change,
    ),
  )

  live(
    'hands on a yes for the change the card showed, and for no other',
    parkedTurn(
      cli,
      ({ runId, grant }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(runsApprove, { runId, remember: 'thread' })
          assert.strictEqual((yield* grant)?.change, JSON.stringify([change.target, change.stamp]))
        }),
      change,
    ),
  )

  live(
    'gets no approval once its turn is stopped',
    parkedTurn(cli, ({ runId, threadId, grant }) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* kernel.invoke(agentInterrupt, { runId })
        assert.isUndefined(yield* grant)
        yield* stateOf(runId, 'cancelled')
        // The run is over a moment before its program is: a call made in between ends with the turn, without a grant.
        assert.isUndefined(yield* CardApprovals.approve({ threadId, call: Effect.succeed(call), ask: () => Effect.never }))
      }),
    ),
  )
})
