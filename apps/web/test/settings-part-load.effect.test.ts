// @vitest-environment happy-dom
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { LayoutStore } from '@notrecode/docklayout'
import { createRegistry } from '@notrecode/docklayout/ui/body'
import { ThemePart } from '@notrecode/web-plugin/theme-part'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { Effect, Layer } from 'effect'
import { KernelClient } from '../src/web/kernel-client.ts'
import { pageActions } from '../src/web/shell-actions.ts'
import { SettingsPartLoad } from '../src/web/shell/page-views.ts'
import { makeShellRoot } from '../src/web/shell/root.ts'
import { type ShellBodyRequirements, ShellLayout } from '../src/web/shell/shell-layout.ts'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import '@notrecode/web-plugin/testing-popover-api'
import { appeared } from './fixtures/appeared.ts'

/**
 * The Settings part is loaded beside the connection, and its failure never keeps the shell from mounting (A24). The
 * seam may be provided by an earlier test file in the shared worker, so this proves the mount and Settings open, not
 * which part draws the list.
 */
const mountShell = Effect.gen(function* () {
  const scene = yield* SceneKernel.make({ scene: 'settings-part-load', fixtures: [] })
  const registry = createRegistry<ShellBodyRequirements>()
  ShellLayout.registerKinds(registry)
  const { ShellRoot } = makeShellRoot({ registry, loadShellActions: Effect.succeed(pageActions) })
  const element = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const created = document.createElement('div')
      document.body.append(created)
      return created
    }),
    created => Effect.sync(() => created.remove()),
  )
  const root = yield* BrowserHost.mountEffect(ShellRoot, {}, element, { head: false }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(LayoutStore, { load: Effect.succeed(null), save: () => Effect.void }),
        Layer.provideMerge(ThemePart.hostLayer, Layer.succeed(KernelClient, KernelClient.of(scene.client))),
      ),
    ),
  )

  return { element, root }
})

describe('the Settings part load', () => {
  it.effect('a rejected import still mounts the shell and opens Settings', () =>
    Effect.gen(function* () {
      yield* SettingsPartLoad.safely(() => Promise.reject(new Error('chunk refused')))
      const page = yield* mountShell
      page.root.send(ShellMessage.OpenedSettings())
      yield* appeared(page.element, '[data-settings-panel]')
      assert.isDefined(page.root.model())
    }).pipe(Effect.scoped),
  )
})
