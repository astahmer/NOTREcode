import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Console, Effect, Fiber, Schema } from 'effect'
import { fill, openSession, platform, press, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'
import { windowLimit } from '../src/ui/message-window.ts'

/**
 * A tab lets go of the messages far from the reader (`message-window.ts`), and the reader never notices: scrolling a long
 * thread to its first message and back, the row under their eyes moves by exactly what they scrolled, whatever is let go
 * or read again above and below it. What is drawn stays bounded all the way.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const viewports: ReadonlyArray<Viewport> = [desktop, { name: 'phone', width: 390, height: 844 }]

/** The messages of the thread: five pages. The export travels as one process argument, which stops at 128 kB. */
const messages = 400
/** Between two messages: the thread spans five days, so a day's divider moves up with each older page of its day. */
const apart = 17 * 60_000

const human = { id: 'local', kind: 'human', installation: null } as const
const agent = { id: 'agent', kind: 'agent', installation: null } as const

/** A tool call and its result: their rows measure themselves as they are drawn, in the middle of a page's draw. */
const called = (index: number) => [
  { _tag: 'ToolCall', callId: `call-${index}`, tool: 'fs.read', input: { path: `/src/module-${index}.ts` } },
  { _tag: 'ToolResult', callId: `call-${index}`, output: 'export const value = 1', isError: false },
]

/** A tall code block in some answers, and in others a picture whose size nobody knows before its bytes arrive. */
const extra = (index: number, origin: string) => {
  if (index % 40 === 11) return `\n\n\`\`\`ts\n${Array.from({ length: 80 }, (_, line) => `const line${line} = ${index}`).join('\n')}\n\`\`\``
  if (index % 40 === 21) return `\n\n![late](${origin}/late-picture-${index}.png)`
  return ''
}

/** A `threads.export` document whose rows have many different heights, so an estimated height would show as a jump. */
const exported = (now: number, origin: string) => ({
  format: 'notrecode.threads.export',
  version: 1,
  exportedAt: now,
  thread: {
    id: 'window',
    title: 'A long week',
    project: null,
    createdBy: human,
    createdAt: now - messages * apart,
    updatedAt: now,
    archivedAt: null,
    forkedFrom: null,
    importedFrom: null,
  },
  messages: Array.from({ length: messages }, (_, index) => ({
    id: `w${index + 1}`,
    thread: 'window',
    seq: index + 1,
    parts: [
      { _tag: 'Text', text: `Row ${index + 1}.${'\n\nmore'.repeat((index * 7) % 11)}${extra(index, origin)}` },
      ...(index % 6 === 1 ? called(index) : []),
    ],
    author: index % 2 === 0 ? human : agent,
    onBehalfOf: null,
    correlationId: `w${index + 1}`,
    at: now - (messages - index) * apart,
  })),
})

const Imported = Schema.Struct({ id: Schema.String })

interface Walk {
  /** The frames where the row under the reader's eyes moved by something else than their scroll, with by how much. */
  readonly jumps: ReadonlyArray<string>
  readonly mostDrawn: number
  /** How often pages were let go or read again below the reader. */
  readonly changes: number
  readonly steps: number
}

/** Scrolls to one end of the thread in steps a reader could make, following one row across every frame. */
const walk = (page: Page, direction: -1 | 1) =>
  Effect.promise(() =>
    page.evaluate(async (direction): Promise<Walk> => {
      const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
      const column = document.getElementById('messages')
      if (scroller === null || column === null) throw new Error('the timeline drew no scroll box')
      const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      const later = () => document.querySelector('[data-part="timeline-later-reserve"]')?.getAttribute('data-later') ?? ''
      const rows = () => [...column.querySelectorAll<HTMLElement>('[data-message-id]')]
      const inPane = () => {
        const pane = scroller.getBoundingClientRect()
        return rows().find(row => row.getBoundingClientRect().bottom > pane.top + pane.height / 2)
      }
      const jumps: Array<string> = []
      let mostDrawn = 0
      let changes = 0
      let through = later()
      let steps = 0
      for (let still = 0; still < 40 && steps < 4_000; steps += 1) {
        const row = inPane()
        const top = row?.getBoundingClientRect().top ?? 0
        const before = scroller.scrollTop
        scroller.scrollTop += direction * 240
        const moved = scroller.scrollTop - before
        // As every scroll the page writes (`ScrollPlace`): the box is told at once. The browser tells of a write only in the
        // next frame, where it tells of a wheel, a finger, a key and the scrollbar before anything else can run.
        scroller.dispatchEvent(new Event('scroll'))
        // A range of fractional height lets the box go one pixel past its end, and the timeline puts it back.
        still = Math.abs(moved) < 2 ? still + 1 : 0
        for (let index = 0; index < 2; index += 1) {
          await frame()
          const now = later()
          if (now !== through) changes += 1
          through = now
          mostDrawn = Math.max(mostDrawn, rows().length)
          if (row === undefined) continue
          if (!row.isConnected) {
            jumps.push(`step ${steps}: the row under the reader was let go`)
            break
          }
          const off = row.getBoundingClientRect().top - (top - moved)
          if (Math.abs(off) > 2) {
            jumps.push(`step ${steps}: ${row.dataset.messageId ?? ''} off by ${off.toFixed(1)}`)
            break
          }
        }
      }
      return { jumps, mostDrawn, changes, steps }
    }, direction),
  )

/** Serves the pictures some frames after the page asked for them, as a slow server does. Answers how many it served. */
const latePictures = (page: Page) =>
  Effect.promise(async () => {
    const served = { count: 0 }
    await page.route('**/late-picture-*.png', async route => {
      await page.evaluate(async () => {
        for (let index = 0; index < 6; index += 1) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      })
      served.count += 1
      await route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="gray"/></svg>',
      })
    })
    return served
  })

