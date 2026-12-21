import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { configSet } from '@notrecode/config/contracts'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineProvider } from '@notrecode/models'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { runsGet, runsList } from '@notrecode/runs'
import { messagesList, messagesSend, modelChangePartKind, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, type Scope } from 'effect'
import type { AgentLoopSettings } from '../src/index.ts'
import { agentRun } from '../src/index.ts'
import { agentChangePartKind } from '../src/agent-change.ts'
import { scratch, session } from './harness.ts'

const model = 'scripted/default'

/** A provider whose own list, as read, is complete (`hosted/current`): what it no longer lists is retired. */
const hosted = defineProvider({
  id: 'hosted',
  version: '1.0.0',
  needsAccount: false,
  completeList: true,
  catalog: [{ name: 'current' }],
  listModels: () => Effect.succeed([{ name: 'current' }]),
  languageModel: () => Effect.die('the hosted fixture is never called'),
})

/** An aggregator-like provider whose own list (`partial/current`) may leave models out: nothing it omits is retired. */
const partial = defineProvider({
  id: 'partial',
  version: '1.0.0',
  needsAccount: false,
  catalog: [{ name: 'current' }],
  listModels: () => Effect.succeed([{ name: 'current' }]),
  languageModel: () => Effect.die('the partial fixture is never called'),
})

/** A provider that needs an account, loaded with none: nothing here can serve `unpaid/current`. */
const unpaid = defineProvider({
  id: 'unpaid',
  version: '1.0.0',
  needsAccount: true,
  catalog: [{ name: 'current' }],
  listModels: () => Effect.succeed([{ name: 'current' }]),
  languageModel: () => Effect.die('the unpaid fixture is never called'),
})

/** A plan round, a trigger or a notice: not a person starting the thread. */
const automation: Invocation = { participant: { id: 'trigger:nightly', kind: 'automation' }, scope: {}, correlationId: 'no-default-route' }

/** An MCP client acting for nobody: it never gets a person's start choice. */
const mcp: Invocation = { participant: { id: 'mcp:editor', kind: 'mcp' }, scope: {}, correlationId: 'no-default-route-mcp' }

/** Every test boots the real local runtime (SQLite, the built-ins, config): over 2 s at load 30. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 20_000)

const boot = (agentLoop: AgentLoopSettings, turns: number) =>
  Effect.map(scratch, dirs => ({
    home: dirs.home,
    workspace: dirs.workspace,
    config: true,
    agentLoop,
    turns: Array.from({ length: turns }, () => ({ text: ['ok'] })),
  }))

/** A thread holding one person's message, ready for a turn. */
const prompted = Effect.gen(function* () {
  const kernel = yield* Kernel
  const thread = yield* kernel.invoke(threadsCreate, { title: 'no default' })
  yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'say ok' }] })

  return thread.id
})

