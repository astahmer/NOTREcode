// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { layoutProjectScopeAttribute, layoutProjectsAttribute } from '@notrecode/web-plugin/page-focus'
import { Effect, Layer, Stream } from 'effect'
import { LoadProjects, ProjectBubblesMessage, ProjectBubblesNoDeps, ReadImage, ResolveThread } from '../src/ui/bubbles.ts'

/**
 * The bubbles on the page's own renderer (BrowserHost in happy-dom), for what the scene's test host does not show: which
 * element survives a redraw. Found in the 2026-12-18 QA pass on a scratch instance.
 */

const projects = ['alpha', 'beta', 'gamma'].map(name => ({ path: `/home/me/${name}`, name, position: null }))

// happy-dom has no Popover API, which the kit's menu shows its top layer with: keep the element's own open state only.
if (!('showPopover' in HTMLElement.prototype)) {
  Object.defineProperties(HTMLElement.prototype, {
    showPopover: { value: () => undefined },
    hidePopover: { value: () => undefined },
  })
}

/** A connection that answers nothing: the bubbles' own reads are the layers below; the + picker never opens here. */
const offline = KernelClient.of({
  participant: { id: 'web-dev', kind: 'human', installation: 'test' },
  invoke: () => Effect.die('offline'),
  invokeById: () => Effect.die('offline'),
  stream: () => Stream.die('offline'),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

const Bubbles = ProjectBubblesNoDeps.pipe(
  Component.provide([
    LoadProjects.toLayer(Effect.succeed(() => Effect.succeed(ProjectBubblesMessage.LoadedProjects({ projects })))),
    ResolveThread.toLayer(Effect.succeed(({ threadId }: { readonly threadId: string }) => Effect.succeed(ProjectBubblesMessage.ResolveFailed({ threadId })))),
    ReadImage.toLayer(Effect.succeed(({ path }: { readonly path: string }) => Effect.succeed(ProjectBubblesMessage.ImageRefused({ path, message: '' })))),
    Layer.succeed(IslandParams, IslandParams.of({ compact: 'true' })),
  ]),
)

/** Resolves once `predicate` holds: the bubbles' Commands answer on their own fibers. */
const settled = (element: Element, predicate: () => boolean) =>
  Effect.callback<void>(resume => {
    if (predicate()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (!predicate()) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true })
    return Effect.sync(() => observer.disconnect())
  })

/** The bubbles mounted in the rail with scope on and the layout naming its three projects, once they are drawn. */
const mounted = Effect.gen(function* () {
  document.documentElement.setAttribute(layoutProjectScopeAttribute, '')
  document.documentElement.setAttribute(layoutProjectsAttribute, JSON.stringify(projects.map(project => project.path)))
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      document.documentElement.removeAttribute(layoutProjectScopeAttribute)
      document.documentElement.removeAttribute(layoutProjectsAttribute)
    }),
  )
  const element = yield* Effect.acquireRelease(
    Effect.sync(() => document.body.appendChild(document.createElement('div'))),
    created => Effect.sync(() => created.remove()),
  )
  yield* BrowserHost.mountEffect(Bubbles, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, offline))
  yield* settled(element, () => element.querySelectorAll('[data-project-bubble]').length === 4)

  return element
})

/** Resolves once `predicate` holds, checked each frame: a focus change is no DOM mutation an observer would hear. */
const eachFrame = (predicate: () => boolean) =>
  Effect.callback<void>(resume => {
    let id = 0
    const check = () => {
      if (predicate()) resume(Effect.void)
      else id = requestAnimationFrame(check)
    }
    check()
    return Effect.sync(() => cancelAnimationFrame(id))
  })

const bubble = (element: Element, path: string) => {
  const found = element.querySelector(`[data-project-bubble="${path}"]`)
  assert.instanceOf(found, HTMLElement)
  return found
}

const order = (element: Element) => [...element.querySelectorAll('[data-project-bubble]')].map(node => node.getAttribute('data-project-bubble'))

describe('the project bubbles on the page', () => {
  // The menu's popover followed the bubbles unkeyed: a bubble gone made the renderer draw it on another element, and the
  // closed menu stayed on screen as an empty box at the window's corner, its exit never ending.
  it.live('Remove from bubbles closes the menu on the element it opened on', () =>
    Effect.gen(function* () {
      const element = yield* mounted
      bubble(element, '/home/me/beta').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 80 }))
      yield* settled(element, () => element.querySelector('[data-project-action="bubblify:remove-from-bubbles"]') !== null)
      const positioner = element.querySelector('#project-menu-rail')?.parentElement
      assert.instanceOf(positioner, HTMLElement)
      const remove = element.querySelector('[data-project-action="bubblify:remove-from-bubbles"]')
      assert.instanceOf(remove, HTMLElement)
      remove.click()
      yield* settled(element, () => order(element).length === 3)
      assert.deepStrictEqual(order(element), ['', '/home/me/alpha', '/home/me/gamma'])
      assert.isTrue(positioner.isConnected, 'the popover that opened is the one that closes')
    }).pipe(Effect.scoped),
  )

  // A browser drops the focus of a node the renderer moves (happy-dom does not, so the focus is taken away by hand):
  // the bubble gets it back a frame after the move, so the next Alt+arrow moves it again instead of reaching the page's
  // own next-thread key. The scene test pins the command; this one runs it on the page.
  it.live('Alt with an arrow leaves the focus on the bubble it moved, and the next press moves it again', () =>
    Effect.gen(function* () {
      const element = yield* mounted
      const alt = (key: string) =>
        bubble(element, '/home/me/alpha').dispatchEvent(new KeyboardEvent('keydown', { key, altKey: true, bubbles: true, cancelable: true }))
      bubble(element, '/home/me/beta').focus()
      alt('ArrowDown')
      yield* settled(element, () => order(element)[2] === '/home/me/alpha')
      bubble(element, '/home/me/beta').focus()
      yield* eachFrame(() => document.activeElement === bubble(element, '/home/me/alpha'))
      alt('ArrowDown')
      yield* settled(element, () => order(element)[3] === '/home/me/alpha')
      yield* eachFrame(() => document.activeElement === bubble(element, '/home/me/alpha'))
      assert.deepStrictEqual(order(element), ['', '/home/me/beta', '/home/me/gamma', '/home/me/alpha'])
    }).pipe(Effect.scoped),
  )
})