const drawn = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const rows = [...document.querySelectorAll<HTMLElement>('#messages [data-message-id]')]
      const ids = rows.map(row => row.textContent.match(/Row (\d+)\./)?.[1] ?? '')
      const box = document.querySelector('[id^="thread-scroll"]')
      return {
        // The box counts up from its end: what the scroll range still holds under the last message drawn.
        below: (box?.getBoundingClientRect().bottom ?? Number.NaN) - (box?.scrollTop ?? 0) - (rows.at(-1)?.getBoundingClientRect().bottom ?? 0),
        count: ids.length,
        first: Number(ids[0]),
        last: Number(ids.at(-1)),
        top: box?.scrollTop ?? Number.NaN,
      }
    }),
  )

/** One answer kept back on its way to the page: `held` once the server gave it, let through after the page is told of `until`. */
interface HeldAnswer {
  readonly held: Promise<void>
  /** Resolves once the answer is passed on to the page. */
  readonly released: Promise<void>
  readonly until: string
  readonly markReleased: () => void
}

/** One sample per animation frame: the scroll position, the sent message's top in the pane, what stands under the column, and the first row drawn. */
interface Frame {
  readonly st: number
  readonly top: number | null
  readonly beneath: number | null
  readonly first: string | null
}

/** Starts sampling the scroller once per animation frame, from now until `stopFrames`. */
const recordFrames = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      // SAFETY: the test records frames on window through its own hook (recordFrames); the page has no typed field for it.
      const w = window as unknown as { __rec?: Array<unknown>; __recOn?: boolean }
      const sample = () => {
        const box = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
        if (box === null) return null
        const column = document.querySelector<HTMLElement>('[data-part="timeline-later-reserve"]')?.parentElement ?? null
        const rows = [...document.querySelectorAll<HTMLElement>('#messages [data-message-id]')]
        const sent = rows.find(node => node.textContent?.includes('Composer line one.'))
        return {
          st: Math.round(box.scrollTop),
          top: sent === undefined ? null : Math.round(sent.getBoundingClientRect().top - box.getBoundingClientRect().top),
          beneath: column === null ? null : box.getBoundingClientRect().bottom - box.scrollTop - column.getBoundingClientRect().bottom,
          first: rows[0]?.dataset.messageId ?? null,
        }
      }
      w.__rec = []
      w.__recOn = true
      const tick = () => {
        if (w.__recOn !== true) return
        const frame = sample()
        if (frame !== null) w.__rec?.push(frame)
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    }),
  )

