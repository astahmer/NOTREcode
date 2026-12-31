import { assert } from '@effect/vitest'
import type { Page, Request, WebSocketRoute } from '@playwright/test'
import { Config, Console, Deferred, Effect, Exit, Schema } from 'effect'
import { onCalls, onFrames, openSession, seeAttached, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/** What the `reading-kept*.system.test.ts` files share: the thread they read, the proxy on the page's socket and the readings of the pane. */

export const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
export const phone: Viewport = { name: 'phone', width: 390, height: 844 }
export const narrow: Viewport = { name: 'narrow-phone', width: 360, height: 740 }
/** `READING_MESSAGES=60000` is the size of the thread the owner reads; the suite proves the same on a thread that imports fast. */
export const messages = Effect.runSync(Config.withDefault(Config.Int('READING_MESSAGES'), 3000))
/** More than the newest page (80), so the page read after a reconnect no longer reaches the rows on screen. */
export const missed = 120

const human = { id: 'local', kind: 'human', installation: null } as const
/** The person the test page is signed in as (`devParticipant` in apps/web): only their messages are "your" messages. */
const reader = { ...human, id: 'web-dev' } as const
const agent = { id: 'agent', kind: 'agent', installation: null } as const

/** What the thread holds at each place: who wrote it, and its parts. */
type Layout = (index: number) => {
  readonly author: { readonly id: string; readonly kind: string; readonly installation: null }
  readonly parts: ReadonlyArray<{ readonly _tag: 'Text'; readonly text: string }>
}

const said = (index: number, lines: number) => ({ _tag: 'Text' as const, text: `Row ${index + 1}.${'\n\nmore'.repeat(lines)}` })

/** Rows of about the same height, each a part of the pane; the reader wrote every other one up to `lastOwn`, or another person did. */
export const evenRows =
  (lastOwn: number): Layout =>
  index => ({
    author: index % 2 === 1 || (lastOwn > 0 && index >= lastOwn) ? agent : lastOwn > 0 ? reader : human,
    parts: [said(index, 4 + (index % 5))],
  })

/**
 * Even rows, with a NOTREui card at the foot of the answer above the reader's own newest one, `own`: they wrote past it. The
 * thread's newest answer holds another, so the page has loaded what draws a card, as in any thread that uses them; the same
 * program there would be the same card, still open.
 */
export const cardAbove =
  (own: number): Layout =>
  index => {
    const row = evenRows(own)(index)
    if (index + 2 !== own && index + 1 !== messages) return row
    return {
      ...row,
      parts: [
        {
          _tag: 'Text',
          text: `Row ${index + 1}.\n\n<!--notreui\nroot = Card("${index + 2 === own ? 'Region' : 'Newest'}", [pick])\npick = Actions([Button("Europe"), Button("America")])\n-->`,
        },
      ],
    }
  }

/** Rows from one line to several screens, as answers are; the reader's own one, `own`, is taller than any pane. */
export const unevenRows =
  (own: number): Layout =>
  index => ({ author: index + 1 === own ? reader : agent, parts: [said(index, index + 1 === own ? 70 : ([1, 60, 3, 110, 8, 2, 30][index % 7] ?? 1))] })

const exported = (now: number, layout: Layout) => ({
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
    ...layout(index),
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
  /** Pages of messages: passed on, never answered, asked of a thread that is not there, or only the next one never answered. */
  pages: 'pass' | 'hold' | 'refuse' | 'lose one'
  /** The watch that carries the thread's newest messages is asked in a way the server cannot read, so it fails: a thread that is not there has its own screen. */
  watchRefused: boolean
  /** The newest page is asked for without a cursor: a test that loses it names it. */
  tail: boolean
  /** What an ask must hold to be meant, `''` for every one: a page read ahead of the scroll must not be lost in place of a jump's. */
  only: string
  /** The page asks that got no answer. */
  lost: number
  /** The watches changed that way: none means the restart was never played. */
  hits: number
  /**
   * Set, the answers to the pages beside a jump wait here by the way they read, for a test that says when each lands. The
   * page asks again after 8 s without an answer, so every answer of a way waits until that way was `sent`: the last one is kept.
   */
  beside: { readonly held: Map<'asc' | 'desc', string | Buffer>; readonly sent: Set<'asc' | 'desc'> } | undefined
  besideAsked: Map<string, 'asc' | 'desc'>
  /** The snapshots the server sent, those that hold no message included: one opens every message stream it starts again. */
  snapshots: number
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
        onCalls(ws, message => {
          const text = message.toString()
          if (link.restarted && text.includes('"agent.events"') && text.includes('"threadId"')) {
            server.send(text.replace(/"after":\d+,?/u, '').replace('"threadId"', '"after":999999999,"threadId"'))
            link.hits += 1
            return
          }
          if (link.watchRefused && text.includes('"messages.watch"')) {
            server.send(text.replace(/"thread":"[^"]+"/u, '"thread":0'))
            return
          }
          if (link.pages !== 'pass' && text.includes('"messages.list"') && text.includes(link.only) && (link.tail || text.includes('"cursor"'))) {
            if (link.pages === 'refuse') server.send(text.replace(/"thread":"[^"]+"/u, '"thread":"gone"'))
            if (link.pages !== 'refuse') link.lost += 1
            if (link.pages === 'lose one') link.pages = 'pass'
            return
          }
          // A page of the window the jump leaves is not beside the message jumped to.
          const cursor = Number(/"cursor":"?(\d+)/u.exec(text)?.[1])
          if (link.beside !== undefined && text.includes('"messages.list"') && cursor < messages / 2)
            link.besideAsked.set(/"id":"?(\w+)"?/u.exec(text)?.[1] ?? '', text.includes('"asc"') ? 'asc' : 'desc')
          server.send(message)
        })
        onFrames(server, message => {
          const way = link.besideAsked.get(/"id":"?(\w+)"?/u.exec(message.toString())?.[1] ?? 'none')
          if (link.beside !== undefined && way !== undefined && !link.beside.sent.has(way)) {
            link.beside.held.set(way, message)
            return
          }
          ws.send(message)
          if (message.toString().includes('"_tag":"Snapshot"')) link.snapshots += 1
          if (/"_tag":"Snapshot".*"messages":\[\{/u.test(message.toString())) link.onSnapshot()
        })
      },
    ),
  )

/** The messages in the pane, and whether grey rows show in it. */
export const seen = (page: Page) =>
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

export const frames = (page: Page, count: number) =>
  Effect.promise(() =>
    page.evaluate(async count => {
      for (let index = 0; index < count; index += 1) await new Promise(resolve => requestAnimationFrame(resolve))
    }, count),
  )

export const scrollTo = (page: Page, top: number) =>
  Effect.promise(() =>
    page.evaluate(top => {
      const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
      if (scroller !== null) scroller.scrollTop = top
    }, top),
  )

/** An empty page of its own, which draws while `page` is held. */
export const aside = (page: Page) =>
  Effect.gen(function* () {
    const browser = page.context().browser()
    assert.isNotNull(browser)
    return yield* Effect.acquireRelease(
      Effect.promise(() => browser.newPage()),
      each => Effect.promise(() => each.close()),
    )
  })

/** Keep the original failure and report how far the reload got, without logging request URLs. */
export const reloadReading = Effect.fn('reading reload')(function* (page: Page, reason: string, selector: string, timeout: number) {
  let phase = 'navigation'
  let status: number | undefined
  let worker: boolean | undefined
  const failed = new Map<string, number>()
  const record = (request: Request) => {
    const key = `${request.resourceType()} ${request.failure()?.errorText ?? 'unknown'}`
    failed.set(key, (failed.get(key) ?? 0) + 1)
  }
  yield* Effect.gen(function* () {
    page.on('requestfailed', record)
    const response = yield* Effect.promise(() => page.reload())
    status = response?.status()
    worker = response?.fromServiceWorker()
    phase = 'waiting for visible content'
    yield* seeVisible(page, selector, timeout)
    if (reason === 'setup') {
      phase = 'waiting for history height'
      // Scrolling before this measurement moves the reader when the reserve gets its height.
      yield* Effect.promise(() =>
        page.waitForFunction(() => (document.querySelector<HTMLElement>('[data-part="timeline-history-reserve"]')?.style.height ?? '') !== ''),
      )
    }
  }).pipe(
    Effect.onExit(exit => {
      page.off('requestfailed', record)
      return Exit.isFailure(exit)
        ? Console.error(`Reading reload failed: ${JSON.stringify({ reason, phase, selector, status, worker, failed: Object.fromEntries(failed) })}`)
        : Effect.void
    }),
  )
})

/** The thread open on its newest message, its socket proxied. */
export const openedOn = Effect.fn('thread opened')(function* (viewport: Viewport, layout = evenRows(0), stay = false, anchoring = true) {
  const session = yield* openSession(stay ? '[{"text":["Restart answer"]}]' : '[]', {
    artifacts: new URL('../artifacts', import.meta.url).pathname,
  })
  if (stay) yield* session.invoke('config.set', { key: 'web.afterSend', value: 'stay' })
  const { id } = Schema.decodeUnknownSync(WithId)(
    yield* session.invoke('threads.import', { document: exported(Date.UTC(2026, 11, 24, 6), layout), asNew: true }),
  )
  const page = yield* session.openAt(viewport, `/?panel=p1&view=thread&thread=${encodeURIComponent(id)}`)
  const link: Link = {
    down: false,
    restarted: false,
    pages: 'pass',
    watchRefused: false,
    tail: false,
    only: '',
    lost: 0,
    hits: 0,
    snapshots: 0,
    beside: undefined,
    besideAsked: new Map(),
    client: undefined,
    onSnapshot: () => undefined,
  }
  yield* proxied(page, link)
  if (!anchoring)
    // The page mounts as it does in Safari before 27: no scroll anchoring from the browser.
    yield* Effect.promise(() =>
      page.addInitScript(() => {
        const sheet = new CSSStyleSheet()
        sheet.replaceSync('* { overflow-anchor: none !important }')
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
      }),
    )
  yield* reloadReading(page, 'setup', `#messages [data-message-id]:has-text("Row ${messages}.")`, 60_000)

  return { ...session, id, page, link }
})

export const opened = openedOn(desktop)

/** Cuts the socket, runs `meanwhile`, lets the page back in and waits until it was told the thread's newest page again. */
export const reconnected = <E, R>(page: Page, link: Link, meanwhile: Effect.Effect<unknown, E, R>) =>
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
export const watched = (page: Page, rows: ReadonlyArray<string>) =>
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
export const ReadingGrowth = Schema.Struct({ grown: Schema.Boolean })

/** How many frames were drawn since `watched`, and how many of them lacked a row the reader was reading. */
export const looked = (page: Page) => Effect.promise(() => page.evaluate('globalThis.readingWatch')).pipe(Effect.map(Schema.decodeUnknownSync(Watch)))

/** Scrolls further up than the newest page (80 messages), where a reader has something to lose, and says what they read. */
export const readingFarUp = (page: Page) =>
  Effect.gen(function* () {
    // The grey rows end half a screen above the last message read, so a reader scrolls on as each page arrives.
    yield* Effect.promise(() =>
      page.waitForFunction(highest => {
        const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
        const first = document.querySelector('#messages [data-message-id]')
        if (scroller === null || first === null) return false
        if (Number(/Row (\d+)/u.exec(first.textContent ?? '')?.[1]) < highest) return true
        scroller.scrollTop -= 1500
        return false
      }, messages - 160),
    )
    // The reader is among messages once no grey is left in the pane.
    yield* Effect.promise(() =>
      page.waitForFunction(() => {
        const pane = document.querySelector('[id^="thread-scroll"]')?.getBoundingClientRect()
        const space = document.querySelector('[data-part="timeline-history-reserve"]')?.getBoundingClientRect()
        return pane !== undefined && space !== undefined && space.bottom < pane.top
      }),
    )
    yield* frames(page, 20)
    const read = yield* seen(page)
    const highest = Number(/\d+/u.exec(read.rows[0] ?? '')?.[0] ?? Number.POSITIVE_INFINITY)
    assert.isBelow(highest, messages - 80, `the reader is further up than the newest page: ${read.rows.join()}`)

    return read
  })

/** Scrolls into the space of the messages not loaded yet. */
export const intoGrey = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
      const space = document.querySelector('[data-part="timeline-history-reserve"]')?.getBoundingClientRect()
      const pane = scroller?.getBoundingClientRect()
      if (scroller === null || space === undefined || pane === undefined) throw new Error('no older messages are left to load')
      scroller.scrollTop -= pane.top - space.bottom + 500
    }),
  )

/** Waits until messages stand where the grey rows were, without a touch from the reader. */
export const greyGone = (page: Page) =>
  Effect.promise(() =>
    page.waitForFunction(
      () => {
        const pane = document.querySelector('[id^="thread-scroll"]')?.getBoundingClientRect()
        const space = document.querySelector('[data-part="timeline-history-reserve"]')?.getBoundingClientRect()
        return pane !== undefined && space !== undefined && space.bottom <= pane.top
      },
      undefined,
      { timeout: 20_000 },
    ),
  )

/** Scrolls into the space of the newer messages not loaded, short of its end. */
export const intoGreyBelow = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
      const space = document.querySelector('[data-part="timeline-later-reserve"]')?.getBoundingClientRect()
      const pane = scroller?.getBoundingClientRect()
      if (scroller === null || space === undefined || pane === undefined || space.height === 0) throw new Error('no newer messages are left to load')
      scroller.scrollTop += space.top - pane.bottom + 300
    }),
  )

