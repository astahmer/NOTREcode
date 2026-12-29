import '../../support/no-network.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from '@effect/vitest'
import { Effect, Exit, Fiber, Scope } from 'effect'
import { prCockpitPullRequestsImage } from '../../../src/contracts/pull-request-image-contract.ts'
import type { PullRequestImage } from '../../../src/domain/pull-request-image.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { answerOperation, makeFakeKernelClient } from '../../support/ui/fake-kernel-client.ts'
import { drawImageBytes, drawPullRequestImage } from '../../../src/ui/components/draw-pull-request-image.ts'

const written = {
  pullRequest: makePullRequestTarget(7),
  imageText: { _tag: 'Remark' as const, id: 'IC_1' },
  address: 'https://example.com/a.png',
  width: null,
  height: null,
}

interface FakePage {
  live(): Array<string>
  loaded: Array<string>
  revoked: Array<string>
  decodeGate: Promise<void> | null
  canDecode: boolean
  watching(): number
  scroll(isIntersecting: boolean): void
  started: Promise<void>
}

const makePage = (): FakePage => {
  const live = new Set<string>()
  const loaded: Array<string> = []
  const revoked: Array<string> = []
  const watching = new Set<(entries: ReadonlyArray<{ readonly isIntersecting: boolean }>) => void>()
  let markStarted = (): void => undefined
  const started = new Promise<void>(resolve => {
    markStarted = resolve
  })
  const page: FakePage = {
    live: () => [...live],
    loaded,
    revoked,
    decodeGate: null,
    canDecode: true,
    watching: () => watching.size,
    scroll: (isIntersecting: boolean) => {
      for (const tell of watching) {
        tell([{ isIntersecting }])
      }
    },
    started,
  }
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      readonly tell: (entries: ReadonlyArray<{ readonly isIntersecting: boolean }>) => void
      constructor(tell: (entries: ReadonlyArray<{ readonly isIntersecting: boolean }>) => void) {
        this.tell = tell
      }
      observe() {
        watching.add(this.tell)
      }
      disconnect() {
        watching.delete(this.tell)
      }
    },
  )
  vi.stubGlobal(
    'Image',
    class {
      src = ''
      naturalWidth = 200
      naturalHeight = 100
      async decode() {
        loaded.push(this.src)
        markStarted()
        if (page.decodeGate !== null) {
          await page.decodeGate
        }
        await (page.canDecode ? Promise.resolve() : Promise.reject(new Error('broken')))
      }
    },
  )
  vi.stubGlobal('document', {
    createElement: () => ({
      getContext: () => ({ drawImage: () => undefined }),
      toBlob: (done: (blob: Blob) => void, type: string) => done(new Blob(['png'], { type })),
    }),
  })
  vi.spyOn(URL, 'createObjectURL').mockImplementation(object => {
    const url = `blob:${'type' in object ? object.type : 'other'}`
    live.add(url)
    return url
  })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(url => {
    revoked.push(url)
    live.delete(url)
  })
  return page
}

const clientWith = (image: PullRequestImage | null) =>
  makeFakeKernelClient([
    answerOperation(prCockpitPullRequestsImage, () =>
      Effect.succeed(image === null ? { _tag: 'Unavailable', reason: 'missing' } : { _tag: 'Found', ...image }),
    ),
  ])

const noop = () => undefined

const bytes = new Uint8Array([1, 2, 3])

