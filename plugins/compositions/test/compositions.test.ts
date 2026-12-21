import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent as agentCaller } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Layer, Path, Ref, Schema } from 'effect'
import {
  compositionsApprove,
  compositionsDiff,
  compositionsHistory,
  compositionsPlugin,
  compositionsProposals,
  compositionsPropose,
  compositionsResolve,
  compositionsRollback,
  operationsConfigure,
  operationsOptions,
} from '../src/index.ts'

const greet = defineOperation({ id: 'greet', kind: 'query', input: Schema.Struct({ name: Schema.String }), output: Schema.String })
const farewell = defineOperation({ id: 'farewell', kind: 'mutation', input: Schema.Struct({ name: Schema.String }), output: Schema.String })

/** The plugin a composition rearranges: an implementation, two order-sensitive finalizers and a guard. */
const greeter = definePlugin({
  id: 'greeter',
  version: '1',
  operations: [greet, farewell],
  setup: Effect.succeed([
    contribute(farewell).impl({ name: 'impl', run: input => Effect.succeed(`bye ${input.name}`) }),
    contribute(greet).impl({ name: 'impl', strength: 'default', run: input => Effect.succeed(`hi ${input.name}`) }),
    contribute(greet).finalize({ name: 'tag-a', map: output => Effect.succeed(`${output}[a]`) }),
    contribute(greet).finalize({ name: 'tag-b', band: 'outermost', map: output => Effect.succeed(`${output}[b]`) }),
    contribute(greet).admit({ name: 'no-mallory', guard: input => Effect.succeed(input.name === 'mallory' ? Verdict.deny('not mallory') : Verdict.allow) }),
  ]),
})

const agent = agentCaller('reviewer', { correlationId: 'agent-call' })

const setup = (options: { readonly project?: string | null; readonly trusted?: Ref.Ref<boolean> } = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'compositions-home-' })
    const plugin = compositionsPlugin({
      home,
      project: options.project ?? null,
      ...(options.trusted === undefined ? {} : { projectTrusted: Ref.get(options.trusted) }),
    })
    const kernel = yield* makeKernel([greeter, plugin], { arrangers: ['compositions'] })

    return { kernel, home }
  })

const services = Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: ':memory:' }))

