import { assert, describe, it } from '@effect/vitest'
import type { Page, WebSocketRoute } from '@playwright/test'
import { Effect, Schema } from 'effect'
import { DevSession, notreCli, SessionLayer, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * A long thread's scroll range while pages land (owner round 95). Dragging the thumb fast up a thread used to fight back:
 * each page that landed grew the scroll range by a page's own height (+7,967 px against an opening range of 8,121 px on a
 * 400-message thread), so the thumb's position for the message under the drag moved 248 px back and the thumb's length
 * fell from 37.5 px to 18.9 px in one page. The timeline now reserves the estimated height of the pages it has not loaded
 * yet: its range is the thread's from the first paint, each page replaces its share of the reservation, and the thumb
 * stays where the drag put it. A thread that fits in its first page draws no reservation at all.
 *
 * The thumb is driven where the browser puts it while a drag holds it: at a fraction of the track, re-derived from the
 * range on every frame. Chromium draws overlay scrollbars on macOS (`offsetWidth === clientWidth`), so there is no thumb
 * element to press; the gesture is the same pointer-to-range mapping the scrollbar uses.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const turns = 200
/** Where the drag holds the thumb: nine tenths of the way from the newest message to the thread's first. */
const hold = 0.9
/** How far the thumb may move back while pages land (the measured jump was 248 px; the reservation leaves ~6). */
const backwardTolerance = 8
/**
 * How far the range may move while pages land, as a share of the range the thread opened with. The reservation is pinned,
 * so a page takes exactly the space its share gives up (measured: 0 px); only the last page moves it, by the estimate's
 * own error over the whole thread (measured: 0.5% on the desktop, 4.4% on the phone).
 */
const rangeTolerance = 0.08
/** How far the thumb's length may change while pages land, in px (it fell 18.6 px in the first page before). */
const lengthTolerance = 2
/** How far the range the thread opens with may sit from its true range, as a share: the reservation is an estimate. */
const openingTolerance = 0.06
/** Where a reader left mid-thread has their message, in px from the pane's top. */
const middleOffset = 120

const human = { id: 'local', kind: 'human', installation: null } as const
const agent = { id: 'agent', kind: 'agent', installation: null } as const

/** A `threads.export` document: turn `n` is a person's question and an answer, a minute apart. */
const exported = (now: number) => {
  const start = now - turns * 2 * 60_000
  const message = (turn: number, author: typeof human | typeof agent, text: string) => ({
    id: `${author.id}${turn}`,
    thread: 'long',
    seq: turn * 2 + (author === human ? 1 : 2),
    parts: [{ _tag: 'Text', text }],
    author,
    onBehalfOf: null,
    correlationId: `${author.id}${turn}`,
    at: start + turn * 2 * 60_000 + (author === human ? 0 : 60_000),
  })
  return {
    format: 'notrecode.threads.export',
    version: 1,
    exportedAt: now,
    thread: {
      id: 'long',
      title: 'A long thread',
      project: null,
      createdBy: human,
      createdAt: start,
      updatedAt: now,
      archivedAt: null,
      forkedFrom: null,
      importedFrom: null,
    },
    messages: Array.from({ length: turns }, (_, turn) => [
      message(turn, human, `Question ${turn + 1}: what changed in step ${turn + 1}?`),
      message(turn, agent, `Answer ${turn + 1}: step ${turn + 1} renamed a helper and the tests still pass.`),
    ]).flat(),
  }
}

const Imported = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

/**
 * How long a page may take to land. The drag starts as the first rows are drawn, while the page still loads the rest of
 * itself: on a loaded host the request was seen leaving 9 s after the scroll and answered within 40 ms.
 */
const landingWait = 40_000

/** One reading of the scroll box: what the browser needs to draw the thumb, and the rows drawn so far. */
interface Reading {
  readonly scrollHeight: number
  readonly clientHeight: number
  readonly scrollTop: number
  readonly users: number
  readonly reservation: number
}

/**
 * Holds the thumb `hold` tenths of the way up the track, in the browser's own pointer-to-range mapping, until every page
 * above the drawn rows has landed. Each landing reads the box settled (a landing resizes the box a frame later), so the
 * numbers are what a reader sees rather than a half-applied frame.
 */