describe('drawPullRequestImage', () => {
  let page: ReturnType<typeof makePage>
  beforeEach(() => {
    page = makePage()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const drawn = (image: PullRequestImage | null, size: { readonly width: string | null; readonly height: string | null } = written) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const client = clientWith(image)
      const running = yield* Effect.forkChild(
        drawPullRequestImage(document.createElement('span'), { ...written, ...size }).pipe(Scope.provide(scope), Effect.provide(client.layer)),
        { startImmediately: true },
      )

      page.scroll(true)
      return { answer: yield* Fiber.join(running), leave: Scope.close(scope, Exit.void), calls: client.calls }
    })

  it.effect('asks for the image only once its place nears the screen', () =>
    Effect.gen(function* () {
      const client = clientWith({ mediaType: 'image/png', bytes })
      const running = yield* Effect.forkChild(drawPullRequestImage(document.createElement('span'), written).pipe(Effect.scoped, Effect.provide(client.layer)), {
        startImmediately: true,
      })
      page.scroll(false)
      expect(client.calls()).toEqual([])

      page.scroll(true)
      yield* Fiber.join(running)
      expect(client.calls().map(({ operation, input }) => ({ operation, input }))).toEqual([
        {
          operation: 'prCockpit.pullRequests.image',
          input: { pullRequest: written.pullRequest, text: { _tag: 'Remark', id: 'IC_1' }, address: 'https://example.com/a.png' },
        },
      ])
      expect(page.watching()).toBe(0)
    }),
  )

  it.effect('names the description in the request when there is no subject', () =>
    Effect.gen(function* () {
      const client = clientWith(null)
      const running = yield* Effect.forkChild(
        drawPullRequestImage(document.createElement('span'), { ...written, imageText: { _tag: 'Description' } }).pipe(
          Effect.scoped,
          Effect.provide(client.layer),
        ),
        { startImmediately: true },
      )
      page.scroll(true)
      expect(yield* Fiber.join(running)).toBeNull()
      expect(client.calls().map(({ operation, input }) => ({ operation, input }))).toEqual([
        {
          operation: 'prCockpit.pullRequests.image',
          input: { pullRequest: written.pullRequest, text: { _tag: 'Description' }, address: 'https://example.com/a.png' },
        },
      ])
    }),
  )

  it.effect('gives the image an address of the page, and frees it when its place leaves', () =>
    Effect.gen(function* () {
      const { answer, leave } = yield* drawn({ mediaType: 'image/gif', bytes })
      expect(answer).toEqual({ url: 'blob:image/gif', width: null })
      expect(page.live()).toEqual(['blob:image/gif'])
      yield* leave
      expect(page.live()).toEqual([])
    }),
  )

  it.effect('draws an SVG to a PNG: no address of the page is ever one of an SVG', () =>
    Effect.gen(function* () {
      const { answer } = yield* drawn({ mediaType: 'image/svg+xml', bytes }, { width: null, height: '32' })
      expect(answer).toEqual({ url: 'blob:image/png', width: '64' })
      expect(page.live()).toEqual(['blob:image/png'])
      expect(page.loaded).toEqual(['data:image/svg+xml;base64,AQID', 'blob:image/png'])
    }),
  )

  it.effect('has nothing to show for an image the server does not have, or that does not decode', () =>
    Effect.gen(function* () {
      const missing = yield* drawn(null)
      expect(missing.answer).toBeNull()
      expect(page.live()).toEqual([])

      page.canDecode = false
      const broken = yield* drawn({ mediaType: 'image/png', bytes })
      expect(broken.answer).toBeNull()
      yield* broken.leave
      expect(page.live()).toEqual([])
      expect((yield* drawn({ mediaType: 'image/svg+xml', bytes })).answer).toBeNull()
    }),
  )

  it.effect('draws bytes read for a changed image as a blob address, turning an SVG into a PNG first', () =>
    Effect.gen(function* () {
      const raster = yield* drawImageBytes({ mediaType: 'image/png', bytes })
      expect(raster).toEqual({ url: 'blob:image/png', width: 200, height: 100 })
      const svg = yield* drawImageBytes({ mediaType: 'image/svg+xml', bytes })
      expect(svg).toEqual({ url: 'blob:image/png', width: 200, height: 100 })
      expect(page.loaded).toContain('data:image/svg+xml;base64,AQID')
    }),
  )

  it.effect('releases the object URL when decoding the bytes fails', () =>
    Effect.gen(function* () {
      page.canDecode = false
      expect(yield* drawImageBytes({ mediaType: 'image/png', bytes })).toBeNull()
      expect(page.live()).toEqual([])
      expect(page.revoked).toEqual(['blob:image/png'])
    }),
  )

  it.effect('releases the object URL once when interrupted while decoding', () =>
    Effect.gen(function* () {
      let release: () => void = noop
      page.decodeGate = new Promise<void>(resolve => {
        release = resolve
      })
      const running = yield* Effect.forkChild(drawImageBytes({ mediaType: 'image/png', bytes }), { startImmediately: true })
      yield* Effect.promise(() => page.started)
      expect(page.loaded).toEqual(['blob:image/png'])
      yield* Fiber.interrupt(running)
      expect(page.live()).toEqual([])
      expect(page.revoked).toEqual(['blob:image/png'])
      release()
    }),
  )
})
