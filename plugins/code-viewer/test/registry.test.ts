import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect, Exit, Fiber, PubSub, Queue, Stream } from 'effect'
import { viewerGoto, viewerOpen, type ViewerRequest } from '../src/contracts.ts'
import { codeViewerPlugin } from '../src/index.ts'
import { makeRegistry, route } from '../src/registry.ts'

/**
 * Where `viewer.open` and `viewer.goto` send a request: the routing rules alone, then the live registry, where a panel
 * counts as open exactly while its `viewer.watch` subscription lives.
 */

const source = { _tag: 'ChangeSet', thread: 't1' } as const

describe('routing rules', () => {
  const base = { panels: [], openers: 0, panel: undefined, newPanel: false, mayOpen: true }

  it('refuses a named panel that is not open', () => {
    assert.deepStrictEqual(route({ ...base, panels: ['a'], panel: 'b' }), { _tag: 'NotFound', panel: 'b' })
  })

  it('reuses the one open panel when none is named', () => {
    assert.deepStrictEqual(route({ ...base, panels: ['a'], openers: 1 }), { _tag: 'Panel', panel: 'a' })
  })

  it('opens a panel through the page when none is open', () => {
    assert.deepStrictEqual(route({ ...base, openers: 1 }), { _tag: 'Opener' })
    assert.deepStrictEqual(route({ ...base, panels: ['a'], openers: 1, newPanel: true }), { _tag: 'Opener' })
  })

  it('reuses the panel already showing the source, and opens another when several show other sources', () => {
    assert.deepStrictEqual(route({ ...base, panels: ['b', 'a'], showing: ['b'], openers: 1 }), { _tag: 'Panel', panel: 'b' })
    assert.deepStrictEqual(route({ ...base, panels: ['b', 'a'], openers: 1 }), { _tag: 'Opener' })
  })

  it('names the panels when several show the source, or several are open for a goto', () => {
    assert.deepStrictEqual(route({ ...base, panels: ['b', 'a'], showing: ['b', 'a'], openers: 1 }), { _tag: 'Ambiguous', panels: ['a', 'b'] })
    assert.deepStrictEqual(route({ ...base, panels: ['b', 'a'], openers: 1, mayOpen: false }), { _tag: 'Ambiguous', panels: ['a', 'b'] })
  })

  it('has no page to open on when nothing listens', () => {
    assert.deepStrictEqual(route(base), { _tag: 'NoPage' })
    assert.deepStrictEqual(route({ ...base, openers: 1, mayOpen: false }), { _tag: 'NoPage' })
  })
})

/** Starts a watch in the background and returns once the registry counts it, with the requests it receives. */
const listen = (registry: Effect.Success<ReturnType<typeof makeRegistry>>, panel: string | null) =>
  Effect.gen(function* () {
    const joined = yield* registry.registrations
    const received = yield* Queue.unbounded<ViewerRequest>()
    const fiber = yield* registry.watch({ panel, location: panel === null ? null : { source } }).pipe(
      Stream.runForEach(request => Queue.offer(received, request)),
      Effect.forkScoped,
    )
    yield* PubSub.take(joined)

    return { received, fiber }
  })

