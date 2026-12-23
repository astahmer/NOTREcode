import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { CallerOwner, CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { leftoversPlugin } from '../src/index.ts'
import { leftoversDeclare, leftoversList, leftoversPreview, leftoversRemove, leftoversUndeclare } from '../src/contracts.ts'
import { mcpPlugin } from '@notrecode/mcp/plugin'
import { runsPlugin } from '@notrecode/runs'
import { layerEnvSecrets } from '@notrecode/runtime'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsArchive, threadsCreate } from '@notrecode/threads/contracts'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { triggersCreate, triggersGet, triggersPlugin } from '@notrecode/triggers'

/**
 * Clean-up steps, the function an effect returns: a thread declares one tool call, `leftovers.list { thread }` shows it,
 * and a person's confirmed clean-up makes it through the real `tools.call`, beside the real threads and
 * triggers a thread's clean-up covers.
 */

const archived = 'thread-archived'

const probeNote = defineOperation({ id: 'probe.note', kind: 'mutation', input: Schema.Struct({ text: Schema.String }), output: Schema.Int })
const probeFail = defineOperation({
  id: 'probe.fail',
  kind: 'mutation',
  input: Schema.Struct({}),
  output: Schema.Int,
  error: Schema.Struct({ _tag: Schema.Literal('ProbeFailed'), message: Schema.String }),
})
const probeHang = defineOperation({ id: 'probe.hang', kind: 'mutation', input: Schema.Struct({}), output: Schema.Int })
const probeAsked = defineOperation({ id: 'probe.asked', kind: 'mutation', input: Schema.Struct({}), output: Schema.Int })
const probeNested = defineOperation({
  id: 'probe.nested',
  kind: 'mutation',
  description: 'Create a probe: a titled thing. Returns nothing.',
  input: Schema.Struct({ title: Schema.String, scope: Schema.Struct({ kind: Schema.String }), tags: Schema.Array(Schema.String) }),
  output: Schema.Int,
})
const probeHidden = defineOperation({ id: 'probe.hidden', kind: 'mutation', input: Schema.Struct({}), output: Schema.Int })

interface Seen {
  readonly text: string
  readonly invocation: Invocation
  readonly asOwner: boolean
}

const probePlugin = (seen: Array<Seen>) =>
  definePlugin({
    id: 'cleanup-probe',
    version: '1.0.0',
    operations: [probeNote, probeFail, probeHang, probeAsked, probeNested, probeHidden],
    setup: Effect.succeed([
      contribute(probeNote).impl({
        name: 'note',
        run: ({ text }) =>
          Effect.gen(function* () {
            seen.push({ text, invocation: yield* CurrentInvocation, asOwner: yield* CallerOwner })

            return seen.length
          }),
      }),
      contribute(probeFail).impl({ name: 'fail', run: () => Effect.fail({ _tag: 'ProbeFailed' as const, message: 'the draft is already closed' }) }),
      contribute(probeHang).impl({ name: 'hang', run: () => Effect.never }),
      contribute(probeAsked).impl({ name: 'asked', run: () => Effect.succeed(0) }),
      contribute(probeAsked).admit({ name: 'ask', guard: () => Effect.succeed(Verdict.ask('it closes a pull request')) }),
      contribute(probeNested).impl({ name: 'nested', run: () => Effect.succeed(0) }),
      contribute(probeHidden).impl({ name: 'hidden', run: () => Effect.succeed(0) }),
      exposeTools({
        name: 'probe',
        entries: ['probe.note', 'probe.fail', 'probe.hang', 'probe.asked', 'probe.nested'].map(operation => ({ _tag: 'Tool' as const, operation })),
      }),
    ]),
  })

const agentOf = (thread: string) => withInvocation({ participant: { id: 'agent:builder', kind: 'agent' }, scope: { thread }, correlationId: 'cleanup-steps' })
const agent = agentOf(archived)
const person = withInvocation({ participant: { id: 'local', kind: 'human' }, scope: {}, correlationId: 'cleanup-steps' })

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-cleanup-steps-' })
  const services = yield* Layer.build(
    Layer.mergeAll(
      SqlitePlatform.node({ filename: path.join(dir, 'notrecode.sqlite') }),
      NodeServices.layer,
      layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
    ),
  )
  const seen: Array<Seen> = []
  const kernel = yield* makeKernelWithBus([
    threadsPlugin,
    runsPlugin(),
    mcpPlugin({}),
    triggersPlugin({ reconcileInterval: '1 hour', restartDelay: '50 millis' }),
    leftoversPlugin({ home: path.join(dir, 'home'), kinds: ['owned', 'trigger'], stepTimeout: '50 millis' }),
    probePlugin(seen),
  ]).pipe(Effect.provideContext(services))

  return { kernel, seen, dir, fs, path }
})

const declareStep = (kernel: KernelShape, key: string, operation: string, input: Schema.JsonObject = {}) =>
  kernel.invoke(leftoversDeclare, { kind: 'step', key, title: key, detail: 'undo what the thread set up', step: { operation, input } }).pipe(agent)