const dragThumbUp = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(
      async ({ hold, wait }) => {
        const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
        const messages = document.getElementById('messages')
        if (scroller === null || messages === null) return null
        const read = () => ({
          scrollHeight: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
          scrollTop: scroller.scrollTop,
          users: messages.querySelectorAll('[data-turn="user"]').length,
          reservation: Math.round(document.querySelector('[data-part="timeline-history-reserve"]')?.getBoundingClientRect().height ?? 0),
        })
        const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
        const settled = async () => {
          let last = -1
          for (let attempt = 0; attempt < 60; attempt += 1) {
            await frame()
            if (scroller.scrollHeight === last) return
            last = scroller.scrollHeight
          }
        }
        const oldest = () => messages.querySelector('[data-turn="user"]')?.id
        /** Waits for the page the reader is owed: the oldest loaded row is less than the read-ahead's two screens above them. */
        const landed = async (before: string | undefined) => {
          const from = performance.now()
          while (performance.now() - from < wait) {
            const earlier = document.getElementById('timeline-earlier')
            if (earlier === null || earlier.getBoundingClientRect().top < scroller.getBoundingClientRect().top - 2 * scroller.clientHeight) return
            await frame()
            if (oldest() !== before) return
          }
          throw new Error('the page above the reader never landed')
        }
        const held = read()
        const landings: Array<{ before: typeof held; after: typeof held; held: number }> = []
        let previous = held
        for (let step = 0; step < 30; step += 1) {
          const before = oldest()
          scroller.scrollTop = -(hold * (scroller.scrollHeight - scroller.clientHeight))
          await landed(before)
          await settled()
          const now = read()
          if (now.users !== previous.users) landings.push({ before: previous, after: now, held: -previous.scrollTop })
          previous = now
          if (document.getElementById('timeline-earlier') === null) break
        }
        return { opened: held, landings, final: previous }
      },
      { hold, wait: landingWait },
    ),
  )

/**
 * Enters the space of the pages not loaded, waits for the page that lands there, then jumps to the very top in one step.
 * The landing put the reader below that space without a scroll. Answers whether the next page came.
 */
const jumpBackIn = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(async wait => {
      const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
      const reserve = document.querySelector<HTMLElement>('[data-part="timeline-history-reserve"]')
      if (scroller === null || reserve === null) return 'nothing to read'
      const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      const oldest = () => document.querySelector('#messages [data-turn="user"]')?.id
      const older = async (than: string | undefined) => {
        for (const from = performance.now(); performance.now() - from < wait;) {
          await frame()
          if (oldest() !== than) return true
        }
        return false
      }
      const first = oldest()
      // Half a screen of the empty space in view.
      scroller.scrollTop += reserve.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top - scroller.clientHeight / 2
      if (!(await older(first))) return 'no page in the empty space'
      // The landing is drawn and measured: the reader is below the space again.
      await frame()
      await frame()
      if (reserve.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top) return 'still in the empty space'
      const second = oldest()
      scroller.scrollTop = -(scroller.scrollHeight - scroller.clientHeight)
      return (await older(second)) ? 'read' : 'no page after the jump'
    }, landingWait),
  )

/**
 * Makes every drawn row taller after the space above was measured, as rows whose text or styles come late do, and waits
 * for that space to follow. Answers how many times taller the rows and the space became.
 */
const rowsGrewLate = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(async () => {
      const reserve = document.querySelector<HTMLElement>('[data-part="timeline-history-reserve"]')
      const column = reserve?.parentElement
      if (!reserve || !column) return { rows: 0, space: 0 }
      const read = () => {
        const space = reserve.getBoundingClientRect().height
        return { rows: column.getBoundingClientRect().height - space, space }
      }
      const before = read()
      const style = document.createElement('style')
      style.textContent = '#messages [data-turn] { padding-bottom: 150px }'
      document.head.append(style)
      const grown = () => {
        const now = read()
        return { rows: now.rows / before.rows, space: now.space / before.space }
      }
      let last = grown()
      for (let frame = 0; frame < 60 && Math.abs(last.rows - last.space) > last.rows * 0.06; frame += 1) {
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
        last = grown()
      }
      style.remove()
      return last
    }),
  )

/** Waits until the space of the pages not loaded is measured: its first height is a guess, the measured one is written on it. */
const reserved = (page: Page) =>
  Effect.promise(() =>
    page.waitForFunction(() => (document.querySelector<HTMLElement>('[data-part="timeline-history-reserve"]')?.style.height ?? '') !== '', undefined, {
      timeout: 5_000,
    }),
  )

/**
 * Watches that space from before the page draws it: the height it joins the page with, and how far the rows on screen
 * moved between the last frame before it was measured and the second frame after.
 */
