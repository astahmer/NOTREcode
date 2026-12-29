import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { makePng } from '../../support/image-fixtures.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeGitHubImageDownload } from '../../../src/server/github/github-image-download.ts'

const PNG = makePng(24, 16)
const CAMO = 'https://camo.githubusercontent.com/0a1b/2c3d'
const SIGNED = 'https://private-user-images.githubusercontent.com/1/2-3.png?jwt=first'
const RENEWED = 'https://private-user-images.githubusercontent.com/1/2-3.png?jwt=second'

const png = () => new Response(PNG, { headers: { 'content-type': 'image/png' } })
const redirectTo = (location: string) => () => new Response(null, { status: 302, headers: { location } })

const scripted = (respond: (url: string, init: RequestInit) => Response | Promise<Response>) => {
  const seen: Array<{ readonly url: string; readonly init: RequestInit }> = []
  const fetch: typeof globalThis.fetch = async (input, init = {}) => {
    seen.push({ url: String(input), init })
    return await respond(String(input), init)
  }
  return { fetch, seen, urls: () => seen.map(({ url }) => url) }
}

const target = makePullRequestTarget(7)
const notRenewed = Effect.die(new Error('The address was asked for again'))

const downloadWith = (respond: (url: string, init: RequestInit) => Response | Promise<Response>, address = CAMO) =>
  Effect.gen(function* () {
    const server = scripted(respond)
    const download = yield* makeGitHubImageDownload({ fetch: server.fetch })

    return { answer: yield* download(target, address, notRenewed), server }
  })

const refused = (reason: string, status: number | null = null) => ({ _tag: 'Refused', reason, status })

