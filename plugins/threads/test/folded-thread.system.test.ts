import { assert, describe, it } from '@effect/vitest'
import type { Page, WebSocketRoute } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { fill, modKey, openSession, platform, pressKey, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Owner 2026-12-23: opening a thread loads what is visible and the summaries, not the whole text of what is folded. The
 * page receives a long agent report and a long tool output as their first lines and size; the rest arrives when the
 * reader opens the row, copies it or searches the thread, and each of those still finds the whole text.
 *
 * Screenshots under `plugins/threads/artifacts/folded-thread/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const human = { id: 'local', kind: 'human', installation: null } as const
const agent = { id: 'agent', kind: 'agent', installation: null } as const

/** The name the pictures show for the person: a session left to itself takes the login of the machine that runs the test. */
const person = 'Sam'

/** Words that sit past the first lines, so only the whole text holds them. */
const inReport = 'lighthouse'
const inOutput = 'harbour'

const report = Array.from({ length: 40 }, (_, line) =>
  line === 30 ? `Finding ${line}: the ${inReport} test is slow.` : `Finding ${line}: this file reads its settings twice and can read them once.`,
).join('\n')
const mail = `Message 0a1b2c3d from reviewer:\n\n${report}\n\nAnswer it with agents_send { "replyTo": "0a1b2c3d" }.`
const output = Array.from({ length: 200 }, (_, line) => (line === 150 ? `row ${line} ${inOutput}` : `row ${line} of the file, as it was read`)).join('\n')

/** A `threads.export` document: a question, a call with its long output, an answer, then another agent's long report. */
const exported = (now: number) => {
  const message = (seq: number, author: typeof human | typeof agent, parts: ReadonlyArray<Schema.Json>) => ({
    id: `m${seq}`,
    thread: 'folded',
    seq,
    parts,
    author,
    onBehalfOf: null,
    correlationId: `c${seq}`,
    at: now - (10 - seq) * 60_000,
  })
  return {
    format: 'notrecode.threads.export',
    version: 1,
    exportedAt: now,
    thread: {
      id: 'folded',
      title: 'A thread with folded rows',
      project: null,
      createdBy: human,
      createdAt: now - 600_000,
      updatedAt: now,
      archivedAt: null,
      forkedFrom: null,
      importedFrom: null,
    },
    messages: [
      message(1, human, [{ _tag: 'Text', text: 'Read the notes and tell me what you find. '.repeat(60) + 'End of paragraph.' }]),
      message(2, agent, [{ _tag: 'ToolCall', callId: 'call-1', tool: 'fs.read', input: { path: 'notes.txt' } }]),
      message(3, agent, [{ _tag: 'ToolResult', callId: 'call-1', output: { content: output }, isError: false }]),
      message(4, agent, [{ _tag: 'Text', text: 'The notes list two hundred rows.' }]),
      message(5, agent, [{ _tag: 'Text', text: mail }]),
    ],
  }
}

/** The long thread of the jump: each turn a question, a call with its long output, and a long report. */
const longTurns = 120
const perTurn = 4

const mailId = (turn: number) => `a${String(turn).padStart(7, '0')}`

/** A `threads.export` document whose turns are twelve minutes apart, so the rail draws marks over a whole day. */
const longThread = (now: number) => {
  const document = exported(now)
  const start = now - longTurns * 12 * 60_000

  return {
    ...document,
    thread: { ...document.thread, id: 'folded-long', title: 'A long thread with folded rows', createdAt: start },
    messages: Array.from({ length: longTurns }, (_, index) => {
      const turn = index + 1
      const callId = `call-${turn}`
      const message = (place: number, author: typeof human | typeof agent, parts: ReadonlyArray<Schema.Json>) => ({
        id: `long-${turn}-${place}`,
        thread: 'folded-long',
        seq: index * perTurn + place,
        parts,
        author,
        onBehalfOf: null,
        correlationId: `long-${turn}`,
        at: start + index * 12 * 60_000 + place * 1000,
      })
      return [
        message(1, human, [{ _tag: 'Text', text: `Question ${turn}: what did the reviewer find?` }]),
        message(2, agent, [{ _tag: 'ToolCall', callId, tool: 'fs.read', input: { path: 'notes.txt' } }]),
        message(3, agent, [{ _tag: 'ToolResult', callId, output: { content: output }, isError: false }]),
        message(4, agent, [{ _tag: 'Text', text: mail.replaceAll('0a1b2c3d', mailId(turn)) }]),
      ]
    }).flat(),
  }
}

/** Where the turn holding `words` sits in the pane once it has kept its place for ten frames; `held` is false when it never did. */
const settled = (page: Page, turn: number) =>
  Effect.promise(() =>
    page.evaluate(
      async ({ wanted, above }) => {
        const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
        const read = () => {
          const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
          const row = [...(scroller?.querySelectorAll<HTMLElement>('[data-turn="user"]') ?? [])].find(each => each.textContent?.includes(wanted))
          if (scroller === null || row === undefined) return { top: Number.NaN, height: 0, layout: () => null }
          const pane = scroller.getBoundingClientRect()
          const target = row.getBoundingClientRect()
          // The timeline centers the message. The assertion tracks the user turn inside it.
          const layout = () => {
            const message = row.closest('[data-message-id]')?.getBoundingClientRect()
            const report = scroller.querySelector(`[data-mail="${above}"]`)?.getBoundingClientRect()
            return {
              scrollTop: scroller.scrollTop,
              contentTop: target.top - pane.top + scroller.scrollTop,
              paneHeight: pane.height,
              messageHeight: message?.height,
              centerError: message && message.top + message.height / 2 - pane.top - pane.height / 2,
              turnInset: message && target.top - message.top,
              reportHeight: report?.height,
              gapAfterReport: report && target.top - report.bottom,
            }
          }
          return { top: Math.round(target.top - pane.top), height: Math.round(pane.height), layout }
        }
        let kept = 0
        let last = read()
        for (let attempt = 0; attempt < 240 && kept < 10; attempt += 1) {
          await frame()
          const next = read()
          kept = next.top >= 0 && next.top < next.height && Math.abs(next.top - last.top) <= 1 ? kept + 1 : 0
          last = next
        }

        return { ...last, layout: last.layout(), held: kept >= 10 }
      },
      { wanted: `Question ${turn}:`, above: mailId(turn - 1) },
    ),
  )

const Imported = Schema.Struct({ id: Schema.String })

const Named = Schema.Struct({ name: Schema.String })

const reportRow = '#messages [data-mail="0a1b2c3d"]'

/** Every word the server sent this page, to say what arrived before a row was opened. */
const recorded = (page: Page) =>
  Effect.gen(function* () {
    const received: Array<string> = []
    // Let the first read of the report reach the real store past the end of the thread.
    // The retry reads its actual position. Hold that first read until we have checked the preview.
    const release = Promise.withResolvers<void>()
    let first = true
    yield* Effect.promise(() =>
      page.routeWebSocket(
        () => true,
        (ws: WebSocketRoute) => {
          const server = ws.connectToServer()
          ws.onMessage(async message => {
            const raw = message.toString()
            if (first && raw.includes('"messages.list"') && raw.includes('"cursor":4,') && raw.includes('"limit":1')) {
              first = false
              await release.promise
              server.send(raw.replace('"cursor":4,', '"cursor":99,'))
            } else server.send(message)
          })
          server.onMessage(message => {
            if (!ws.protocols().includes('vite-hmr')) received.push(message.toString())
            ws.send(message)
          })
        },
      ),
    )

    return { arrived: (word: string) => received.some(frame => frame.includes(word)), release: release.resolve }
  })

describe('web: a thread opens with its long rows folded, and reads the rest when asked', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opening, copying and searching reach the whole text; the first load carries none of it',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const artifacts = path.resolve(import.meta.dirname, '..', 'artifacts')
          yield* fs.makeDirectory(path.join(artifacts, 'folded-thread'), { recursive: true })
          const { open, paths, pageErrors, invoke } = yield* openSession(JSON.stringify([{ text: ['Hi.'] }]), { artifacts, env: { USER: person } })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            // oxlint-disable-next-line notrecode/no-wall-clock-in-tests, no-restricted-properties -- runs inside the page, where WallClock is not loaded; the clock the server dates the thread by
            const now = yield* Effect.promise(() => page.evaluate(() => Date.now()))
            const { id } = Schema.decodeUnknownSync(Imported)(yield* invoke('threads.import', { document: exported(now), asNew: true }))
            const address = `${page.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(id)}`
            const visit = Effect.gen(function* () {
              yield* Effect.promise(() => page.goto(address))
              yield* seeVisible(page, reportRow, 15_000)
            })
            yield* Effect.promise(() => page.context().grantPermissions(['clipboard-read', 'clipboard-write']))
            const { arrived, release } = yield* recorded(page)

            yield* visit
            yield* seeVisible(page, viewport.name === 'phone' ? '[data-route-sheet-trigger][aria-label^="No model"]' : '[data-route-chip="unknown"]', 15_000)
            const exportedText = JSON.stringify(yield* invoke('threads.export', { threadId: id }))
            assert.include(exportedText, inReport)
            assert.include(exportedText, inOutput)
            assert.isFalse(arrived(inReport), 'the first load leaves the end of a folded report on the server')
            assert.isFalse(arrived(inOutput), 'the first load leaves the end of a tool output on the server')
            yield* paths.shoot(page, `folded-thread/${viewport.name}-01-folded.png`)

            const lines = page.locator(`${reportRow} [data-part="message-lines"]`)
            assert.strictEqual(yield* Effect.promise(() => lines.innerText()), 'Show all 40 lines')
            yield* Effect.promise(() => lines.click())
            const preview = page.locator(`${reportRow} [data-part="message-folded"]`)
            const top = () => Effect.promise(() => preview.evaluate(element => element.getBoundingClientRect().top))
            yield* Effect.promise(() => page.locator(`${reportRow} [aria-busy="true"]`).first().waitFor({ timeout: 15_000 }))
            const before = yield* top()
            assert.include(yield* Effect.promise(() => preview.innerText()), 'Finding 0')
            yield* paths.shoot(page, `folded-thread/${viewport.name}-after-wait.png`)
            release()
            const retry = page.locator(`${reportRow} [data-part="retry-rest"]`)
            yield* Effect.promise(() => retry.waitFor({ timeout: 15_000 }))
            assert.include(yield* Effect.promise(() => preview.innerText()), 'Finding 0')
            yield* paths.shoot(page, `folded-thread/${viewport.name}-after-miss.png`)
            assert.isAtMost(Math.abs((yield* top()) - before), 1)
            yield* Effect.promise(() => retry.click())
            yield* Effect.promise(() => page.locator(reportRow, { hasText: inReport }).waitFor({ timeout: 15_000 }))
            assert.isFalse(arrived(inOutput), 'opening one row reads that row alone')
            yield* paths.shoot(page, `folded-thread/${viewport.name}-02-opened.png`)

            // A reload folds the row again: the copy below has only the first lines to start from.
            yield* visit
            yield* Effect.promise(() => page.locator(reportRow).hover())
            yield* Effect.promise(() => page.locator(`${reportRow} [data-part="copy-message"]`).click())
            yield* Effect.promise(() => page.locator(`${reportRow} [data-part="copy-message"][aria-label="Copied"]`).waitFor({ timeout: 15_000 }))
            assert.include(yield* Effect.promise(() => page.evaluate(() => navigator.clipboard.readText())), inReport, 'a copy holds the whole report')

            yield* visit
            yield* Effect.promise(() => page.locator('#messages [data-call="call-1"] [data-part="tool-head"]').click())
            yield* Effect.promise(() => page.locator('#messages [data-call="call-1"]', { hasText: inOutput }).waitFor({ timeout: 15_000 }))

            yield* visit
            assert.strictEqual(yield* Effect.promise(() => page.locator('#messages').getByText(inOutput).count()), 0, 'a reload folds the tool row again')
            yield* pressKey(page, `${modKey}+f`)
            const find = (word: string) =>
              Effect.gen(function* () {
                yield* fill(page, '[data-find-input]', word)
                yield* Effect.promise(() => page.locator('[data-find-count]', { hasText: /1/u }).waitFor({ timeout: 15_000 }))
                yield* pressKey(page, 'Enter')
                yield* Effect.promise(() => page.locator('#messages').getByText(word).first().waitFor({ state: 'visible', timeout: 15_000 }))
              })
            yield* find(inReport)
            // What tools printed is outside the bar's first scope, folded or not.
            yield* Effect.promise(() => page.locator('[data-find-scope="all"]').click())
            yield* find(inOutput)
            yield* Effect.promise(() =>
              page.waitForFunction(() => {
                const row = document.querySelector('#messages [data-call="call-1"]')?.getBoundingClientRect()
                const middle = row === undefined ? -1 : (row.top + row.bottom) / 2
                return middle > 0 && middle < innerHeight
              }),
            )
            yield* paths.shoot(page, `folded-thread/${viewport.name}-03-found.png`)
            yield* visit
            const paragraph = page.locator('#messages [data-turn="user"]', { hasText: 'End of paragraph.' })
            const toggle = paragraph.locator('[data-part="message-lines"]')
            yield* Effect.promise(() => paragraph.locator('[data-part="message-folded"]').waitFor())
            yield* Effect.promise(() => toggle.click())
            yield* Effect.promise(() => paragraph.locator('[data-part="message-text"]').waitFor())
            assert.strictEqual(yield* Effect.promise(() => toggle.innerText()), 'Show less')
            yield* Effect.promise(() => toggle.click())
            yield* Effect.promise(() => paragraph.locator('[data-part="message-folded"]').waitFor())
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: the dev server and Chromium boot once, then the thread is opened eight times over two viewports.
      240_000,
    )

    it.effect(
      'a jump from the rail lands on a turn whose neighbours are folded, and the turn stays in place while they are read',
      () =>
        Effect.gen(function* () {
          const artifacts = `${import.meta.dirname}/../artifacts`
          const { openAt, paths, pageErrors, invoke } = yield* openSession('[]', { artifacts, env: { USER: person } })
          const imported = Schema.decodeUnknownSync(Imported)(
            yield* invoke('threads.import', { document: longThread(Date.UTC(2026, 11, 21, 9, 30)), asNew: true }),
          )
          // The page may write this name above the person's messages, so the pictures below hold the one this test gave.
          assert.strictEqual(Schema.decodeUnknownSync(Named)(yield* invoke('participants.get', { participant: human.id })).name, person)
          for (const viewport of viewports) {
            const page = yield* openAt(viewport, `/?panel=p1&view=thread&thread=${encodeURIComponent(imported.id)}`)
            yield* seeVisible(page, `#messages [data-mail="${mailId(longTurns)}"]`, 20_000)
            yield* seeVisible(page, '[data-part="turn-rail"] [data-turn-seq="1"]', 20_000)
            // A mark in the first half of the thread, with a folded report above its turn as well as below it.
            const seq = yield* Effect.promise(() =>
              page.evaluate(() => {
                const marks = [...document.querySelectorAll<HTMLElement>('[data-part="turn-rail"] [data-turn-seq]')]
                return marks[Math.max(1, Math.floor(marks.length / 3))]?.dataset['turnSeq'] ?? ''
              }),
            )
            const turn = (Number(seq) - 1) / perTurn + 1
            assert.isTrue(Number.isInteger(turn) && turn > 1 && turn < longTurns / 2, `the mark is a turn far up (seq ${seq})`)
            const target = `#messages [data-turn="user"]:has-text("Question ${turn}:")`
            assert.strictEqual(yield* Effect.promise(() => page.locator(target).count()), 0, 'the page has not loaded the turn yet')

            yield* Effect.promise(() => page.locator(`[data-part="turn-rail"] [data-turn-seq="${seq}"]`).click())
            yield* seeVisible(page, target, 20_000)
            const landed = yield* settled(page, turn)
            const layouts = [landed.layout]
            assert.isTrue(landed.held, `the jump lands on the turn and holds (top ${landed.top} of ${landed.height})`)
            yield* paths.shoot(page, `folded-thread/${viewport.name}-04-jumped.png`)

            // Above the turn, then below it. The click is sent to the button itself: a pointer would scroll to it first.
            for (const neighbour of [turn - 1, turn]) {
              const row = `#messages [data-mail="${mailId(neighbour)}"]`
              assert.strictEqual(yield* Effect.promise(() => page.locator(row, { hasText: inReport }).count()), 0, `report ${neighbour} arrives folded`)
              yield* Effect.promise(() => page.locator(`${row} [data-part="message-lines"]`).dispatchEvent('click'))
              yield* Effect.promise(() => page.locator(row, { hasText: inReport }).waitFor({ state: 'attached', timeout: 15_000 }))
              const after = yield* settled(page, turn)
              layouts.push(after.layout)
              assert.isTrue(after.held, `the turn is in view after report ${neighbour} was read (top ${after.top} of ${after.height})`)
              assert.isAtMost(Math.abs(after.top - landed.top), 2, `reading report ${neighbour} moved the turn from ${landed.top} to ${after.top}`)
            }
            yield* paths.shoot(page, `folded-thread/${viewport.name}-05-neighbours-read.png`)

            // The newest turn, then back: both reports are still open, so their text arrives around the turn with nobody pressing them.
            yield* Effect.promise(() => page.locator('[data-part="turn-rail"] [data-turn-seq]').last().click())
            yield* Effect.promise(() => page.locator(target).waitFor({ state: 'detached', timeout: 20_000 }))
            yield* Effect.promise(() => page.locator(`[data-part="turn-rail"] [data-turn-seq="${seq}"]`).click())
            for (const neighbour of [turn - 1, turn])
              yield* Effect.promise(() =>
                page.locator(`#messages [data-mail="${mailId(neighbour)}"]`, { hasText: inReport }).waitFor({ state: 'attached', timeout: 20_000 }),
              )
            const back = yield* settled(page, turn)
            const evidence = JSON.stringify({
              viewport: viewport.name,
              turn,
              first: layouts[0],
              aboveOpen: layouts[1],
              bothOpen: layouts[2],
              back: back.layout,
            })
            assert.isTrue(back.held, `a jump back lands on the turn with both reports open (top ${back.top} of ${back.height})`)
            assert.isAtMost(Math.abs(back.top - landed.top), 2, `the jump back put the turn at ${back.top}, not ${landed.top}. ${evidence}`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: a second dev server and Chromium boot, and a thread of 480 long messages imported and jumped through twice.
      240_000,
    )
  })
})
