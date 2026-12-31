import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { membersAdd, orgsCreate } from '@notrecode/members/contracts'
import { builtin } from '@notrecode/runtime'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, FileSystem, Path, Ref, Schema, Stream } from 'effect'
import { agentOf, alice, boot, calls, decodeRun, root } from './thread-scene.ts'

const decodeGated = Schema.decodeUnknownEffect(Schema.Struct({ _tag: Schema.Literal('Gated'), reviewId: Schema.String }))
const decodeReview = Schema.decodeUnknownEffect(Schema.Struct({ status: Schema.String, guidelines: Schema.Array(Schema.String) }))
const decodeReviews = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String })))

describe('a review in an organization', () => {
  it.live('opens for the work of a member, with the guidelines of the folder it was done in', () =>
    boot(
      Effect.gen(function* () {
        const { kernel, read } = yield* calls
        const fs = yield* FileSystem.FileSystem
        const folder = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-review-folder-' })
        yield* fs.writeFileString((yield* Path.Path).join(folder, 'REVIEW.md'), 'Names are plain words.')
        yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
        yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
        const thread = yield* kernel.invoke(threadsCreate, { title: 'Table' }).pipe(withInvocation(alice))
        yield* read(root, 'threads.setProject', { thread: thread.id, project: folder })
        const parts = [
          { _tag: 'Extension' as const, kind: 'agent.step', data: { runId: 'turn', step: 1 } },
          { _tag: 'ToolCall' as const, callId: 'call', tool: 'fs.write', input: { path: 'plan.txt', content: 'plan' } },
          { _tag: 'Text' as const, text: 'Wrote the plan.' },
        ]
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts }).pipe(withInvocation(agentOf(alice)))
        const { reviewId } = yield* read(agentOf(alice), 'reviews.open', {
          runId: 'turn',
          threadId: thread.id,
          agent: 'default',
          startedBy: { id: 'alice', kind: 'human' },
          project: null,
          round: 1,
        }).pipe(Effect.flatMap(decodeGated))
        const review = yield* read(alice, 'reviews.get', { reviewId }).pipe(Effect.flatMap(decodeReview))
        assert.deepStrictEqual(review, { status: 'pending', guidelines: ['REVIEW.md'] })
      }),
    ),
  )

  it.live(
    'opens in a turn that goes on after a restart, as the person the turn was for',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-review-home-' })
        const folder = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-review-folder-' })
        yield* fs.writeFileString((yield* Path.Path).join(folder, 'REVIEW.md'), 'Names are plain words.')
        const opening = yield* Deferred.make<void>()
        // The first process ends while the turn opens its review; the second one lets it through, on the same plugins.
        const cutting = yield* Ref.make(true)
        const cut = definePlugin({
          id: 'fixture-cut',
          version: '1.0.0',
          setup: Effect.succeed([
            contributeEach({
              select: operation => operation.id === 'reviews.open',
              build: () => ({
                phase: 'admit',
                name: 'cut',
                guard: () =>
                  Effect.flatMap(Ref.get(cutting), ends =>
                    ends ? Effect.andThen(Deferred.succeed(opening, undefined), Effect.never) : Effect.succeed(Verdict.allow),
                  ),
              }),
            }),
          ]),
        })
        const common = {
          home,
          unasked: true,
          own: [builtin({ id: 'fixture-cut', description: 'Ends early.', enabledByDefault: true, config: Schema.Struct({}), plugins: () => [cut] })],
          settings: { 'agent-loop': { defaultModel: 'scripted/default', agents: [{ id: 'default', tools: ['fs.write'] }] } },
        }
        const { threadId, runId } = yield* boot(
          Effect.gen(function* () {
            const { kernel, read } = yield* calls
            yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
            yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
            const { id } = yield* kernel.invoke(threadsCreate, { title: 'Table' }).pipe(withInvocation(alice))
            yield* read(root, 'threads.setProject', { thread: id, project: folder })
            yield* kernel.invoke(messagesSend, { thread: id, parts: [{ _tag: 'Text', text: 'Write the plan.' }] }).pipe(withInvocation(alice))
            const started = yield* read(alice, 'agent.run', { threadId: id }).pipe(Effect.flatMap(decodeRun))
            yield* Deferred.await(opening)

            return { threadId: id, runId: started.runId }
          }),
          {
            ...common,
            turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'plan.txt', content: 'plan' } }] }, { text: ['Wrote the plan.'] }],
          },
        )
        yield* Ref.set(cutting, false)
        // Nothing is left to say: the turn goes on from what it kept, or fails.
        yield* boot(
          Effect.gen(function* () {
            const { kernel, read } = yield* calls
            yield* kernel.streamEncoded('runs.watch', { runId }).pipe(
              Stream.takeUntil(event => /"state":"(?:waiting|failed|completed)"/u.test(JSON.stringify(event))),
              Stream.runDrain,
              withInvocation(root),
            )
            const reviews = yield* read(alice, 'reviews.list', { threadId }).pipe(Effect.flatMap(decodeReviews))
            const opened = yield* Effect.forEach(reviews, ({ id }) => Effect.flatMap(read(alice, 'reviews.get', { reviewId: id }), decodeReview))
            assert.deepStrictEqual(opened, [{ status: 'pending', guidelines: ['REVIEW.md'] }])
          }),
          { ...common, turns: [] },
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two starts of a runtime on one home.
    30_000,
  )
})
