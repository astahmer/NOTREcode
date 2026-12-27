import { assert, describe } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { localParticipant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsList, runsRecover, runsStart } from '@notrecode/runs'
import { RunStates } from '@notrecode/runs/contracts'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { type Message, messagesSend } from '@notrecode/threads/contracts'
import { Effect, Logger, Option, Queue, Schedule } from 'effect'
import { live, messagesOf, spawns, textOf, threadWith, withSession } from './harness.ts'

const claudeTurnKind = 'agent.external.claude-code'
const foreignModel = 'opencode-go/deepseek-v4.1-flash'
const codexModel = 'codex/gpt-5.5'

/** The thread's own `agent-loop.modelRoute`, as its model picker stores it; every other key keeps its real resolver. */
const threadRoutes = (routes: ReadonlyMap<string, string>) =>
  definePlugin({
    id: 'test-thread-routes',
    version: '1.0.0',
    operations: [configResolve],
    setup: Effect.succeed([
      contribute(configResolve).impl({
        name: 'thread-route',
        overrides: ['runtime/live'],
        run: (input, previous) => {
          const model = input.key === 'agent-loop.modelRoute' && input.threadId !== undefined ? routes.get(input.threadId) : undefined
          if (model !== undefined)
            return Effect.succeed({
              key: input.key,
              value: { model, account: null, effort: null },
              source: 'thread' as const,
              apply: 'reconnect' as const,
              threadScoped: true,
            })
          return Option.match(previous, {
            onNone: () => Effect.succeed({ key: input.key, value: null, source: 'default' as const, apply: 'reconnect' as const, threadScoped: false }),
            onSome: next => next(input),
          })
        },
      }),
    ]),
  })

/** Counts what each thread asks `runs.start` for, refused starts included. */
const startsAsked = (asked: Array<string>) =>
  definePlugin({
    id: 'test-starts-asked',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(runsStart).admit({
        name: 'count',
        guard: input =>
          Effect.sync(() => {
            if (input.kind === claudeTurnKind && input.threadId !== undefined) asked.push(input.threadId)
            return { _tag: 'Defer' as const }
          }),
      }),
    ]),
  })

/** The thread's Claude Code turns once `count` of them exist and every one settled. */
const settledTurns = (threadId: string, count: number) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel
      .invoke(runsList, { threadId, kind: claudeTurnKind, limit: 10 })
      .pipe(
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: runs => runs.length === count && runs.every(run => RunStates.isTerminal(run.state)) }),
        Effect.timeout('10 seconds'),
      ),
  )

/** The messages that say the thread waits on another model. */
const noticesOf = (messages: ReadonlyArray<Message>) =>
  messages.filter(message => message.author.id === 'agent:claude-code' && textOf([message]).includes(foreignModel))

/** Counts the recovery passes that went through every thread, and keeps the warnings they logged. */
const passLog = Effect.gen(function* () {
  const passes = yield* Queue.unbounded<void>()
  const warnings: Array<string> = []
  const logger = Logger.make<unknown, void>(options => {
    const line = JSON.stringify(options.message)
    if (options.logLevel === 'Warn') warnings.push(line)
    if (line.includes(`"kind":"${claudeTurnKind}"`) && line.includes('resumed the input turns left unread')) Queue.offerUnsafe(passes, undefined)
  })

  return {
    warnings,
    layer: Logger.layer([logger], { mergeWithExisting: false }),
    /** One pass, waited for until it went through every thread: it runs beside `runs.recover`. */
    pass: Effect.flatMap(Effect.service(Kernel), kernel => Effect.andThen(kernel.invoke(runsRecover, {}), Queue.take(passes))).pipe(
      Effect.timeout('10 seconds'),
    ),
  }
})

const say = (thread: string, text: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] }))

/** Posts `text` while the thread's first turn runs, past the prompt it reads, and calls `settled` before its follow-up starts. */
const joinsFirstTurn = (text: string, settled: (threadId: string) => void, participant: Participant = localParticipant) => {
  let joined = false

  return definePlugin({
    id: 'test-joins-first-turn',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(runsStart).around({
        name: 'join',
        wrap: next => input =>
          Effect.gen(function* () {
            const { threadId } = input
            if (joined || input.kind !== claudeTurnKind || threadId === undefined || input.deferDrive === true) return yield* next(input)
            joined = true
            yield* say(threadId, text).pipe(withInvocation({ participant, scope: { thread: threadId }, correlationId: 'joins' }), Effect.orDie)
            const run = yield* next(input)
            settled(threadId)

            return run
          }),
      }),
    ]),
  })
}

