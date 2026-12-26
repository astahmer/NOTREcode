import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { AgentLoopFailure, agentRun } from '@notrecode/agent-loop/contracts'
import { agentQueueAdd } from '@notrecode/agent-loop/queue'
import { delegationPlugin } from '@notrecode/delegation'
import { agentDelegate } from '@notrecode/delegation/contracts'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { runsList, runsStart } from '@notrecode/runs'
import type { RunSummary } from '@notrecode/runs/contracts'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { drainGateContribution } from '@notrecode/runtime-contracts/serve-restart'
import { HostLifetime } from '@notrecode/runtime-contracts/services'
import { messagesWatch, threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { triggersPlugin, triggersRun } from '@notrecode/triggers'
import { Clock, Effect, Option, Ref, Schedule, Schema, type Scope, Stream } from 'effect'
import { oneSpentProgram } from '../../agent-runtimes/test/one-spent-program.ts'
import { configSet } from '../../agent-runtimes/test/thread-settings.ts'
import { threadsHandoff } from '../../handoff/src/index.ts'
import { messagesOf, scratch, session, textsOf } from '../../handoff/test/harness.ts'

/** Boots the whole distribution and starts the fake Claude Code and Codex CLIs up to six times: the claim is cross-process. */
const timeout = 40_000

const notice = 'Subagents stopped by a spent limit'

const turnsOf = (threadId: string) => Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(runsList, { threadId, limit: 50 }))

const eventually = <A, E, R>(read: Effect.Effect<A, E, R>, until: (value: A) => boolean) =>
  read.pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until }), Effect.timeout('20 seconds'))

const parked = (run: RunSummary) => run.state === 'waiting' && run.kind === 'agent.external.claude-code'

const noticeOf = (threadId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel

    return yield* kernel.stream(messagesWatch, { thread: threadId }).pipe(
      Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
      Stream.flatMap(message => Stream.fromIterable(textsOf([message]))),
      Stream.filter(text => text.startsWith(notice)),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
      Effect.timeout('20 seconds'),
    )
  })

interface Fixture {
  readonly parent: string
  /** The children in task order, each parked on the reset of its spent program. */
  readonly children: ReadonlyArray<string>
  /** The limit sweep sees nothing before this, so every child is stopped by its first look. */
  readonly look: Effect.Effect<void>
}

const boot = (
  options: {
    readonly goesOnWith: ReadonlyArray<string>
    readonly tasks: ReadonlyArray<string>
    readonly plugins?: ReadonlyArray<Plugin>
    /** Default `off`: these tests count the moves, and the fake Codex ends every turn on a command it just ran. */
    readonly advice?: 'off' | 'stopped' | 'decide'
  },
  use: (fixture: Fixture) => Effect.Effect<void, unknown, Kernel | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const looking = yield* Ref.make(false)
    const resetAt = (yield* Clock.currentTimeMillis) + 3_600_000
    const blind = definePlugin({
      id: 'fixture-blind-sweep',
      version: '1.0.0',
      operations: [runsList],
      setup: Effect.succeed([
        contribute(runsList).around({
          name: 'blind',
          wrap: next => input =>
            Effect.gen(function* () {
              const { correlationId } = yield* CurrentInvocation
              if (correlationId === 'delegation-limit-resume' && !(yield* Ref.get(looking))) return []

              return yield* next(input)
            }),
        }),
      ]),
    })
    yield* session(
      {
        home: dirs.home,
        script: () => ({ text: ['noted'] }),
        external: { fakeCli: dirs.fakeCli, workspace: dirs.workspace, quotaResume: true },
        without: ['triggers', 'delegation', 'ai-accounts', 'agent-runtimes'],
        plugins: [
          triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }),
          delegationPlugin({
            limitResume: { checkEveryMillis: 50 },
            goesOnWith: options.goesOnWith,
            stagger: { maxWaitMs: 50 },
            handbackAdvice: options.advice ?? 'off',
          }),
          oneSpentProgram({ profiles: `${dirs.home}/profiles`, resetAt }),
          blind,
          ...(options.plugins ?? []),
        ],
      },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
        const parent = yield* kernel.invoke(threadsCreate, { title: 'fruit inventory' })
        const invocation = yield* CurrentInvocation
        const [first, ...rest] = options.tasks.map(task => ({ task, title: task, agent: 'claude-code', model: 'claude-code/sonnet' }))
        if (first === undefined) return
        const { children } = yield* kernel
          .invoke(agentDelegate, { threadId: parent.id, tasks: [first, ...rest] })
          .pipe(Effect.provideService(CurrentInvocation, { ...invocation, participant: { id: 'agent:default', kind: 'agent' }, scope: { thread: parent.id } }))
        yield* Effect.forEach(children, child => eventually(turnsOf(child.threadId), runs => runs.some(parked)), { concurrency: 'unbounded' })
        yield* use({ parent: parent.id, children: children.map(child => child.threadId), look: Ref.set(looking, true) })
      }),
    )
  })