export const greyGoneBelow = (page: Page) =>
  Effect.promise(() =>
    page.waitForFunction(
      () => {
        const pane = document.querySelector('[id^="thread-scroll"]')?.getBoundingClientRect()
        const space = document.querySelector('[data-part="timeline-later-reserve"]')?.getBoundingClientRect()
        return pane !== undefined && space !== undefined && (space.height === 0 || space.top >= pane.bottom)
      },
      undefined,
      { timeout: 20_000 },
    ),
  )

/** The rail's mark of the thread's first turn: the rail draws the newest turns first, so its first mark may be a later one. */
export const firstTurn = (page: Page) => page.locator('[data-turn-mark][data-turn-seq="1"]')

/** Presses "Back to the newest message" and says after how many frames `there` held; null when it did not within 300. */
export const pressedNewest = (page: Page, there: 'at the end' | 'at the last message held') =>
  Effect.promise(() =>
    page.evaluate(async there => {
      const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
      const button = document.querySelector<HTMLElement>('[id^="to-bottom"]')
      if (scroller === null || button === null) throw new Error('no way back to the newest message is drawn')
      const arrived = () => {
        if (there === 'at the end') return scroller.scrollTop > -2
        const pane = scroller.getBoundingClientRect()
        const last = [...document.querySelectorAll('#messages [data-message-id]')].at(-1)?.getBoundingClientRect()
        return last !== undefined && last.bottom > pane.top && last.bottom < pane.bottom
      }
      button.click()
      for (let frame = 1; frame <= 300; frame += 1) {
        await new Promise(resolve => requestAnimationFrame(resolve))
        if (arrived()) return frame
      }
      return null
    }, there),
  )

