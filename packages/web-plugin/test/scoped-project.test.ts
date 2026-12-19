// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Stream } from 'effect'
import { layoutProjectsAttribute, layoutProjectScopeAttribute, scopedProjectAttribute } from '../src/page-focus.ts'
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

  // A view reads the scope as it mounts and subscribes after: on a page reload the bubbles wrote All in between, and a
  // reader that left the value at subscription out kept "off" (the thread list showed its own picker, ungrouped).
  it.effect('a reader that read the scope before it was written hears it at subscription', () =>
    Effect.gen(function* () {
      scopedProject.set(undefined)
      const readAtMount = scopedProject.current()
      scopedProject.set('')
      const seen = yield* scopedProject.changes.pipe(Stream.take(1), Stream.runCollect)
      assert.isUndefined(readAtMount)
      assert.deepStrictEqual([...seen], [''])
      scopedProject.set(undefined)
    }),
  )
})

// VP18: the shell names the layout's bubble projects on the page; the bubbles, the thread list and VCS history read them.
describe('the layout’s bubble projects on the page', () => {
  it('reads absent as none named, keeps the layout’s order, and an unreadable value as none', () => {
    const root = document.documentElement
    root.removeAttribute(layoutProjectsAttribute)
    assert.isUndefined(pageScope.layoutProjects())
    root.setAttribute(layoutProjectsAttribute, JSON.stringify(['/b', '/a b']))
    assert.deepStrictEqual(pageScope.layoutProjects(), ['/b', '/a b'])
    // A value nobody can read is none named: every project shows.
    root.setAttribute(layoutProjectsAttribute, 'not json')
    assert.isUndefined(pageScope.layoutProjects())
    root.removeAttribute(layoutProjectsAttribute)
  })

  // A layout applied changes the scope and its bubbles in one pass of the shell: a reader hears them as one value.
  it.effect('hands the scope and the projects together: the value now, then each change once', () =>
    Effect.gen(function* () {
      const root = document.documentElement
      root.removeAttribute(layoutProjectScopeAttribute)
      root.removeAttribute(layoutProjectsAttribute)
      const seen = yield* pageScope.shownLayoutChanges.pipe(Stream.take(3), Stream.runCollect, Effect.forkChild)
      yield* Effect.yieldNow
      root.setAttribute(layoutProjectsAttribute, JSON.stringify(['/x', '/y']))
      root.setAttribute(layoutProjectScopeAttribute, '')
      yield* Effect.promise(() => Promise.resolve())
      root.removeAttribute(layoutProjectsAttribute)
      assert.deepStrictEqual(
        [...(yield* Fiber.join(seen))],
        [
          { on: false, projects: undefined },
          { on: true, projects: ['/x', '/y'] },
          { on: true, projects: undefined },
        ],
      )
      root.removeAttribute(layoutProjectScopeAttribute)
    }),
  )
})
