import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { makeMemoryRemote } from '@notrecode/outside-sync/testing'
import { defineWorkBackend, workstreamPlugin } from '@notrecode/workstream'
import { WorkstreamFailure, workstreamBackends, workstreamSync } from '@notrecode/workstream/contracts'
import { Effect } from 'effect'
import { makeScratchRepository, scratchRepository } from './work-fixture.ts'

/**
 * B1/B4/B6 of plans/work/workstream-backends.md: the tracker seam on the sync engine. A backend registered as a
 * contribution is listed by `workstream.backends`, is read through `workstream.backend.pull` and written through
 * `workstream.backend.write`; a sync called without `dryRun: false` reads the tracker, plans its writes and writes
 * nothing, and one a person asked for runs the pass as a durable run. A second preview makes no call (the echo of our
 * own write is the agreed base), and a tracker edit to a repository-owned field becomes a proposal, never an overwrite.
 */

/** The mcp plugin's exposure registry, the way the other workstream tests mount it: `[ ]` until a plugin marks one. */
const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

/** A backend whose tracker is the engine's in-memory remote, so a test never reaches GitHub or Linear. */
const memoryBackend = (remote: Effect.Success<ReturnType<typeof makeMemoryRemote>>) =>
  definePlugin({
    id: 'memory-backend',
    version: '1.0.0',
    setup: Effect.succeed([
      ...defineWorkBackend({
        backend: { id: 'memory', kind: 'github' },
        pull: input => remote.pull(input),
        write: input => remote.write(input.request).pipe(Effect.mapError(error => new WorkstreamFailure({ message: error.message, hint: error.hint }))),
      }),
    ]),
  })

/** The sync a test drives: one kernel, one scratch repository, the fixture's window. */
const makeSync =
  (kernel: KernelShape, root: string) =>
  (options: { readonly dryRun?: boolean } = {}) =>
    kernel.invoke(workstreamSync, { root, from: 'base', to: 'main', ...options })

const makeBackends = (kernel: KernelShape) => kernel.invoke(workstreamBackends, {})

