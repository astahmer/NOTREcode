import { assert, describe, it } from '@effect/vitest'
import type { Page, WebSocketRoute } from '@playwright/test'
import { Config, Console, Deferred, Effect, Schema } from 'effect'
import { openSession, platform, seeAttached, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Text on screen is never replaced by the grey rows that stand for messages not read yet, whatever happens to the
 * connection (owner, 2026-12-24: "sometimes im reading older messages and then i randomly get this").
 *
 * The page's own socket goes through a proxy: the test cuts it, or has the server answer as it does after a restart.
 */

const viewport: Viewport = { name: 'desktop', width: 1280, height: 800 }
/** `READING_MESSAGES=60000` is the size of the thread the owner reads; the suite proves the same on a thread that imports fast. */
const messages = Effect.runSync(Config.withDefault(Config.Int('READING_MESSAGES'), 3000))
/** More than the newest page (80), so the page read after a reconnect no longer reaches the rows on screen. */
const missed = 120

const human = { id: 'local', kind: 'human', installation: null } as const
const agent = { id: 'agent', kind: 'agent', installation: null } as const

const exported = (now: number) => ({
  format: 'notrecode.threads.export',
  version: 1,
  exportedAt: now,
  thread: {
    id: 'reading',
    title: 'A long night',
    project: null,
    createdBy: human,
    createdAt: now - messages * 60_000,
    updatedAt: now,
    archivedAt: null,
    forkedFrom: null,
    importedFrom: null,
  },
  messages: Array.from({ length: messages }, (_, index) => ({
    id: `b${index + 1}`,
    thread: 'reading',
    seq: index + 1,
    parts: [{ _tag: 'Text', text: `Row ${index + 1}.${'\n\nmore'.repeat(4 + (index % 5))}` }],
    author: index % 2 === 0 ? human : agent,
    onBehalfOf: null,
    correlationId: `b${index + 1}`,
    at: now - (messages - index) * 60_000,
  })),
})

const WithId = Schema.Struct({ id: Schema.String })

/** What the proxy does to the page's socket. */
interface Link {
  down: boolean
  /** The next `agent.events` watch resumes past the end of the log, as every watch does after the server restarted. */
  restarted: boolean
  /** The watches changed that way: none means the restart was never played. */
  hits: number
  client: WebSocketRoute | undefined
  onSnapshot: () => void
}

const proxied = (page: Page, link: Link) =>
  Effect.promise(() =>
    page.routeWebSocket(
      () => true,
      ws => {
        if (ws.protocols().includes('vite-hmr')) {
          ws.connectToServer()
          return
        }
        if (link.down) {
          void ws.close({ code: 1011, reason: 'the network is down' })
          return
        }
        link.client = ws
        const server = ws.connectToServer()
        ws.onMessage(message => {
          const text = message.toString()
          if (link.restarted && text.includes('"agent.events"') && text.includes('"threadId"')) {
            server.send(text.replace(/"after":\d+,?/u, '').replace('"threadId"', '"after":999999999,"threadId"'))
            link.hits += 1
            return
          }
          server.send(message)
        })
        server.onMessage(message => {
          ws.send(message)
          if (/"_tag":"Snapshot".*"messages":\[\{/u.test(message.toString())) link.onSnapshot()
        })
      },
    ),
  )

/** The messages in the pane, and whether grey rows show in it. */
const seen = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
      if (scroller === null) throw new Error('the timeline drew no scroll box')
      const pane = scroller.getBoundingClientRect()
      const within = (element: Element) => {
        const box = element.getBoundingClientRect()
        return box.height > 0 && box.bottom > pane.top + 1 && box.top < pane.bottom - 1
      }
      return {
        rows: [...scroller.querySelectorAll('[data-message-id]')].filter(within).map(row => /Row \d+/u.exec(row.textContent ?? '')?.[0] ?? ''),
        grey: [...scroller.querySelectorAll('[data-part$="-reserve"]')].some(within),
        top: Math.round(scroller.scrollTop),
      }
    }),
  )

const frames = (page: Page, count: number) =>
  Effect.promise(() =>
    page.evaluate(async count => {
      for (let index = 0; index < count; index += 1) await new Promise(resolve => requestAnimationFrame(resolve))
    }, count),
  )

const scrollTo = (page: Page, top: number) =>
  Effect.promise(() =>
    page.evaluate(top => {
      const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
      if (scroller !== null) scroller.scrollTop = top
    }, top),
  )

/** The thread open on its newest message, its socket proxied. */
const opened = Effect.gen(function* () {
  const session = yield* openSession('[]')
  const { id } = Schema.decodeUnknownSync(WithId)(yield* session.invoke('threads.import', { document: exported(Date.UTC(2026, 11, 24, 6)), asNew: true }))
  const page = yield* session.openAt(viewport, `/?panel=p1&view=thread&thread=${encodeURIComponent(id)}`)
  const link: Link = { down: false, restarted: false, hits: 0, client: undefined, onSnapshot: () => undefined }
  yield* proxied(page, link)
  yield* Effect.promise(() => page.reload())
  yield* seeVisible(page, `#messages [data-message-id]:has-text("Row ${messages}.")`, 60_000)
  // The space of the older messages has its measured height: a scroll before that is moved when it gets one.
  yield* Effect.promise(() =>
    page.waitForFunction(() => (document.querySelector<HTMLElement>('[data-part="timeline-history-reserve"]')?.style.height ?? '') !== ''),
  )

  return { ...session, id, page, link }
})