const watchFirstSpace = (page: Page) =>
  Effect.promise(() =>
    page.addInitScript(() => {
      const space = () => document.querySelector<HTMLElement>('[data-part="timeline-history-reserve"]')
      const joined = new MutationObserver(() => {
        const reserve = space()
        if (reserve === null) return
        joined.disconnect()
        document.documentElement.dataset.firstSpace = String(reserve.getBoundingClientRect().height)
      })
      joined.observe(document, { childList: true, subtree: true })
      const rows = () => {
        const pane = document.querySelector('[id^="thread-scroll"]')?.getBoundingClientRect()
        const tops = new Map<string, number>()
        if (pane === undefined) return tops
        for (const row of document.querySelectorAll('#messages [data-message-id]')) {
          const box = row.getBoundingClientRect()
          if (box.bottom > pane.top && box.top < pane.bottom) tops.set(row.getAttribute('data-message-id') ?? '', box.top)
        }
        return tops
      }
      let before = new Map<string, number>()
      let measured = 0
      const frame = () => {
        const reserve = space()
        if (reserve !== null && reserve.style.height !== '') measured += 1
        else before = rows()
        if (measured < 2) return void requestAnimationFrame(frame)
        const after = rows()
        const moves = [...before].map(([id, top]) => Math.abs((after.get(id) ?? Number.POSITIVE_INFINITY) - top))
        document.documentElement.dataset.firstMove = moves.length === 0 ? 'no row on screen' : String(Math.round(Math.max(...moves)))
      }
      requestAnimationFrame(frame)
    }),
  )

/** What `watchFirstSpace` saw on this load of the page, once it saw it all. */
const firstSpace = (page: Page) =>
  Effect.promise(async () => {
    await page.waitForFunction(() => document.documentElement.dataset.firstMove !== undefined, undefined, { timeout: 5_000 })
    return page.evaluate(() => ({ height: Number(document.documentElement.dataset.firstSpace), moved: document.documentElement.dataset.firstMove }))
  })

/** The id of a message in the middle of the newest page: read while that page is drawn, before a scroll lets go of it. */
const middleOf = (page: Page) =>
  Effect.promise(() => page.evaluate(() => [...document.querySelectorAll('#messages [data-message-id]')].at(-30)?.getAttribute('data-message-id') ?? ''))

/** Leaves the reader at a message, as a reload keeps their place. */
const leaveAt = (page: Page, thread: string, message: string) =>
  Effect.promise(() =>
    page.evaluate(
      ({ threadId, messageId, offset }) => {
        const place = { top: -1_000, messageId, offset }
        sessionStorage.setItem('notrecode.thread-reload-scroll', JSON.stringify({ threadId, place, savedAt: performance.timeOrigin + performance.now() }))
      },
      { threadId: thread, messageId: message, offset: middleOffset },
    ),
  )

/** Where a message's top sits in the pane, in px from the pane's top. */
const offsetOf = (page: Page, messageId: string) =>
  Effect.promise(() =>
    page.evaluate(id => {
      const pane = document.querySelector('[id^="thread-scroll"]')?.getBoundingClientRect().top ?? Number.NaN
      return (document.querySelector(`#messages [data-message-id="${id}"]`)?.getBoundingClientRect().top ?? Number.NaN) - pane
    }, messageId),
  )

/** Holds back the thread's messages until `release`, as a slow page does: the shell is drawn first, its rows later. */
const holdsMessages = (page: Page) =>
  Effect.promise(async () => {
    const held: Array<() => void> = []
    let holding = true
    await page.routeWebSocket(
      () => true,
      ws => {
        const server = ws.connectToServer()
        if (ws.protocols().includes('vite-hmr')) return
        ws.onMessage(message => server.send(message))
        server.onMessage(message => {
          if (holding && String(message).includes('"_tag":"Snapshot"')) held.push(() => ws.send(message))
          else ws.send(message)
        })
      },
    )
    return () => {
      holding = false
      for (const send of held.splice(0)) send()
    }
  })

/** The page's sockets, cut and refused while the network is `down`: the page itself still loads, its server does not answer. */
const cutsSockets = (page: Page) =>
  Effect.promise(async () => {
    let down = false
    const open = new Set<WebSocketRoute>()
    const refused = { code: 1011, reason: 'the network is down' }
    await page.routeWebSocket(
      () => true,
      ws => {
        if (ws.protocols().includes('vite-hmr')) return void ws.connectToServer()
        if (down) return void ws.close(refused)
        open.add(ws)
        const server = ws.connectToServer()
        ws.onMessage(message => server.send(message))
        server.onMessage(message => ws.send(message))
      },
    )
    return {
      cut: Effect.promise(async () => {
        down = true
        await Promise.all([...open].map(ws => ws.close(refused)))
        open.clear()
      }),
      restore: Effect.sync(() => {
        down = false
      }),
    }
  })

