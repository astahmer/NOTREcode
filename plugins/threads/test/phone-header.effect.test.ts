// @vitest-environment happy-dom
import { Command, UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { composerRequests } from '@notrecode/web-plugin/composer-requests'
import type { SceneFixtureEntry } from '@notrecode/ui-scenes/contracts'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { Effect, Fiber, Layer, Stream } from 'effect'
import { showThread, ThreadPanelMessage, ThreadPanelModel, ThreadPanelPart } from '../src/ui/thread-panel-part.ts'

/**
 * `threads.phoneHeader`: `project` draws the project's mark and a Back button before a phone thread header's title,
 * `title` (the default) draws neither, and a wide page never draws them.
 */

const panel = 'p-phone'
const alphaPicture = 'data:image/png;base64,iVBORw0KGgo='

const HostMessage = UiSchema.TaggedEnum({ Panel: { message: ThreadPanelMessage } })

const toHost = <C extends Command.Command<ThreadPanelMessage, unknown>>(command: C) => Command.map(command, message => HostMessage.Panel({ message }))

interface PhoneHeaderCase {
  readonly phone: boolean
  readonly phoneHeader: 'title' | 'project' | 'crumb'
  /** The folder the open thread works in, as `threads.get` answers it: the shell opens a thread without naming one. */
  readonly project: string
}

const hostWith = (name: string, options: PhoneHeaderCase) =>
  Html.component({ name, model: ThreadPanelModel, message: HostMessage }).make({
    init: $ => {
      const step = ThreadPanelPart.init()
      const shown = showThread(step.model, { threadId: 't1', title: 'Fix login', choice: undefined, runId: '' })

      return $.set({ ...shown, phoneHeader: options.phoneHeader }).run(...step.commands.map(toHost))
    },
    update: ($, message) => {
      const step = ThreadPanelPart.update($.model, message.message)

      return $.set(step.model).run(...step.commands.map(toHost))
    },
    subscriptions: $ => ThreadPanelPart.subscriptions($.model, message => HostMessage.Panel({ message }), panel),
    view: (h, model) => {
      // The shell places each core item in one seat (`thread-regions.ts`, by its `when`): a stub that drew every item in
      // every region it is named in would draw `core:folder` twice, once in the start row and once on the meter line.
      const drawn = new Set<string>()
      return ThreadPanelPart.view(h, model, {
        trail: () => h.span.attr('data-trail', ''),
        launchers: () => null,
        popover: () => null,
        headerSlot: () => null,
        headerLead: () => h.button.attr('data-lead', '').children('3 sub-threads'),
        context: () => null,
        contextColumn: 'column',
        contextWidth: 320,
        onboarding: () => null,
        landing: () => null,
        region: (name, core) =>
          h.div.attr('data-ui-region', name).children(
            Object.entries(core)
              .filter(([id]) => !drawn.has(id) && drawn.add(id))
              .map(([id, draw]) => h.div.key(id).attr('data-ui-item', id).children(draw())),
          ),
        panel,
        phone: options.phone,
        title: model.threadView.title,
        label: null,
        shared: () => null,
        wrap: message => HostMessage.Panel({ message }),
      })
    },
  })

/** `config.values` answers every setting the plugins declared, so this one answers whatever the page reads. */
const headerSetting = (phoneHeader: 'title' | 'project' | 'crumb'): SceneFixtureEntry => ({
  operation: 'config.values',
  reply: { ok: true, output: { values: { 'threads.phoneHeader': phoneHeader } } },
})

const threadIn = (project: string): SceneFixtureEntry => ({
  operation: 'threads.get',
  input: { thread: 't1' },
  reply: { ok: true, output: { id: 't1', project: project === '' ? null : project } },
})

const projectPictures: SceneFixtureEntry = {
  operation: 'projects.list',
  reply: {
    ok: true,
    output: {
      projects: [
        {
          path: '/srv/alpha',
          name: 'alpha',
          addedAt: null,
          lastUsedAt: 1,
          threads: 1,
          position: null,
          image: alphaPicture,
          imageSource: 'set',
          pinnedAt: null,
          archivedAt: null,
        },
      ],
    },
  },
}

const noProjects: SceneFixtureEntry = {
  operation: 'projects.list',
  reply: { ok: true, output: { projects: [] } },
}

const mount = (name: string, options: PhoneHeaderCase, fixtures: ReadonlyArray<SceneFixtureEntry>) =>
  Effect.gen(function* () {
    const scene = yield* SceneKernel.make({ scene: name, fixtures: [headerSetting(options.phoneHeader), threadIn(options.project), ...fixtures] })
    const kernel = Layer.succeed(KernelClient, KernelClient.of(scene.client))
    const element = document.createElement('div')
    document.body.append(element)
    yield* Effect.addFinalizer(() => Effect.sync(() => element.remove()))
    yield* BrowserHost.mountEffect(hostWith(name, options), {}, element, { head: false }).pipe(
      Effect.provide(Layer.provideMerge(ThreadPanelPart.layer, kernel)),
    )

    return element
  })

/** Resolves once `element` holds a node matching `selector` (and `text`, when given): the settings and pictures land after the mount. */
const appeared = (element: Element, selector: string, text?: string) =>
  Effect.callback<Element>(resume => {
    const find = () => {
      const found = element.querySelector(selector)
      return found !== null && (text === undefined || found.textContent === text) ? found : null
    }
    const found = find()
    if (found !== null) return resume(Effect.succeed(found))
    const observer = new MutationObserver(() => {
      const match = find()
      if (match === null) return
      observer.disconnect()
      resume(Effect.succeed(match))
    })
    observer.observe(element, { childList: true, subtree: true, characterData: true, attributes: true })

    return Effect.sync(() => observer.disconnect())
  })

/** The mounted panel, resolved once its header drew. */
const mounted = (name: string, options: PhoneHeaderCase, fixtures: ReadonlyArray<SceneFixtureEntry>) =>
  Effect.gen(function* () {
    const element = yield* mount(name, options, fixtures)
    yield* appeared(element, '[data-thread-panel="t1"] h1')

    return element
  })

/** Whether `after` stands later in the page than `node`. */
const follows = (node: Node, after: Node) => (node.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0

describe('a phone thread header’s project and Back button', () => {
  it.effect('`crumb` draws the project’s name and a slash before the title on a phone, with no Back button (t3code)', () =>
    Effect.gen(function* () {
      const element = yield* mounted('phone-header-crumb', { phone: true, phoneHeader: 'crumb', project: '/srv/alpha' }, [projectPictures])
      const crumb = yield* appeared(element, '[data-part="thread-crumb"]')
      assert.instanceOf(crumb, HTMLElement, 'the crumb is drawn')
      assert.include(crumb.textContent ?? '', 'alpha')
      assert.include(crumb.textContent ?? '', '/')
      assert.isNull(element.querySelector('[data-phone-back]'), 'no Back button with the crumb header')
      const title = element.querySelector('h1')
      assert.instanceOf(title, HTMLElement)
      assert.isTrue(title.contains(crumb), 'the crumb leads the title')
    }).pipe(Effect.scoped),
  )

  it.effect('`title` draws neither the Back button nor the project mark on a phone', () =>
    Effect.gen(function* () {
      const element = yield* mounted('phone-header-title', { phone: true, phoneHeader: 'title', project: '/srv/alpha' }, [projectPictures])
      assert.isNull(element.querySelector('[data-phone-back]'), 'no Back button with the title header')
      assert.isNull(element.querySelector('[data-phone-project]'), 'no project mark with the title header')
    }).pipe(Effect.scoped),
  )

  it.effect('`project` draws the Back button and the project’s picture on a phone, the Back button first, before the title', () =>
    Effect.gen(function* () {
      const element = yield* mounted('phone-header-project', { phone: true, phoneHeader: 'project', project: '/srv/alpha' }, [projectPictures])
      const back = element.querySelector('[data-phone-back]')
      assert.instanceOf(back, HTMLElement, 'the Back button is drawn')
      assert.strictEqual(back.tagName, 'BUTTON')
      assert.strictEqual(back.getAttribute('aria-label'), 'Back')
      const mark = yield* appeared(element, '[data-phone-project]')
      assert.instanceOf(mark, HTMLElement, 'the project mark is drawn')
      const picture = yield* appeared(element, '[data-phone-project] [data-project-mark="icon"] img')
      assert.instanceOf(picture, HTMLImageElement)
      assert.strictEqual(picture.getAttribute('src'), alphaPicture)
      const title = element.querySelector('h1')
      assert.instanceOf(title, HTMLElement)
      const lead = element.querySelector('[data-lead]')
      assert.instanceOf(lead, HTMLElement)
      assert.isTrue(follows(back, lead), 'the Back button comes before the sub-threads')
      assert.isTrue(follows(mark, lead), 'the mark comes before the sub-threads')
      assert.isTrue(follows(back, title), 'the Back button comes before the title')
      assert.isTrue(follows(mark, title), 'the mark comes before the title')
      assert.isTrue(follows(back, mark), 'the Back button comes before the mark')
    }).pipe(Effect.scoped),
  )

  it.effect('the phone header names its setting, and the one line leaves the review card out only under it', () =>
    Effect.gen(function* () {
      const element = yield* mounted('phone-header-project-mark', { phone: true, phoneHeader: 'project', project: '/srv/alpha' }, [projectPictures])
      assert.strictEqual(element.querySelector('[data-thread-panel]')?.getAttribute('data-phone-header'), 'project')
      const titled = yield* mounted('phone-header-title-mark', { phone: true, phoneHeader: 'title', project: '/srv/alpha' }, [projectPictures])
      assert.strictEqual(titled.querySelector('[data-thread-panel]')?.getAttribute('data-phone-header'), 'title')
      const wide = yield* mounted('phone-header-wide-mark', { phone: false, phoneHeader: 'project', project: '/srv/alpha' }, [projectPictures])
      assert.isNull(wide.querySelector('[data-thread-panel]')?.getAttribute('data-phone-header'))
      const model = {
        ...showThread(ThreadPanelPart.init().model, { threadId: 't1', title: 'Fix login', choice: undefined, runId: '' }),
        phoneHeader: 'project' as const,
      }
      assert.deepStrictEqual(ThreadPanelPart.lineOf(model, message => message, true).omit, ['reviews.review'])
      assert.strictEqual(ThreadPanelPart.lineOf(model, message => message, false).omit, undefined)
    }).pipe(Effect.scoped),
  )

  it.effect('`project` draws neither on a wide page', () =>
    Effect.gen(function* () {
      const element = yield* mounted('phone-header-wide', { phone: false, phoneHeader: 'project', project: '/srv/alpha' }, [projectPictures])
      assert.isNull(element.querySelector('[data-phone-back]'), 'no Back button on a wide page')
      assert.isNull(element.querySelector('[data-phone-project]'), 'no project mark on a wide page')
    }).pipe(Effect.scoped),
  )

  it.effect('a thread without a project draws the Back button and no mark', () =>
    Effect.gen(function* () {
      const element = yield* mounted('phone-header-no-project', { phone: true, phoneHeader: 'project', project: '' }, [noProjects])
      assert.instanceOf(element.querySelector('[data-phone-back]'), HTMLElement, 'the Back button is drawn')
      assert.isNull(element.querySelector('[data-phone-project]'), 'no project, no mark')
    }).pipe(Effect.scoped),
  )

  it.effect('a project with no picture falls back to its initials badge', () =>
    Effect.gen(function* () {
      const element = yield* mounted('phone-header-badge', { phone: true, phoneHeader: 'project', project: '/srv/alpha' }, [noProjects])
      const badge = yield* appeared(element, '[data-phone-project] [data-project-mark="badge"]')
      assert.strictEqual(badge.textContent, 'AL')
    }).pipe(Effect.scoped),
  )

  it.effect('Back goes to Threads when the page has no place behind it, and steps the page’s history when it has', () =>
    Effect.gen(function* () {
      const element = yield* mounted('phone-header-back', { phone: true, phoneHeader: 'project', project: '/srv/alpha' }, [projectPictures])
      const nextRequest = () => composerRequests.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      const back = element.querySelector('[data-phone-back]')
      assert.instanceOf(back, HTMLElement)
      // The browser's own word on the page's history: the test files before this one leave entries in the shared one.
      const navigation = { canGoBack: false }
      yield* Effect.acquireRelease(
        Effect.sync(() => Object.defineProperty(globalThis, 'navigation', { configurable: true, value: navigation })),
        () => Effect.sync(() => Reflect.deleteProperty(globalThis, 'navigation')),
      )
      // A thread opened from a link starts with nothing behind it: Back goes to the Threads place.
      const fresh = yield* nextRequest()
      yield* Effect.yieldNow
      back.click()
      assert.deepStrictEqual([...(yield* Fiber.join(fresh))], [{ _tag: 'RunPage', command: { id: 'page.panel.open', input: { kind: 'threads' } } }])
      // A thread opened from a project's page or the thread list pushed its entry, so Back steps the page's history.
      navigation.canGoBack = true
      const stepped = yield* nextRequest()
      yield* Effect.yieldNow
      back.click()
      assert.deepStrictEqual([...(yield* Fiber.join(stepped))], [{ _tag: 'RunPage', command: { id: 'page.history.back', input: {} } }])
    }).pipe(Effect.scoped),
  )
})
