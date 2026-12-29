import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page, WebSocketRoute } from '@playwright/test'
import { Effect, Schema } from 'effect'
import { liveTimeout, onCalls, openSession, openThreads, platform, seeCount, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

const artifacts = new URL('../artifacts/thread-list-slow-facts', import.meta.url).pathname

/**
 * The thread list while the server does not say what the threads are doing (owner 2026-12-24: grey rows for a minute;
 * `threads.list` had answered in 65 ms and `threads.facts` waited 16 s for one slow machine). Every facts read of the
 * page is held: the threads stand where this device last drew them, else under Earlier, each marked not checked yet.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/threads/artifacts/thread-list-slow-facts/{desktop,phone}-0{1,2,3}-*.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' },
  { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true },
]

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

/** Calls the page's server as the page would. */
const callOf = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    return (operation: string, input: Schema.Json) => invokeOperation({ server: server ?? '', token: token ?? '', operation, input })
  })

/** From `hold` on, the page's facts reads wait here until `release` sends them on. */
const slowFacts = Effect.fn('slow facts')(function* (page: Page) {
  const held: Array<() => void> = []
  let holding = false
  yield* Effect.promise(() =>
    page.routeWebSocket(
      () => true,
      (ws: WebSocketRoute) => {
        const server = ws.connectToServer()
        if (ws.protocols().includes('vite-hmr')) return
        onCalls(ws, message => {
          if (holding && String(message).includes('"operation":"threads.facts"')) held.push(() => server.send(message))
          else server.send(message)
        })
      },
    ),
  )

  return {
    hold: Effect.sync(() => {
      holding = true
    }),
    release: Effect.sync(() => {
      holding = false
      for (const send of held.splice(0)) send()
    }),
    waiting: () => held.length,
  }
})

describe('web: the thread list while the server is slow to say what the threads are doing', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    for (const viewport of viewports)
      it.effect(
        `${viewport.name}: the threads are drawn at once, where they last stood, marked not checked`,
        () =>
          Effect.gen(function* () {
            const { open, paths } = yield* openSession('[]', { artifacts })
            const page = yield* open(viewport)
            const call = yield* callOf(page)
            const seed = (title: string) =>
              Effect.gen(function* () {
                const { id } = yield* call('threads.create', { title }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Created)))
                yield* call('messages.send', { thread: id, parts: [{ _tag: 'Text', text: title }] })

                return id
              })
            const row = (section: string, id: string) => `#thread-list [data-section="${section}"] [data-thread="${id}"]`
            const unchecked = (section: string, id: string) => `${row(section, id)} [data-part="row-glyph"][data-state="unchecked"]`
            /** The page's other reads answered too: the faces and the archived count, so a picture shows only what is held. */
            const settled = seeCount(page, '#thread-list [data-part="creator-face-room"]', 0).pipe(
              // A phone gives an empty archive no line.
              Effect.andThen(viewport.touch === true ? seeCount(page, '#thread-archived', 0) : seeText(page, '#thread-archived', 'Archived · 0')),
              // A phone says it on each row alone: a line that comes and goes would move the list's search under it.
              Effect.andThen(
                viewport.touch === true
                  ? seeCount(page, '#thread-list-island [data-part="list-checking"]', 0)
                  : seeVisible(page, '#thread-list-island [data-part="list-checking"]'),
              ),
            )
            const pinned = yield* seed('Release checklist')
            yield* call('threads.mark', { thread: pinned, pinned: true })
            const finished = yield* seed('Fix the login form')
            const server = yield* slowFacts(page)
            yield* Effect.promise(() => page.reload())
            yield* openThreads(page, viewport)
            yield* seeVisible(page, row('pinned', pinned), 30_000)
            yield* seeVisible(page, row('earlier', finished))

            // This device never drew this one before the server slows down.
            yield* server.hold
            const fresh = yield* seed('Rename the settings page')
            yield* Effect.promise(() => page.reload())
            yield* openThreads(page, viewport)
            yield* seeVisible(page, row('pinned', pinned), 30_000)
            yield* seeVisible(page, row('earlier', finished), 5_000)
            yield* seeVisible(page, unchecked('earlier', fresh), 5_000)
            yield* seeVisible(page, unchecked('pinned', pinned), 5_000)
            yield* settled
            yield* paths.shoot(page, `${viewport.name}-01-held.png`)
            assert.isAbove(server.waiting(), 0, 'the list still waits for the facts')

            yield* server.release
            yield* seeVisible(page, row('earlier', fresh), 20_000)
            yield* seeCount(page, '#thread-list [data-part="row-glyph"][data-state="unchecked"]', 0)
            yield* paths.shoot(page, `${viewport.name}-02-answered.png`)

            // A device that never drew the list: nothing is known, so nothing is placed on a guess.
            yield* server.hold
            yield* Effect.promise(() => page.evaluate(() => localStorage.removeItem('notrecode.thread-list.last-sections')))
            yield* Effect.promise(() => page.reload())
            yield* openThreads(page, viewport)
            for (const id of [pinned, finished, fresh]) yield* seeVisible(page, unchecked('earlier', id), 30_000)
            yield* settled
            yield* paths.shoot(page, `${viewport.name}-03-first-visit.png`)
            yield* server.release
          }).pipe(Effect.scoped),
        liveTimeout,
      )
  })
})