const live = (name: string, test: Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test, NodeServices.layer)), timeout)

const said = (threadId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel

    return textsOf((yield* messagesOf(kernel, threadId)).filter(message => message.author.id === 'agent:codex'))
  })

describe('children whose program has no account with room', () => {
  live(
    'go on with the next program one after another, once each, and their coordinator reads one message',
    Effect.gen(function* () {
      const starting = yield* Ref.make({ now: 0, most: 0 })
      const counted = definePlugin({
        id: 'fixture-counted-moves',
        version: '1.0.0',
        operations: [threadsHandoff],
        setup: Effect.succeed([
          contribute(threadsHandoff).around({
            name: 'count',
            wrap: next => input =>
              Effect.acquireUseRelease(
                Ref.update(starting, ({ now, most }) => ({ now: now + 1, most: Math.max(most, now + 1) })),
                () => next(input),
                () => Ref.update(starting, ({ now, most }) => ({ now: now - 1, most })),
              ),
          }),
        ]),
      })
      yield* boot({ goesOnWith: ['codex/gpt-5'], tasks: ['count apples', 'count pears'], plugins: [counted] }, ({ parent, children, look }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [apples = '', pears = ''] = children
          const before = yield* kernel.invoke(threadsGet, { thread: apples })
          yield* kernel.invoke(configSet, { key: 'approvals.mode', scope: 'thread', thread: apples, value: 'ask' })
          yield* kernel.invoke(agentQueueAdd, { threadId: apples, text: 'then the plums' })
          yield* kernel.invoke(agentQueueAdd, { threadId: apples, text: 'then the figs' })
          yield* look

          const told = yield* noticeOf(parent)
          assert.include(told, `${notice} (2 went on elsewhere):`)
          assert.include(told, apples)
          assert.include(told, pears)
          assert.include(told, 'it goes on with codex/gpt-5')

          yield* eventually(said(apples), texts => texts.some(text => text.includes('then the figs')))
          yield* eventually(said(pears), texts => texts.length > 0)
          for (const child of children) {
            const runs = yield* turnsOf(child)
            assert.deepStrictEqual(runs.filter(run => run.state === 'waiting').length, 0, 'no turn of the program before waits for its reset')
            assert.strictEqual((yield* said(child)).filter(text => text.includes('Its last turn was cut off')).length > 0, true)
          }
          assert.strictEqual((yield* turnsOf(pears)).filter(run => run.kind === 'agent.external.codex').length, 1, 'the cut-off order runs once')
          const answers = (yield* said(apples)).join('\n')
          assert.isBelow(answers.indexOf('then the plums'), answers.indexOf('then the figs'), 'what waited goes out in its order')
          assert.isBelow(answers.indexOf('count apples'), answers.indexOf('then the plums'))

          const after = yield* kernel.invoke(threadsGet, { thread: apples })
          assert.deepStrictEqual({ ...after, updatedAt: 0 }, { ...before, updatedAt: 0 }, 'the same thread, project and folder')
          const mode = yield* kernel.invoke(configResolve, { key: 'approvals.mode', threadId: apples })
          assert.deepInclude(mode, { value: 'ask', source: 'thread' }, 'its own approval mode')
          assert.strictEqual((yield* Ref.get(starting)).most, 1, 'never two moves at once')
          const notices = textsOf(yield* messagesOf(kernel, parent)).filter(text => text.startsWith(notice))
          assert.strictEqual(notices.length, 1)
        }),
      )
    }),
  )

  /**
   * The behaviour the tests above keep out of their counting, kept honest here: with the installation's default advice, a
   * child whose turn ended on a tool call broke off without an answer, and is started again once — never twice — so half
   * its work is not left undone.
   */
  live(
    'a moved child that ended on a tool call is resumed once, and its coordinator reads one report',
    boot({ goesOnWith: ['codex/gpt-5'], tasks: ['count apples'], advice: 'stopped' }, ({ parent, children, look }) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const [apples = ''] = children
        yield* look
        // The move, then the one resume its stopped ending earns; a third would be the child's order done twice.
        // The move, then the one resume its stopped ending earns; a third turn would be the child's order done twice.
        yield* eventually(turnsOf(apples), runs => runs.filter(run => run.kind === 'agent.external.codex').length >= 2)
        const answered = () =>
          Effect.map(messagesOf(kernel, parent), messages => textsOf(messages).filter(text => text.startsWith('Subagent result (1 reported)')))
        yield* eventually(answered(), found => found.length > 0)
        assert.strictEqual((yield* turnsOf(apples)).filter(run => run.kind === 'agent.external.codex').length, 2, 'the move and one resume, never a second')
        const nudges = textsOf(yield* messagesOf(kernel, apples)).filter(text => text.startsWith('Your turn ended on a tool call'))
        assert.strictEqual(nudges.length, 1, 'one nudge, not two')
        // The announcement and the resume notice say nothing was reported; only one message carries the answer.
        assert.strictEqual(
          textsOf(yield* messagesOf(kernel, parent)).filter(text => text.startsWith('Subagent result (1 reported)')).length,
          1,
          'its answer is reported once',
        )
      }),
    ),
  )

  live(
    'without a list, what a person picked stays and the other names the command that moves it while it waits',
    boot({ goesOnWith: [], tasks: ['count apples', 'count pears'] }, ({ parent, children, look }) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const [apples = '', pears = ''] = children
        const value = { model: 'claude-code/sonnet', account: 'exhausted', effort: null, pickedBy: 'person' }
        yield* kernel.invoke(configSet, { key: 'agent-loop.modelRoute', scope: 'thread', thread: apples, value })
        yield* look

        const told = yield* noticeOf(parent)
        assert.include(told, '(2 wait)')
        assert.include(told, 'A person picked its account or model')
        assert.include(told, `notre threads handoff ${pears} --agent codex --mode continue`)
        assert.notInclude(told, `notre threads handoff ${apples}`)
        assert.isTrue((yield* turnsOf(apples)).some(parked))
        assert.isTrue((yield* turnsOf(pears)).some(parked))

        const command = /`threads\.handoff` with `(\{.*\})`/u.exec(told)?.[1] ?? ''
        const input = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(threadsHandoff.input))(command)
        yield* kernel.invoke(threadsHandoff, input)
        yield* eventually(said(pears), texts => texts.length > 0)
        assert.isFalse((yield* turnsOf(pears)).some(parked), 'the turn that waited is not left behind')
        assert.isTrue((yield* turnsOf(apples)).some(parked))
      }),
    ),
  )

  live(
    'a move whose turn does not start leaves the child waiting, and its coordinator reads why',
    boot(
      {
        goesOnWith: ['codex/gpt-5'],
        tasks: ['count apples'],
        plugins: [
          definePlugin({
            id: 'fixture-refused-start',
            version: '1.0.0',
            operations: [agentRun],
            setup: Effect.succeed([
              contribute(agentRun).around({
                name: 'refuse codex',
                wrap: next => input =>
                  input.agent === 'codex' ? Effect.fail(new AgentLoopFailure({ message: 'codex is not signed in', hint: 'Sign it in.' })) : next(input),
              }),
            ]),
          }),
        ],
      },
      ({ parent, children, look }) =>
        Effect.gen(function* () {
          const [apples = ''] = children
          yield* look
          const told = yield* noticeOf(parent)
          assert.include(told, '(1 waits)')
          assert.include(told, 'codex is not signed in')
          assert.include(told, 'It waits as before')
          assert.include(told, `notre threads handoff ${apples} --agent codex --model gpt-5 --mode continue`)
          const runs = yield* turnsOf(apples)
          assert.isTrue(runs.some(parked))
          assert.isFalse(runs.some(run => run.kind === 'agent.external.codex'))
        }),
    ),
  )

  // 2026-12-26: the server on its way out claimed a stopped child, was refused its turn, and the next server left it alone.
  live(
    'a move refused because the server hands over is made by the next sweep that may start turns',
    Effect.gen(function* () {
      const gone = yield* Ref.make(false)
      const refused = yield* Ref.make(0)
      const [gatePlugin = '', gateName = ''] = drainGateContribution.split('/')
      const handsOver = definePlugin({
        id: gatePlugin,
        version: '1.0.0',
        operations: [threadsHandoff, runsStart],
        setup: Effect.succeed([
          contribute(threadsHandoff).around({
            name: 'port taken meanwhile',
            wrap: next => input => Effect.flatMap(Ref.get(refused), count => Effect.andThen(count === 0 ? Ref.set(gone, true) : Effect.void, next(input))),
          }),
          contribute(runsStart).admit({
            name: gateName,
            guard: () =>
              Effect.gen(function* () {
                if (!(yield* Ref.get(gone))) return Verdict.allow
                yield* Ref.update(refused, count => count + 1)

                return Verdict.deny('this server handed its port over')
              }),
          }),
        ]),
      })
      yield* boot({ goesOnWith: ['codex/gpt-5'], tasks: ['count apples'], plugins: [handsOver] }, ({ children, look }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [apples = ''] = children
          yield* look
          const stayed = yield* eventually(
            Effect.map(messagesOf(kernel, apples), messages => textsOf(messages).find(text => text.startsWith('The handoff did not happen'))),
            text => text !== undefined,
          )
          assert.include(stayed, `refused by ${drainGateContribution}: this server handed its port over. Next: `)
          assert.isFalse((yield* turnsOf(apples)).some(run => run.kind === 'agent.external.codex'))
          yield* Ref.set(gone, false)
          yield* eventually(turnsOf(apples), runs => runs.some(run => run.kind === 'agent.external.codex' && run.state === 'completed'))
          assert.strictEqual(yield* Ref.get(refused), 1)
        }),
      ).pipe(Effect.provideService(HostLifetime, { handedOver: Ref.get(gone) }))
    }),
  )
})