describe('makeGitHubImageDownload', () => {
  it.effect('sends no token, cookie or other credential', () =>
    Effect.gen(function* () {
      const { answer, server } = yield* downloadWith(png)

      expect(answer).toEqual({ _tag: 'Downloaded', image: { mediaType: 'image/png', bytes: PNG } })
      expect(server.seen.map(({ init }) => [...new Headers(init.headers)])).toEqual([[['accept', 'image/*']]])
      expect(server.seen[0]?.init).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'manual' })
      expect(server.seen[0]?.init.body).toBeUndefined()
    }),
  )

  it.effect('downloads from each image server of GitHub', () =>
    Effect.gen(function* () {
      for (const host of ['camo', 'cloud', 'private-user-images', 'raw', 'user-images']) {
        const address = `https://${host}.githubusercontent.com/a.png`
        const { answer, server } = yield* downloadWith(png, address)
        expect(answer._tag, address).toBe('Downloaded')
        expect(server.urls()).toEqual([address])
      }
    }),
  )

  it.effect('asks no server outside the list, however alike its name', () =>
    Effect.gen(function* () {
      for (const address of [
        'https://example.com/a.png',
        'https://camo.githubusercontent.com.example.com/a.png',
        'https://evil-camo.githubusercontent.com/a.png',
        'https://github.com/a.png',
        'http://camo.githubusercontent.com/a.png',
        'https://camo.githubusercontent.com:8443/a.png',
        'https://user:secret@camo.githubusercontent.com/a.png',
        'https://camo.githubusercontent.com@example.com/a.png',
        'https://127.0.0.1/a.png',
        'file:///etc/passwd',
        'not an address',
      ]) {
        const { answer, server } = yield* downloadWith(png, address)
        expect(answer, address).toEqual(refused('address'))
        expect(server.urls(), address).toEqual([])
      }
    }),
  )

  it.effect('follows a redirect between listed servers, without credentials either', () =>
    Effect.gen(function* () {
      const target = 'https://user-images.githubusercontent.com/1/a.png'
      const { answer, server } = yield* downloadWith(url => (url === target ? png() : redirectTo(target)()))

      expect(answer._tag).toBe('Downloaded')
      expect(server.urls()).toEqual([CAMO, target])
      expect(server.seen.map(({ init }) => [...new Headers(init.headers).keys()])).toEqual([['accept'], ['accept']])
    }),
  )

  it.effect('follows no redirect to another server or to a local address', () =>
    Effect.gen(function* () {
      for (const location of [
        'https://example.com/a.png',
        'http://127.0.0.1:7340/',
        'http://localhost/',
        'http://169.254.169.254/latest/meta-data/',
        'https://[::1]/',
        '//192.168.0.1/a.png',
        'http://camo.githubusercontent.com/a.png',
        'data:image/png;base64,AAAA',
      ]) {
        const { answer, server } = yield* downloadWith(redirectTo(location))
        expect(answer, location).toEqual(refused('address'))
        expect(server.urls(), location).toEqual([CAMO])
      }
    }),
  )

  it.effect('gives up on a chain of redirects', () =>
    Effect.gen(function* () {
      const { answer, server } = yield* downloadWith(redirectTo('/again'))
      expect(answer).toEqual(refused('redirects'))
      expect(server.urls()).toHaveLength(4)
    }),
  )

  it.effect('judges the type by the bytes, not by what the server says', () =>
    Effect.gen(function* () {
      const page = yield* downloadWith(() => new Response('<html></html>', { headers: { 'content-type': 'image/png' } }))
      expect(page.answer).toEqual(refused('type'))

      const plain = yield* downloadWith(() => new Response(PNG, { headers: { 'content-type': 'text/plain' } }))
      expect(plain.answer).toMatchObject({ _tag: 'Downloaded', image: { mediaType: 'image/png' } })

      const scriptedSvg = yield* downloadWith(() => new Response('<svg><script>alert(1)</script></svg>', { headers: { 'content-type': 'image/svg+xml' } }))
      expect(scriptedSvg.answer).toEqual(refused('type'))
    }),
  )

  it.effect('stops reading an image over 10 MB that announces no length, or a false one', () =>
    Effect.gen(function* () {
      for (const headers of [{}, { 'content-length': '33' }]) {
        let sent = 0
        let cancelled = false
        const endless = new ReadableStream<Uint8Array>({
          pull: controller => {
            sent += 1
            controller.enqueue(new Uint8Array(1024 * 1024))
          },
          cancel: () => {
            cancelled = true
          },
        })
        const { answer } = yield* downloadWith(() => new Response(endless, { headers }))
        expect(answer).toEqual(refused('size'))
        expect(cancelled).toBe(true)
        expect(sent).toBeLessThan(14)
      }
    }),
  )

  it.effect('gives up after 15 seconds, and stops the request', () =>
    Effect.gen(function* () {
      const aborted: Array<boolean> = []
      const server = scripted(
        async (_url, init) =>
          await new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              aborted.push(true)
              reject(new Error('aborted'))
            })
          }),
      )
      const download = yield* makeGitHubImageDownload({ fetch: server.fetch })
      const running = yield* Effect.forkChild(download(target, CAMO, notRenewed))
      yield* TestClock.adjust('14 seconds')
      expect(aborted).toEqual([])
      yield* TestClock.adjust('1 second')

      expect(yield* Fiber.join(running)).toEqual(refused('time'))
      expect(aborted).toEqual([true])
    }),
  )

  it.effect('tells a network failure without the address it was for', () =>
    Effect.gen(function* () {
      const { answer } = yield* downloadWith(async url => await Promise.reject(new Error(`connect failed: ${url}`)), SIGNED)
      expect(answer).toEqual(refused('network'))
      expect(JSON.stringify(answer)).not.toContain('jwt')
    }),
  )

  it.effect('downloads at most six images at once', () =>
    Effect.gen(function* () {
      let running = 0
      let most = 0
      const server = scripted(async () => {
        running += 1
        most = Math.max(most, running)
        await new Promise(resolve => {
          setImmediate(resolve)
        })
        running -= 1
        return png()
      })
      const download = yield* makeGitHubImageDownload({ fetch: server.fetch })
      const answers = yield* Effect.all(
        Array.from({ length: 20 }, () => download(target, CAMO, notRenewed)),
        { concurrency: 'unbounded' },
      )
      expect(answers.every(({ _tag }) => _tag === 'Downloaded')).toBe(true)
      expect(most).toBe(6)
    }),
  )

  it.effect('gives the next turn to another pull request, however many images the first one waits for', () =>
    Effect.gen(function* () {
      const seen: Array<string> = []
      const server = scripted(async url => {
        seen.push(url)
        return url === CAMO ? png() : await Promise.race<Response>([])
      })
      const download = yield* makeGitHubImageDownload({ fetch: server.fetch })
      const silent = 'https://camo.githubusercontent.com/silent'
      yield* Effect.forEach(
        Array.from({ length: 60 }, () => silent),
        address => Effect.forkChild(download(target, address, notRenewed)),
      )
      yield* TestClock.adjust('1 second')
      const other = yield* Effect.forkChild(download(makePullRequestTarget(8), CAMO, notRenewed))
      yield* TestClock.adjust('1 second')
      expect(seen).toEqual(Array.from({ length: 6 }, () => silent))

      yield* TestClock.adjust('14 seconds')
      expect(seen).toContain(CAMO)
      expect((yield* Fiber.join(other))._tag).toBe('Downloaded')
    }),
  )

  it.effect('tries once more, at a new address, when a signed one is refused', () =>
    Effect.gen(function* () {
      const server = scripted(url => (url === RENEWED ? png() : new Response(null, { status: 404 })))
      const download = yield* makeGitHubImageDownload({ fetch: server.fetch })
      expect((yield* download(target, SIGNED, Effect.succeed(RENEWED)))._tag).toBe('Downloaded')
      expect(server.urls()).toEqual([SIGNED, RENEWED])

      expect(yield* download(target, SIGNED, Effect.succeed(SIGNED))).toEqual(refused('status', 404))
      expect(server.urls()).toHaveLength(4)
    }),
  )

  it.effect('asks for no new address when an unsigned one is refused', () =>
    Effect.gen(function* () {
      const { answer } = yield* downloadWith(() => new Response(null, { status: 404 }))
      expect(answer).toEqual(refused('status', 404))
    }),
  )
})