/** The number of frames recorded so far. */
const markFrame = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      // SAFETY: the test records frames on window through its own hook (recordFrames); the page has no typed field for it.
      const w = window as unknown as { __rec?: Array<unknown> }
      return w.__rec?.length ?? 0
    }),
  )

/** Waits, frame by frame, until what stands under the column has grown by 20 px or more over `base` (or over its value when the wait starts). False when it never does. */
const waitForCard = (page: Page, base: number | null = null) =>
  Effect.promise(() =>
    page.evaluate(
      (fromBase: number | null) =>
        new Promise<boolean>(resolve => {
          // SAFETY: the test records frames on window through its own hook (recordFrames); the page has no typed field for it.
          const w = window as unknown as { __rec?: Array<Frame> }
          const last = () => w.__rec?.at(-1)?.beneath ?? null
          const start = fromBase ?? last()
          let frames = 0
          const check = () => {
            const now = last()
            if (start !== null && now !== null && now - start >= 20) return resolve(true)
            frames += 1
            if (frames >= 1200) return resolve(false)
            requestAnimationFrame(check)
          }
          requestAnimationFrame(check)
        }),
      base,
    ),
  )

const stopFrames = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      // SAFETY: the test records frames on window through its own hook (recordFrames); the page has no typed field for it.
      const w = window as unknown as { __rec?: Array<Frame>; __recOn?: boolean }
      w.__recOn = false
      return w.__rec ?? []
    }),
  )

/** How one thread went: where the text the reader reads sat, how far it moved, and when the card and the first row changed. */
interface Trace {
  readonly thread: number
  readonly baseline: number | null
  readonly last: number | null
  readonly shift: number
  readonly card: number | null
  readonly row: number | null
  readonly kind: 'together' | 'separate' | 'late'
}

/**
 * `from` is the frame count before the wheel. The baseline is the sent message's top in the first frame where the wheel
 * has taken the scroll up by 700 px or more. A thread is late when the wheel did not come before the card.
 */
const analyse = (rec: ReadonlyArray<Frame>, from: number, thread: number): Trace => {
  const startSt = rec[Math.max(from - 1, 0)]?.st ?? 0
  const wheel = rec.findIndex((frame, index) => index >= from && frame.st <= startSt - 700)
  const card = rec.findIndex(
    (frame, index) =>
      index > from && frame.beneath !== null && (rec[index - 1]?.beneath ?? null) !== null && frame.beneath - (rec[index - 1]?.beneath ?? 0) >= 20,
  )
  const changes = rec.flatMap((frame, index) => (index > from && frame.first !== rec[index - 1]?.first ? [index] : []))
  // The change of the first row nearest the card frame, so that the two numbers printed agree.
  const row = card === -1 ? -1 : changes.reduce((best, index) => (best === -1 || Math.abs(index - card) < Math.abs(best - card) ? index : best), -1)
  const baseline = wheel === -1 ? null : (rec[wheel]?.top ?? null)
  const late = wheel === -1 || card === -1 || wheel > card || baseline === null
  const shifts = late ? [] : rec.slice(wheel).flatMap(frame => (frame.top === null ? [] : [Math.abs(frame.top - baseline)]))
  const kind: Trace['kind'] = late ? 'late' : rec[card]?.first !== rec[card - 1]?.first ? 'together' : 'separate'
  return {
    thread,
    baseline,
    last: rec.at(-1)?.top ?? null,
    shift: shifts.length === 0 ? 0 : Math.max(...shifts),
    card: card === -1 ? null : card,
    row: row === -1 ? null : row,
    kind,
  }
}

/**
 * Keeps back the answers to the next pages of messages the page asks for, one for each text: the page is told of that
 * message first, then gets the page that was read before it. The order a busy server gives now and then.
 */