describe('viewer registry', () => {
  it.effect('sends an open to the one open panel and a goto after it', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const registry = yield* makeRegistry({ openWait: '5 seconds' })
        const panel = yield* listen(registry, 'p1@x')
        const opened = yield* registry.open({ source, path: 'src/a.ts', line: 3 })
        assert.deepStrictEqual(opened, {
          panel: 'p1@x',
          opened: false,
          link: '/?view=viewer&p.code-viewer.source=changeset%3At1&p.code-viewer.path=src%2Fa.ts&p.code-viewer.line=3',
        })
        assert.deepStrictEqual(yield* Queue.take(panel.received), { _tag: 'Open', panel: 'p1@x', location: { source, path: 'src/a.ts', line: 3 } })
        const moved = yield* registry.goto({ path: 'src/b.ts', line: 9 })
        assert.strictEqual(moved.panel, 'p1@x')
        assert.include(moved.link, 'p.code-viewer.path=src%2Fb.ts')
        assert.deepStrictEqual(yield* Queue.take(panel.received), { _tag: 'Goto', panel: 'p1@x', path: 'src/b.ts', side: 'head', line: 9, col: null })
      }),
    ),
  )

  it.effect('opens a panel through the page and answers with the id it joined under', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const registry = yield* makeRegistry({ openWait: '5 seconds' })
        const opener = yield* listen(registry, null)
        // The page's opener opens the panel it is asked for; the panel's own watch then joins.
        yield* Queue.take(opener.received).pipe(
          Effect.andThen(request => (request._tag === 'Open' && request.panel === null ? listen(registry, 'p7@x') : Effect.die('not an open'))),
          Effect.forkScoped,
        )
        const opened = yield* registry.open({ source })
        assert.strictEqual(opened.panel, 'p7@x')
        assert.isTrue(opened.opened)
        assert.deepStrictEqual(registry.openPanels(), ['p7@x'])
      }),
    ),
  )

  it.effect('forgets a panel when its watch ends', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const registry = yield* makeRegistry({ openWait: '5 seconds' })
        const panel = yield* listen(registry, 'p1@x')
        assert.deepStrictEqual(registry.openPanels(), ['p1@x'])
        yield* Fiber.interrupt(panel.fiber)
        assert.deepStrictEqual(registry.openPanels(), [])
      }),
    ),
  )

  it.effect('refuses an unknown panel, several panels and no page, with the next step', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const registry = yield* makeRegistry({ openWait: '5 seconds' })
        const none = yield* Effect.flip(registry.open({ source }))
        assert.strictEqual(none._tag, 'ViewerNoPage')
        assert.include(none.hint, '/?view=viewer')
        yield* listen(registry, 'p2@x')
        yield* listen(registry, 'p1@x')
        const missing = yield* Effect.flip(registry.goto({ panel: 'p9@x', path: 'a.ts' }))
        assert.strictEqual(missing._tag, 'ViewerPanelNotFound')
        const several = yield* Effect.flip(registry.goto({ path: 'a.ts' }))
        assert.deepStrictEqual(several._tag === 'ViewerPanelAmbiguous' ? several.panels : [], ['p1@x', 'p2@x'])
      }),
    ),
  )
})

describe('a source given as short text', () => {
  it.effect('opens what `notre viewer open rev:main` names, and refuses text that names no source with its forms', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const registry = yield* makeRegistry({ openWait: '5 seconds' })
        const panel = yield* listen(registry, 'p1@x')
        const opened = yield* registry.open({ sourceText: 'range:main..feature;root=/repo' })
        assert.include(opened.link, 'p.code-viewer.source=range%3Amain..feature')
        assert.deepStrictEqual(yield* Queue.take(panel.received), {
          _tag: 'Open',
          panel: 'p1@x',
          location: { source: { _tag: 'Range', root: '/repo', from: 'main', to: 'feature' } },
        })
        const wrong = yield* Effect.flip(registry.open({ sourceText: 'main' }))
        assert.strictEqual(wrong._tag, 'ViewerSourceInvalid')
        assert.include(wrong._tag === 'ViewerSourceInvalid' ? wrong.hint : '', 'rev:<revision>')
        const none = yield* Effect.flip(registry.open({}))
        assert.strictEqual(none._tag, 'ViewerSourceInvalid')
      }),
    ),
  )
})

describe('viewer operations', () => {
  it.effect('answer through the kernel with the next step when no page is open', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([codeViewerPlugin({ openWait: '1 second' })], {})
      const exit = yield* Effect.exit(kernel.invoke(viewerOpen, { source }))
      assert.isTrue(Exit.isFailure(exit))
      const goto = yield* Effect.flip(kernel.invoke(viewerGoto, { path: 'a.ts' }))
      assert.strictEqual(goto._tag, 'ViewerNoPage')
    }),
  )
})