describe('no turn starts on a default', () => {
  live('an automation on a thread nothing picked is refused, even with an installation defaultModel', () =>
    Effect.gen(function* () {
      yield* session(
        yield* boot({ defaultModel: model }, 1),
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* prompted
          const refused = yield* Effect.flip(kernel.invoke(agentRun, { threadId: thread, wait: true }).pipe(withInvocation(automation)))
          assert.strictEqual(refused._tag, 'TurnRouteMissing')
          assert.include(refused._tag === 'TurnRouteMissing' ? refused.hint : '', 'agent.run { model | agent | route }')
          const named = yield* kernel.invoke(agentRun, { threadId: thread, model, wait: true }).pipe(withInvocation(automation))
          assert.deepInclude(named, { started: true, state: 'completed' }, 'a waker that names its model still runs')
        }),
      )
    }),
  )

  live('an MCP client never runs on Use for new threads: it names a route, or the thread has one', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      // The client is approved for everything, so only the route rule stands between it and a turn.
      const booted = { ...(yield* boot({ modelRoute: { model, account: null, effort: null } }, 2)), approvals: { defaultMode: 'full-access' as const } }
      yield* session(
        { ...booted, home: dirs.home, workspace: dirs.workspace },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'from an MCP client' }).pipe(withInvocation(mcp))
          const unrouted = yield* kernel.invoke(configResolve, { key: 'agent-loop.modelRoute', threadId: thread.id })
          assert.notStrictEqual(unrouted.source, 'thread', 'creating the thread gave it no route of its own')
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'say ok' }] }).pipe(withInvocation(mcp))
          const refused = yield* Effect.flip(kernel.invoke(agentRun, { threadId: thread.id, wait: true }).pipe(withInvocation(mcp)))
          assert.strictEqual(refused._tag, 'TurnRouteMissing', 'Use for new threads is a person’s own start choice')
          const named = yield* kernel.invoke(agentRun, { threadId: thread.id, model, wait: true }).pipe(withInvocation(mcp))
          assert.deepInclude(named, { started: true, state: 'completed' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'again' }] }).pipe(withInvocation(mcp))
          const threadRouted = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true }).pipe(withInvocation(mcp))
          assert.deepInclude(threadRouted, { started: true, state: 'completed' }, 'the route the client named is the thread’s now')
        }),
      )
    }),
  )

  live("a person's start runs on the installation's model and the thread keeps it, so a later wake runs on it", () =>
    Effect.gen(function* () {
      yield* session(
        yield* boot({ defaultModel: model }, 2),
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* prompted
          assert.deepInclude(yield* kernel.invoke(agentRun, { threadId: thread, wait: true }), { started: true, state: 'completed' })
          const kept = yield* kernel.invoke(configResolve, { key: 'agent-loop.modelRoute', threadId: thread })
          assert.deepStrictEqual(kept.value, { model, account: null, effort: null })
          assert.strictEqual(kept.source, 'thread')
          yield* kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text: 'again' }] })
          const woken = yield* kernel.invoke(agentRun, { threadId: thread, wait: true }).pipe(withInvocation(automation))
          assert.deepInclude(woken, { started: true, state: 'completed' })
        }),
      )
    }),
  )

  live('a turn started on a named model makes it the thread route, so the next turn nobody names runs on it', () =>
    Effect.gen(function* () {
      yield* session(
        yield* boot({}, 3),
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* prompted
          const routeOf = Effect.map(kernel.invoke(configResolve, { key: 'agent-loop.modelRoute', threadId: thread }), resolved => resolved.value)
          yield* kernel.invoke(agentRun, { threadId: thread, model, wait: true })
          assert.deepStrictEqual(yield* routeOf, { model, account: null, effort: null })
          // Owner 2026-12-15 (Q-A, sticky): a model a turn is explicitly started on is the thread's from then on.
          yield* kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text: 'again' }] })
          yield* kernel.invoke(agentRun, { threadId: thread, model: 'scripted/other', wait: true })
          assert.deepStrictEqual(yield* routeOf, { model: 'scripted/other', account: null, effort: null })
          const changes = (yield* kernel.invoke(messagesList, { thread, limit: 200 })).messages.flatMap(message =>
            message.parts.flatMap(part => (part._tag === 'Extension' && part.kind === modelChangePartKind ? [part.data] : [])),
          )
          assert.include(JSON.stringify(changes), '"reason":"selected"', 'the timeline records the change: model changed to scripted/other')
          const route = { model, account: 'scripted-1', effort: 'low' } as const
          yield* kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text: 'and again' }] })
          yield* kernel.invoke(agentRun, { threadId: thread, route, wait: true })
          assert.deepStrictEqual(yield* routeOf, route, 'a whole route is kept as it was named')
        }),
      )
    }),
  )

  live('a turn started on a named agent makes it the thread agent, so the next turn nobody names runs it', () =>
    Effect.gen(function* () {
      yield* session(
        yield* boot({ agents: [{ id: 'reviewer', model }] }, 2),
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* prompted
          yield* kernel.invoke(agentRun, { threadId: thread, agent: 'reviewer', wait: true })
          // Owner 2026-12-15 (sticky agent): the agent a turn is explicitly started on is the thread's from then on.
          const kept = yield* kernel.invoke(configResolve, { key: 'agent-loop.agent', threadId: thread })
          assert.strictEqual(kept.value, 'reviewer')
          const changes = (yield* kernel.invoke(messagesList, { thread, limit: 200 })).messages.flatMap(message =>
            message.parts.flatMap(part => (part._tag === 'Extension' && part.kind === agentChangePartKind ? [part.data] : [])),
          )
          assert.deepStrictEqual(changes, [{ from: null, to: 'reviewer', by: 'local' }], 'the timeline records the change: agent changed to reviewer')
          yield* kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text: 'again' }] })
          const woken = yield* kernel.invoke(agentRun, { threadId: thread, wait: true }).pipe(withInvocation(automation))
          const [last] = yield* kernel.invoke(runsList, { kind: 'agent.turn', threadId: thread, limit: 1 })
          assert.strictEqual(last?.runId, woken.runId)
          assert.include(JSON.stringify((yield* kernel.invoke(runsGet, { runId: woken.runId })).input), '"agent":"reviewer"')
        }),
      )
    }),
  )

  live("a person's start with nothing to start on is refused with the way to pick one", () =>
    Effect.gen(function* () {
      yield* session(
        yield* boot({}, 0),
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const refused = yield* Effect.flip(kernel.invoke(agentRun, { threadId: yield* prompted, wait: true }))
          assert.strictEqual(refused._tag, 'TurnRouteMissing')
          assert.include(refused._tag === 'TurnRouteMissing' ? refused.hint : '', 'model picker')
        }),
      )
    }),
  )

  live('a saved defaultAgent still loads and is ignored: the turn runs on the native loop', () =>
    Effect.gen(function* () {
      yield* session(
        yield* boot({ defaultModel: model, defaultAgent: 'codex' }, 1),
        Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.deepInclude(yield* kernel.invoke(agentRun, { threadId: yield* prompted, wait: true }), { started: true, state: 'completed' })
        }),
      )
    }),
  )

  live("a thread's agent is the thread's own: the installation cannot set one for every thread", () =>
    Effect.gen(function* () {
      yield* session(
        yield* boot({ defaultModel: model }, 0),
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const refused = yield* Effect.flip(kernel.invoke(configSet, { key: 'agent-loop.agent', value: 'default', scope: 'installation' }))
          assert.strictEqual(refused._tag, 'ConfigScopeRefused')
          const thread = yield* prompted
          yield* kernel.invoke(configSet, { key: 'agent-loop.agent', value: 'default', scope: 'thread', thread })
        }),
      )
    }),
  )

  live('a remembered route whose account was removed is never swapped: an automation is refused and the inbox names the thread', () =>
    Effect.gen(function* () {
      yield* session(
        yield* boot({}, 1),
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* prompted
          yield* kernel.invoke(configSet, { key: 'agent-loop.modelRoute', value: { model, account: 'gone', effort: null }, scope: 'thread', thread })
          const refused = yield* Effect.flip(kernel.invoke(agentRun, { threadId: thread, wait: true }).pipe(withInvocation(automation)))
          assert.deepInclude(refused, { _tag: 'TurnRouteLost', thread, model, account: 'gone', reason: 'account-removed' })
          assert.include(refused._tag === 'TurnRouteLost' ? refused.hint : '', 'model picker')
          const runs = yield* kernel.invoke(runsList, { threadId: thread })
          assert.lengthOf(runs, 0, 'no turn ran on another account')
          const notices = yield* kernel.invokeEncoded('inbox.list', {})
          assert.include(JSON.stringify(notices), `agent.routeLost:${thread}`, 'the inbox names the thread whose route was lost')
        }),
      )
    }),
  )

  live("a remembered route whose model its provider's complete list no longer names is refused, unless a fallback chain starts with it", () =>
    Effect.gen(function* () {
      const booted = yield* boot({}, 1)
      yield* session(
        { ...booted, plugins: [hosted] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* prompted
          const retired = 'hosted/retired'
          yield* kernel.invoke(configSet, { key: 'agent-loop.modelRoute', value: { model: retired, account: null, effort: null }, scope: 'thread', thread })
          const refused = yield* Effect.flip(kernel.invoke(agentRun, { threadId: thread }).pipe(withInvocation(automation)))
          assert.deepInclude(refused, { _tag: 'TurnRouteLost', model: retired, account: null, reason: 'model-retired' })
          yield* kernel.invokeEncoded('models.fallbacks.set', { chains: [[retired, model]] })
          const covered = yield* kernel.invoke(agentRun, { threadId: thread }).pipe(withInvocation(automation))
          assert.isTrue(covered.started, 'the configured chain decides instead')
        }),
      )
    }),
  )

  live('a remembered route an incomplete list leaves out still runs: the provider answers for it, not a refusal', () =>
    Effect.gen(function* () {
      const booted = yield* boot({}, 1)
      yield* session(
        { ...booted, plugins: [partial] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* prompted
          const unlisted = 'partial/other'
          yield* kernel.invoke(configSet, { key: 'agent-loop.modelRoute', value: { model: unlisted, account: null, effort: null }, scope: 'thread', thread })
          const ran = yield* kernel.invoke(agentRun, { threadId: thread }).pipe(withInvocation(automation))
          assert.isTrue(ran.started, 'the turn starts; whatever the provider answers comes back as its own error')
        }),
      )
    }),
  )

  live('a turn on a model no account here serves is refused with the fix and posts nothing, unless a fallback chain covers it', () =>
    Effect.gen(function* () {
      const booted = yield* boot({}, 2)
      yield* session(
        { ...booted, plugins: [unpaid] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'no unpaid account' })
          const message = { parts: [{ _tag: 'Text', text: 'say ok' }] } as const
          const refused = yield* Effect.flip(kernel.invoke(agentRun, { threadId: thread.id, model: 'unpaid/current', message }))
          assert.deepInclude(refused, { _tag: 'AgentLoopFailure', message: 'no unpaid account here can serve unpaid/current, so no turn was started' })
          assert.include(refused._tag === 'AgentLoopFailure' ? refused.hint : '', 'UNPAID_API_KEY')
          const page = yield* kernel.invoke(messagesList, { thread: thread.id })
          assert.deepStrictEqual(page.messages, [], 'a refused turn posts no message')
          const served = yield* kernel.invoke(agentRun, { threadId: thread.id, model, message, wait: true })
          assert.deepInclude(served, { started: true, state: 'completed' }, 'a model an account serves runs')
          yield* kernel.invokeEncoded('models.fallbacks.set', { chains: [['unpaid/current', model]] })
          const covered = yield* kernel.invoke(agentRun, { threadId: thread.id, model: 'unpaid/current', message, wait: true })
          assert.isTrue(covered.started, 'the configured chain decides instead')
        }),
      )
    }),
  )

  live('a keyless provider serves names it never lists, so its unlisted model is no lost route', () =>
    Effect.gen(function* () {
      yield* session(
        yield* boot({}, 1),
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* prompted
          const unlisted = 'scripted/unlisted'
          yield* kernel.invoke(configSet, { key: 'agent-loop.modelRoute', value: { model: unlisted, account: null, effort: null }, scope: 'thread', thread })
          const ran = yield* kernel.invoke(agentRun, { threadId: thread, wait: true }).pipe(withInvocation(automation))
          assert.deepInclude(ran, { started: true, state: 'completed' })
        }),
      )
    }),
  )
})
