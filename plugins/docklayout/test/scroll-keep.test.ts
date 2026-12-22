// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { makeScrollKeeper } from '../src/ui/scroll-keep.ts'

const metrics = (element: HTMLElement, size: { readonly height: number; readonly client: number }) => {
  Object.defineProperty(element, 'scrollHeight', { value: size.height, configurable: true })
  Object.defineProperty(element, 'clientHeight', { value: size.client, configurable: true })
  Object.defineProperty(element, 'scrollWidth', { value: 0, configurable: true })
  Object.defineProperty(element, 'clientWidth', { value: 0, configurable: true })
}

const frames = (count: number) =>
  Effect.promise(async () => {
    for (let frame = 0; frame < count; frame += 1) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  })

const scene = () => {
  document.body.innerHTML = ''
  const container = document.createElement('div')
  container.setAttribute('data-wb-swap-key', 'picker')
  const scroller = document.createElement('div')
  metrics(scroller, { height: 1000, client: 100 })
  scroller.scrollTop = 120
  container.append(scroller)
  document.body.append(container)
  return { container, scroller }
}

describe('the scroll a swapped view keeps', () => {
  it.effect('leaves a scroller outside the swapped view alone even when it moves during the restore', () =>
    Effect.gen(function* () {
      const keeper = makeScrollKeeper()
      const { container, scroller } = scene()
      const outside = document.createElement('div')
      metrics(outside, { height: 1000, client: 100 })
      outside.scrollTop = 90
      document.body.append(outside)

      keeper.capture('picker')
      const next = document.createElement('div')
      metrics(next, { height: 1000, client: 100 })
      container.replaceChildren(next)
      outside.scrollTop = 40
      keeper.restore()
      yield* frames(4)

      assert.strictEqual(next.scrollTop, 120, 'the swapped view was restored')
      assert.strictEqual(outside.scrollTop, 40, 'a scroller that was not swapped is left alone')
      assert.strictEqual(scroller.scrollTop, 120, 'the old node is never written')
    }),
  )

  it.effect('stops restoring an element when the person scrolls it during the restore', () =>
    Effect.gen(function* () {
      const keeper = makeScrollKeeper()
      const { container } = scene()
      keeper.capture('picker')
      const next = document.createElement('div')
      metrics(next, { height: 100, client: 100 })
      container.replaceChildren(next)
      keeper.restore()
      yield* frames(1)

      next.scrollTop = 40
      next.dispatchEvent(new Event('wheel', { bubbles: true }))
      Object.defineProperty(next, 'scrollHeight', { value: 1000, configurable: true })
      yield* frames(4)

      assert.strictEqual(next.scrollTop, 40, 'the person keeps the position they scrolled to')
    }),
  )

  it.effect('counts the scroll path from the view container, not from <html>', () =>
    Effect.gen(function* () {
      const keeper = makeScrollKeeper()
      const { container } = scene()
      keeper.capture('picker')
      const next = document.createElement('div')
      metrics(next, { height: 1000, client: 100 })
      container.replaceChildren(next)
      // A sibling inserted above the container shifts every <html>-relative path; its own scroller is not the swapped one.
      const sibling = document.createElement('div')
      const shifted = document.createElement('div')
      metrics(shifted, { height: 1000, client: 100 })
      shifted.scrollTop = 40
      sibling.append(shifted)
      document.body.insertBefore(sibling, container)
      keeper.restore()
      yield* frames(4)

      assert.strictEqual(next.scrollTop, 120, 'the new node inside the container gets the offset')
      assert.strictEqual(shifted.scrollTop, 40, 'the scroller now at the old <html>-relative path is untouched')
    }),
  )

  it.effect('keeps a waiting offset through a second swap that captures nothing', () =>
    Effect.gen(function* () {
      const keeper = makeScrollKeeper()
      const { container } = scene()
      keeper.capture('picker')
      // The new body is too short to hold 120 yet, so the offset waits.
      const short = document.createElement('div')
      metrics(short, { height: 100, client: 100 })
      container.replaceChildren(short)
      keeper.restore()
      yield* frames(1)

      // A second swap before the content loaded: the container survives it and its scroller starts at zero again.
      keeper.capture('picker')
      const tall = document.createElement('div')
      metrics(tall, { height: 1000, client: 100 })
      container.replaceChildren(tall)
      keeper.restore()
      yield* frames(4)

      assert.strictEqual(tall.scrollTop, 120, 'the offset captured before the first swap is still restored')
    }),
  )

  it.effect('replaces a waiting offset captured again for the same scroller', () =>
    Effect.gen(function* () {
      const keeper = makeScrollKeeper()
      const { container } = scene()
      keeper.capture('picker')
      const short = document.createElement('div')
      metrics(short, { height: 100, client: 100 })
      container.replaceChildren(short)
      keeper.restore()
      yield* frames(1)

      short.scrollTop = 40
      keeper.capture('picker')
      const tall = document.createElement('div')
      metrics(tall, { height: 1000, client: 100 })
      container.replaceChildren(tall)
      keeper.restore()
      yield* frames(4)

      assert.strictEqual(tall.scrollTop, 40, 'the newer offset on the same path wins')
    }),
  )
})
