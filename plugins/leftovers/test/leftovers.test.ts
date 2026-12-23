import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { uiModule } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { Effect, Queue, Ref, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { type Leftover, leftoversList, leftoversReap, leftoversRemove, leftoversScan, type Outcome } from '../src/contracts.ts'
import { leftoversPlugin } from '../src/index.ts'
import { leftoversPanel, leftoversSettingsSection } from '../src/ui-metadata.ts'

/**
 * The seams the mcp and layout plugins own: the base `tools.exposed` the plugin's exposure adds to, and the empty
 * `ui.contributions` list its own Settings section (`src/plugin.ts`) is appended to.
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
  ]),
})

const item = (id: string, removable = true, blocker: string | null = null): Leftover => ({
  id,
  kind: id.slice(0, id.indexOf(':')),
  title: `title ${id}`,
  detail: `detail ${id}`,
  since: 1_000,
  removable,
  blocker,
  owner: null,
  ownerGone: false,
})

/**
 * Each kind (default `fixture`): two items, one blocked; its reaps land in a `Ref` so the test sees exactly which ids were
 * asked for, and each finished reap is offered to `reaps` when given.
 */
const fixturePlugin = (
  reaped: Ref.Ref<ReadonlyArray<string>>,
  options: { readonly kinds?: ReadonlyArray<string>; readonly reaps?: Queue.Queue<ReadonlyArray<string>> } = {},
) =>
  definePlugin({
    id: 'leftovers-fixture',
    version: '1.0.0',
    setup: Effect.sync(() => {
      const kinds = options.kinds ?? ['fixture']
      const scan = (input: { readonly kind: string }) => Effect.succeed([item(`${input.kind}:a`), item(`${input.kind}:b`, false, 'a fixture blocker says why')])
      return [
        whenLoaded(contribute(leftoversScan).impl({ name: 'fixture', match: { keys: kinds }, run: scan })),
        whenLoaded(
          contribute(leftoversReap).impl({
            name: 'fixture',
            match: { keys: kinds },
            run: input =>
              Effect.gen(function* () {
                const fresh = yield* scan(input)
                const removable = input.ids.filter(id => fresh.some(entry => entry.id === id && entry.removable))
                yield* Ref.update(reaped, previous => [...previous, ...removable])
                if (options.reaps !== undefined) yield* Queue.offer(options.reaps, removable)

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

  it.effect('sizes a copy by the bytes only it holds, what removing it frees, not by its full walk', () =>
    Effect.gen(function* () {
      // The Storage panel's seam, by id only: on a cloning volume a copy's walk counts bytes other copies also hold.
      const diskSizes = defineOperation({
        id: 'disk.sizes',
        kind: 'query',
        input: Schema.Struct({ paths: Schema.Array(Schema.String) }),
        output: Schema.Struct({
          sizes: Schema.Array(
            Schema.Struct({
              path: Schema.String,
              sizeBytes: Schema.NullOr(Schema.Int),
              uniqueBytes: Schema.NullOr(Schema.Int),
              measuredAt: Schema.NullOr(Schema.Int),
              estimated: Schema.Boolean,
            }),
          ),
        }),
      })
      const cloned = definePlugin({
        id: 'leftovers-cloned-fixture',
        version: '1.0.0',
        operations: [diskSizes],
        setup: Effect.succeed([
          contribute(diskSizes).impl({
            name: 'fixture',
            strength: 'default',
            run: input =>
              Effect.succeed({
                sizes: input.paths.map(path => ({ path, sizeBytes: 2_300_000_000, uniqueBytes: 464_000_000, measuredAt: 1_000, estimated: false })),
              }),
          }),
          whenLoaded(
            contribute(leftoversScan).impl({
              name: 'fixture',
              match: { keys: ['sized'] },
              run: () => Effect.succeed([{ ...item('sized:copy'), path: '/threads/copy' }]),
            }),
          ),
        ]),
      })
      const kernel = yield* makeKernel([runtimeFixture, cloned, leftoversPlugin({ kinds: ['sized'] })]).pipe(Effect.provide(NodeServices.layer))
      const listed = yield* kernel.invoke(leftoversList, {})
      assert.deepStrictEqual(
        listed.items.map(entry => [entry.id, entry.sizeBytes]),
        [['sized:copy', 464_000_000]],
      )
    }).pipe(Effect.scoped),
  )

  it.effect('a branch takes neither the size of its repository nor what works there; a folder keeps both', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<string>>([])
      const diskSizes = defineOperation({
        id: 'disk.sizes',
        kind: 'query',
        input: Schema.Struct({ paths: Schema.Array(Schema.String) }),
        output: Schema.Struct({
          sizes: Schema.Array(
            Schema.Struct({
              path: Schema.String,
              sizeBytes: Schema.NullOr(Schema.Int),
              uniqueBytes: Schema.NullOr(Schema.Int),
              measuredAt: Schema.NullOr(Schema.Int),
              estimated: Schema.Boolean,
            }),
          ),
        }),
      })
      const diskLiveness = defineOperation({
        id: 'disk.liveness',
        kind: 'query',
        input: Schema.Struct({ path: Schema.String }),
        output: Schema.Struct({ state: Schema.Literals(['in-use', 'idle', 'unknown']), by: Schema.NullOr(Schema.String), pid: Schema.NullOr(Schema.Int) }),
      })
      const busy = definePlugin({
        id: 'leftovers-busy-fixture',
        version: '1.0.0',
        operations: [diskSizes, diskLiveness],
        setup: Effect.succeed([
          contribute(diskSizes).impl({
            name: 'fixture',
            strength: 'default',
            run: input =>
              Ref.update(asked, before => [...before, ...input.paths]).pipe(
                Effect.as({ sizes: input.paths.map(path => ({ path, sizeBytes: 900, uniqueBytes: 900, measuredAt: 1_000, estimated: false })) }),
              ),
          }),
          contribute(diskLiveness).impl({
            name: 'fixture',
            strength: 'default',
            run: () => Effect.succeed({ state: 'in-use' as const, by: 'node', pid: 7 }),
          }),
          whenLoaded(
            contribute(leftoversScan).impl({
              name: 'fixture',
              match: { keys: ['held'] },
              run: () =>
                Effect.succeed([
                  { ...item('held:copy'), path: '/threads/copy' },
                  { ...item('owned:bookmark//repo#x'), kind: 'held', path: '/repo' },
                ]),
            }),
          ),
        ]),
      })
      const kernel = yield* makeKernel([runtimeFixture, busy, leftoversPlugin({ kinds: ['held'] })]).pipe(Effect.provide(NodeServices.layer))
      const listed = yield* kernel.invoke(leftoversList, {})
      assert.deepStrictEqual(
        listed.items.map(entry => [entry.id, entry.sizeBytes ?? null, entry.inUse?.by ?? null]),
        [
          ['held:copy', 900, 'node'],
          ['owned:bookmark//repo#x', null, null],
        ],
      )
      assert.deepStrictEqual(yield* Ref.get(asked), ['/threads/copy'], 'nobody walks a whole repository to weigh a branch')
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
        { id: 'fixture:b', removed: false, message: 'a fixture blocker says why' },
        { id: 'fixture:forged', removed: false, message: 'Not a current leftover: run leftovers.list again.' },
        { id: 'nobody:x', removed: false, message: 'Enable the plugin that owns nobody leftovers, or drop it from leftovers.kinds.' },
        { id: 'ghost:x', removed: false, message: 'Unknown leftover kind ghost: leftovers.list names the kinds this installation lists.' },
      ])
      assert.deepStrictEqual(yield* Ref.get(reaped), ['fixture:a'], 'only the removable id ever reached the owner')
    }).pipe(Effect.scoped),
  )

  it.effect('autoReap sweeps thread workspaces each interval, only what a removal receipt would take, and never a hand-made one', () =>
    Effect.gen(function* () {
      const reaped = yield* Ref.make<ReadonlyArray<string>>([])
      const reaps = yield* Queue.unbounded<ReadonlyArray<string>>()
      yield* makeKernel([
        runtimeFixture,
        fixturePlugin(reaped, { kinds: ['workspace', 'jj-workspace', 'fixture'], reaps }),
        leftoversPlugin({ kinds: ['workspace', 'jj-workspace', 'fixture'], autoReap: true, autoScanIntervalMinutes: 5 }),
      ]).pipe(Effect.provide(NodeServices.layer))
      yield* TestClock.adjust('5 minutes')
      assert.deepStrictEqual(yield* Queue.take(reaps), ['workspace:a'], 'the blocked item stays, and only thread workspaces are swept')
      yield* TestClock.adjust('5 minutes')
      yield* Queue.take(reaps)
      assert.deepStrictEqual(
        yield* Ref.get(reaped),
        ['workspace:a', 'workspace:a'],
        'each interval sweeps again, and a hand-made workspace or any other kind is never reaped unattended',
      )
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
        'Tool:leftovers.preview',
        'Tool:leftovers.inspect',
        'Tool:leftovers.land',
        'Tool:leftovers.abandon',
        'Tool:leftovers.rescue',
        'Tool:leftovers.declare',
        'Tool:leftovers.undeclare',
        'Internal:leftovers.scan',
        'Internal:leftovers.reap',
        'Internal:leftovers.detail',
        'Internal:leftovers.landWork',
        'Internal:leftovers.abandonWork',
        'Internal:leftovers.own',
        'Internal:leftovers.disown',
        'Internal:leftovers.ownerGone',
        'Internal:leftovers.releaseCheck',
        'Internal:leftovers.release',
      ])
      const remove = (yield* kernel.invoke(toolsExposed, {})).find(entry => entry._tag === 'Tool' && entry.operation === 'leftovers.remove')
      assert.deepInclude(remove, { destructive: true })
    }).pipe(Effect.scoped),
  )

  it.effect('contributes its panel and its Settings section as Effect UI islands (driven in panel.effect.test.ts)', () =>
    Effect.gen(function* () {
      const reaped = yield* Ref.make<ReadonlyArray<string>>([])
      const kernel = yield* withKernel(reaped)
      const contributions = yield* kernel.invoke(uiContributions, {})
      const sections = contributions.filter(entry => entry._tag === 'SettingsSection')
      assert.deepStrictEqual(
        sections.map(entry => [entry.id, 'source' in entry ? entry.source : null]),
        [['leftovers.settings', leftoversSettingsSection.source]],
      )
      const panels = contributions.filter(entry => entry._tag === 'PanelKind')
      assert.deepStrictEqual(
        panels.map(entry => [entry.id, 'source' in entry ? entry.source : null]),
        [['leftovers', leftoversPanel.source]],
      )
    }).pipe(Effect.scoped),
  )
})
