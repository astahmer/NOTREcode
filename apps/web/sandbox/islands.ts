import { css } from '@notrecode/design/css'
import { ContextColumnBounds } from '@notrecode/web-plugin/context-column'
import { IslandEvents } from '@notrecode/web-plugin'
import { Context, Effect, Layer, Schema, type Scope } from 'effect'
import { IslandParams, mountIsland } from '../src/web/effect-ui/island.ts'
import { KernelClient } from '../src/web/kernel-client.ts'
import { pageOperations } from '@notrecode/web-plugin/page-sources'
import type { statusRowsIsland } from '@notrecode/web-plugin/status-rows'
import { lendComposer } from '../src/web/views/composer-loan.ts'
import type { CardFolds } from '../src/web/views/context-card-folds.ts'

/**
 * The viewer's one hand-written map: each scene-viewed plugin to the island its `plugins/<id>/ui/scenes.ts` declares
 * against (`plans/sandbox.md` §5B). A scene is data, so it never names the component — discovery must stay Node-safe
 * and hold no DOM — and the component only loads in the page, through this map, when a person opens a scene.
 *
 * A plugin whose scenes exist but are absent here renders the scene's data and says its UI is not wired into the
 * viewer: an unfinished registration, never a blank page.
 */

/** What a mount is handed: the frame's element, the scene's fake kernel as the page's connection, and the state it shows. */
interface SceneDraw {
  readonly element: Element
  readonly client: Context.Service.Shape<typeof KernelClient>
  readonly state: string | undefined
  /** The scene's id, for a plugin whose scenes show more than one of its islands (the comments' Comment bar). */
  readonly scene: string
}

/** One plugin's island, as the viewer mounts it. */
export interface SceneIsland {
  /**
   * Loads the plugin's real island and mounts it into the frame's element, answering from the scene's fake kernel. The
   * module loads here, so opening a scene is what costs a plugin's UI, and its events are dropped: a scene shows a
   * state, it does not drive the page around it.
   */
  readonly draw: (scene: SceneDraw) => Effect.Effect<void, Error, Scope.Scope | SceneWait>
}

/**
 * What reading a plugin's UI can fail with: a module the page cannot load, or a `features.json` it cannot read. `message`
 * is the line the scene's card draws (the viewer's own words, unchanged); `hint` is the next step a driver prints.
 */
export class SandboxReadFailed extends Schema.TaggedError<SandboxReadFailed>()('SandboxReadFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The scene's fake kernel as the service a mounted component reads (`KernelClient`). */
const kernelLayer = (client: Context.Service.Shape<typeof KernelClient>) => Layer.succeed(KernelClient, KernelClient.of(client))

/** One plugin's view module, loaded when a person opens a scene: a module the page cannot load fails that scene alone. */
export const loading = <Module>(load: () => Promise<Module>): Effect.Effect<Module, SandboxReadFailed> =>
  Effect.tryPromise({
    try: load,
    catch: error =>
      new SandboxReadFailed({
        message: `the island did not load: ${String(error)}`,
        hint: 'Map the plugin to an existing component in apps/web/sandbox/islands.ts, or fix the module it names, then press Replay.',
      }),
  })

/** The thread the Portals, Checkpoints and Thread browser panels read: a panel is one thread's rows, and a scene declares them for one thread. */
const sceneThread = 't1'

/** The file a Files scene opens when it is not `retry.ts`: the rendered views (Markdown, package.json) open their own file. */
const filesOpened = new Map([
  ['tools-core-files-markdown', { threadId: sceneThread, path: 'README.md' }],
  ['tools-core-files-markdown-phone', { threadId: sceneThread, path: 'README.md' }],
  ['tools-core-files-package', { threadId: sceneThread, path: 'package.json' }],
  ['tools-core-files-package-phone', { threadId: sceneThread, path: 'package.json' }],
])

/** The thread the Review panel reads: its scenes declare one thread's diff (`plugins/reviews/ui/scenes.ts`). */
const reviewThread = 'thread-review-scene'

export class SceneWait extends Context.Service<SceneWait, { readonly scene: string; readonly timeoutMs: number }>()('sandbox/SceneWait') {}

/** The deadline interrupts the observer too: a late match must not click after the viewer refused the scene. */
const whenDrawn = (root: Element, selector: string, action: 'press' | 'show') =>
  Effect.gen(function* () {
    const { scene, timeoutMs } = yield* SceneWait
    yield* Effect.callback<void>(resume => {
      const match = () => {
        const found = root.querySelector(selector)
        if (found === null) return false
        if (action === 'press') {
          if (!(found instanceof HTMLElement)) return false
          found.click()
        }
        resume(Effect.void)
        return true
      }
      if (match()) return
      const observer = new MutationObserver(() => {
        if (match()) observer.disconnect()
      })
      observer.observe(root, { childList: true, subtree: true, attributes: true })
      return Effect.sync(() => observer.disconnect())
    }).pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () =>
          Effect.fail(
            new SandboxReadFailed({
              message: `Scene ${scene} timed out after ${timeoutMs}ms waiting to ${action} ${selector}. Check the selector and scene fixtures.`,
              hint: 'Check the selector and scene fixtures, then press Replay.',
            }),
          ),
      }),
    )
  })

const pressWhenDrawn = (root: Element, selector: string) => whenDrawn(root, selector, 'press')

/** Presses `press` once the island drew it, then waits until what it opens (`shows`) is drawn. */
const pressUntilShown = (root: Element, options: { readonly press: string; readonly shows: string }) =>
  Effect.andThen(pressWhenDrawn(root, options.press), whenDrawn(root, options.shows, 'show'))

/**
 * A box of a panel's height to mount into: an island that fills its panel (`height: 100%`) or opens a fixed sheet on a
 * phone has no height of its own, so the frame would picture its first row, or the 44-px button the sheet came from.
 */
/** A folded rail's own column: 60 px, the sidebar's tone and its hairline, so the island draws where it really sits. */
const railColumn = css.class({
  boxSizing: 'border-box',
  inlineSize: '60px',
  paddingBlock: 1,
  paddingInline: 0.5,
  backgroundColor: 'bg-sidebar',
  borderRightWidth: '1px',
  borderRightStyle: 'solid',
  borderColor: 'border',
})

/** The last line of a positioned box, for an island that opens above what it is anchored to. */
const boxFoot = css.class({ position: 'absolute', insetInline: '8px', bottom: '4px', height: '1px' })

const railBox = (element: Element): HTMLElement => {
  const box = document.createElement('div')
  box.className = railColumn
  element.append(box)
  return box
}

const panelBox = (element: Element, height: string): HTMLElement => {
  const box = document.createElement('div')
  box.style.height = height
  element.append(box)
  return box
}

/** The status bar's chip with its list open, at the bottom of a page as the bar is. */
const drawStatusList = (element: Element, client: Context.Service.Shape<typeof KernelClient>, item: Parameters<typeof statusRowsIsland>[0]) =>
  Effect.gen(function* () {
    const list = yield* loading(() => import('@notrecode/web-plugin/status-rows'))
    const island = list.statusRowsIsland(item)
    const box = panelBox(element, '640px')
    box.style.display = 'flex'
    box.style.alignItems = 'flex-end'
    yield* mountIsland({ component: island.component, events: island.events, props: {}, element: box, layer: kernelLayer(client), onEvent: () => {} })
    yield* pressUntilShown(element, { press: '[data-status-item]', shows: '[data-status-rows][aria-busy="false"]' })
  })