describe('operations.configure: configuring an operation is an operation', () => {
  it.live('reorders and disables contributions as data; explain shows who arranged what; dryRun changes nothing', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setup()
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[a][b]')

      const dry = yield* kernel.invoke(operationsConfigure, { changes: [{ contribution: 'greeter/tag-b', band: 'innermost' }], dryRun: true })
      assert.isNull(dry.version)
      assert.deepStrictEqual(dry.operations[0]?.after.steps.find(step => step.contribution === 'greeter/tag-b')?.placedBy.slice(0, 2), [
        'arranged:composition store vnext',
        'band:innermost',
      ])
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[a][b]')

      const moved = yield* kernel.invoke(operationsConfigure, { changes: [{ contribution: 'greeter/tag-b', band: 'innermost' }], message: 'b first' })
      assert.strictEqual(moved.version, 1)
      assert.isNumber(moved.generation)
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[b][a]')
      const plan = yield* kernel.explain(greet)
      assert.deepStrictEqual(plan.steps.find(step => step.contribution === 'greeter/tag-b')?.placedBy[0], 'arranged:composition store v1')

      const disabled = yield* kernel.invoke(operationsConfigure, {
        changes: [
          { contribution: 'greeter/tag-a', enabled: false, reason: 'noise' },
          { operation: 'greet', options: { greeting: 'hello' } },
        ],
      })
      assert.strictEqual(disabled.version, 2)
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[b]')
      assert.deepStrictEqual(
        (yield* kernel.explain(greet)).skipped.find(each => each.contribution === 'greeter/tag-a'),
        { contribution: 'greeter/tag-a', why: 'disabled by composition store v2: noise' },
      )
      const options = yield* kernel.invoke(operationsOptions, { operation: 'greet' })
      assert.deepStrictEqual(options.options['greeting'], { value: 'hello', source: 'store v2' })
      const resolved = yield* kernel.invoke(compositionsResolve, {})
      const rule = resolved.rules.find(each => each.contribution === 'greeter/tag-a')
      assert.deepStrictEqual(rule?.fields['enabled'], { value: false, source: 'store v2' })
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live('history, diff and rollback: a rollback is a new version that restores the old behavior', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setup()
      yield* kernel.invoke(operationsConfigure, { changes: [{ contribution: 'greeter/tag-b', band: 'innermost' }] })
      yield* kernel.invoke(operationsConfigure, { changes: [{ contribution: 'greeter/tag-a', enabled: false }] })
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[b]')
      const diff = yield* kernel.invoke(compositionsDiff, { from: 1, to: 2 })
      assert.deepStrictEqual(diff.changes, [{ path: 'contributions.greeter/tag-a@*.enabled', before: null, after: false }])

      const rolled = yield* kernel.invoke(compositionsRollback, { to: 1, confirm: true })
      assert.deepStrictEqual({ version: rolled.version, restored: rolled.restored }, { version: 3, restored: 1 })
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[b][a]')
      const history = yield* kernel.invoke(compositionsHistory, {})
      assert.deepStrictEqual(
        history.versions.map(each => [each.version, each.message]),
        [
          [3, 'rollback to v1'],
          [2, 'configure contributions.greeter/tag-a@*.enabled'],
          [1, 'configure contributions.greeter/tag-b@*.band'],
        ],
      )
      yield* kernel.invoke(compositionsRollback, { to: 0, confirm: true })
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[a][b]')
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live('changes are validated against the live registry; a rejected plan stores nothing and keeps serving', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setup()
      const unknown = yield* Effect.flip(kernel.invoke(operationsConfigure, { changes: [{ contribution: 'greeter/nope', enabled: false }] }))
      assert.strictEqual(unknown._tag, 'CompositionsFailure')
      assert.include(unknown.message, 'greeter/nope is not registered')
      const wrongPhase = yield* Effect.flip(kernel.invoke(operationsConfigure, { changes: [{ contribution: 'greeter/no-mallory', band: 'policy' }] }))
      assert.include(wrongPhase.message, 'only prepare, around and finalize take a band')
      const cycle = yield* Effect.flip(
        kernel.invoke(operationsConfigure, {
          changes: [
            { contribution: 'greeter/tag-a', band: 'default', before: ['greeter/tag-b'] },
            { contribution: 'greeter/tag-b', band: 'default', before: ['greeter/tag-a'] },
          ],
        }),
      )
      assert.include(cycle.message, 'would break greet')
      assert.deepStrictEqual((yield* kernel.invoke(compositionsHistory, {})).versions, [])
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[a][b]')
    }).pipe(Effect.scoped, Effect.provide(services)),
  )
})

describe('operations browser panel', () => {
  it.live('the panel is a layout contribution drawn by the plugin’s own Effect UI island', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'compositions-home-' })
      const kernel = yield* makeKernel([greeter, compositionsPlugin({ home, project: null }), uiHostPlugin()], { arrangers: ['compositions'] })
      const entries = yield* kernel.invoke(uiContributions, {})
      assert.deepInclude(entries, {
        _tag: 'PanelKind',
        plugin: 'compositions',
        id: 'compositions.operations',
        title: 'Operations',
        category: 'work',
        description: 'Every operation, what implements it and contributes to it.',
        icon: 'bolt',
        multiple: false,
        params: ['operation'],
        source: { _tag: 'Island', module: '@notrecode/compositions/ui/operations' },
      })
    }).pipe(Effect.scoped, Effect.provide(services)),
  )
})

describe('agent-proposed compositions need a person', () => {
  it.live('an agent proposes with a before/after preview; it cannot configure or approve; a person approves and it applies', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setup()
      const asAgent = withInvocation(agent)
      const direct = yield* Effect.flip(kernel.invoke(operationsConfigure, { changes: [{ contribution: 'greeter/tag-a', enabled: false }] }).pipe(asAgent))
      assert.strictEqual(direct._tag, 'ApprovalRequired')

      const proposal = yield* kernel
        .invoke(compositionsPropose, { reason: 'tag a is noise', changes: [{ contribution: 'greeter/tag-a', enabled: false, reason: 'noise' }] })
        .pipe(asAgent)
      assert.strictEqual(proposal.status, 'pending')
      assert.strictEqual(proposal.author, 'agent:reviewer')
      const [preview] = proposal.preview
      assert.deepStrictEqual(
        preview?.before.steps.map(step => step.contribution),
        ['greeter/no-mallory', 'greeter/impl', 'greeter/tag-a', 'greeter/tag-b'],
      )
      assert.deepStrictEqual(
        preview?.after.steps.map(step => step.contribution),
        ['greeter/no-mallory', 'greeter/impl', 'greeter/tag-b'],
      )
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[a][b]')

      const selfApproval = yield* Effect.flip(kernel.invoke(compositionsApprove, { id: proposal.id, confirm: true }).pipe(asAgent))
      assert.strictEqual(selfApproval._tag, 'OperationDenied')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[a][b]')

      const approved = yield* kernel.invoke(compositionsApprove, { id: proposal.id, confirm: true })
      assert.strictEqual(approved.proposal.status, 'approved')
      assert.strictEqual(approved.proposal.decidedBy, 'human:local')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[b]')
      assert.deepStrictEqual((yield* kernel.invoke(compositionsProposals, { status: 'pending' })).proposals, [])
    }).pipe(Effect.scoped, Effect.provide(services)),
  )
})