/** Scrolls half a screen into the space of the pages not loaded; answers how many of its placeholder bars are in view. */
const lookAbove = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(async () => {
      const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
      const reserve = document.querySelector<HTMLElement>('[data-part="timeline-history-reserve"]')
      if (scroller === null || reserve === null) return 0
      scroller.scrollTop += reserve.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top - scroller.clientHeight / 2
      for (let frame = 0; frame < 3; frame += 1) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      const pane = scroller.getBoundingClientRect()
      return [...document.querySelectorAll('[data-part="timeline-earlier-placeholder"] span')].filter(bar => {
        const box = bar.getBoundingClientRect()
        return box.height > 0 && box.bottom > pane.top && box.top < pane.bottom
      }).length
    }),
  )

/** The first loaded question, as its number in the thread. */
const oldestQuestion = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => Number(/Question (\d+):/u.exec(document.querySelector('#messages [data-turn="user"]')?.textContent ?? '')?.[1] ?? Number.NaN)),
  )

/** Where the scrollbar draws the thumb, in px from the track's top (0 = the thread's first message). */
const thumbTop = (reading: Reading, distance: number) => {
  const range = reading.scrollHeight - reading.clientHeight
  const length = thumbLength(reading)
  return range <= 0 ? 0 : (1 - distance / range) * (reading.clientHeight - length)
}

/** How long the scrollbar draws the thumb on the track, in px: the range is what a reader sees as the thumb shrinking. */
const thumbLength = (reading: Reading) => (reading.clientHeight * reading.clientHeight) / reading.scrollHeight

