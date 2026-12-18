// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Stream } from 'effect'
import { scopedProjectAttribute, viewProjectsAttribute } from '../src/page-focus.ts'
import { pageScope, ScopedProject, scopedProject } from '../src/scoped-project.ts'

/**
 * The page's scoped project (views-and-projects V1 decision 3): no attribute is scope off, `''` is All, anything else a
 * project path. A reader starts on the value now, then hears each change once.
 */
describe('the scoped project', () => {
  it('reads absent as off, empty as All, else the path, and set writes each', () => {
    scopedProject.set(undefined)
    assert.isUndefined(scopedProject.current())
    assert.isFalse(document.documentElement.hasAttribute(scopedProjectAttribute))
    scopedProject.set('')
    assert.strictEqual(scopedProject.current(), '')
    scopedProject.set('/home/me/app')
    assert.strictEqual(document.documentElement.getAttribute(scopedProjectAttribute), '/home/me/app')
    assert.strictEqual(scopedProject.current(), '/home/me/app')
    scopedProject.set(undefined)
    assert.isUndefined(scopedProject.current())
  })

  it.effect('starts a reader on the value now, then hands it each change once, off included', () =>
    Effect.gen(function* () {
      scopedProject.set('/a')
      const scoped = yield* ScopedProject
      const seen = yield* scoped.changes.pipe(Stream.take(4), Stream.runCollect, Effect.forkChild)
      yield* Effect.yieldNow
      scoped.set('/a')
      scoped.set('')
      yield* Effect.promise(() => Promise.resolve())
      scoped.set(undefined)
      yield* Effect.promise(() => Promise.resolve())
      scoped.set('/b')
      assert.deepStrictEqual([...(yield* Fiber.join(seen))], ['/a', '', undefined, '/b'])
    }).pipe(Effect.provide(ScopedProject.layer)),
  )

  it.effect('switches leaves the value at subscription out', () =>
    Effect.gen(function* () {
      scopedProject.set('/a')
      const seen = yield* scopedProject.switches(project => ({ project })).pipe(Stream.take(1), Stream.runCollect, Effect.forkChild)
      yield* Effect.yieldNow
      scopedProject.set('/b')
      assert.deepStrictEqual([...(yield* Fiber.join(seen))], [{ project: '/b' }])
    }),
  )
})

// VP1, VP8: the views plugin names the active view's projects; the bubbles read them, neither importing the other.
describe('the active view’s projects on the page', () => {
  it('reads absent as none named, keeps the view’s order, and writing none removes the attribute', () => {
    pageScope.setViewProjects(undefined)
    assert.isUndefined(pageScope.viewProjects())
    pageScope.setViewProjects(['/b', '/a b'], 'work')
    assert.deepStrictEqual(pageScope.viewProjects(), ['/b', '/a b'])
    assert.strictEqual(pageScope.viewId(), 'work', 'the view they belong to, for a reorder')
    pageScope.setViewProjects([])
    assert.isFalse(document.documentElement.hasAttribute(viewProjectsAttribute))
    assert.isUndefined(pageScope.viewId(), 'removed with them')
    // A value nobody can read is none named: every project shows.
    document.documentElement.setAttribute(viewProjectsAttribute, 'not json')
    assert.isUndefined(pageScope.viewProjects())
    pageScope.setViewProjects(undefined)
  })
})
