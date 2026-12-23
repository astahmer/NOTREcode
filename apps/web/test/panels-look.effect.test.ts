// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { LayoutMessage } from '@notrecode/docklayout'
import { type PluginAnatomy, type PluginDetail, pluginsAnatomy, pluginsInfo } from '@notrecode/plugin-manager/contracts'
import { IslandParams } from '@notrecode/web-plugin'
import '@notrecode/web-plugin/testing-popover-api'
import type { SceneFixtureEntry } from '@notrecode/web-testing/scenes/contracts'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { Effect, Layer, Predicate } from 'effect'
import { mountIsland } from '../src/web/effect-ui/island.ts'
import { KernelClient } from '../src/web/kernel-client.ts'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { ViewTables } from '../src/web/view-tables.ts'
import { appeared } from './fixtures/appeared.ts'
import { bootShell, shellRegistry } from './fixtures/shell-root.ts'

/**
 * One look for every panel (owner round 9: "revisit them all and unify the UX/UI"): a view draws the shared panel header
 * (`data-panel-header`) unless its kind declares its own top (`header: 'own'`), and one that declares it draws none.
 *
 * The kinds are every one the plugins contribute, read from their `ui-metadata` modules, and the shell's own from its
 * registry: a new kind is covered the day it lands. Each view mounts from the page's own island table on a kernel that
 * refuses every read, so a header that waits for data is named here. `panels-look.system.test.ts` proves that the page
 * serves no kind this list lacks, and opens two of them in a browser.
 */

/** The repository's `tsconfig` has no `vite/client` types, so the one Vitest feature this test reads declares itself. */
declare global {
  interface ImportMeta {
    readonly glob: (pattern: string) => Record<string, () => Promise<object>>
  }
}

interface KindEntry {
  readonly _tag: 'PanelKind'
  readonly id: string
  readonly header?: 'own' | undefined
  readonly params?: ReadonlyArray<string> | undefined
  readonly source: { readonly module: string }
}

const isPanelKind = (entry: unknown): entry is KindEntry =>
  Predicate.isTagged(entry, 'PanelKind') && Predicate.hasProperty(entry, 'id') && Predicate.hasProperty(entry, 'source')

const modules = await Promise.all(Object.values(import.meta.glob('/plugins/*/src/ui-metadata.ts')).map(load => load()))
const pluginKinds = [
  ...new Map(
    modules
      .flatMap(module => Object.values(module).flat())
      .filter(isPanelKind)
      .map(kind => [kind.id, kind]),
  ).values(),
]
const shellKinds = shellRegistry()
  .kinds()
  .filter(kind => kind.body === undefined)

const detail: PluginDetail = {
  id: 'greeter',
  name: 'Greeter',
  description: 'Greets people.',
  kind: 'installed',
  status: 'enabled',
  version: '1.0.0',
  source: '/home/pat/greeter',
  exposes: [],
  calls: [],
  permissions: [],
  missing: [],
  placement: 'local',
  configurable: false,
  area: 'general',
  icon: null,
  screenshots: 0,
  core: false,
  hosts: [],
  tags: [],
  onboarding: 0,
  diagnostics: [],
  config: null,
  configSchema: null,
  settings: { installation: { enabled: true, config: null }, project: null },
  requires: [],
  lock: null,
  steps: [],
  gallery: [],
  pitch: null,
  useCases: [],
}

const anatomy: PluginAnatomy = {
  id: 'greeter',
  name: 'Greeter',
  area: 'general',
  status: 'enabled',
  operations: [],
  contributions: [],
  ui: [],
  cli: [],
  tui: [],
  settings: [],
  requires: [],
  calls: [],
  dependents: { turnsOff: [], degrades: [] },
}

/** The views whose header names what they read, so it can only draw once these reads answered. */
const fixtures = {
  plugin: [
    { operation: pluginsInfo.id, reply: { ok: true, output: detail } },
    { operation: pluginsAnatomy.id, reply: { ok: true, output: anatomy } },
  ],
} satisfies Readonly<Record<string, ReadonlyArray<SceneFixtureEntry>>>