/** Refuses every Claude Code start while `on` says so, as a guard whose cause a person can fix. */
const refusing = (on: { refuse: boolean }) =>
  definePlugin({
    id: 'test-refusing',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(runsStart).admit({
        name: 'gate',
        guard: input => Effect.sync(() => (on.refuse && input.kind === claudeTurnKind ? Verdict.deny('the test gate is closed') : { _tag: 'Defer' as const })),
      }),
    ]),
  })

describe('a follow-up turn that is refused', () => {
  live(
    'a waking automation joins the other runtime’s journaled turn',
    () =>
      Effect.gen(function* () {
        let joined: string | undefined
        const competing = definePlugin({
          id: 'test-competing-turn',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(runsStart).around({
              name: 'compete',
              wrap: next => input =>
                Effect.gen(function* () {
                  const { threadId } = input
                  if (input.kind === claudeTurnKind && threadId !== undefined && input.deferDrive !== true) {
                    const kernel = yield* Kernel
                    const answer = yield* kernel.invoke(agentRun, { threadId, agent: 'codex' }).pipe(
                      withInvocation({
                        participant: { id: 'mail:sender', kind: 'automation', onBehalfOf: localParticipant },
                        scope: { thread: threadId },
                        correlationId: 'competing',
                      }),
                      Effect.orDie,
                    )
                    joined = answer.runId
                  }
                  return yield* next(input)
                }),
            }),
          ]),
        })
        yield* withSession(
          'both',
          () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const threadId = yield* threadWith('first task')
              const first = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
              assert.strictEqual(joined, first.runId)
            }),
          { plugins: [competing] },
        )
      }),
    spawns(1),
  )

  live(
    'mail arriving on an explicit route follows that route despite an older thread model',
    () =>
      Effect.gen(function* () {
        const routes = new Map<string, string>()
        yield* withSession(
          'both',
          () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const threadId = yield* threadWith('first task')
              routes.set(threadId, codexModel)
              const route = { model: 'claude-code/opus', account: null, effort: null }
              yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', route, wait: true })
              const runs = yield* kernel.invoke(runsList, { threadId, limit: 10 }).pipe(
                Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: rows => rows.length >= 2 }),
                Effect.timeout('10 seconds'),
              )
              assert.deepStrictEqual(runs.map(run => run.kind), [claudeTurnKind, claudeTurnKind])
            }),
          {
            plugins: [
              threadRoutes(routes),
              joinsFirstTurn('mailed meanwhile', () => undefined, { id: 'mail:sender', kind: 'automation', onBehalfOf: localParticipant }),
            ],
          },
        )
      }),
    spawns(2),
  )

  live(
    'says why at once, and starts without a restart or a recovery pass once the model of the thread fits again',
    () =>
      Effect.gen(function* () {
        const routes = new Map<string, string>()
        yield* withSession(
          'claude',
          () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const threadId = yield* threadWith('first task')
              yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
              const told = yield* Effect.map(messagesOf(threadId), noticesOf).pipe(
                Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: notices => notices.length > 0 }),
                Effect.timeout('10 seconds'),
              )
              assert.lengthOf(told, 1, 'no recovery pass was needed to say it')

              routes.delete(threadId)
              yield* settledTurns(threadId, 2)
              assert.include(textOf(yield* messagesOf(threadId)), 'prompt:sent meanwhile')
            }),
          {
            plugins: [threadRoutes(routes), joinsFirstTurn('sent meanwhile', threadId => routes.set(threadId, foreignModel))],
            runtimeOptions: { unreadRetryMs: 100 },
          },
        )
      }),
    spawns(2),
  )

  live(
    'runs on the model the thread is set to when an agent’s mail waits, and leaves nothing for a person to do',
    () =>
      Effect.gen(function* () {
        const routes = new Map<string, string>()
        yield* withSession(
          'both',
          () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const threadId = yield* threadWith('first task')
              yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
              const settled = yield* messagesOf(threadId).pipe(
                Effect.repeat({
                  schedule: Schedule.spaced('50 millis'),
                  until: messages => messages.some(message => message.author.id === 'agent:codex') || textOf(messages).includes('have not been read'),
                }),
                Effect.timeout('10 seconds'),
              )
              const byCodex = settled.filter(message => message.author.id === 'agent:codex')
              assert.include(textOf(byCodex), 'mailed meanwhile')
              assert.notInclude(textOf(settled), 'have not been read')
            }),
          {
            plugins: [
              threadRoutes(routes),
              joinsFirstTurn('mailed meanwhile', threadId => routes.set(threadId, codexModel), {
                id: 'mail:thread-sender',
                kind: 'automation',
                onBehalfOf: localParticipant,
              }),
            ],
          },
        )
      }),
    spawns(2),
  )

  live(
    'is tried again while a guard refuses it, is logged once, and is delivered once the guard lets it through',
    () =>
      Effect.gen(function* () {
        const gate = { refuse: false }
        const asked: Array<string> = []
        const { warnings, layer } = yield* passLog
        yield* withSession(
          'claude',
          () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const threadId = yield* threadWith('first task')
              yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
              asked.length = 0
              yield* Effect.sync(() => asked.length).pipe(
                Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: count => count >= 4 }),
                Effect.timeout('10 seconds'),
              )
              const logged = warnings.filter(line => line.includes(threadId))
              assert.lengthOf(logged, 1, 'the same reason is logged once, however often it is tried')
              assert.include(logged[0] ?? '', 'the test gate is closed')

              gate.refuse = false
              yield* settledTurns(threadId, 2)
              assert.include(textOf(yield* messagesOf(threadId)), 'prompt:sent meanwhile')
            }),
          {
            plugins: [
              startsAsked(asked),
              refusing(gate),
              joinsFirstTurn('sent meanwhile', () => {
                gate.refuse = true
              }),
            ],
            runtimeOptions: { unreadRetryMs: 100 },
          },
        ).pipe(Effect.provide(layer))
      }),
    spawns(2),
  )
})