/** What a person does: read the preview, then confirm exactly it. */
const cleanUp = (kernel: KernelShape, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { token } = yield* kernel.invoke(leftoversPreview, { action: 'remove', ids: [...ids], thread: archived }).pipe(person)
    return yield* kernel.invoke(leftoversRemove, { ids: [...ids], confirm: true, expectedToken: token, thread: archived }).pipe(person)
  })

const rowsOf = (kernel: KernelShape, thread = archived) =>
  Effect.map(kernel.invoke(leftoversList, { thread }), list => list.items.map(item => [item.id, item.plan?.verb, item.action] as const))

describe('clean-up steps', () => {
  it.live('a declared step is listed with its exact call, and runs once, last declared first, as the agent that declared it', () =>
    Effect.gen(function* () {
      const { kernel, seen } = yield* setup
      const first = yield* declareStep(kernel, 'first', 'probe.note', { text: 'one' })
      const second = yield* declareStep(kernel, 'second', 'probe.note', { text: 'two' })
      assert.deepStrictEqual([...(yield* rowsOf(kernel))].toSorted(), [
        [first.id, 'run', 'calls probe.note {"text":"one"}'],
        [second.id, 'run', 'calls probe.note {"text":"two"}'],
      ])
      assert.lengthOf(seen, 0, 'listing and declaring run nothing')

      const result = yield* cleanUp(kernel, [first.id, second.id]).pipe(Effect.provideService(CallerOwner, true))
      assert.deepStrictEqual(
        result.outcomes.map(outcome => [outcome.removed, outcome.message]),
        [
          [true, 'Ran probe.note.'],
          [true, 'Ran probe.note.'],
        ],
      )
      assert.deepStrictEqual(
        seen.map(each => each.text),
        ['two', 'one'],
      )
      assert.deepStrictEqual(seen[0]?.invocation.participant, { id: 'cleanup:second', kind: 'automation', onBehalfOf: { id: 'agent:builder', kind: 'agent' } })
      assert.strictEqual(seen[0]?.invocation.scope.thread, archived)
      assert.isFalse(seen[0]?.asOwner, 'the person’s own standing never reaches the step')
      assert.deepStrictEqual(yield* rowsOf(kernel), [], 'a step that ran is gone')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('the card reads a step in its tool’s own words with every input, nested ones included', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setup
      yield* declareStep(kernel, 'undo', 'probe.nested', { title: 'Findings', scope: { kind: 'team' }, tags: ['a'] })
      yield* declareStep(kernel, 'bare', 'probe.fail')
      const { items } = yield* kernel.invoke(leftoversList, { thread: archived })
      assert.deepStrictEqual(items.map(item => item.plan?.why).toSorted(), ['Create a probe: title "Findings", scope "team", tags ["a"]', 'calls probe.fail'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a scratch folder names its files and says what they weigh, and a link is never followed out of it', () =>
    Effect.gen(function* () {
      const { kernel, dir, fs, path } = yield* setup
      const folder = path.join(dir, '.tmp', 'scratch')
      const outside = path.join(dir, 'outside')
      yield* fs.makeDirectory(path.join(folder, 'deep'), { recursive: true })
      yield* fs.makeDirectory(outside)
      yield* fs.writeFileString(path.join(outside, 'big'), 'x'.repeat(5_000))
      yield* fs.writeFileString(path.join(folder, 'a'), 'x'.repeat(1_000))
      yield* fs.writeFileString(path.join(folder, 'deep', 'b'), 'x'.repeat(24))
      yield* fs.symlink(outside, path.join(folder, 'link'))
      yield* kernel
        .invoke(leftoversDeclare, { kind: 'tmp', key: folder, title: 'scratch', detail: 'files', path: folder, marker: path.join(folder, '.owner') })
        .pipe(agent)
      yield* fs.writeFileString(path.join(folder, '.owner'), 'the marker is not one of its files')
      const [item] = (yield* kernel.invoke(leftoversList, { thread: archived })).items
      assert.strictEqual(item?.sizeBytes, 1_024)
      assert.strictEqual(item?.brief, 'a, deep/b, link')

      for (let index = 0; index < 2_000; index += 1) yield* fs.writeFileString(path.join(folder, `f${index}`), '')
      const [many] = (yield* kernel.invoke(leftoversList, { thread: archived })).items
      assert.strictEqual(many?.plan?.why ?? many?.blocker, 'over 2000 scratch files, size not measured, gone for good')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('refuses a command, the clean-up itself, an unknown or hidden tool, and an input that does not fit', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setup
      const refused = (operation: string, input?: Schema.JsonObject) =>
        Effect.map(Effect.flip(declareStep(kernel, 'bad', operation, input)), error => error.message)
      for (const operation of ['shell.exec', 'processes.start', 'codemode.run', 'tools.call', 'leftovers.remove'])
        assert.include(yield* refused(operation), 'never a command', operation)
      assert.include(yield* refused('probe.missing'), 'no tool is named probe.missing')
      assert.include(yield* refused('probe.hidden'), 'not offered as a tool')
      assert.include(yield* refused('probe.note', { text: 3 }), 'does not fit probe.note')
      assert.include(yield* refused('probe.note', { text: 'x'.repeat(2_100) }), 'too long')
      assert.deepStrictEqual(yield* rowsOf(kernel), [], 'a refused step leaves no row')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a step that fails or does not answer stays, says why, and holds what would be deleted after it', () =>
    Effect.gen(function* () {
      const { kernel, dir, fs, path } = yield* setup
      const folder = path.join(dir, '.tmp', 'scratch')
      const marker = path.join(folder, '.owner')
      yield* fs.makeDirectory(folder, { recursive: true })
      const tmp = yield* kernel.invoke(leftoversDeclare, { kind: 'tmp', key: folder, title: 'scratch', detail: 'files', path: folder, marker }).pipe(agent)
      yield* fs.writeFileString(marker, `${tmp.id}\n`)

      for (const [operation, words] of [
        ['probe.fail', 'the draft is already closed'],
        ['probe.hang', 'did not answer within 50ms'],
        ['probe.asked', 'needs an approval nobody gave'],
      ] as const) {
        const step = yield* declareStep(kernel, 'undo', operation)
        const { outcomes } = yield* cleanUp(kernel, [tmp.id, step.id])
        assert.deepStrictEqual(
          outcomes.map(outcome => outcome.removed),
          [false, false],
          operation,
        )
        assert.include(outcomes[1]?.message, words)
        assert.isTrue(yield* fs.exists(folder), 'the folder the step may still need is kept')
        assert.include(
          (yield* rowsOf(kernel)).map(each => each[0]),
          step.id,
        )
      }

      yield* kernel.invoke(leftoversUndeclare, { id: 'owned:step/undo' }).pipe(agent)
      const { outcomes } = yield* cleanUp(kernel, [tmp.id])
      assert.isTrue(outcomes[0]?.removed, outcomes[0]?.message)
      assert.isFalse(yield* fs.exists(folder))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('only a person runs a step, and only the declaring thread withdraws it', () =>
    Effect.gen(function* () {
      const { kernel, seen } = yield* setup
      const step = yield* declareStep(kernel, 'undo', 'probe.note', { text: 'x' })
      const byAgent = yield* kernel.invoke(leftoversRemove, { ids: [step.id], confirm: true, thread: archived }).pipe(agent)
      assert.isFalse(byAgent.outcomes[0]?.removed)
      const other = yield* kernel.invoke(leftoversUndeclare, { id: step.id }).pipe(agentOf('thread-other'), Effect.flip)
      assert.include(other.message, 'not declared by this thread')

      assert.isTrue((yield* kernel.invoke(leftoversUndeclare, { id: step.id }).pipe(agent)).removed)
      assert.isFalse((yield* kernel.invoke(leftoversUndeclare, { id: step.id }).pipe(agent)).removed, 'withdrawn once')
      assert.lengthOf(seen, 0, 'nothing ran')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a wake nobody declared is listed for its own thread only, and turned off once that thread is archived', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setup
      const threadWithWake = Effect.gen(function* () {
        const { id } = yield* kernel.invoke(threadsCreate, { title: 'Clean-up' }).pipe(person)
        const wake = yield* kernel
          .invoke(triggersCreate, {
            name: `wake ${id}`,
            source: { type: 'timer', config: { every: '30m' } },
            action: { _tag: 'Wake', threadId: id, message: 'check the build' },
          })
          .pipe(agentOf(id))

        return { id, wake: wake.id, row: `trigger:${wake.id}` }
      })
      const own = yield* threadWithWake
      const other = yield* threadWithWake
      assert.deepStrictEqual(yield* rowsOf(kernel, own.id), [[own.row, 'turn-off', `disable trigger wake ${own.id}`]])
      assert.strictEqual((yield* kernel.invoke(leftoversList, { thread: own.id })).items[0]?.title, 'Wake-up: check the build')

      const attempt = Effect.gen(function* () {
        const ids = [own.row, other.row]
        const { token } = yield* kernel.invoke(leftoversPreview, { action: 'remove', ids, thread: own.id })
        const { outcomes } = yield* kernel.invoke(leftoversRemove, { ids, confirm: true, expectedToken: token, thread: own.id })
        const armed = yield* Effect.forEach([own.wake, other.wake], id => Effect.map(kernel.invoke(triggersGet, { id }), found => found.enabled))

        return { removed: outcomes.map(outcome => outcome.removed), armed }
      }).pipe(person)
      assert.deepStrictEqual(yield* attempt, { removed: [false, false], armed: [true, true] }, 'an open thread keeps its wakes, even confirmed')

      yield* kernel.invoke(threadsArchive, { thread: own.id }).pipe(person)
      assert.deepStrictEqual(yield* attempt, { removed: [true, false], armed: [false, true] })
      assert.deepStrictEqual((yield* kernel.invoke(leftoversList, {})).items, [], 'without a thread an armed wake is no leftover')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
