import { BrowserHost } from '@effect/ui/html'
import { makeDialogHost } from '@notrecode/ui-control/dialog'
import { LayoutStore } from '@notrecode/docklayout'
import { createRegistry } from '@notrecode/docklayout/ui/body'
import { Effect, Layer, type Schema } from 'effect'
import { vi } from 'vitest'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { KernelClient } from '../../src/web/kernel-client.ts'
import { pageActions } from '../../src/web/shell-actions.ts'
import { pluginUiChunksLoaded } from '../../src/web/shell/plugin-contributions.ts'
import { makeShellRoot, type ShellRootOptions } from '../../src/web/shell/root.ts'
import { ThemePart } from '@notrecode/web-plugin/theme-part'
import { pageSettingsPart } from '@notrecode/web-plugin/settings-sections-part'
import { SettingsSectionsPart as ConfigSettingsSectionsPart } from '@notrecode/config/web/settings-sections-part'
import { type ShellBodyRequirements, ShellLayout, type ShellRegistry } from '../../src/web/shell/shell-layout.ts'
import { ShellMessage, type ShellModel } from '../../src/web/shell/shell-model.ts'
import { makeShellActions, makeShellUpdate } from '../../src/web/shell/shell-update.ts'
import '@notrecode/web-plugin/testing-popover-api'

/**
 * The shell root (`shell/root.ts`) as a test boots it: a registry with the shell's kinds, a scene kernel that answers
 * nothing, and a layout store that holds nothing yet, mounted into a fresh element for the test's Scope.
 */

export const memoryStore = Layer.succeed(LayoutStore, { load: Effect.succeed(null), save: () => Effect.void })

/**
 * A registry with the shell's own kinds, its islands' panel kinds and the threads plugin's thread list (the sidebar a new
 * device starts with, and the phone's landing), as the page's once the plugin's UI registered.
 */
export const shellRegistry = (): ShellRegistry => {
  const registry = createRegistry<ShellBodyRequirements>()
  ShellLayout.registerKinds(registry)
  registry.registerKind({
    id: 'threads',
    title: 'Threads',
    plugin: 'threads',
    multiple: false,
    body: () => import('@notrecode/threads/ui/thread-list').then(module => module.default),
  })
  registry.registerSlotItem({
    slot: 'shell.phone-landing',
    id: 'threads:landing',
    plugin: 'threads',
    body: () => import('@notrecode/threads/ui/thread-list-landing').then(module => module.default),
  })
  return registry
}

/**
 * Resolves once `holds` is true, checked again on every change the root draws and once per frame. A page change that is
 * not a DOM mutation — a `scrollTop` write, a canvas, a value cached off the tree — has no observer to fire, and the frame
 * is the state the page drew, not a clock: nothing here waits a fixed time, and the test's own budget still bounds it.
 */
export const untilDrawn = (element: Element, holds: () => boolean) =>
  Effect.callback<void>(resume => {
    if (holds()) return resume(Effect.void)
    let settled = false
    let frame = 0
    const stop = () => {
      settled = true
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
    const check = () => {
      if (settled || !holds()) return
      stop()
      resume(Effect.void)
    }
    const observer = new MutationObserver(check)
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    const tick = () => {
      check()
      if (!settled) frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return Effect.sync(stop)
  })

/** Resolves once `holds` is true, checked again on every change the root draws. */
export const until = (element: Element, holds: () => boolean) =>
  Effect.callback<void>(resume => {
    if (holds()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (!holds()) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  })

/** What a test may hand the root instead of the page's own: its store, which holds an answer no test can wait out. */
export interface BootOptions extends Partial<ShellRootOptions> {
  readonly store?: Layer.Layer<LayoutStore> | undefined
}

/** Boots the root on its own element; `registry` and the shell actions are the page's unless a test passes its own. */
export const bootShell = (options: BootOptions = {}) =>
  Effect.gen(function* () {
    // A panel's body is imported when the panel is drawn, and a test may end before it is in: the import then goes on into
    // the next file of this worker (`isolate: false`) and fails that file with EnvironmentTeardownError. First in, so it
    // runs last: once the root is unmounted nothing starts another import.
    yield* Effect.addFinalizer(() => Effect.promise(() => vi.dynamicImportSettled()))
    // The page names the config plugin's Settings part in the web-plugin seam before the shell mounts, and gives the seam
    // back when the page goes: the module graph is the worker's (`isolate: false`), so a part left behind is the part the
    // next file reads.
    yield* Effect.acquireRelease(
      Effect.sync(() => pageSettingsPart.provide(ConfigSettingsSectionsPart)),
      release => Effect.sync(release),
    )
    const scene = yield* SceneKernel.make({ scene: 'shell-root', fixtures: [] })
    const registry = options.registry ?? shellRegistry()
    const { ShellRoot } = makeShellRoot({ registry, loadShellActions: options.loadShellActions ?? Effect.succeed(pageActions), pageAgent: options.pageAgent })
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
        Layer.mergeAll(options.store ?? memoryStore, Layer.provideMerge(ThemePart.hostLayer, Layer.succeed(KernelClient, KernelClient.of(scene.client)))),
      ),
    )
    // The shell warms its plugin UI's chunks as it connects, without anyone waiting on them: a test that ends first leaves
    // those imports running, and their module requests are asked of an environment that is being torn down (vitest then
    // fails whichever file runs next with EnvironmentTeardownError). Wait here, where the page has just started them.
    yield* Effect.promise(() => pluginUiChunksLoaded().catch(() => undefined))

    const model = (): ShellModel => {
      const current = root.model()
      if (current === undefined) throw new Error('the shell root has no Model')
      return current
    }
    return { element, root, model, registry }
  })

/** The shell's update without a page: its init for an address bar query, and its update, on a fresh registry. */
export const shellUpdate = () =>
  makeShellUpdate({ registry: shellRegistry(), shellActions: makeShellActions(Effect.succeed(pageActions)), dialogs: makeDialogHost() })

/** A shell's Model as the page boots on `search` (`thread=t1&panel=p1`, no `?`). */
export const bootModel = (search = ''): ShellModel => shellUpdate().init(search).model

/** A page command (`shell-actions.ts`) as the palette or WebMCP runs it: its messages, or why it refused. */
export const commandMessages = (name: string, model: ShellModel = bootModel(), input: Schema.Json = {}): ReadonlyArray<ShellMessage> => {
  const action = pageActions().find(candidate => candidate.name === name)
  if (action === undefined) throw new Error(`${name} is not a page command`)
  const ran = action.run({ m: ShellMessage, model, correlationId: '', input })
  if (typeof ran === 'string') throw new Error(ran)
  return ran
}