/** A `ContextCard` has no component of its own: the shell's context column draws it from `ui.contextCards`, as it draws every card. */
const drawContextColumn = ({ element, client, state }: SceneDraw, folds: CardFolds = {}) =>
  Effect.gen(function* () {
    const module = yield* loading(() => import('../src/web/views/context-column-component.ts'))
    const phone = state === 'phone'
    yield* mountIsland({
      component: module.ContextColumn,
      events: module.ContextColumnEvents,
      props: {
        panel: 'scene',
        part: 'column',
        threadId: sceneThread,
        since: null,
        open: true,
        folds,
        width: phone ? 390 : ContextColumnBounds.initial,
        phone,
        answering: false,
        arrangement: { order: [], hidden: [] },
      },
      element,
      layer: kernelLayer(client),
      onEvent: () => {},
    })
  })

/** The islands the viewer draws, by plugin: a plugin it does not draw yet has no entry, and its scenes say so. */
const drawn = {
  health: {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        const health = yield* loading(() => import('@notrecode/health/ui/health'))
        yield* mountIsland({
          component: health.default.component,
          events: health.default.events,
          props: {},
          element,
          layer: kernelLayer(client),
          onEvent: () => {},
        })
        // The doctor's report is what Run doctor opens: the scene presses it, as a person would.
        if (scene === 'health-populated-doctor' || scene === 'health-many') yield* pressWhenDrawn(element, '[data-action="doctor"]')
      }),
  },
  // The thread list, with its one-tap filters on a phone (`plugins/threads/ui/scenes.ts`).
  threads: {
    draw: ({ element, client, state, scene }: SceneDraw) =>
      Effect.gen(function* () {
        // The Messages list over a thread (`threads-messages*`): the turns come through the scene's own `threads.turns` answer,
        // as the thread panel reads them, and the list opens on them (`plugins/threads/src/ui/message-list-component.ts`).
        if (scene.startsWith('threads-messages')) {
          const contracts = yield* loading(() => import('@notrecode/threads/contracts'))
          const messages = yield* loading(() => import('@notrecode/threads/web/message-list-component'))
          const { turns } = yield* client.invoke(contracts.threadsTurns, { thread: 'bookshop' }).pipe(Effect.orDie)
          const box = panelBox(element, state === 'phone' ? '640px' : '720px')
          box.style.position = 'relative'
          // The list hangs from the `messages-open-<panel>` element the thread panel draws (read from the page, not a prop). The
          // scene draws no panel, so it draws that anchor at the foot of its box, as the composer scene does; without it the list
          // opens at the page's corner over the viewer's own menu.
          const anchor = document.createElement('div')
          anchor.id = 'messages-open-scene-messages'
          anchor.className = boxFoot
          box.append(anchor)
          yield* mountIsland({
            component: messages.MessageList,
            events: messages.MessageListEvents,
            props: {
              open: true,
              panel: 'scene-messages',
              clockStyle: 'none',
              // The list opens at the newest message's time: a fixed instant, so the day names never read the real clock.
              at: turns.at(-1)?.at ?? 0,
              turns,
              read: 'done',
              failedLatest: false,
              seq: null,
              callsHidden: false,
              offersCalls: false,
            },
            element: box,
            layer: kernelLayer(client),
            onEvent: () => {},
          })
          yield* whenDrawn(element, '[data-part="message-list"]', 'show')
          return
        }
        // The threads over a folded sidebar's rail (`threads-rail-*`): the island draws in a 60 px column, the rail's own
        // width, so a picture of it is a picture of the rail's section.
        if (scene.startsWith('threads-rail')) {
          const rail = yield* loading(() => import('@notrecode/threads/ui/rail-threads'))
          yield* mountIsland({
            component: rail.default.component,
            events: rail.default.events,
            props: {},
            element: railBox(element),
            layer: kernelLayer(client),
            onEvent: () => {},
          })
          // A crowded rail waits for its last tile, which counts what it leaves out.
          if (scene === 'threads-rail-twelve') yield* whenDrawn(element, '[data-rail-threads-more]', 'show')
          if (scene === 'threads-rail-three') yield* whenDrawn(element, '[data-rail-thread]', 'show')
          return
        }
        const list = yield* loading(() => import('@notrecode/threads/ui/thread-list'))
        const phone = state === 'phone'
        yield* mountIsland({
          component: list.ThreadList,
          events: IslandEvents,
          props: {},
          // A box of a panel's height: the list fills its panel and scrolls in it.
          element: panelBox(element, phone ? '640px' : '720px'),
          layer: kernelLayer(client),
          onEvent: () => {},
        })
        if (state === 'populated' || phone) yield* whenDrawn(element, '[data-section="needs-you"] [data-thread]', 'show')
      }),
  },
  // The Workspaces landing board, the Pull requests page for the `-pull-requests-` scenes, and what a project's page takes
  // from this plugin: its Pull requests tab, one pull request and its History tab (`plugins/workspace/ui/scenes.ts`).
  workspace: {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        const layer = Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, {}))
        if (scene.startsWith('workspace-pull-requests-')) {
          const page = yield* loading(() => import('@notrecode/workspace/ui/pull-requests'))
          return yield* mountIsland({ component: page.default.component, events: page.default.events, props: {}, element, layer, onEvent: () => {} })
        }
        const projectRoot = '/dev/potager'
        if (scene.startsWith('workspace-project-pull-requests')) {
          const module = yield* loading(() => import('@notrecode/workspace/ui/repository-pull-requests'))
          yield* mountIsland({
            component: module.default.component,
            events: module.default.events,
            props: {},
            element,
            layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { project: projectRoot })),
            onEvent: () => {},
          })
          return
        }
        if (scene.startsWith('workspace-pull-request-')) {
          pageOperations.provide(new Set(['vcs.pullRequest.refs', 'vcs.pullRequest.merge']))
          const module = yield* loading(() => import('@notrecode/workspace/ui/repository-pull-request'))
          yield* mountIsland({
            component: module.default.component,
            events: module.default.events,
            props: {},
            element,
            layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { root: projectRoot, number: '42' })),
            onEvent: () => {},
          })
          return
        }
        if (scene.startsWith('workspace-history')) {
          const module = yield* loading(() => import('@notrecode/workspace/ui/vcs-history'))
          yield* mountIsland({
            component: module.default.component,
            events: module.default.events,
            props: {},
            element,
            layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { project: projectRoot })),
            onEvent: () => {},
          })
          return
        }
        const board = yield* loading(() => import('@notrecode/workspace/ui/workspaces'))
        yield* mountIsland({ component: board.default.component, events: board.default.events, props: {}, element, layer, onEvent: () => {} })
      }),
  },
  // The usage plugin's meter line (`plugins/usage/ui/scenes.ts`): the composer pills and their popovers; the Usage page for the `-chart-` scenes, and its quota forecast for the `-forecast` ones.
  usage: {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        if (scene.startsWith('usage-forecast')) {
          const page = yield* loading(() => import('@notrecode/usage/ui/usage'))
          const layer = Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, {}))
          yield* mountIsland({ component: page.default.component, events: page.default.events, props: {}, element, layer, onEvent: () => {} })
          // The first answer puts the page on the tab its link names, so a press before it is lost.
          yield* pressUntilShown(element, { press: ':has(#usage-totals) #usage-tab-quota', shows: '[data-usage-quota-view]' })
          return yield* pressUntilShown(element, { press: '[data-usage-quota-view="forecast"]', shows: '#usage-quota-forecast' })
        }
        if (scene.startsWith('usage-chart-')) {
          const page = yield* loading(() => import('@notrecode/usage/ui/usage'))
          const layer = Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, {}))
          yield* mountIsland({ component: page.default.component, events: page.default.events, props: {}, element, layer, onEvent: () => {} })
          // The range the scene's days span, picked as a person would, so the page names what its chart draws.
          const range = `[data-usage-range="${scene === 'usage-chart-year' ? '1y' : '30d'}"]`
          const chart = '#usage-chart [data-part="chart-column"]'
          // A press before the first answer can be lost, and the chart stands before the press too: only the pressed range over a drawn chart says the page took it.
          yield* whenDrawn(element, chart, 'show')
          return yield* pressUntilShown(element, { press: range, shows: `:has(${range}[aria-pressed="true"]) ${chart}` })
        }
        // The cache hit card is one card of the Usage page: the page mounts, and the card's line chart is what the scene shows.
        if (scene.startsWith('usage-cache-card')) {
          const page = yield* loading(() => import('@notrecode/usage/ui/usage'))
          const layer = Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, {}))
          yield* mountIsland({ component: page.default.component, events: page.default.events, props: {}, element, layer, onEvent: () => {} })
          return yield* whenDrawn(element, '#usage-cache-chart', 'show')
        }
        const meter = yield* loading(() => import('@notrecode/usage/ui/thread-meter'))
        yield* mountIsland({
          component: meter.default.component,
          events: meter.default.events,
          props: {},
          element,
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { threadId: sceneThread })),
          onEvent: () => {},
        })
        if (scene === 'usage-meter-stats') yield* pressUntilShown(element, { press: '[data-meter="stats"]', shows: '[data-meter-rows="stats"]' })
        if (scene === 'usage-meter-tokens' || scene === 'usage-meter-phone')
          yield* pressUntilShown(element, { press: '[data-meter="tokens"]', shows: '[data-meter-rows="tokens"]' })
      }),
  },
  // Settings › Harnesses, Settings › Accounts for the `-accounts` scenes, and the status bar's account chips for the `-status` scenes (`plugins/ai-accounts/ui/scenes.ts`).
  'ai-accounts': {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        // The chips read the focused thread from `IslandParams`: a scene focuses none.
        const layer = Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, {}))
        if (scene.endsWith('-accounts')) {
          const accounts = yield* loading(() => import('@notrecode/ai-accounts/ui/accounts'))
          return yield* mountIsland({ component: accounts.default.component, events: accounts.default.events, props: {}, element, layer, onEvent: () => {} })
        }
        if (scene.endsWith('-status')) {
          const status = yield* loading(() => import('@notrecode/ai-accounts/ui/status'))
          return yield* mountIsland({ component: status.default.component, events: status.default.events, props: {}, element, layer, onEvent: () => {} })
        }
        const harnesses = yield* loading(() => import('@notrecode/ai-accounts/ui/harnesses'))
        yield* mountIsland({ component: harnesses.default.component, events: harnesses.default.events, props: {}, element, layer, onEvent: () => {} })
      }),
  },
  // The Triggers panel, a thread's automations for the `-reminders` scenes and a message's trigger chip for `triggers-chip` (`plugins/triggers/ui/scenes.ts`).
  triggers: {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        if (scene === 'triggers-chip') {
          const chip = yield* loading(() => import('@notrecode/triggers/ui/trigger-chip'))
          const layer = Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { value: 'trg_ae18f58e', scheme: 'id' }))
          return yield* mountIsland({ component: chip.default.component, events: chip.default.events, props: {}, element, layer, onEvent: () => {} })
        }
        if (scene.startsWith('triggers-reminders')) {
          const reminders = yield* loading(() => import('@notrecode/triggers/ui/thread-reminders'))
          const layer = Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { threadId: sceneThread }))
          return yield* mountIsland({ component: reminders.default.component, events: reminders.default.events, props: {}, element, layer, onEvent: () => {} })
        }
        const panel = yield* loading(() => import('@notrecode/triggers/ui/triggers'))
        yield* mountIsland({
          component: panel.default.component,
          events: panel.default.events,
          props: {},
          element,
          layer: kernelLayer(client),
          onEvent: () => {},
        })
      }),
  },
  budgets: {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/budgets/ui/budgets'))
        yield* mountIsland({ component: module.Budgets, events: module.BudgetsEvents, props: {}, element, layer: kernelLayer(client), onEvent: () => {} })
        // The New budget form is what its button opens: the scene presses it, as a person would.
        if (scene === 'budgets-phone-new') yield* pressWhenDrawn(element, '#budgets-add')
      }),
  },
  backlog: {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        // The Ready work panel is the plugin's second island: its rows, with the claimed item opened on why it waits.
        if (scene.startsWith('backlog-ready')) {
          const ready = yield* loading(() => import('@notrecode/backlog/ui/ready'))
          yield* mountIsland({ component: ready.Ready, events: ready.ReadyEvents, props: {}, element, layer: kernelLayer(client), onEvent: () => {} })
          yield* pressUntilShown(element, { press: '[data-ready-row="k3f9"]', shows: '[data-ready-open="k3f9"]' })
          return
        }
        const module = yield* loading(() => import('@notrecode/backlog/ui/board'))
        // The feed scrolls to its newest entry above the docked capture box, which only a panel of fixed height shows;
        // an item's page scrolls to its history under its own head the same way.
        const feed = scene.startsWith('backlog-feed')
        const history = scene.startsWith('backlog-history')
        const box = feed || history ? panelBox(element, history || scene === 'backlog-feed-phone' ? '100dvh' : '720px') : element
        yield* mountIsland({
          component: module.Backlog,
          events: module.default.events,
          props: {},
          element: box,
          // The board reads the item its panel was opened on from `IslandParams`; a scene opens on none.
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, {})),
          onEvent: () => {},
        })
        // The Feed layout, opened with the layout's own button.
        if (feed) yield* pressUntilShown(box, { press: '[data-backlog-layout="feed"]', shows: '#backlog-capture' })
        // An item opened on its page, for the history it ends with.
        if (history) {
          const card = scene === 'backlog-history-one' ? 'f8n1' : 't4m2'
          yield* pressUntilShown(box, { press: `#backlog-card-${card}`, shows: '#backlog-sheet #backlog-history' })
        }
        // The unclaimed mirrored item, opened on its page: the head the scene names, with Start agent.
        if (scene === 'backlog-item-phone') yield* pressUntilShown(box, { press: '#backlog-card-z2q6', shows: '#backlog-sheet #backlog-start' })
      }),
  },
  workstream: {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/workstream/ui/work'))
        yield* mountIsland({
          component: module.Work,
          events: module.WorkEvents,
          props: {},
          element,
          // The panel reads its opening params from `IslandParams`; a scene opens it on nothing in particular.
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, {})),
          onEvent: () => {},
        })
      }),
  },
  'agent-mail': {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/agent-mail/ui/messages'))
        yield* mountIsland({
          component: module.default.component,
          events: module.default.events,
          props: {},
          element,
          layer: kernelLayer(client),
          onEvent: () => {},
        })
      }),
  },
  'shared-work': {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        // The Shared page Workstreams opens: the island alone, as its sub-page body draws it.
        const module = yield* loading(() => import('@notrecode/shared-work/ui/shared'))
        yield* mountIsland({
          component: module.default.component,
          events: module.default.events,
          props: {},
          element,
          layer: kernelLayer(client),
          onEvent: () => {},
        })
      }),
  },
  inbox: {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        // The email form is the plugin's other island, the one Settings › Notifications › Email opens.
        if (scene.startsWith('inbox-email')) {
          const email = yield* loading(() => import('@notrecode/inbox/ui/email'))
          yield* mountIsland({
            component: email.EmailSettings,
            events: email.EmailSettingsEvents,
            props: {},
            element,
            layer: kernelLayer(client),
            onEvent: () => {},
          })
          return
        }
        const module = yield* loading(() => import('@notrecode/inbox/ui/notifications'))
        yield* mountIsland({
          component: module.NotificationInbox,
          events: module.NotificationInboxEvents,
          props: {},
          element,
          layer: kernelLayer(client),
          onEvent: () => {},
        })
      }),
  },
  portals: {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/portals/ui/portals'))
        yield* mountIsland({
          component: module.Portals,
          events: module.PortalsEvents,
          props: {},
          element,
          // The panel reads its thread from `IslandParams`, so a scene provides the one thread it declares portals for.
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { threadId: sceneThread })),
          onEvent: () => {},
        })
      }),
  },
  'agent-browser': {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/agent-browser/ui/browser-panel'))
        yield* mountIsland({
          component: module.BrowserPanel,
          events: module.default.events,
          props: {},
          element,
          // The panel reads its thread from `IslandParams`, so a scene provides the one thread it declares a browser for.
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { threadId: sceneThread })),
          onEvent: () => {},
        })
      }),
  },
  'device-cockpit': {
    draw: ({ element, client, scene, state }: SceneDraw) =>
      Effect.gen(function* () {
        if (scene.startsWith('device-cockpit-settings')) {
          const settings = yield* loading(() => import('@notrecode/device-cockpit/ui/settings'))
          const box = panelBox(element, state === 'phone' ? '100dvh' : '640px')
          yield* mountIsland({
            component: settings.default.component,
            events: settings.default.events,
            props: {},
            element: box,
            layer: kernelLayer(client),
            onEvent: () => {},
          })
          if (state !== 'loading' && state !== 'error') yield* whenDrawn(box, '[data-settings-devices]', 'show')
          return
        }
        const panel = yield* loading(() => import('@notrecode/device-cockpit/ui/device-panel'))
        const live = scene === 'device-cockpit-live'
        if (live) {
          const picture = yield* loading(() => import('@notrecode/device-cockpit/live-picture'))
          yield* picture.liveTestPictureStandIn
        }
        const box = panelBox(element, state === 'phone' ? '100dvh' : '800px')
        const deviceId = '00000000-0000-4000-8000-000000000001'
        const params = live ? { threadId: 't1', panelKey: `device:t1:ios:${deviceId}`, platform: 'ios', deviceId } : { threadId: 't1', panelKey: 'list:t1:all' }
        yield* mountIsland({
          component: panel.default.component,
          events: panel.default.events,
          props: {},
          element: box,
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, params)),
          onEvent: () => {},
        })
        if (live) yield* whenDrawn(box, '[data-live-has-picture="true"]', 'show')
        if (scene === 'device-cockpit-populated' || scene === 'device-cockpit-phone' || scene === 'device-cockpit-empty')
          yield* whenDrawn(box, '[data-device-list]', 'show')
        if (scene === 'device-cockpit-setup' || scene === 'device-cockpit-loading') yield* whenDrawn(box, '[data-device-setup]', 'show')
        if (scene === 'device-cockpit-error') yield* whenDrawn(box, '[data-device-failed]', 'show')
      }),
  },
  // The Leftovers panel, the Clean-up card beside a thread for the `-cleanup-card` scenes, and Settings › Leftovers for the `-settings` ones (`plugins/leftovers/ui/scenes.ts`).
  leftovers: {
    draw: ({ element, client, scene, state }: SceneDraw) =>
      Effect.gen(function* () {
        if (scene.startsWith('leftovers-cleanup-card')) return yield* drawContextColumn({ element, client, scene, state })
        if (scene.startsWith('leftovers-settings')) {
          const settings = yield* loading(() => import('@notrecode/leftovers/ui/settings'))
          yield* mountIsland({
            component: settings.default.component,
            events: settings.default.events,
            props: {},
            element,
            layer: kernelLayer(client),
            onEvent: () => {},
          })
          return
        }
        const module = yield* loading(() => import('@notrecode/leftovers/ui/panel'))
        yield* mountIsland({
          component: module.default.component,
          events: module.default.events,
          props: {},
          element,
          // The panel reads what it was opened with from `IslandParams`: a scene opens it on nothing.
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, {})),
          onEvent: () => {},
        })
        // The tray's own row, opened as a person would: the commits and files it holds, read on demand.
        if (scene === 'leftovers-panel') yield* pressWhenDrawn(element, '[data-leftover="jj-workspace:/dev/notrecode|agent-x"] [data-row-action="expand"]')
      }),
  },
  checkpoints: {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/checkpoints/ui/checkpoints'))
        yield* mountIsland({
          component: module.Checkpoints,
          events: module.CheckpointsEvents,
          props: {},
          element,
          // The panel reads its thread from `IslandParams`, so a scene provides the one thread it declares checkpoints for.
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { threadId: sceneThread })),
          onEvent: () => {},
        })
        // What changed since the oldest row, opened with that row's own Diff.
        if (scene === 'checkpoints-populated')
          yield* pressUntilShown(element, { press: '[data-checkpoint="ck_0001"] [data-checkpoint-action="diff"]', shows: '[data-checkpoint-patch]' })
      }),
  },
  'task-collab': {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/task-collab/ui/tasks'))
        yield* mountIsland({ component: module.Tasks, events: module.TasksEvents, props: {}, element, layer: kernelLayer(client), onEvent: () => {} })
        if (scene === 'task-collab-populated') yield* pressUntilShown(element, { press: '[data-task="k3f9"] button', shows: '[data-task-detail]' })
      }),
  },
  compositions: {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/compositions/ui/operations'))
        // The browser reads the operation to focus from `IslandParams`: a scene opens the registry focused on none.
        const layer = Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, {}))
        yield* mountIsland({ component: module.Operations, events: module.OperationsEvents, props: {}, element, layer, onEvent: () => {} })
      }),
  },
  skills: {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/skills/ui/skills'))
        yield* mountIsland({ component: module.Skills, events: module.SkillsEvents, props: {}, element, layer: kernelLayer(client), onEvent: () => {} })
      }),
  },
  drop: {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/drop/ui/drop'))
        yield* mountIsland({ component: module.Drops, events: module.DropsEvents, props: {}, element, layer: kernelLayer(client), onEvent: () => {} })
      }),
  },
  'secret-sharing': {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/secret-sharing/ui/secrets'))
        yield* mountIsland({ component: module.Secrets, events: module.SecretsEvents, props: {}, element, layer: kernelLayer(client), onEvent: () => {} })
      }),
  },
  evals: {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/evals/ui/evals'))
        yield* mountIsland({ component: module.Evals, events: module.EvalsEvents, props: {}, element, layer: kernelLayer(client), onEvent: () => {} })
      }),
  },
  'skill-bench': {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/skill-bench/ui/arena'))
        yield* mountIsland({ component: module.Arena, events: module.default.events, props: {}, element, layer: kernelLayer(client), onEvent: () => {} })
      }),
  },
  'host-open': {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/host-open/ui/picker'))
        yield* mountIsland({
          component: module.OpenInEditorPicker,
          events: module.default.events,
          props: {},
          element,
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { threadId: sceneThread })),
          onEvent: () => {},
        })
      }),
  },
  // The Host panel (`plugins/host-monitor/ui/scenes.ts`).
  'host-monitor': {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        const panel = yield* loading(() => import('@notrecode/host-monitor/ui/host'))
        yield* mountIsland({
          component: panel.default.component,
          events: panel.default.events,
          props: {},
          element: panelBox(element, scene === 'host-monitor-phone' ? '100dvh' : '900px'),
          layer: kernelLayer(client),
          onEvent: () => {},
        })
      }),
  },
  // The Fleet panel (`plugins/fleet/ui/scenes.ts`).
  fleet: {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        const panel = yield* loading(() => import('@notrecode/fleet/ui/hosts-panel'))
        yield* mountIsland({
          component: panel.default.component,
          events: panel.default.events,
          props: {},
          element: panelBox(element, scene === 'fleet-hosts-phone' ? '100dvh' : '900px'),
          layer: kernelLayer(client),
          onEvent: () => {},
        })
      }),
  },
  'project-scripts': {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/project-scripts/ui/scripts-menu'))
        yield* mountIsland({
          component: module.ProjectScriptsMenu,
          events: module.default.events,
          props: {},
          element,
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { threadId: sceneThread })),
          onEvent: () => {},
        })
      }),
  },
  'project-checks': {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/project-checks/ui/results-card'))
        // The timeline row the card sits in: its own block, so the card's margins stay inside the island's box.
        const row = document.createElement('div')
        row.style.display = 'flow-root'
        element.append(row)
        yield* mountIsland({
          component: module.ChecksCard,
          events: module.ChecksCardEvents,
          props: {},
          element: row,
          // The card reads the receipt of the tool call the timeline mounted it under: the scene's one call on its thread.
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { threadId: sceneThread, callId: 'call-checks-1' })),
          onEvent: () => {},
        })
      }),
  },
  reviews: {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/reviews/ui/review'))
        yield* mountIsland({
          component: module.Review,
          events: module.ReviewEvents,
          props: {},
          element,
          // The panel reads its thread from `IslandParams`, so a scene provides the one thread it declares a diff for.
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { threadId: reviewThread })),
          onEvent: () => {},
        })
      }),
  },
  // The Goal card is a `ContextCard`: the shell's context column draws it.
  goals: { draw: (draw: SceneDraw) => drawContextColumn(draw) },
  // The Background commands card too, unfolded as after a press on its heading: its rows and their Stop are what it shows.
  delegation: {
    draw: (draw: SceneDraw) =>
      drawContextColumn(draw, { 'delegation.background-jobs': { open: true, attention: null }, 'delegation.subagents': { open: true, attention: null } }),
  },
  projects: {
    draw: ({ element, client, state }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/projects/ui/projects'))
        yield* mountIsland({
          component: module.default.component,
          events: module.default.events,
          props: {},
          // The list fills its panel, so the frame gives it a panel's height.
          element: panelBox(element, state === 'phone' ? '100dvh' : '640px'),
          // The panel reads its project from its params; with none it is the list.
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, {})),
          onEvent: () => {},
        })
      }),
  },
  'pr-steward': {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/pr-steward/ui/pull-request-section'))
        yield* mountIsland({
          component: module.default.component,
          events: module.default.events,
          props: {},
          element,
          // The section reads its pull request from the slot's params.
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { root: '/work/billing', number: '12' })),
          onEvent: () => {},
        })
      }),
  },
  // The notice row, and the Subscriptions and Subscribers cards beside a thread for the `-cards` scenes (`plugins/thread-notify/ui/scenes.ts`).
  'thread-notify': {
    draw: ({ element, client, scene, state }: SceneDraw) =>
      Effect.gen(function* () {
        if (scene.startsWith('thread-notify-cards'))
          return yield* drawContextColumn(
            { element, client, scene, state },
            { 'thread-notify.subscriptions': { open: true, attention: null }, 'thread-notify.subscribers': { open: true, attention: null } },
          )
        const [module, scenes] = yield* Effect.all([
          loading(() => import('@notrecode/thread-notify/ui/thread-notice')),
          loading(() => import('@notrecode/thread-notify/scenes')),
        ])
        yield* mountIsland({
          component: module.default.component,
          events: module.default.events,
          props: scenes.noticeSceneProps(scene),
          element,
          // The row reads its first part from the slot's params and its growing `parts` from the prop, as the timeline hands them over.
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, scenes.noticeSceneParams(scene))),
          onEvent: () => {},
        })
      }),
  },
  // PR Cockpit's four islands: the Pull requests list, the Pull request detail (its Summary, Discussion and Files
  // changed tabs), a thread's Linked pull requests, and the thread row badge (`plugins/pr-cockpit/ui/scenes.ts`).
  'pr-cockpit': {
    draw: ({ element, client, scene, state }: SceneDraw) =>
      Effect.gen(function* () {
        const layerOf = (params: Readonly<Record<string, string>>) => Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, params))
        if (scene.startsWith('pr-cockpit-list-')) {
          const list = yield* loading(() => import('@notrecode/pr-cockpit/ui/pull-request-list'))
          const box = panelBox(element, state === 'phone' ? '100dvh' : '720px')
          return yield* mountIsland({
            component: list.default.component,
            events: list.default.events,
            props: {},
            element: box,
            layer: layerOf({ state: 'open' }),
            onEvent: () => {},
          })
        }
        if (scene.startsWith('pr-cockpit-detail-')) {
          const detail = yield* loading(() => import('@notrecode/pr-cockpit/ui/pull-request-detail'))
          const box = panelBox(element, state === 'phone' ? '100dvh' : '800px')
          yield* mountIsland({
            component: detail.default.component,
            events: detail.default.events,
            props: {},
            element: box,
            layer: layerOf({
              host: 'github.com',
              repository: 'example/billing',
              number: '42',
              pullRequest: 'github.com/example/billing#42',
            }),
            onEvent: () => {},
          })
          if (scene === 'pr-cockpit-detail-files') {
            yield* pressUntilShown(box, { press: '[data-pr-view="files"]', shows: '[data-diff-file]' })
          } else {
            yield* pressUntilShown(box, { press: '[data-pr-view="conversation"]', shows: '[data-pr-conversation-entry]' })
          }
          return
        }
        if (scene.startsWith('pr-cockpit-thread-links')) {
          const links = yield* loading(() => import('@notrecode/pr-cockpit/ui/thread-pull-requests'))
          const box = panelBox(element, state === 'phone' ? '100dvh' : '640px')
          return yield* mountIsland({
            component: links.default.component,
            events: links.default.events,
            props: {},
            element: box,
            layer: layerOf({ threadId: 'thread-1' }),
            onEvent: () => {},
          })
        }
        if (scene.startsWith('pr-cockpit-badge')) {
          const badge = yield* loading(() => import('@notrecode/pr-cockpit/ui/thread-pull-request-badge'))
          const box = panelBox(element, '120px')
          box.style.padding = '16px'
          return yield* mountIsland({
            component: badge.default.component,
            events: badge.default.events,
            props: {},
            element: box,
            layer: layerOf({ threadId: 'thread-1' }),
            onEvent: () => {},
          })
        }
      }),
  },
  processes: {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        if (scene.startsWith('processes-status-')) {
          const declared = yield* loading(() => import('@notrecode/processes/ui-metadata'))
          yield* drawStatusList(element, client, declared.processesStatusItem)
          return
        }
        const module = yield* loading(() => import('@notrecode/processes/ui/processes'))
        yield* mountIsland({
          component: module.Processes,
          events: module.ProcessesEvents,
          props: {},
          element,
          // The panel reads the process it was opened on from `IslandParams`; a scene opens on none.
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, {})),
          onEvent: () => {},
        })
      }),
  },
  // The plugin manager's Update NOTREcode panel, its Discover panel (`plugin-manager-discover-*` scenes) and a solo home's
  // Share (`plugin-manager-share-*`), Settings › Sharing (`plugin-manager-sharing-settings-*`) and the Join a team form
  // (`plugin-manager-join-team-*`).
  'plugin-manager': {
    draw: ({ element, client, scene, state }: SceneDraw) =>
      Effect.gen(function* () {
        if (scene.startsWith('plugin-manager-sharing-settings')) {
          const sharing = yield* loading(() => import('@notrecode/plugin-manager/ui/sharing-settings'))
          yield* mountIsland({
            component: sharing.default.component,
            events: sharing.default.events,
            props: {},
            element,
            layer: kernelLayer(client),
            onEvent: () => {},
          })
          return
        }
        if (scene.startsWith('plugin-manager-share')) {
          const share = yield* loading(() => import('@notrecode/plugin-manager/ui/share-entry'))
          // Like the invitations Share: the sheet opens over the page, at the phone's foot.
          const box = panelBox(element, state === 'phone' ? '100dvh' : '560px')
          yield* mountIsland({
            component: share.default.component,
            events: share.default.events,
            props: {},
            element: box,
            layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { threadId: sceneThread })),
            onEvent: () => {},
          })
          yield* pressWhenDrawn(box, '[data-share-entry="open"]')
          return
        }
        if (scene.startsWith('plugin-manager-join-team')) {
          const join = yield* loading(() => import('@notrecode/plugin-manager/ui/join-team'))
          yield* mountIsland({
            component: join.default.component,
            events: join.default.events,
            props: {},
            element,
            layer: kernelLayer(client),
            onEvent: () => {},
          })
          return
        }
        if (scene.startsWith('plugin-manager-plugins')) {
          const manager = yield* loading(() => import('@notrecode/plugin-manager/ui/manager'))
          yield* mountIsland({
            component: manager.default.component,
            events: manager.default.events,
            props: {},
            element,
            layer: kernelLayer(client),
            onEvent: () => {},
          })
          return
        }
        if (scene.startsWith('plugin-manager-discover')) {
          const discover = yield* loading(() => import('@notrecode/plugin-manager/ui/discover'))
          yield* mountIsland({
            component: discover.default.component,
            events: discover.default.events,
            props: {},
            element,
            layer: kernelLayer(client),
            onEvent: () => {},
          })
          return
        }
        const module = yield* loading(() => import('@notrecode/plugin-manager/ui/update'))
        yield* mountIsland({
          component: module.UpdateNotrecode,
          events: module.default.events,
          props: {},
          element,
          layer: kernelLayer(client),
          onEvent: () => {},
        })
      }),
  },
  // Settings › Backup, for its database sizes (`plugins/backup/ui/scenes.ts`).
  backup: {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/backup/ui/backup'))
        yield* mountIsland({ component: module.Backup, events: module.BackupEvents, props: {}, element, layer: kernelLayer(client), onEvent: () => {} })
      }),
  },
  disk: {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/disk/ui/panel'))
        yield* mountIsland({
          component: module.Disk,
          events: module.DiskEvents,
          props: {},
          element,
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, {})),
          onEvent: () => {},
        })
      }),
  },
  plans: {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/plans/ui/plans'))
        yield* mountIsland({ component: module.Plans, events: module.PlansEvents, props: {}, element, layer: kernelLayer(client), onEvent: () => {} })
        // The open plan is what a press on its row shows: the gate and the parked step are its scenes.
        if (scene === 'plans-populated' || scene === 'plans-phone') yield* pressWhenDrawn(element, '[data-plan-open="p-gate"]')
        if (scene === 'plans-parked') yield* pressWhenDrawn(element, '[data-plan-open="p-park"]')
      }),
  },
  participants: {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/participants/ui/profile'))
        yield* mountIsland({
          component: module.ProfileSettings,
          events: module.ProfileSettingsEvents,
          props: {},
          element,
          layer: kernelLayer(client),
          onEvent: () => {},
        })
      }),
  },
  'notification-routing': {
    draw: ({ element, client }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/notification-routing/ui/settings'))
        yield* mountIsland({
          component: module.NotificationRules,
          events: module.default.events,
          props: {},
          element,
          layer: kernelLayer(client),
          onEvent: () => {},
        })
      }),
  },
  comments: {
    draw: ({ element, client, state, scene }: SceneDraw) =>
      Effect.gen(function* () {
        // The commenter's Comment bar, where a composer would be: it reads nothing until the person sends.
        if (scene.startsWith('comments-bar')) {
          const bar = yield* loading(() => import('@notrecode/comments/ui/bar'))
          yield* mountIsland({
            component: bar.default.component,
            events: bar.default.events,
            props: {},
            element,
            layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { threadId: sceneThread })),
            onEvent: () => {},
          })
          return
        }
        const module = yield* loading(() => import('@notrecode/comments/ui/message'))
        // The discussions open as a popover under the button, or a sheet over the whole phone screen.
        const box = panelBox(element, state === 'phone' ? '100dvh' : '480px')
        yield* mountIsland({
          component: module.default.component,
          events: module.default.events,
          props: {},
          element: box,
          // Comment reads its message from the slot's params; the scene's comments are on that one message.
          layer: Layer.merge(
            kernelLayer(client),
            Layer.succeed(IslandParams, {
              threadId: sceneThread,
              messageId: 'm1',
              excerpt: 'Retry the upload with a queue, so a dropped connection no longer loses the file.',
            }),
          ),
          onEvent: () => {},
        })
        // A read in flight or refused draws no button, as on the page; every other state opens the discussions.
        if (state !== 'loading' && state !== 'error') yield* pressWhenDrawn(box, '[data-comments="open"]')
      }),
  },
  invites: {
    draw: ({ element, client, state }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/invites/ui/share'))
        // Share opens its sheet over the page, a sheet at the phone's foot: the box is the page the sheet covers.
        const box = panelBox(element, state === 'phone' ? '100dvh' : '560px')
        // A thread's header puts Share at its right end, and the sheet hangs from it aligned to that end. The frame draws
        // the button where the island's own markup puts it, at the left, so the sheet would reach past the list: a desktop
        // box lays its button out at the right end, as the header does.
        if (state !== 'phone') {
          box.style.display = 'flex'
          box.style.justifyContent = 'flex-end'
          box.style.alignItems = 'flex-start'
        }
        yield* mountIsland({
          component: module.default.component,
          events: module.default.events,
          props: {},
          element: box,
          // Share reads its thread from the header slot's params.
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { threadId: sceneThread })),
          onEvent: () => {},
        })
        // A read in flight or refused draws no button, as on the page; every other state opens the sheet.
        if (state !== 'loading' && state !== 'error') yield* pressWhenDrawn(box, '[data-share="open"]')
      }),
  },
  'tools-core': {
    draw: ({ element, client, state, scene }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/tools-core/ui/files'))
        yield* mountIsland({
          component: module.default.component,
          events: module.default.events,
          props: {},
          element: panelBox(element, state === 'phone' ? '100dvh' : '640px'),
          // Files reads its thread, and the file and line its opener named, from `IslandParams`: only a listed workspace opens one.
          layer: Layer.merge(
            kernelLayer(client),
            Layer.succeed(
              IslandParams,
              filesOpened.get(scene) ??
                (state === 'populated' || state === 'phone' ? { threadId: sceneThread, path: 'retry.ts', line: '5' } : { threadId: sceneThread }),
            ),
          ),
          onEvent: () => {},
        })
      }),
  },
  'prompt-stash': {
    draw: ({ element, client, state }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/prompt-stash/ui/history'))
        const box = panelBox(element, state === 'phone' ? '100dvh' : '560px')
        box.style.position = 'relative'
        // The popover hangs above the composer card its slot names: here, an empty line at the foot of the box.
        const card = document.createElement('div')
        card.id = 'scene-composer-card'
        card.className = boxFoot
        yield* mountIsland({
          component: module.default.component,
          events: module.default.events,
          props: {},
          element: box,
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { threadId: sceneThread, popover: 'prompts.history', anchor: card.id })),
          onEvent: () => {},
        })
        box.append(card)
      }),
  },
  relay: {
    draw: ({ element, client, state }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/relay/ui/devices'))
        yield* mountIsland({
          component: module.default.component,
          events: module.default.events,
          props: {},
          element: panelBox(element, state === 'phone' ? '100dvh' : '560px'),
          layer: kernelLayer(client),
          onEvent: () => {},
        })
      }),
  },
  runs: {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        // The status bar's chip with its list open, at the bottom of a page as the bar is.
        if (scene.startsWith('runs-at-work-')) {
          const declared = yield* loading(() => import('@notrecode/runs/ui-metadata'))
          yield* drawStatusList(element, client, declared.runsStatusItem)
          return
        }
        const module = yield* loading(() => import('@notrecode/runs/ui/runs'))
        yield* mountIsland({ component: module.Runs, events: module.RunsEvents, props: {}, element, layer: kernelLayer(client), onEvent: () => {} })
      }),
  },
  artifacts: {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        if (scene.startsWith('artifacts-card-')) {
          const card = yield* loading(() => import('@notrecode/artifacts/ui/render-card'))
          // The slot hands the card its `artifacts.put` result as `output`: the one the scene's tool row answered.
          const output = JSON.stringify({
            id: `sha256:${'c'.repeat(64)}`,
            ...(scene === 'artifacts-card-diagram' ? { mediaType: 'text/vnd.mermaid', name: null } : { mediaType: 'text/html', name: 'release-plan.html' }),
          })
          return yield* mountIsland({
            component: card.ArtifactRenderCard,
            events: card.RenderCardEvents,
            props: {},
            element,
            layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { threadId: sceneThread, callId: 'call-card', output })),
            onEvent: () => {},
          })
        }
        const stored = `sha256:${'c'.repeat(64)}`
        if (scene.startsWith('artifacts-files-')) {
          const card = yield* loading(() => import('@notrecode/artifacts/ui/file-card'))
          const file = (name: string, mediaType: string, size: number, note: string | null) => ({
            id: stored,
            uri: `artifact:${stored}`,
            name,
            mediaType,
            size,
            note,
            source: name,
          })
          const files = [
            file('README.md', 'text/markdown', 4_120, 'How to install and run the header fix'),
            file('header-report.pdf', 'application/pdf', 182_400, null),
            file('header-after.png', 'image/png', 96_300, 'The header at 390 px'),
            file('header-screens.zip', 'application/zip', 2_840_000, null),
            file('header.css', 'text/css', 1_830, null),
            file('timings.csv', 'text/csv', 640, null),
          ]
          const output = JSON.stringify({ files: scene === 'artifacts-files-one' ? files.slice(0, 1) : files })
          return yield* mountIsland({
            component: card.FileCard,
            events: card.default.events,
            props: {},
            element,
            layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { threadId: sceneThread, callId: 'call-card', output })),
            onEvent: () => {},
          })
        }
        if (scene.startsWith('artifacts-preview-')) {
          const panel = yield* loading(() => import('@notrecode/artifacts/ui/file-preview'))
          const name = scene === 'artifacts-preview-none' ? 'header-screens.zip' : scene.startsWith('artifacts-preview-table') ? 'tarifs-2026.csv' : 'README.md'
          return yield* mountIsland({
            component: panel.FilePreview,
            events: panel.default.events,
            props: {},
            element: panelBox(element, scene.endsWith('-phone') ? '100dvh' : '640px'),
            layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { threadId: sceneThread, id: stored, name })),
            onEvent: () => {},
          })
        }
        if (scene.startsWith('artifacts-block-')) {
          const block = yield* loading(() => import('@notrecode/artifacts/ui/table-block'))
          // The fence's code, as the Markdown renderer hands it (`markdown.code:csv`).
          const text = 'Produit;Prix HT;Quantité;Livraison\n"Câble USB-C, 2 m";12,90 €;140;2026-01-12\nClavier compact;89,50 €;32;2026-01-15'
          return yield* mountIsland({
            component: block.TableBlock,
            events: block.default.events,
            props: { language: 'csv', text },
            element,
            layer: kernelLayer(client),
            onEvent: () => {},
          })
        }
        const module = yield* loading(() => import('@notrecode/artifacts/ui/media'))
        yield* mountIsland({
          component: module.Media,
          events: module.MediaEvents,
          props: {},
          element,
          // The all-threads scene opens the panel on no thread, as the palette's All media does; the others on one thread.
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { threadId: scene === 'artifacts-populated-all' ? '' : sceneThread })),
          onEvent: () => {},
        })
      }),
  },
  diagrams: {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/diagrams/ui/mermaid'))
        // The fence each scene's block holds, as the Markdown renderer hands it (`markdown.code:mermaid`); none while loading.
        const fences = new Map([
          ['diagrams-empty', ''],
          ['diagrams-error', 'unknown diagram\n  A --> B'],
          ['diagrams-populated', 'flowchart LR\n  A[Receive task] --> B[Run checks] --> C[Report]'],
          ['diagrams-phone', 'flowchart LR\n  A[Receive task] --> B[Run checks] --> C[Report]'],
        ])
        const text = fences.get(scene)
        yield* mountIsland({
          component: module.default.component,
          events: module.default.events,
          props: {},
          element,
          layer: Layer.merge(
            kernelLayer(client),
            Layer.succeed(
              IslandParams,
              text === undefined ? { threadId: sceneThread, language: 'mermaid' } : { threadId: sceneThread, language: 'mermaid', text },
            ),
          ),
          onEvent: () => {},
        })
      }),
  },
  notreui: {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        // The Saved cards panel's scenes draw the panel; every other scene is one card.
        if (scene.startsWith('notreui-saved')) {
          const saved = yield* loading(() => import('@notrecode/notreui/ui/saved'))
          return yield* mountIsland({
            component: saved.default.component,
            events: saved.default.events,
            props: {},
            element,
            layer: kernelLayer(client),
            onEvent: () => {},
          })
        }
        // The comment each scene's card holds (`plugins/notreui/ui/scenes.ts`), as the Markdown renderer hands it.
        const [module, declared] = yield* Effect.all([loading(() => import('@notrecode/notreui/ui/card')), loading(() => import('@notrecode/notreui/scenes'))])
        yield* mountIsland({
          component: module.default.component,
          events: module.default.events,
          props: declared.propsOf(scene),
          element,
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, { threadId: sceneThread, name: 'notreui' })),
          onEvent: () => {},
        })
      }),
  },
  'thread-titles': {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/thread-titles/ui/title-model'))
        const value = scene === 'thread-titles-empty' ? null : { model: 'codex/gpt-6-sol', account: 'codex-work', effort: 'high' }
        yield* mountIsland({
          component: module.default.component,
          events: module.default.events,
          props: {},
          element,
          layer: Layer.merge(
            kernelLayer(client),
            Layer.succeed(IslandParams, {
              id: 'setting-thread-titles-model',
              setting: 'thread-titles.model',
              label: 'Model',
              value: JSON.stringify(value),
              kind: 'title-model',
              requires: '[]',
              optional: 'true',
              invalid: 'false',
            }),
          ),
          onEvent: () => {},
        })
      }),
  },
  team: {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        const module = yield* loading(() => import('@notrecode/team/ui/team'))
        yield* mountIsland({ component: module.Team, events: module.TeamEvents, props: {}, element, layer: kernelLayer(client), onEvent: () => {} })
        // The notes open under the row whose Comments was pressed, with the island's own handler.
        if (scene === 'team-comments')
          yield* pressUntilShown(element, { press: '[data-feed-row] [data-action="comments"]', shows: '[data-comments] [data-comment]' })
      }),
  },
  watchtower: {
    draw: ({ element, client, scene }: SceneDraw) =>
      Effect.gen(function* () {
        // The status item is data the page draws with its one generic chip (`StatusItem`), as the status bar does.
        if (scene.startsWith('watchtower-status')) {
          const [chip, declared] = yield* Effect.all([
            loading(() => import('@notrecode/web-plugin/status-item')),
            loading(() => import('@notrecode/watchtower/ui-metadata')),
          ])
          const island = chip.statusItemIsland(declared.watchtowerStatus)
          yield* mountIsland({ component: island.component, events: island.events, props: {}, element, layer: kernelLayer(client), onEvent: () => {} })
          // An item without its answer is an empty span, which would pass for a drawn scene.
          yield* whenDrawn(element, '[data-status-item]', 'show')
          return
        }
        const module = yield* loading(() => import('@notrecode/watchtower/ui/watchtower'))
        yield* mountIsland({ component: module.Watchtower, events: module.WatchtowerEvents, props: {}, element, layer: kernelLayer(client), onEvent: () => {} })
      }),
  },
  'ui-kit': {
    draw: ({ element, client, scene, state }: SceneDraw) =>
      Effect.gen(function* () {
        // The examples are a lazy chunk of their own: fetch it with the panel, before the scene presses anything, so
        // the cold load never eats the wait for the opened example.
        const [module] = yield* Effect.all([loading(() => import('@notrecode/ui-kit/ui/kit')), loading(() => import('@notrecode/web-plugin/kit-entries'))])
        const box = panelBox(element, state === 'phone' ? '100dvh' : '800px')
        // The kit's examples may read what any island reads (`KitRequirements`): the page's connection and its params, none here.
        yield* mountIsland({
          component: module.Kit,
          events: module.default.events,
          props: {},
          element: box,
          layer: Layer.merge(kernelLayer(client), Layer.succeed(IslandParams, IslandParams.of({}))),
          onEvent: () => {},
        })
        // Each scene opens what it names from the sidebar, as a person would; Button also shows one example's code.
        if (scene === 'ui-kit-populated-button') {
          yield* pressUntilShown(box, { press: '[data-kit-item="c:button"]', shows: '[data-kit-example="button/primary"] [data-kit-canvas] button' })
          yield* pressUntilShown(box, { press: '[data-kit-code-toggle="button/primary"]', shows: '[data-kit-code="button/primary"]' })
        }
        if (scene === 'ui-kit-populated-colors') yield* pressUntilShown(box, { press: '[data-kit-item="t:semantic"]', shows: '[data-kit-token="semantic.fg"]' })
        if (scene === 'ui-kit-phone')
          yield* pressUntilShown(box, { press: '[data-kit-item="c:panel"]', shows: '[data-kit-example="panel/header"] [data-kit-canvas] header' })
      }),
  },
}

/**
 * The island for a plugin's scenes, or `undefined` for a plugin the viewer does not draw yet. A plugin it does not draw has
 * no entry in this map, which reads `undefined` for any id — what the viewer says in place of a blank frame.
 */
export const sceneIsland = (plugin: string): SceneIsland | undefined => {
  // A scene's island draws the page's composer where it has one, as the page lends it to every plugin island.
  lendComposer()
  // SAFETY: `in` checked the id against the map's own keys, so reading that key is one of its entries.
  const id: keyof typeof drawn | undefined = plugin in drawn ? (plugin as keyof typeof drawn) : undefined
  return id === undefined ? undefined : drawn[id]
}