const header = '[data-panel-header]'

/** Resolves once `element` drew something and then stayed the same for ten frames: its first reads are answered and drawn. */
const drawn = (element: Element) =>
  Effect.callback<void>(resume => {
    let quiet = 0
    let frame = 0
    const observer = new MutationObserver(() => {
      quiet = 0
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    const tick = () => {
      quiet += 1
      if (quiet > 10 && element.childElementCount > 0) {
        observer.disconnect()
        return resume(Effect.void)
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return Effect.sync(() => {
      observer.disconnect()
      cancelAnimationFrame(frame)
    })
  })

/** The rule itself: the shared header shows, or, for a kind that declares its own top, never does. */
const keepsTheRule = Effect.fn('panel header check')(function* (kind: { readonly id: string; readonly header?: 'own' | undefined }, element: Element) {
  if (kind.header !== 'own')
    return yield* appeared(element, header).pipe(
      Effect.timeoutOrElse({
        duration: '7 seconds',
        orElse: () =>
          Effect.die(new Error(`${kind.id} draws no shared header: draw PanelParts.header, or declare header: 'own' on its kind when it draws its own top`)),
      }),
    )
  yield* drawn(element)
  assert.strictEqual(element.querySelectorAll(header).length, 0, `${kind.id} declares header: 'own' and draws the shared header: remove the declaration`)
})

const container = Effect.acquireRelease(
  Effect.sync(() => {
    const element = document.createElement('div')
    document.body.append(element)
    return element
  }),
  element => Effect.sync(() => element.remove()),
)

describe('panels look', () => {
  it('reads every kind the plugins and the shell declare', () => {
    assert.isAbove(pluginKinds.length, 40)
    assert.includeMembers(
      shellKinds.map(kind => kind.id),
      ['thread', 'settings'],
    )
  })

  for (const kind of pluginKinds)
    it.live(`${kind.id} ${kind.header === 'own' ? 'draws its own top' : 'draws the shared header'}`, () =>
      Effect.gen(function* () {
        const load = (yield* Effect.promise(ViewTables.plugins))[kind.source.module]
        if (load === undefined)
          return yield* Effect.die(new Error(`${kind.id} names ${kind.source.module}, which plugin-islands.gen.ts lacks: node --run regen`))
        const { default: island } = yield* Effect.promise(load)
        const scene = yield* SceneKernel.make({ scene: `panels look: ${kind.id}`, fixtures: kind.id === 'plugin' ? fixtures.plugin : [] })
        const element = yield* container
        const params = Object.fromEntries((kind.params ?? []).map(param => [param, 'one']))
        yield* mountIsland({
          component: island.component,
          events: island.events,
          props: {},
          element,
          layer: Layer.merge(Layer.succeed(IslandParams, IslandParams.of(params)), Layer.succeed(KernelClient, KernelClient.of(scene.client))),
          onEvent: () => undefined,
        })
        yield* keepsTheRule(kind, element)
      }),
    )

  for (const kind of shellKinds)
    it.live(`the shell's ${kind.id} ${kind.header === 'own' ? 'draws its own top' : 'draws the shared header'}`, () =>
      Effect.gen(function* () {
        const page = yield* bootShell()
        page.root.send(
          ShellMessage.GotPanelsMessage({
            message: LayoutMessage.OpenedPanel({ kind: kind.id, params: kind.id === 'settings-section' ? { section: 'general' } : {} }),
          }),
        )
        // The shell boots on a thread of its own: the tab opened here is the last of its kind, and the one drawn.
        const panel = Object.values(page.model().panels.layout.panels).findLast(open => open.kind === kind.id)
        assert.isDefined(panel, `${kind.id} opened`)
        const element = yield* appeared(page.element, `[data-wb-body="${panel?.id ?? ''}"]`)
        yield* keepsTheRule(kind, element)
      }),
    )
})