describe('unread input on a thread set to a model of another runtime', () => {
  live(
    'the recovery pass says once why the message waits, starts no turn for it, and resumes the thread once its model fits again',
    () =>
      Effect.gen(function* () {
        const routes = new Map<string, string>()
        const asked: Array<string> = []
        const { warnings, layer, pass } = yield* passLog
        yield* withSession(
          'claude',
          () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const threadId = yield* threadWith('first task')
              yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
              routes.set(threadId, foreignModel)
              yield* say(threadId, 'never read')
              asked.length = 0

              yield* pass
              yield* pass
              const told = noticesOf(yield* messagesOf(threadId))
              assert.lengthOf(told, 1, 'two passes over one unread message say it once')
              assert.include(textOf(told), 'claude-code')
              assert.deepStrictEqual(asked, [], 'no pass asks for a turn that is refused every time')
              assert.lengthOf(
                warnings.filter(line => line.includes(threadId)),
                1,
                'the log says it once',
              )
              assert.include(warnings.find(line => line.includes(threadId)) ?? '', foreignModel, 'the log line names the reason')

              yield* say(threadId, 'a second message')
              yield* pass
              assert.lengthOf(noticesOf(yield* messagesOf(threadId)), 2, 'a later message of the owner gets its own notice')

              routes.delete(threadId)
              yield* pass
              yield* settledTurns(threadId, 2)
              const text = textOf(yield* messagesOf(threadId))
              assert.include(text, 'prompt:never read', 'the notices answered nothing: both messages were still unread')
              assert.include(text, 'a second message')
            }),
          { plugins: [threadRoutes(routes), startsAsked(asked)] },
        ).pipe(Effect.provide(layer))
      }),
    spawns(2),
  )

  live(
    'automated messages that keep arriving do not repeat the notice',
    () =>
      Effect.gen(function* () {
        const routes = new Map<string, string>()
        const { layer, pass } = yield* passLog
        yield* withSession(
          'claude',
          () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const threadId = yield* threadWith('first task')
              yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
              routes.set(threadId, foreignModel)
              for (const hour of ['one', 'two']) {
                yield* say(threadId, `hour ${hour}`).pipe(
                  withInvocation({
                    participant: { id: 'automation:hourly', kind: 'automation' },
                    scope: { thread: threadId },
                    correlationId: `hourly:${hour}`,
                  }),
                )
                yield* pass
              }
              assert.lengthOf(noticesOf(yield* messagesOf(threadId)), 1)
            }),
          { plugins: [threadRoutes(routes)] },
        ).pipe(Effect.provide(layer))
      }),
    spawns(1),
  )

  live(
    'a thread that moved on to another runtime gets no notice, and that runtime does not read one as input',
    () =>
      Effect.gen(function* () {
        const routes = new Map<string, string>()
        const { layer, pass } = yield* passLog
        yield* withSession(
          'both',
          () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const threadId = yield* threadWith('first task')
              yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
              routes.set(threadId, codexModel)
              yield* say(threadId, 'for codex')
              yield* pass
              const noticesNow = Effect.map(messagesOf(threadId), messages =>
                messages.filter(message => message.author.id === 'agent:claude-code' && textOf([message]).includes(codexModel)),
              )
              assert.lengthOf(yield* noticesNow, 1)

              yield* kernel.invoke(agentRun, { threadId, agent: 'codex', wait: true })
              const answered = textOf((yield* messagesOf(threadId)).filter(message => message.author.id === 'agent:codex'))
              assert.include(answered, 'for codex')
              assert.notInclude(answered, 'have not been read', 'the notice is no prompt')
              yield* say(threadId, 'also for codex')
              yield* pass
              assert.lengthOf(yield* noticesNow, 1, 'Claude Code says nothing on a thread codex answers')
            }),
          { plugins: [threadRoutes(routes)] },
        ).pipe(Effect.provide(layer))
      }),
    spawns(3),
  )
})