const heldPages = (page: Page) =>
  Effect.promise(async () => {
    const waiting: Array<HeldAnswer & { readonly isHeld: () => void }> = []
    await page.routeWebSocket(/.*/u, socket => {
      const server = socket.connectToServer()
      const asked = new Map<string, { readonly answer: HeldAnswer & { readonly isHeld: () => void }; readonly frames: Array<string | Buffer> }>()
      socket.onMessage(said => {
        for (const [, id = ''] of String(said).matchAll(/"id":"([^"]+)","operation":"messages\.list"/gu)) {
          const answer = waiting.shift()
          if (answer !== undefined) asked.set(id, { answer, frames: [] })
        }
        server.send(said)
      })
      server.onMessage(said => {
        const text = String(said)
        const own = [...asked].find(([id]) => text.includes(`"id":"${id}"`))
        if (own !== undefined) {
          own[1].frames.push(said)
          own[1].answer.isHeld()
          return
        }
        socket.send(said)
        for (const [id, { answer, frames }] of asked) {
          if (frames.length === 0 || !text.includes(answer.until)) continue
          asked.delete(id)
          answer.markReleased()
          for (const frame of frames) socket.send(frame)
        }
      })
    })
    await page.reload()
    return (until: string): HeldAnswer => {
      let isHeld = () => {}
      let markReleased = () => {}
      const held = new Promise<void>(resolve => (isHeld = resolve))
      const released = new Promise<void>(resolve => (markReleased = resolve))
      const answer = { held, released, until, isHeld, markReleased }
      waiting.push(answer)
      return answer
    }
  })

/** Text long enough to take more than a pane of the thread, so one message can push the grey blocks out of view. */
const longText = (name: string) => Array.from({ length: 30 }, (_, line) => `${name}, line ${line + 1}.`).join('\n\n')

/** The place of the row we are following, counted from the top of its pane. */
const placeOf = (page: Page, id: string) =>
  Effect.promise(() =>
    page.evaluate(id => {
      const box = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
      const row = [...document.querySelectorAll<HTMLElement>('#messages [data-message-id]')].find(node => node.dataset.messageId === id)
      if (box === null || row === undefined) throw new Error(`The reader's row ${id} is no longer in the pane`)
      return row.getBoundingClientRect().top - box.getBoundingClientRect().top
    }, id),
  )

/** The row the reader follows: the whole row in the pane, nearest its upper third. */
const pickRow = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const box = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
      if (box === null) throw new Error('No thread pane to follow')
      const pane = box.getBoundingClientRect()
      const wanted = pane.top + pane.height / 3
      let chosen: { readonly id: string; readonly distance: number } | null = null
      for (const node of document.querySelectorAll<HTMLElement>('#messages [data-message-id]')) {
        const rect = node.getBoundingClientRect()
        if (rect.top < pane.top + 20 || rect.bottom > pane.bottom - 20) continue
        const distance = Math.abs(rect.top - wanted)
        if (chosen === null || distance < chosen.distance) chosen = { id: node.dataset.messageId ?? '', distance }
      }
      if (!chosen?.id) throw new Error('No whole row in the pane to follow')
      return chosen.id
    }),
  )

/** Frames to let the drawing run, one at a time. */
const frames = (page: Page, count: number) =>
  Effect.promise(() =>
    page.evaluate(async count => {
      for (let index = 0; index < count; index += 1) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    }, count),
  )

/** Waits until the scroll position stays the same for 15 frames, then gives 20 more frames: the reader's scroll has rested. */
const settled = (page: Page, label: string) =>
  Effect.gen(function* () {
    const rested = yield* Effect.promise(() =>
      page.evaluate(async () => {
        const box = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
        let last = Number.NaN
        let still = 0
        for (let frame = 0; frame < 900 && still < 15; frame += 1) {
          await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
          const now = box?.scrollTop ?? Number.NaN
          still = now === last ? still + 1 : 0
          last = now
        }
        return still >= 15
      }),
    )
    assert.isTrue(rested, `${label}: the scroll never rested`)
    yield* frames(page, 20)
  })

/** Whether a grey block for later messages still stands in the pane. */
const greyInPane = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const box = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
      if (box === null) return false
      const pane = box.getBoundingClientRect()
      return [...document.querySelectorAll<HTMLElement>('[data-part="timeline-later-reserve"]')].some(node => {
        const rect = node.getBoundingClientRect()
        return rect.height > 0 && rect.bottom > pane.top && rect.top < pane.bottom
      })
    }),
  )

