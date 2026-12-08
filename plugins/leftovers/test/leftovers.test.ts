import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions, uiModule } from '@maocode/runtime-contracts/ui'
import { contribute, definePlugin, type KernelShape, makeKernel, whenLoaded } from '@maocode/kernel'
import { exposeTools, toolsExposed } from '@maocode/mcp/contracts'
import { Effect, Ref, Schema } from 'effect'
import { type Leftover, leftoversList, leftoversReap, leftoversRemove, leftoversScan, type Outcome } from '../src/contracts.ts'
import { leftoversExposureEntries } from '../src/exposures.ts'
import { leftoversPlugin } from '../src/index.ts'
import { leftoversSettingsSection } from '../src/ui-metadata.ts'

/**
 * What the runtime built-in contributes around the plugin (`packages/runtime/src/leftovers-builtin.ts`): the exposure
 * on mcp's seam, which lives outside `leftoversPlugin` because `@maocode/mcp` reaches this package through
 * `@maocode/runs`. The Settings section is the plugin's own (`src/plugin.ts`), so the layout's list starts empty here.
 */
const runtimeFixture = definePlugin({
  id: 'leftovers-runtime-fixture',
  version: '1.0.0',
  operations: [toolsExposed, uiContributions, uiModule],
  setup: Effect.succeed([
    contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) }),
    // The plugin contributes its own Settings section (`src/plugin.ts`); this is the empty list it appends to.
    contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) }),
    contribute(uiModule).impl({
      name: 'base',
      strength: 'default',
      run: input => Effect.die(new Error(`no ui/ folder serves ${input.plugin}/${input.path}`)),
    }),
    exposeTools({ name: 'leftovers', entries: leftoversExposureEntries }),
  ]),
})

const item = (id: string, removable = true, blocker: string | null = null): Leftover => ({
  id,
  kind: 'fixture',
  title: `title ${id}`,
  detail: `detail ${id}`,
  since: 1_000,
  removable,
  blocker,
  owner: null,
  ownerGone: false,
})

/** Kind `fixture`: two items, one blocked; its reaps land in a `Ref` so the test sees exactly which ids were asked for. */
const fixturePlugin = (reaped: Ref.Ref<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'leftovers-fixture',
    version: '1.0.0',
    setup: Effect.sync(() => {
      const items = [item('fixture:a'), item('fixture:b', false, 'a fixture blocker says why')]
      const scan = () => Effect.succeed(items)
      return [
        whenLoaded(contribute(leftoversScan).impl({ name: 'fixture', match: { keys: ['fixture'] }, run: scan })),
        whenLoaded(
          contribute(leftoversReap).impl({
            name: 'fixture',
            match: { keys: ['fixture'] },
            run: input =>
              Effect.gen(function* () {
                const fresh = yield* scan()
                const removable = input.ids.filter(id => fresh.some(entry => entry.id === id && entry.removable))
                yield* Ref.update(reaped, previous => [...previous, ...removable])
                return input.ids.map((id): Outcome =>
                  removable.includes(id)
                    ? { id, removed: true, message: 'Removed.' }
                    : { id, removed: false, message: 'Not a current leftover: run leftovers.list again.' },
                )
              }),
          }),
        ),
      ]
    }),
  })

/** The plugin under test, the wiring its built-in does, the fixture kind, and a kind nobody owns. */
const withKernel = (reaped: Ref.Ref<ReadonlyArray<string>>) =>
  makeKernel([runtimeFixture, fixturePlugin(reaped), leftoversPlugin({ kinds: ['fixture', 'nobody'] })]).pipe(Effect.provide(NodeServices.layer))

const exposedIds = (kernel: KernelShape) =>
  kernel.invoke(toolsExposed, {}).pipe(Effect.map(exposed => exposed.map(entry => `${entry._tag}:${entry._tag === 'Resource' ? entry.uri : entry.operation}`)))