/** One scratch repository, one in-memory tracker, one kernel: the syncs below share one binding's state. */
const withSync = <A, E>(
  body: (input: {
    readonly remote: Effect.Success<ReturnType<typeof makeMemoryRemote>>
    readonly backends: ReturnType<typeof makeBackends>
    readonly sync: ReturnType<typeof makeSync>
  }) => Effect.Effect<A, E>,
  repository = scratchRepository,
) =>
  Effect.gen(function* () {
    const scratch = yield* repository
    const remote = yield* makeMemoryRemote()
    return yield* Effect.gen(function* () {
      const kernel = yield* makeKernel([exposureBase, runsPlugin(), workstreamPlugin(), memoryBackend(remote)])
      return yield* body({ remote, backends: makeBackends(kernel), sync: makeSync(kernel, scratch.root) })
    }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('workstream tracker backend seam', () => {
  it.effect('lists a registered backend and previews its plan, writing nothing to the tracker', () =>
    withSync(({ remote, sync, backends: listBackends }) =>
      Effect.gen(function* () {
        const backends = yield* listBackends
        const result = yield* sync()
        assert.deepStrictEqual(backends, [{ id: 'memory', kind: 'github' }], 'the registered backend is listed')
        assert.strictEqual(result.dryRun, true, 'dryRun defaults to true')
        assert.deepStrictEqual(
          result.projections.map(projection => [projection.nodeId, projection.kind, projection.title, projection.status]),
          [
            ['pn000001', 'issue', 'Files and search', 'partial'],
            ['pn000002', 'issue', 'Terminal', 'open'],
          ],
          'one Projection per work node the window changed, the untouched workstream file left out',
        )
        assert.deepStrictEqual(
          result.projections[0]?.checklist.map(item => [item.id, item.checked]),
          [
            ['aaaa0001', true],
            ['aaaa0002', false],
            ['aaaa0003', false],
          ],
          'a box a landed Work-Done ticked reads done, an item only advanced does not',
        )
        assert.deepStrictEqual(
          result.passes.map(pass => [pass.backend.id, pass.runId, pass.plan.creates.map(create => create.localId)]),
          [['memory', null, ['pn000001', 'pn000002']]],
          'the preview plans one create per node the tracker does not hold, and starts no run',
        )
        assert.deepStrictEqual(yield* remote.calls, [], 'a preview writes nothing to the tracker')
      }),
    ),
  )

  it.effect('creates the tracker objects once, then plans nothing on the next preview', () =>
    withSync(({ remote, sync }) =>
      Effect.gen(function* () {
        const written = yield* sync({ dryRun: false })
        assert.strictEqual(written.dryRun, false)
        assert.deepStrictEqual(
          written.passes.map(pass => [pass.runId !== null, pass.plan.creates.length]),
          [[true, 2]],
          'a sync asked for starts the pass as a durable run',
        )
        const created = yield* remote.pull({ cursor: null })
        assert.deepStrictEqual(
          created.items.map(entity => entity.fields.title),
          ['Files and search', 'Terminal'],
          'the pass created one tracker object per node, titled as the work file reads',
        )
        const again = yield* sync()
        assert.deepStrictEqual(
          again.passes.map(pass => [pass.plan.creates.length, pass.plan.updates.length, pass.plan.archives.length]),
          [[0, 0, 0]],
          'the echo of our own write is the agreed base, so a second preview plans nothing',
        )
        assert.strictEqual((yield* remote.calls).length, 2, 'and it sends nothing else')
      }),
    ),
  )

  it.effect('never projects an internal node onto a tracker, and counts it as skipped', () =>
    withSync(
      ({ remote, sync }) =>
        Effect.gen(function* () {
          const preview = yield* sync()
          assert.deepStrictEqual(
            preview.passes.map(pass => pass.plan.creates.map(create => create.localId)),
            [['pn000001', 'pn000002']],
            'the internal plan and the plan of an internal workstream make no create',
          )
          assert.deepStrictEqual(
            preview.projections.map(projection => projection.nodeId),
            ['pn000001', 'pn000002'],
            'and are not listed as changed nodes',
          )
          assert.strictEqual(preview.skipped, 3, 'the two internal plans and the internal workstream are counted as skipped')
          const written = yield* sync({ dryRun: false })
          assert.deepStrictEqual(
            written.passes.map(pass => pass.plan.creates.length),
            [2],
          )
          const created = yield* remote.pull({ cursor: null })
          assert.deepStrictEqual(
            created.items.map(entity => entity.fields.title).toSorted(),
            ['Files and search', 'Terminal'],
            'nothing internal reaches the tracker',
          )
        }),
      makeScratchRepository({
        'notes.md': ['---', 'work: plan', 'id: pn000003', 'workstream: ws000001', 'audience: internal', '---', '# Internal notes', '- [ ] Secret ^cccc0001'],
        'ops.md': ['---', 'work: workstream', 'id: ws000002', 'audience: internal', '---', '# Ops'],
        'keys.md': ['---', 'work: plan', 'id: pn000004', 'workstream: ws000002', '---', '# Rotate keys', '- [ ] Rotate ^cccc0002'],
      }),
    ),
  )

  it.effect('turns a tracker edit to a repository-owned field into a proposal, never an overwrite', () =>
    withSync(({ remote, sync }) =>
      Effect.gen(function* () {
        yield* sync({ dryRun: false })
        const created = yield* remote.pull({ cursor: null })
        const files = created.items.find(entity => entity.fields.title === 'Files and search')
        assert.isDefined(files, 'the plan was created')
        yield* remote.edit(files.remoteId, { title: 'Files and search (edited in the tracker)' })
        const preview = yield* sync()
        assert.deepStrictEqual(
          preview.passes.map(pass => pass.plan.proposals.map(proposal => [proposal.field, proposal.to])),
          [[['title', 'Files and search (edited in the tracker)']]],
          'the tracker edit becomes one proposal for the work file, and is not pushed over',
        )
        assert.deepStrictEqual(
          preview.passes.map(pass => pass.plan.updates.length),
          [0],
          'nothing the repository owns is written back over the tracker',
        )
      }),
    ),
  )
})
