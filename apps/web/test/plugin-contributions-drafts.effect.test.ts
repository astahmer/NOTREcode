// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { KernelClient } from '../src/web/kernel-client.ts'
import { makePluginContributions } from '../src/web/shell/plugin-contributions.ts'
import { shellRegistry } from './fixtures/shell-root.ts'

/**
 * The drafts plugin contributes no panel kind of its own (owner decision 2026-12-07): its CRDT is the thread composer's
 * (and annotations', members' and spaces'), so the shell registers no view for it even with the plugin on. Before this,
 * the shell registered a `draft` kind whose tabs were the standalone Shared drafts panel.
 */

describe('web: the plugin contributions, with the drafts plugin on', () => {
  it.effect('the drafts plugin adds no panel kind, so nothing offers a standalone Shared drafts view', () =>
    Effect.gen(function* () {
      const scene = yield* SceneKernel.make({
        scene: 'drafts-enabled',
        fixtures: [{ operation: 'ui.contributions', reply: { ok: true, output: [] } }],
      })
      const registry = shellRegistry()
      const contributed = yield* makePluginContributions(registry)({ plugins: [{ id: 'drafts', version: '0.0.0' }] }).pipe(
        Effect.provideService(KernelClient, KernelClient.of(scene.client)),
      )
      assert.deepStrictEqual(contributed.enabled, ['drafts'], 'the page read the drafts plugin as on')
      assert.deepStrictEqual(
        registry
          .kinds()
          .filter(kind => kind.plugin === 'drafts')
          .map(kind => kind.id),
        [],
        'the drafts plugin owns no panel kind: its co-editing is the thread composer, not a view of its own',
      )
    }).pipe(Effect.scoped),
  )

  it.effect('the plugin list is read only for a plugin that draws a sandboxed frame, whose calls it limits', () =>
    Effect.gen(function* () {
      const asked = (source: { readonly _tag: string } & Record<string, string>) =>
        Effect.gen(function* () {
          const panel = { _tag: 'PanelKind', id: 'status', plugin: 'status', title: 'Status', source }
          const scene = yield* SceneKernel.make({
            scene: 'one-panel',
            fixtures: [
              { operation: 'ui.contributions', reply: { ok: true, output: [panel] } },
              { operation: 'ui.operations', reply: { ok: true, output: { operations: [] } } },
            ],
          })
          const contributed = yield* makePluginContributions(shellRegistry())({ plugins: [{ id: 'status', version: '0.0.0' }] }).pipe(
            Effect.provideService(KernelClient, KernelClient.of(scene.client)),
          )
          assert.strictEqual(contributed.entries, 1)

          return scene.refusedCalls().map(refusal => [refusal.operation, refusal.input])
        })
      assert.deepStrictEqual(yield* asked({ _tag: 'Island', module: '@notrecode/status/ui/status' }), [])
      assert.deepStrictEqual(yield* asked({ _tag: 'Frame', path: 'ui/status.html' }), [['plugins.list', { onboarding: false }]])
    }).pipe(Effect.scoped),
  )
})