describe('leftovers', () => {
  it.effect('lists each kind, reports a kind with no owner as unavailable, and never fails the whole preview', () =>
    Effect.gen(function* () {
      const reaped = yield* Ref.make<ReadonlyArray<string>>([])
      const kernel = yield* withKernel(reaped)
      const listed = yield* kernel.invoke(leftoversList, {})
      assert.deepStrictEqual(
        listed.items.map(entry => entry.id),
        ['fixture:a', 'fixture:b'],
      )
      assert.deepStrictEqual(listed.kinds, [
        { kind: 'fixture', state: 'ok', count: 2, message: null },
        { kind: 'nobody', state: 'unavailable', count: 0, message: 'Enable the plugin that owns nobody leftovers, or drop it from leftovers.kinds.' },
      ])
    }).pipe(Effect.scoped),
  )

  it.effect('removes only the ids a fresh scan still lists as removable, and answers every other id', () =>
    Effect.gen(function* () {
      const reaped = yield* Ref.make<ReadonlyArray<string>>([])
      const kernel = yield* withKernel(reaped)
      const removed = yield* kernel.invoke(leftoversRemove, {
        ids: ['fixture:a', 'fixture:b', 'fixture:forged', 'nobody:x', 'ghost:x'],
        confirm: true,
      })
      assert.deepStrictEqual(removed.outcomes, [
        { id: 'fixture:a', removed: true, message: 'Removed.' },
        { id: 'fixture:b', removed: false, message: 'Not a current leftover: run leftovers.list again.' },
        { id: 'fixture:forged', removed: false, message: 'Not a current leftover: run leftovers.list again.' },
        { id: 'nobody:x', removed: false, message: 'Enable the plugin that owns nobody leftovers, or drop it from leftovers.kinds.' },
        { id: 'ghost:x', removed: false, message: 'Unknown leftover kind ghost: leftovers.list names the kinds this installation lists.' },
      ])
      assert.deepStrictEqual(yield* Ref.get(reaped), ['fixture:a'], 'only the removable id ever reached the owner')
    }).pipe(Effect.scoped),
  )

  it('requires confirm: true with no default', () => {
    assert.strictEqual(Schema.decodeUnknownExit(leftoversRemove.input)({ ids: ['fixture:a'] })._tag, 'Failure')
    assert.strictEqual(Schema.decodeUnknownExit(leftoversRemove.input)({ ids: [], confirm: true })._tag, 'Failure')
    assert.strictEqual(Schema.decodeUnknownExit(leftoversRemove.input)({ ids: ['fixture:a'], confirm: true })._tag, 'Success')
    assert.strictEqual(Schema.decodeUnknownExit(leftoversRemove.input)({ ids: ['not-a-kind'], confirm: true })._tag, 'Failure')
  })

  it.effect('exposes the preview and the removal as tools, destructive for removal, and both seams as internal', () =>
    Effect.gen(function* () {
      const reaped = yield* Ref.make<ReadonlyArray<string>>([])
      const kernel = yield* withKernel(reaped)
      assert.deepStrictEqual(yield* exposedIds(kernel), [
        'Tool:leftovers.list',
        'Tool:leftovers.remove',
        'Internal:leftovers.scan',
        'Internal:leftovers.reap',
        'Internal:leftovers.own',
        'Internal:leftovers.disown',
        'Internal:leftovers.ownerGone',
      ])
      const remove = (yield* kernel.invoke(toolsExposed, {})).find(entry => entry._tag === 'Tool' && entry.operation === 'leftovers.remove')
      assert.deepInclude(remove, { destructive: true })
    }).pipe(Effect.scoped),
  )

  it.effect('contributes its Settings section as an Effect UI island (drawn in ui.effect.test.ts)', () =>
    Effect.gen(function* () {
      const reaped = yield* Ref.make<ReadonlyArray<string>>([])
      const kernel = yield* withKernel(reaped)
      const sections = (yield* kernel.invoke(uiContributions, {})).filter(entry => entry._tag === 'SettingsSection')
      assert.deepStrictEqual(
        sections.map(entry => [entry.id, 'source' in entry ? entry.source : null]),
        [['leftovers.settings', leftoversSettingsSection.source]],
      )
    }).pipe(Effect.scoped),
  )
})
