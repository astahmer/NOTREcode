import { assert, describe, it } from '@effect/vitest'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { builtin } from '@notrecode/runtime'
import { healthList, healthReport, healthStartThread, healthThreads } from '@notrecode/runtime-contracts/health'
import { Effect, Schema } from 'effect'
import { alice, bob, boot, dave, root, scene } from './thread-scene.ts'

// Both members can create threads. This installation restricts Health reads for one of them.
const restricted = builtin({
  id: 'fixture-health-read',
  description: 'Restrict background reports.',
  enabledByDefault: true,
  config: Schema.Struct({}),
  plugins: () => [
    definePlugin({
      id: 'fixture-health-read',
      version: '1.0.0',
      setup: Effect.succeed([
        contribute(healthList).admit({
          name: 'read-reports',
          guard: () => Effect.map(CurrentInvocation, who => (who.participant.id === dave.participant.id ? Verdict.deny('Reports are private') : Verdict.allow)),
        }),
      ]),
    }),
  ],
})
const options = { own: [restricted] }
const failure = { source: 'fixture', problem: 'export failed', hint: 'Check the destination.' }

describe('Health thread access', { timeout: 30_000 }, () => {
  it.live('health.startThread requires both thread creation and health.list for rows and checks', () =>
    boot(
      Effect.gen(function* () {
        const { kernel, said, read } = yield* scene
        const { entry } = yield* kernel.invoke(healthReport, failure).pipe(withInvocation(root))
        yield* read(dave, 'threads.create', { title: 'Ordinary thread' })
        assert.strictEqual(yield* said(dave, 'health.list'), 'OperationDenied')
        assert.strictEqual(yield* said(dave, 'health.startThread', { key: entry.key }), 'OperationDenied')
        assert.strictEqual(yield* said(dave, 'health.startThread', { check: 'health' }), 'OperationDenied')
        assert.strictEqual(yield* said(dave, 'health.startThread', { all: true }), 'OperationDenied')
        assert.strictEqual(yield* said(bob, 'health.startThread', { all: true }), 'OperationDenied')
        yield* read(bob, 'health.list')
        assert.strictEqual(yield* said(bob, 'health.startThread', { key: entry.key }), 'OperationDenied')
        const started = yield* kernel.invoke(healthStartThread, { key: entry.key }).pipe(withInvocation(alice))
        assert.isFalse(started.existed)
        assert.include(started.text, failure.problem)
      }),
      options,
    ),
  )

  it.live('health.threads requires health.list and only names readable threads', () =>
    boot(
      Effect.gen(function* () {
        const { kernel, said, read } = yield* scene
        const { entry } = yield* kernel.invoke(healthReport, failure).pipe(withInvocation(root))
        const { threadId } = yield* kernel.invoke(healthStartThread, { key: entry.key }).pipe(withInvocation(alice))
        yield* read(alice, 'threads.unshare', { thread: threadId })
        assert.strictEqual(yield* said(bob, 'threads.get', { thread: threadId }), 'OperationDenied')
        yield* read(bob, 'health.list')
        assert.deepStrictEqual((yield* kernel.invoke(healthThreads, {}).pipe(withInvocation(bob))).links, [])
        assert.strictEqual((yield* kernel.invoke(healthThreads, {}).pipe(withInvocation(alice))).links[0]?.threadId, threadId)
        const other = yield* kernel.invoke(healthReport, { ...failure, problem: 'import failed' }).pipe(withInvocation(root))
        const shared = yield* kernel.invoke(healthStartThread, { key: other.entry.key }).pipe(withInvocation(alice))
        yield* read(root, 'threads.share', { thread: shared.threadId, with: bob.participant.id, rights: ['read'] })
        yield* read(bob, 'threads.get', { thread: shared.threadId })
        const visible = yield* kernel.invoke(healthThreads, {}).pipe(withInvocation(bob))
        assert.deepStrictEqual(visible.links, [{ target: `row:${other.entry.key}`, threadId: shared.threadId, title: shared.title }])
        assert.strictEqual(yield* said(dave, 'health.threads'), 'OperationDenied')
      }),
      options,
    ),
  )
})
