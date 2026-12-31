import { BrowserHost } from '@effect/ui/html'
import { Effect, Exit, Scope } from 'effect'
import { WaitingLine } from '@notrecode/web-plugin/waiting-line'
import type { SceneReply } from '@notrecode/web-testing/scenes/contracts'
import type { SceneIndexEntry } from '@notrecode/web-testing/scenes/discovery'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { SceneWait, sceneIsland } from './islands.ts'
import { Scenes } from './model.ts'

/** Keep the panel inside the capture boundary so the picture includes the page margins. */
export const sceneTarget = async (host: Element, scene: string): Promise<Element> => {
  if (!scene.startsWith('device-cockpit-settings') && !scene.startsWith('leftovers-settings')) return host
  const { settingsFrame } = await import('@notrecode/config/web/settings-sections-part')
  const panel = host.ownerDocument.createElement('div')
  panel.className = settingsFrame.panel
  const page = host.ownerDocument.createElement('div')
  page.className = settingsFrame.page
  panel.append(page)
  host.append(panel)
  return page
}

/**
 * Mounting one real scene (`plans/sandbox.md` §4.5, §5B): the plugin's island, provided with the fake kernel built from
 * the scene's fixtures, drawn into the frame the viewer made — and nothing else. The mount has its own scope, so Replay
 * closes one mount and opens another, and switching scenes never leaves the previous island's effects running.
 */

/** How a mount ended, as the frame reports it: the island drew, or the viewer says why it could not. */
type MountOutcome = { readonly _tag: 'rendered' } | { readonly _tag: 'failed'; readonly reason: string }

export interface MountedScene {
  readonly outcome: MountOutcome
  /** Closes the mount's scope: the island's effects end with it. */
  readonly unmount: () => Promise<void>
}

const replyOf = (fixtures: ReadonlyArray<{ readonly operation: string; readonly reply: SceneReply }>, operation: string) =>
  fixtures.find(fixture => fixture.operation === operation)

export interface MountSceneOptions {
  /** The plugin that owns the scene: which island renders it. */
  readonly plugin: string
  readonly scene: string
  /** Per selector, including the result a press opens. Defaults to ten seconds. */
  readonly selectorTimeoutMs?: number
  readonly fixtures: ReadonlyArray<{ readonly operation: string; readonly reply: SceneReply }>
  /** The discovered declarations, for the scene's own state (a `loading` scene parks its read on purpose). */
  readonly index: ReadonlyArray<SceneIndexEntry>
  /** The element the viewer drew the frame into. */
  readonly element: Element
}

/**
 * Draws one scene: the fake kernel answers the scene, then the plugin's island loads and mounts in its own scope. A
 * plugin wired to a component that fails to load or mount is one scene's failure, never the page's.
 */
export const mountScene = async (options: MountSceneOptions): Promise<MountedScene> => {
  const island = sceneIsland(options.plugin)
  if (island === undefined)
    return {
      outcome: {
        _tag: 'failed',
        reason: `The ${options.plugin} scenes have no island in the viewer: map the plugin to its component in apps/web/sandbox/islands.ts.`,
      },
      unmount: async () => {},
    }
  const state = Scenes.declarationOf(options.index, options.plugin)?.scenes.find(scene => scene.id === options.scene)?.state
  const kernel = await Effect.runPromise(
    // A loading scene parks a read its fixtures do not answer: parking is what the state shows, not a missing fixture.
    SceneKernel.make({
      scene: options.scene,
      fixtures: options.fixtures,
      park: operation => state === 'loading' && replyOf(options.fixtures, operation) === undefined,
    }),
  )
  // The viewer opens no thread, so it says so as the shell does. Otherwise a chip's read waits for one until a time limit
  // that never passes under a capture's stopped clock.
  await Effect.runPromise(WaitingLine.of(kernel.client).noThread)
  const scope = await Effect.runPromise(Scope.make())
  options.element.setAttribute('data-scene-mount', 'mounting')
  try {
    const element = await sceneTarget(options.element, options.scene)
    // The browser host is what an island mount requires (its `Scope` and the page's renderer): one layer per mount keeps
    // a scene's replay independent of the page's own host.
    await Effect.runPromise(
      island
        .draw({ element, client: kernel.client, state, scene: options.scene })
        .pipe(
          Effect.provideService(SceneWait, { scene: options.scene, timeoutMs: options.selectorTimeoutMs ?? 10_000 }),
          Effect.provide(BrowserHost.layer()),
          Effect.provideService(Scope.Scope, scope),
        ),
    )
  } catch (error) {
    // A mount that throws is one scene's failure, never a page: the frame says so and the rest of the viewer keeps working.
    return {
      outcome: { _tag: 'failed', reason: error instanceof Error ? error.message : String(error) },
      unmount: () => Effect.runPromise(Scope.close(scope, Exit.void)),
    }
  }
  options.element.setAttribute('data-scene-mount', 'mounted')
  // The island's own root, marked so a picture is clipped to the island and not to the page around it: a short island ends
  // where its content does, and a panel whose phone layout is its own fixed full-screen box keeps exactly that box.
  options.element.firstElementChild?.setAttribute('data-scene-island', options.scene)
  return { outcome: { _tag: 'rendered' }, unmount: () => Effect.runPromise(Scope.close(scope, Exit.void)) }
}