/** One wheel up over the middle of the pane, `px` pixels, the way a mouse wheel sends it. */
const wheelOver = (page: Page, px: number) =>
  Effect.promise(async () => {
    const pane = await page.locator('[id^="thread-scroll"]').boundingBox()
    if (pane === null) throw new Error('the thread pane has no box to wheel over')
    await page.mouse.move(pane.x + pane.width / 2, pane.y + pane.height / 2)
    await page.mouse.wheel(0, -px)
  })

/** Wheels up in steps of 200 px until no grey block of later messages stands in the pane: the px wheeled, or -1 if it never does. */
const wheelUntilGreyLeaves = (page: Page) =>
  Effect.gen(function* () {
    let wheeled = 0
    for (let turn = 0; turn < 30; turn += 1) {
      if (!(yield* greyInPane(page))) return wheeled
      yield* wheelOver(page, 200)
      wheeled += 200
    }

    return -1
  })

/**
 * The reader scrolls up in 40 px steps, one frame each, until `stop.wanted` is set: the loop ends after a whole step, so every
 * wheel sent is counted in `moved.px`. The caller sets `stop.wanted` and joins the fiber before it rests the scroll.
 */
const wheelWhile = (page: Page, moved: { px: number }) =>
  Effect.gen(function* () {
    const stop = { wanted: false }
    const wheeling = yield* Effect.forkChild(
      Effect.gen(function* () {
        while (!stop.wanted) {
          yield* wheelOver(page, 40)
          moved.px += 40
          yield* frames(page, 1)
        }
      }),
    )

    return { wheeling, stop }
  })

const scrollToTop = (page: Page) =>
  Effect.promise(() =>
    page.waitForFunction(
      newest => {
        const box = document.querySelector('[id^="thread-scroll"]')
        if (box === null) return false
        box.scrollTop = -1_000_000
        const text = Array.from(document.querySelectorAll('#messages [data-message-id]'), node => node.textContent ?? '')
        return text.some(said => said.includes('Row 1.')) && !text.some(said => said.includes(newest))
      },
      `Row ${messages}.`,
      { timeout: 30_000 },
    ),
  )

/** Waits for a row to be drawn; a timeout first logs where the reader stands and which rows are drawn, then fails. */
const attachedOrReport = (page: Page, text: string, label: string) =>
  Effect.promise(() => page.waitForSelector(`#messages [data-message-id]:has-text("${text}")`, { state: 'attached', timeout: 20_000 })).pipe(
    Effect.tapError(() =>
      Effect.gen(function* () {
        const drawn = yield* Effect.promise(() =>
          page.evaluate(() => {
            const box = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
            const rows = [...document.querySelectorAll<HTMLElement>('#messages [data-message-id]')].map(
              node => node.textContent?.match(/Row (\d+)\./)?.[1] ?? '',
            )
            return { scrollTop: box?.scrollTop ?? Number.NaN, first: rows.find(row => row !== '') ?? null, last: rows.findLast(row => row !== '') ?? null }
          }),
        )
        const grey = yield* greyInPane(page)
        yield* Console.log(`${label}: "${text}" never drew; ${JSON.stringify({ ...drawn, greyInPane: grey })}`)
      }),
    ),
  )

/**
 * The reader at the top of the thread: scrolled up, the answer to the newest end held, sent, then released; the answer to the
 * next send held too. Returns that held answer.
 */
const topWithHeld = (page: Page, send: (text: string) => Effect.Effect<unknown, unknown>) =>
  Effect.gen(function* () {
    const hold = yield* heldPages(page)
    yield* seeVisible(page, `#messages [data-message-id]:has-text("Row ${messages}.")`, 20_000)
    yield* scrollToTop(page)
    const newest = hold('First arrival')
    const next = hold('Second arrival')
    yield* Effect.promise(() => page.locator('[id^="to-bottom"]').click())
    yield* Effect.promise(() => newest.held)
    yield* send('First arrival')
    yield* Effect.promise(() => newest.released)
    yield* attachedOrReport(page, `Row ${messages}.`, 'newest')
    yield* Effect.promise(() => next.held)

    return next
  })