/** Throws the scroll as far as it goes, up or down, and counts the frames that showed no message at all. */
export const thrown = (page: Page, direction: 'up' | 'down') =>
  Effect.promise(() =>
    page.evaluate(
      async sign => {
        const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
        if (scroller === null) throw new Error('the timeline drew no scroll box')
        let bare = 0
        for (let frame = 0; frame < 60; frame += 1) {
          scroller.scrollTop += sign * 1500
          await new Promise(resolve => requestAnimationFrame(resolve))
          const pane = scroller.getBoundingClientRect()
          const drawn = [...document.querySelectorAll('#messages [data-message-id]')].some(row => {
            const box = row.getBoundingClientRect()
            return box.height > 0 && box.top < pane.bottom - 1 && box.bottom > pane.top + 1
          })
          if (!drawn) bare += 1
        }
        return bare
      },
      direction === 'up' ? -1 : 1,
    ),
  )

/**
 * Scrolls frame by frame until the message `target` is drawn in the pane, and counts the frames that showed no message.
 * `letGo` is how many messages below were not drawn at the start.
 */
export const scrolledTo = (page: Page, target: number, direction: -1 | 1) =>
  Effect.promise(() =>
    page.evaluate(
      async ({ target, direction }) => {
        const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
        if (scroller === null) throw new Error('the timeline drew no scroll box')
        const letGo = Number(document.querySelector<HTMLElement>('[data-part="timeline-later-reserve"]')?.dataset.below ?? 0)
        let bare = 0
        let last = ''
        for (let frame = 1; frame <= 3000; frame += 1) {
          scroller.scrollTop += direction * 600
          await new Promise(resolve => requestAnimationFrame(resolve))
          const pane = scroller.getBoundingClientRect()
          const drawn = [...document.querySelectorAll('#messages [data-message-id]')].filter(row => {
            const box = row.getBoundingClientRect()
            return box.height > 0 && box.top < pane.bottom - 1 && box.bottom > pane.top + 1
          })
          if (drawn.length === 0) bare += 1
          const seqs = drawn.map(row => Number(/Row (\d+)/u.exec(row.textContent ?? '')?.[1]))
          last = seqs.join()
          if (seqs.some(seq => (direction === 1 ? seq >= target : seq <= target))) return { frames: frame, bare, letGo }
        }
        throw new Error(`message ${String(target)} was not reached: the pane shows ${last}`)
      },
      { target, direction },
    ),
  )

/** How far below the pane's top a message starts, in px; null while it is not drawn. */
export const offsetOf = (page: Page, row: string) =>
  Effect.promise(() =>
    page.evaluate(row => {
      const pane = document.querySelector('[id^="thread-scroll"]')?.getBoundingClientRect()
      const drawn = [...document.querySelectorAll('#messages [data-message-id]')].find(each => each.textContent?.includes(`${row}.`))
      return pane === undefined || drawn === undefined ? null : Math.round(drawn.getBoundingClientRect().top - pane.top)
    }, row),
  )