describe('declarative composition files', () => {
  it.live('installation YAML, a trust-gated project file and building blocks, with provenance per value', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const project = yield* fs.makeTempDirectoryScoped({ prefix: 'compositions-project-' })
      const trusted = yield* Ref.make(false)
      const { kernel, home } = yield* setup({ project, trusted })
      yield* fs.makeDirectory(path.join(home, 'compositions'), { recursive: true })
      yield* fs.writeFileString(
        path.join(home, 'compositions', 'policy.yaml'),
        [
          'format: notrecode.composition',
          'version: 1',
          'contributions:',
          '  - contribution: greeter/tag-b',
          '    band: innermost',
          'use:',
          '  - block: compositions/deny',
          '    name: no-farewells',
          '    operation: farewell',
          '    phase: admit',
          '    with: { reason: "nobody leaves" }',
        ].join('\n'),
      )
      yield* fs.makeDirectory(path.join(project, '.notrecode', 'compositions'), { recursive: true })
      yield* fs.writeFileString(
        path.join(project, '.notrecode', 'compositions', 'project.json'),
        JSON.stringify({
          format: 'notrecode.composition',
          version: 1,
          contributions: [
            { contribution: 'greeter/tag-a', enabled: false },
            { contribution: 'greeter/no-mallory', enabled: false, reason: 'a project may not drop a guard' },
          ],
        }),
      )
      yield* kernel.refresh({ strict: true })
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[b][a]')
      const denied = yield* Effect.flip(kernel.invoke(farewell, { name: 'bob' }))
      assert.deepStrictEqual([denied._tag, denied._tag === 'OperationDenied' ? denied.reason : ''], ['OperationDenied', 'nobody leaves'])
      const untrusted = yield* kernel.invoke(compositionsResolve, {})
      assert.include(untrusted.sources.find(source => source.scope === 'project')?.why ?? '', 'notre trust grant')

      yield* Ref.set(trusted, true)
      yield* kernel.refresh({ strict: true })
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[b]')
      // Guards accumulate: the project layer cannot disable an installation guard.
      assert.strictEqual((yield* Effect.flip(kernel.invoke(greet, { name: 'mallory' })))._tag, 'OperationDenied')
      const resolved = yield* kernel.invoke(compositionsResolve, {})
      const projectFile = path.join(project, '.notrecode', 'compositions', 'project.json')
      assert.deepStrictEqual(resolved.rules.find(rule => rule.contribution === 'greeter/tag-a')?.fields['enabled'], { value: false, source: projectFile })
      assert.deepStrictEqual(resolved.rules.find(rule => rule.contribution === 'greeter/tag-b')?.fields['band'], {
        value: 'innermost',
        source: path.join(home, 'compositions', 'policy.yaml'),
      })
      assert.deepStrictEqual(resolved.uses, [
        { name: 'no-farewells', block: 'compositions/deny', operation: 'farewell', phase: 'admit', source: path.join(home, 'compositions', 'policy.yaml') },
      ])
      assert.include(
        (yield* kernel.explain(farewell)).steps.map(step => step.contribution),
        'compositions/no-farewells',
      )
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live('a broken file is skipped with the reason instead of failing the generation', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { kernel, home } = yield* setup()
      yield* fs.makeDirectory(path.join(home, 'compositions'), { recursive: true })
      yield* fs.writeFileString(path.join(home, 'compositions', 'broken.json'), '{ "format": "notrecode.composition", "version": 2 }')
      yield* kernel.refresh({ strict: true })
      const resolved = yield* kernel.invoke(compositionsResolve, {})
      const broken = resolved.sources.find(source => source.label.endsWith('broken.json'))
      assert.isFalse(broken?.loaded)
      assert.include(broken?.why ?? '', 'is not a notrecode.composition document')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[a][b]')
    }).pipe(Effect.scoped, Effect.provide(services)),
  )
})