describe('web: a reader who scrolled away is left where they are', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'stoppedAt after: a reader who wheels up while a page is held keeps the row they follow when the answer comes in after the scroll',
      () =>
        Effect.gen(function* () {
          const { openAt, pageErrors, invoke } = yield* openSession('[]')
          const week = exported(Date.UTC(2026, 11, 23, 9), 'http://localhost')
          const { id } = Schema.decodeUnknownSync(Imported)(yield* invoke('threads.import', { document: week, asNew: true }))
          const page = yield* openAt(desktop, `/?panel=p1&view=thread&thread=${encodeURIComponent(id)}`, { serviceWorkers: 'block' })
          const next = yield* topWithHeld(page, text => invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: longText(text) }] }))
          yield* wheelUntilGreyLeaves(page)
          yield* settled(page, 'after: before the held answer')
          const row = yield* pickRow(page)
          const before = yield* placeOf(page, row)
          yield* invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: longText('Second arrival') }] })
          yield* Effect.promise(() => next.released)
          yield* attachedOrReport(page, 'First arrival, line 30.', 'after')
          yield* settled(page, 'after: after the held answer came in')
          const after = yield* placeOf(page, row)
          assert.isBelow(Math.abs(after - before), 3, `after: the row ${row} moved ${(after - before).toFixed(1)} px, the reader wheeled 0 px`)
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Boots the dev server and a browser, then opens a 400-message thread.
      300_000,
    )

    it.effect(
      'stoppedAt during: a reader who wheels up while the answer comes in keeps the row they follow by the px they wheeled',
      () =>
        Effect.gen(function* () {
          const { openAt, pageErrors, invoke } = yield* openSession('[]')
          const week = exported(Date.UTC(2026, 11, 23, 9), 'http://localhost')
          const { id } = Schema.decodeUnknownSync(Imported)(yield* invoke('threads.import', { document: week, asNew: true }))
          const page = yield* openAt(desktop, `/?panel=p1&view=thread&thread=${encodeURIComponent(id)}`, { serviceWorkers: 'block' })
          const next = yield* topWithHeld(page, text => invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: longText(text) }] }))
          yield* wheelUntilGreyLeaves(page)
          yield* settled(page, 'during: before the held answer')
          const row = yield* pickRow(page)
          const before = yield* placeOf(page, row)
          const moved = { px: 0 }
          const { wheeling, stop } = yield* wheelWhile(page, moved)
          yield* invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: longText('Second arrival') }] })
          yield* Effect.promise(() => next.released)
          yield* attachedOrReport(page, 'First arrival, line 30.', 'during')
          const releasedAt = moved.px
          while (moved.px < releasedAt + 200) yield* frames(page, 1)
          stop.wanted = true
          yield* Fiber.join(wheeling)
          yield* settled(page, 'during: after the held answer came in')
          const after = yield* placeOf(page, row)
          assert.isBelow(
            Math.abs(after - before - moved.px),
            3,
            `during: the row ${row} moved ${(after - before).toFixed(1)} px, the reader wheeled ${moved.px} px`,
          )
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      300_000,
    )

    it.effect(
      'a card that comes under the messages leaves the text a reader reads where it was, in every frame, on twelve fresh threads',
      () =>
        Effect.gen(function* () {
          const { openAt, invoke } = yield* openSession('[]')
          const week = exported(Date.UTC(2026, 11, 23, 9), 'http://localhost')
          const threads = 12
          const traces: Array<Trace> = []
          for (let thread = 1; thread <= threads; thread += 1) {
            const { id } = Schema.decodeUnknownSync(Imported)(yield* invoke('threads.import', { document: week, asNew: true }))
            const page = yield* openAt(desktop, `/?panel=p1&view=thread&thread=${encodeURIComponent(id)}`, { serviceWorkers: 'block' })
            yield* seeVisible(page, `#messages [data-message-id]:has-text("Row ${messages}.")`, 20_000)
            yield* wheelOver(page, 300)
            yield* settled(page, `thread ${thread}: scrolled up 300 px`)
            yield* recordFrames(page)
            yield* fill(page, '#message-draft', 'Composer line one.')
            yield* press(page, '#message-draft', 'Enter')
            yield* Effect.promise(() =>
              page.waitForSelector('#messages [data-message-id]:has-text("Composer line one.")', { state: 'attached', timeout: 20_000 }),
            )
            const from = yield* markFrame(page)
            yield* wheelOver(page, 800)
            yield* waitForCard(page)
            yield* settled(page, `thread ${thread}: the card came and the page rested`)
            const trace = analyse(yield* stopFrames(page), from, thread)
            traces.push(trace)
            yield* Console.log(
              `thread ${thread}: baseline ${String(trace.baseline)}, last top ${String(trace.last)}, largest shift ${trace.shift}, card frame ${String(trace.card)}, row frame ${String(trace.row)}, ${trace.kind}`,
            )
            yield* Effect.promise(() => page.close())
          }
          const counted = traces.filter(trace => trace.kind !== 'late')
          const together = counted.filter(trace => trace.kind === 'together').length
          const late = traces.length - counted.length
          const largest = Math.max(0, ...counted.map(trace => trace.shift))
          yield* Console.log(`totals: counted ${counted.length}, together ${together}, late ${late}; largest shift over counted ${largest} px`)
          assert.isBelow(largest, 3, `the text moved while the card came: largest shift over counted threads ${largest} px`)
          assert.isAtLeast(together, 3, `fewer than three threads had the card and the first row change in one frame: ${together}`)
          assert.isAtLeast(counted.length, 8, 'fewer than eight threads counted: the wheel came after the card in too many threads')
        }).pipe(Effect.scoped),
      900_000,
    )

    it.effect(
      'keeps the reader’s row still while far pages are let go and read again, on a desktop and a phone',
      () =>
        Effect.gen(function* () {
          const { open, openAt, pageErrors, invoke } = yield* openSession('[]')
          // The pictures come from the page's own origin, which the server only has once it runs.
          const first = yield* open({ name: 'desktop', width: 1280, height: 800 })
          const { origin } = new URL(first.url())
          yield* Effect.promise(() => first.close())
          const week = exported(Date.UTC(2026, 11, 23, 9), origin)
          const imported = Schema.decodeUnknownSync(Imported)(yield* invoke('threads.import', { document: week, asNew: true }))
          const walked = Effect.fnUntraced(function* (viewport: Viewport) {
            const page = yield* openAt(viewport, `/?panel=p1&view=thread&thread=${encodeURIComponent(imported.id)}`, { serviceWorkers: 'block' })
            const pictures = yield* latePictures(page)
            const newest = `#messages [data-message-id]:has-text("Row ${messages}.")`
            yield* seeVisible(page, newest, 20_000)

            // A press in the newest message leaves the focus there, and the pages between are let go all the same.
            const focused = yield* Effect.promise(() =>
              page.evaluate(() => {
                const button = [...document.querySelectorAll<HTMLElement>('#messages button')].at(-1)
                button?.focus({ preventScroll: true })
                return button !== undefined && document.activeElement === button
              }),
            )
            assert.isTrue(focused, 'a button of the newest message holds the focus')
            const up = yield* walk(page, -1)
            yield* Console.log(`${viewport.name} up: ${JSON.stringify({ ...up, jumps: up.jumps.slice(0, 5) })}`)
            assert.deepStrictEqual(up.jumps, [], `${viewport.name}: scrolling up`)
            assert.isAbove(pictures.count, 0, 'pictures arrived late on the way')
            assert.isAbove(up.changes, 0, 'pages below the reader were let go')
            assert.isAtMost(up.mostDrawn, windowLimit + 80)
            const oldest = yield* drawn(page)
            assert.strictEqual(oldest.first, 1, 'the first message is reached')
            // More than 100 messages are let go by now: once the scroll rests, less than a screen of grey stands for them.
            assert.isBelow(oldest.below, viewport.height, 'the space of the messages let go is cut')

            // A selection holds what it spans: Copy takes the same text after a read as before it.
            const selected = yield* Effect.promise(() =>
              page.evaluate(() => {
                const row = document.querySelector('#messages [data-message-id]')
                if (row !== null) getSelection()?.selectAllChildren(row)
                return getSelection()?.toString() ?? ''
              }),
            )
            assert.include(selected, 'Row 1.')
            yield* Effect.promise(() => page.evaluate(() => getSelection()?.removeAllRanges()))

            // The button skips the pages between: the newest message is in the pane at once.
            yield* Effect.promise(() => page.locator('[id^="to-bottom"]').click())
            yield* seeVisible(page, newest, 20_000)
            assert.isAbove((yield* drawn(page)).top, -1)
            yield* walk(page, -1)
            const down = yield* walk(page, 1)
            yield* Console.log(`${viewport.name} down: ${JSON.stringify({ ...down, jumps: down.jumps.slice(0, 5) })}`)
            assert.deepStrictEqual(down.jumps, [], `${viewport.name}: scrolling back down`)
            assert.isAtMost(down.mostDrawn, windowLimit + 80)
            const back = yield* drawn(page)
            assert.strictEqual(back.last, messages, 'the newest message is reached')
            assert.isAbove(back.top, -1, 'and the box rests at its end')
            assert.isAtMost(back.top, 0, 'exactly: past it the browser stops following')

            return { name: viewport.name, page }
          })
          const pages = yield* Effect.forEach(viewports, walked, { concurrency: 'unbounded' })

          // Back at the end, the reader follows it again: a message arriving below stays in view.
          const text = Array.from({ length: 12 }, (_, line) => `Arrived, line ${line + 1}.`).join('\n\n')
          yield* invoke('messages.send', { thread: imported.id, parts: [{ _tag: 'Text', text }] })
          for (const { name, page } of pages) {
            yield* seeVisible(page, '#messages [data-message-id]:has-text("Arrived, line 1.")', 20_000)
            assert.isAbove((yield* drawn(page)).top, -1, `${name}: the box follows the end`)
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium once, then walks a 400-message thread frame by frame, three times per viewport (side by side).
      240_000,
    )

    it.effect(
      '“Back to the newest message” reaches messages that arrive while the pages up to them are read',
      () =>
        Effect.gen(function* () {
          const { openAt, pageErrors, invoke } = yield* openSession('[]')
          const week = exported(Date.UTC(2026, 11, 23, 9), 'http://localhost')
          for (const viewport of viewports) {
            const { id } = Schema.decodeUnknownSync(Imported)(yield* invoke('threads.import', { document: week, asNew: true }))
            const page = yield* openAt(viewport, `/?panel=p1&view=thread&thread=${encodeURIComponent(id)}`, { serviceWorkers: 'block' })
            const hold = yield* heldPages(page)
            yield* seeVisible(page, `#messages [data-message-id]:has-text("Row ${messages}.")`, 20_000)
            yield* Effect.promise(() =>
              page.waitForFunction(
                newest => {
                  const box = document.querySelector('[id^="thread-scroll"]')
                  if (box === null) return false
                  box.scrollTop = -1_000_000
                  const text = Array.from(document.querySelectorAll('#messages [data-message-id]'), node => node.textContent ?? '')
                  return text.some(said => said.includes('Row 1.')) && !text.some(said => said.includes(newest))
                },
                `Row ${messages}.`,
                { timeout: 30_000 },
              ),
            )

            // Taller than what the pane shows of the grey rows: as it is drawn, they leave the pane without a scroll of the reader.
            const said = (name: string) => Array.from({ length: 30 }, (_, line) => `${name}, line ${line + 1}.`).join('\n\n')
            const send = (name: string) => invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: said(name) }] })
            const newest = hold('First arrival')
            const next = hold('Second arrival')
            yield* Effect.promise(() => page.locator('[id^="to-bottom"]').click())
            yield* Effect.promise(() => newest.held)
            yield* send('First arrival')
            yield* Effect.promise(() => next.held)
            yield* send('Second arrival')

            yield* seeVisible(page, '#messages [data-message-id]:has-text("Second arrival, line 30.")', 20_000)
            yield* Effect.promise(() =>
              page.waitForFunction(() => Math.abs(document.querySelector('[id^="thread-scroll"]')?.scrollTop ?? 99) <= 1, undefined, { timeout: 5_000 }),
            )
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium once, then opens a 400-message thread twice.
      120_000,
    )
  })
})
