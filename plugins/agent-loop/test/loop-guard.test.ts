import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsGet, runsSignal, runsWatch } from '@notrecode/runs'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Option, Result, Stream } from 'effect'
import { agentRun } from '../src/index.ts'
import { scratch, session } from './harness.ts'

const model = 'scripted/default'

const startThread = (text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title: 'loop' })
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })

    return thread.id
  })

const textsOf = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    Effect.map(kernel.invoke(messagesList, { thread: threadId, limit: 500 }), page =>
      page.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : []))),
    ),
  )

const waitForState = (runId: string, states: ReadonlyArray<string>) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.stream(runsWatch, { runId }).pipe(
      Stream.filterMap(entry =>
        entry.event._tag === 'Lifecycle' && states.includes(entry.event.state) ? Result.succeed(entry.event) : Result.fail(undefined),
      ),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    ),
  )

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | import('effect').Scope.Scope>, timeout?: number) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

describe('loop guard', () => {
  live(
    'three consecutive calls to tools the model was not offered park the run as resumable, with a notice naming the tool and tools_search',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        let modelCalls = 0
        const unknown = () => {
          modelCalls += 1
          return modelCalls <= 3 ? { toolCalls: [{ name: 'not_a_tool', params: {} }] } : { text: ['answered after continue'] }
        }
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: model },
            turns: Array.from({ length: 4 }, () => unknown),
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('call a missing tool')
            const started = yield* kernel.invoke(agentRun, { threadId, wait: true })
            assert.strictEqual(started.state, 'waiting', JSON.stringify(started))
            const detail = yield* kernel.invoke(runsGet, { runId: started.runId })
            assert.strictEqual(detail.state, 'waiting')
            assert.strictEqual(detail.pendingWait?.reason?.label, 'Unknown tool loop')
            assert.strictEqual(detail.pendingWait?.until, null, 'parked as resumable: nothing wakes it but a person')
            const retryNow = detail.pendingWait?.reason?.retryNow ?? null
            assert.isNotNull(retryNow)
            assert.strictEqual(modelCalls, 3, 'the run parked after three calls, not more')
            const notice = (yield* textsOf(threadId)).find(text => text.includes('not_a_tool'))
            assert.isDefined(notice, 'the notice names the tool')
            assert.include(notice ?? '', 'tools_search', 'and points at tools_search')

            yield* kernel.invoke(runsSignal, { runId: started.runId, event: retryNow ?? '' })
            const done = yield* waitForState(started.runId, ['completed', 'failed', 'cancelled'])
            assert.strictEqual(done.state, 'completed')
            assert.strictEqual(modelCalls, 4, 'continuing resumed on the next step')
            assert.include(yield* textsOf(threadId), 'answered after continue')
          }),
        )
      }),
    30_000,
  )

  // Owner 2026-12-20: a Mistral turn parked with "The model called , a tool it was not offered": the calls had no name.
  live(
    'calls that carry no tool name park with a notice that says the name was missing, never a blank one',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const nameless = () => ({ toolCalls: [{ name: '', params: {} }] })
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: model },
            turns: Array.from({ length: 3 }, () => nameless),
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('call a nameless tool')
            const started = yield* kernel.invoke(agentRun, { threadId, wait: true })
            assert.strictEqual(started.state, 'waiting', JSON.stringify(started))
            const notice = (yield* textsOf(threadId)).find(text => text.startsWith('The model called'))
            assert.isDefined(notice)
            assert.notInclude(notice ?? '', 'called ,')
            assert.include(notice ?? '', 'without a name')
          }),
        )
      }),
    30_000,
  )

  live(
    'six consecutive identical calls to an offered tool park the run as resumable, and continue resumes on its results',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        let modelCalls = 0
        const repeated = () => {
          modelCalls += 1
          return modelCalls <= 6 ? { toolCalls: [{ name: 'fs_glob', params: { pattern: '*.md' } }] } : { text: ['done after continue'] }
        }
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: model },
            turns: Array.from({ length: 7 }, () => repeated),
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('glob the same thing')
            const started = yield* kernel.invoke(agentRun, { threadId, wait: true })
            assert.strictEqual(started.state, 'waiting', JSON.stringify(started))
            const detail = yield* kernel.invoke(runsGet, { runId: started.runId })
            assert.strictEqual(detail.state, 'waiting')
            assert.strictEqual(detail.pendingWait?.reason?.label, 'Repeated identical calls')
            assert.strictEqual(detail.pendingWait?.until, null, 'parked as resumable: nothing wakes it but a person')
            const retryNow = detail.pendingWait?.reason?.retryNow ?? null
            assert.isNotNull(retryNow)
            assert.strictEqual(modelCalls, 6, 'the run parked after six identical calls, not more')
            const notice = (yield* textsOf(threadId)).find(text => text.includes('fs_glob'))
            assert.isDefined(notice, 'the notice names the tool')
            assert.include(notice ?? '', 'same input')

            yield* kernel.invoke(runsSignal, { runId: started.runId, event: retryNow ?? '' })
            const done = yield* waitForState(started.runId, ['completed', 'failed', 'cancelled'])
            assert.strictEqual(done.state, 'completed')
            assert.strictEqual(modelCalls, 7, 'continuing resumed on the next step')
            assert.include(yield* textsOf(threadId), 'done after continue')
          }),
        )
      }),
    30_000,
  )

  live(
    'agent-loop.loopGuard.identicalCalls: 0 turns the identical-call guard off',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        let modelCalls = 0
        const repeated = () => {
          modelCalls += 1
          return modelCalls <= 6 ? { toolCalls: [{ name: 'fs_glob', params: { pattern: '*.md' } }] } : { text: ['six identical calls went through'] }
        }
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: model, loopGuard: { identicalCalls: 0 } },
            turns: Array.from({ length: 7 }, () => repeated),
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('glob with the guard off')
            const run = yield* kernel.invoke(agentRun, { threadId, wait: true })
            assert.strictEqual(run.state, 'completed')
            assert.strictEqual(modelCalls, 7)
            assert.include(yield* textsOf(threadId), 'six identical calls went through')
          }),
        )
      }),
    30_000,
  )
})