describe('web: a long thread keeps its scroll range while its pages land', () => {
  // One dev session for the file: each test imports its own thread and opens its own pages, and the one that cuts a
  // connection cuts its page's alone.
  it.layer(SessionLayer({ script: '[]' }), { excludeTestServices: true, timeout: '90 seconds' })(it => {
    it.effect(
      'a thumb dragged fast up a long thread stays put while the pages above land',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors, home } = yield* DevSession
          const imported = yield* Schema.decodeEffect(Imported)(
            yield* notreCli(home, ['ops', 'run', 'threads.import', JSON.stringify({ document: exported(Date.UTC(2026, 11, 1, 18)), asNew: true }), '--json']),
          )
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* watchFirstSpace(page)
            yield* Effect.promise(() => page.goto(`${page.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(imported.id)}`))
            yield* seeVisible(page, `#messages [data-turn="agent"]:has-text("Answer ${turns}:")`, 15_000)

            yield* reserved(page)
            // It is there with the first rows, as tall as several screens, and measuring it moves nothing at the newest message.
            const space = yield* firstSpace(page)
            assert.isAbove(space.height, 4 * viewport.height, 'the space above is there from the first draw')
            assert.strictEqual(space.moved, '0', 'the space above is measured without moving the newest message')
            const middle = yield* middleOf(page)
            const report = yield* dragThumbUp(page)
            assert.notStrictEqual(report, null, 'the timeline drew its scroll box')
            if (report === null) return
            const { opened, landings, final } = report

            assert.isAbove(landings.length, 0, 'pages landed while the thumb was held')

            // The whole complaint: a page landing pushes the thumb back under the drag. Measured 248 px on the first page.
            for (const [index, landing] of landings.entries()) {
              const backward = thumbTop(landing.after, landing.held) - thumbTop(landing.before, landing.held)
              assert.isBelow(
                backward,
                backwardTolerance,
                `page ${String(index + 1)} pushed the thumb back ${backward.toFixed(1)} px: ${JSON.stringify(landing)}`,
              )
              const lengthChange = Math.abs(thumbLength(landing.after) - thumbLength(landing.before))
              assert.isBelow(lengthChange, lengthTolerance, `page ${String(index + 1)} changed the thumb's length by ${lengthChange.toFixed(1)} px`)
              const growth = landing.after.scrollHeight - landing.before.scrollHeight
              assert.isBelow(Math.abs(growth), opened.scrollHeight * rangeTolerance, `page ${String(index + 1)} moved the range by ${String(growth)} px`)
            }

            // The range the thread opened with is the thread's own, not its last page's: the reservation knew the rest.
            const misjudged = Math.abs(final.scrollHeight - opened.scrollHeight) / final.scrollHeight
            assert.isBelow(misjudged, openingTolerance, `the thread opened with a range ${(misjudged * 100).toFixed(1)}% away from its own`)
            assert.isAbove(opened.reservation, 0, 'the thread reserved the height of the pages it has not loaded')

            yield* paths.shoot(page, `timeline/scroll-range-${viewport.name}.png`)
            assert.deepStrictEqual(pageErrors, [], 'no page errors')

            // A page that landed takes the reader out of the empty space with no scroll; a jump back into it still reads on.
            yield* leaveAt(page, imported.id, middle)
            yield* Effect.promise(() => page.reload())
            yield* seeVisible(page, `#messages [data-turn="agent"]:has-text("Answer ${turns}:")`, 15_000)
            yield* reserved(page)
            // Opened in the middle of the thread: the message under the reader's eye keeps its place too.
            assert.strictEqual((yield* firstSpace(page)).moved, '0', 'the space above is measured without moving the message being read')
            assert.closeTo(yield* offsetOf(page, middle), middleOffset, 1, 'the reader is back at their message')
            // Rows that take their height late: the space above follows them before any page lands.
            const grown = yield* rowsGrewLate(page)
            assert.isAbove(grown.rows, 1.5, 'the drawn rows grew')
            assert.closeTo(grown.space, grown.rows, grown.rows * openingTolerance, 'the space above follows the rows')
            assert.strictEqual(yield* jumpBackIn(page), 'read')
            yield* Effect.promise(() => page.close())
          }

          // A slow phone was seen drawing the wide layout first after a reload: the pane that read the saved place left
          // before the rows arrived, and the next one opened at the newest message.
          const page = yield* open({ name: 'desktop', width: 1280, height: 800 })
          yield* Effect.promise(() => page.goto(`${page.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(imported.id)}`))
          yield* seeVisible(page, `#messages [data-turn="agent"]:has-text("Answer ${turns}:")`, 15_000)
          const middle = yield* middleOf(page)
          yield* leaveAt(page, imported.id, middle)
          const release = yield* holdsMessages(page)
          yield* Effect.promise(async () => {
            await page.reload()
            const first = await page.waitForSelector('[id^="thread-scroll"]', { state: 'attached' })
            await page.waitForFunction(() => sessionStorage.getItem('notrecode.thread-reload-scroll') === null)
            assert.strictEqual(await page.locator('#messages [data-message-id]').count(), 0, 'no row is drawn yet')
            await page.setViewportSize({ width: 390, height: 844 })
            await page.waitForFunction(pane => !pane.isConnected && document.querySelector('[id^="thread-scroll"]') !== null, first)
            release()
          })
          yield* seeVisible(page, `#messages [data-turn="agent"]:has-text("Answer ${turns}:")`, 15_000)
          yield* reserved(page)
          assert.closeTo(yield* offsetOf(page, middle), middleOffset, 1, 'the place outlives a pane replaced before its rows arrived')
        }).pipe(Effect.scoped),
      // Imports a 400-message thread through the CLI, then drags its scrollbar to the top page by page at each viewport.
      240_000,
    )

    // A cut connection leaves the space above unread: it shows bars where the reader looks, the card says the page is
    // reconnecting, and the messages come once the server is back. (A page loaded while its server is away draws the
    // offline page instead: `offline-shell.system.test.ts`.)
    it.effect(
      'the space above says it waits for a server that cannot be reached, and its messages come once the server is back',
      () =>
        Effect.gen(function* () {
          const { paths, open, home } = yield* DevSession
          const imported = yield* Schema.decodeEffect(Imported)(
            yield* notreCli(home, ['ops', 'run', 'threads.import', JSON.stringify({ document: exported(Date.UTC(2026, 11, 1, 18)), asNew: true }), '--json']),
          )
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const link = yield* cutsSockets(page)
            yield* Effect.promise(() => page.goto(`${page.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(imported.id)}`))
            yield* seeVisible(page, `#messages [data-turn="agent"]:has-text("Answer ${turns}:")`, 15_000)
            yield* reserved(page)

            yield* link.cut
            const loaded = yield* oldestQuestion(page)
            // Half a pane holds at least three groups of three bars.
            assert.isAtLeast(yield* lookAbove(page), 9, 'the space above shows messages on their way, not an empty space')
            yield* seeVisible(page, '#connection-notice[data-status="reconnecting"]', 15_000)
            assert.strictEqual(yield* oldestQuestion(page), loaded, 'nothing is read while the server is away')
            yield* paths.shoot(page, `timeline/waiting-${viewport.name}.png`)

            yield* link.restore
            yield* Effect.promise(() =>
              page.waitForFunction(
                than => Number(/Question (\d+):/u.exec(document.querySelector('#messages [data-turn="user"]')?.textContent ?? '')?.[1] ?? than) < than,
                loaded,
                { timeout: landingWait },
              ),
            )
            yield* Effect.promise(() => page.close())
          }
        }).pipe(Effect.scoped),
      // The same import as above, then a drop the transport recovers from, for each viewport.
      240_000,
    )
  })
})