/** Cuts the socket, runs `meanwhile`, lets the page back in and waits until it was told the thread's newest page again. */
const reconnected = <E, R>(page: Page, link: Link, meanwhile: Effect.Effect<unknown, E, R>) =>
  Effect.gen(function* () {
    const told = yield* Deferred.make<void>()
    link.down = true
    yield* Effect.promise(async () => link.client?.close({ code: 1011, reason: 'the network is down' }))
    yield* meanwhile
    link.onSnapshot = () => Effect.runFork(Deferred.succeed(told, undefined))
    link.down = false
    yield* seeAttached(page, '#connection[data-status="connected"]')
    yield* Deferred.await(told).pipe(Effect.timeout('30 seconds'))
    yield* frames(page, 20)
  })

/** Looks at every frame from now on: a row lost for the time of one page read is what the reader sees happen. */
const watched = (page: Page, rows: ReadonlyArray<string>) =>
  Effect.promise(() =>
    page.evaluate(rows => {
      const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
      const watch = { frames: 0, bare: 0 }
      Object.assign(globalThis, { readingWatch: watch })
      const look = () => {
        const pane = scroller?.getBoundingClientRect()
        const drawn = [...document.querySelectorAll('#messages [data-message-id]')].flatMap(row => {
          const box = row.getBoundingClientRect()
          const inPane = pane !== undefined && box.height > 0 && box.top < pane.bottom && box.bottom > pane.top
          return inPane ? [/Row \d+/u.exec(row.textContent ?? '')?.[0] ?? ''] : []
        })
        watch.frames += 1
        if (rows.some(row => !drawn.includes(row))) watch.bare += 1
        requestAnimationFrame(look)
      }
      requestAnimationFrame(look)
    }, rows),
  )

const Watch = Schema.Struct({ frames: Schema.Number, bare: Schema.Number })

/** How many frames were drawn since `watched`, and how many of them lacked a row the reader was reading. */
const looked = (page: Page) => Effect.promise(() => page.evaluate('globalThis.readingWatch')).pipe(Effect.map(Schema.decodeUnknownSync(Watch)))

describe('web: reading older messages', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps the text on screen when the connection comes back after more than a page of new messages',
      () =>
        Effect.gen(function* () {
          const { id, page, link, invoke, pageErrors } = yield* opened
          yield* scrollTo(page, -4000)
          yield* frames(page, 20)
          const before = yield* seen(page)
          assert.isFalse(before.grey, 'the reader is among messages')
          yield* watched(page, before.rows)
          yield* reconnected(
            page,
            link,
            Effect.forEach(Array.from({ length: missed }), (_, index) =>
              invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: `Missed ${index + 1}` }] }),
            ),
          )
          const after = yield* seen(page)
          const watch = yield* looked(page)
          yield* Console.log(`reconnect: ${JSON.stringify({ watch, before, after })}`)
          assert.isAbove(watch.frames, 20)
          assert.strictEqual(watch.bare, 0, 'every row the reader saw was there in every frame')
          assert.isFalse(after.grey, 'no grey row')

          // The messages that came meanwhile are still ahead of the reader, down to the newest.
          yield* Effect.promise(() => page.locator('[id^="to-bottom"]').click())
          yield* seeVisible(page, `#messages :text("Missed ${missed}")`, 20_000)
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, imports the thread and sends the missed messages one by one.
      240_000,
    )

    it.effect(
      'keeps the text on screen when the server restarted',
      () =>
        Effect.gen(function* () {
          const { page, link, pageErrors } = yield* opened
          // Further up than the newest page (80 messages): a reader inside it loses nothing.
          yield* scrollTo(page, -45_000)
          // The pages up to there are read one after the other: the reader is among messages once no grey is left in the pane.
          yield* Effect.promise(() =>
            page.waitForFunction(() => {
              const pane = document.querySelector('[id^="thread-scroll"]')?.getBoundingClientRect()
              const space = document.querySelector('[data-part="timeline-history-reserve"]')?.getBoundingClientRect()
              return pane !== undefined && space !== undefined && space.bottom < pane.top
            }),
          )
          yield* frames(page, 20)
          const before = yield* seen(page)
          const highest = Number(/\d+/u.exec(before.rows[0] ?? '')?.[0] ?? Number.POSITIVE_INFINITY)
          assert.isBelow(highest, messages - 80, `the reader is further up than the newest page: ${before.rows.join()}`)
          yield* watched(page, before.rows)
          link.restarted = true
          yield* reconnected(page, link, Effect.void)
          yield* frames(page, 60)
          const after = yield* seen(page)
          const watch = yield* looked(page)
          yield* Console.log(`restart: ${JSON.stringify({ hits: link.hits, watch, before, after })}`)
          assert.isAbove(link.hits, 0, 'the event watch was told of the restart')
          assert.isAbove(watch.frames, 20)
          assert.strictEqual(watch.bare, 0, 'every row the reader saw was there in every frame')
          assert.isFalse(after.grey, 'no grey row')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      240_000,
    )
  })
})
