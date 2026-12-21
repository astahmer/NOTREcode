import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { RunScope, runKind, runsList, runsStart } from '@notrecode/runs'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Schema } from 'effect'
import { threadsSubscribe } from '../src/contracts.ts'
import { nextNotice, noticeFeed, scratch, session, settled, textOf } from './harness.ts'

/**
 * QA 2026-12-11 row 6: `threads subscribe <source> --events turn` posted nothing and woke nobody after a Claude Code turn
 * on the source ended. A CLI runtime's turn is its own run kind (`agent.external.<id>`) and answers under
 * `<runId>:<key>` correlation ids; the notice read only the native loop's `agent.turn`.
 */
const kind = 'agent.external.fixture'

/** A CLI turn as the external runtimes journal it: its own run kind, its answer posted as an agent under `<runId>:…`. */
const fixtureRuntime = definePlugin({
  id: 'fixture-external-runtime',
  version: '1.0.0',
  setup: Effect.succeed([
    ...runKind({
      kind,
      description: 'A fixture CLI turn.',
      input: Schema.Struct({ threadId: Schema.String }),
      output: Schema.Struct({}),
      startOperation: agentRun.id,
      run: input =>
        Effect.gen(function* () {
          const scope = yield* RunScope
          const kernel = yield* Kernel
          yield* kernel.invoke(messagesSend, { thread: input.threadId, parts: [{ _tag: 'Text', text: 'SOURCE-ENDED' }] }).pipe(
            withInvocation({
              participant: { id: 'agent:claude-code', kind: 'agent' },
              scope: { thread: input.threadId },
              correlationId: `${scope.runId}:text-0`,
            }),
            Effect.orDie,
          )

          return {}
        }),
    }),
  ]),
})

const person = human('alice', { correlationId: 'external-turn-test' })

describe('thread-notify: a CLI runtime turn', () => {
  it.live(
    'a turn-end subscription posts the notice, with its answer, and wakes the subscriber after an external turn',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script: () => ({ text: ['acknowledged'] }), plugins: [fixtureRuntime] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const source = yield* kernel.invoke(threadsCreate, { title: 'Claude source' })
            yield* kernel.invoke(threadsSubscribe, { threadId: source.id, subscriberThreadId: lead.id, events: ['turn'] }).pipe(withInvocation(person))
            const feed = yield* noticeFeed(kernel, lead.id)
            const started = yield* kernel.invoke(runsStart, { kind, input: { threadId: source.id }, threadId: source.id })
            yield* settled(kernel, started.runId)
            const notice = textOf(yield* nextNotice(feed))
            assert.include(notice, 'status: completed')
            assert.include(notice, 'SOURCE-ENDED', 'the notice quotes the external turn’s answer')
            const woken = yield* kernel.invoke(runsList, { threadId: lead.id, kind: 'agent.turn' }).pipe(Effect.repeat({ until: runs => runs.length >= 1 }))
            assert.lengthOf(woken, 1, 'the notice woke the subscriber once')
          }),
        )
      }),
    15_000,
  )
})