/** An agent's mail in the thread, as `agents.send` posts it. */
const mail = (threadId: string, text: string, quiet: boolean) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.invoke(messagesSend, {
      thread: threadId,
      parts: [{ _tag: 'Text', text }, { _tag: 'Extension', kind: 'agent-mail', data: { wake: !quiet } }],
    }),
  ).pipe(
    withInvocation({
      participant: { id: 'mail:thread-sender', kind: 'automation', onBehalfOf: localParticipant },
      scope: { thread: threadId },
      correlationId: `mail:${text}`,
    }),
  )

/** Two settled threads with unread mail: one set to another runtime, one on its own. Checks how many turns each has after a server start. */
const mailAtServerStart = (
  turns: { readonly moved: number; readonly same: number },
  runtimeOptions: { readonly unreadMailMaxAgeMs?: number; readonly unreadMailSkips?: ReadonlyArray<string> } = {},
  quiet = false,
) =>
  Effect.gen(function* () {
    const routes = new Map<string, string>()
    const { layer, pass } = yield* passLog

    yield* withSession(
      'both',
      () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const moved = yield* threadWith('first task')
          const same = yield* threadWith('first task')
          for (const threadId of [moved, same]) yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
          routes.set(moved, codexModel)
          for (const threadId of [moved, same]) yield* mail(threadId, 'Ack, landed', quiet)
          yield* pass
          const runsOf = (threadId: string) => kernel.invoke(runsList, { threadId, limit: 10 })

          assert.deepStrictEqual({ moved: (yield* runsOf(moved)).length, same: (yield* runsOf(same)).length }, turns)
          for (const threadId of [moved, same]) assert.include(textOf(yield* messagesOf(threadId)), 'Ack, landed')
        }),
      { plugins: [threadRoutes(routes)], runtimeOptions },
    ).pipe(Effect.provide(layer))
  })

describe("another agent's unread mail when the server starts", () => {
  live(
    'the older runtime does not reclaim mail after another runtime took over',
    () =>
      Effect.gen(function* () {
        const { pass, layer } = yield* passLog
        const asked: Array<string> = []
        yield* withSession(
          'both',
          () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const threadId = yield* threadWith('first task')
              yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
              yield* say(threadId, 'switch now')
              const next = yield* kernel.invoke(agentRun, { threadId, agent: 'codex', wait: true })
              assert.strictEqual(next.state, 'completed')
              asked.length = 0
              yield* mail(threadId, 'for the new agent', false)
              yield* pass
              assert.deepStrictEqual(asked, [])
            }),
          { plugins: [startsAsked(asked)] },
        ).pipe(Effect.provide(layer))
      }),
    spawns(3),
  )

  live(
    'recovery follows the explicit route once and leaves the mail read on the next pass',
    () =>
      Effect.gen(function* () {
        const routes = new Map<string, string>()
        const { pass, layer } = yield* passLog
        yield* withSession(
          'both',
          () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const threadId = yield* threadWith('first task')
              routes.set(threadId, codexModel)
              const route = { model: 'claude-code/opus', account: null, effort: null }
              yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', route, wait: true })
              yield* mail(threadId, 'after a restart', false)
              yield* pass
              const runs = kernel.invoke(runsList, { threadId, limit: 10 })
              assert.deepStrictEqual((yield* runs).map(run => run.kind), [claudeTurnKind, claudeTurnKind])
              yield* settledTurns(threadId, 2)
              yield* pass
              assert.lengthOf(yield* runs, 2)
            }),
          { plugins: [threadRoutes(routes)] },
        ).pipe(Effect.provide(layer))
      }),
    spawns(2),
  )

  live('leaves quiet mail for the next requested turn on either route', () => mailAtServerStart({ moved: 1, same: 1 }, {}, true), spawns(2))

  live(
    'starts no turn once it is old, on the runtime of the thread or on another, and stays in the thread',
    () =>
      Effect.gen(function* () {
        // One millisecond: the turn ended and the mail came in longer ago than that by the time the pass reads them.
        yield* mailAtServerStart({ moved: 1, same: 1 }, { unreadMailMaxAgeMs: 1 })
      }),
    spawns(2),
  )

  live(
    'starts the turn that reads it while it is fresh',
    () =>
      Effect.gen(function* () {
        yield* mailAtServerStart({ moved: 2, same: 2 })
      }),
    spawns(4),
  )

  live(
    'starts no turn on a runtime that only a start by name may use, however fresh it is',
    () =>
      Effect.gen(function* () {
        yield* mailAtServerStart({ moved: 1, same: 2 }, { unreadMailSkips: ['codex'] })
      }),
    spawns(3),
  )
})
