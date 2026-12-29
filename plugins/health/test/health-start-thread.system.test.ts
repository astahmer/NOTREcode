import { assert, describe, it } from '@effect/vitest'
import { desktop, phone, platform, servedSession, shootInto, waitStep } from '@notrecode/web-plugin/testing'
import type { Page, WebSocketRoute } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * Settings › Health on a real `notre serve` with the real doctor: one invented failure (`health.report`) makes a row,
 * and the doctor's health check warns about it. On the desktop (1280x800) the row's Start a thread opens a new thread
 * whose composer holds the text, sends nothing, and keeps the text through a reload; Open thread then finds that same
 * thread. The doctor's warning check starts a thread too, and its second press finds the same one. A passing check
 * offers no thread. On the phone (390x844) the start button is at least 44 px tall and the page does not scroll sideways.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/health/artifacts/health-start-{after,running}-{1280,390}.png`.
 */

const problem = 'a model call was not recorded'
const row = `usage.record|${problem}`
const rowStart = `[data-health-action="start-thread"][data-thread-target="row:${row}"]`
const rowOpen = `[data-health-action="open-thread"][data-thread-target="row:${row}"]`
const checkStart = '[data-health-action="start-thread"][data-thread-target="check:health"]'
const checkOpen = '[data-health-action="open-thread"][data-thread-target="check:health"]'
const field = '#message-draft'
const rowText = `A background job failed in NOTREcode: ${problem}.`

const Threads = Schema.fromJsonString(Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String })) }))
const Messages = Schema.fromJsonString(Schema.Struct({ messages: Schema.Array(Schema.Unknown) }))
const Runs = Schema.fromJsonString(Schema.Array(Schema.Unknown))

const connected = (page: Page) =>
  waitStep({ page, step: 'a connected page', locator: page.locator('#connection[data-status="connected"]'), state: 'attached', timeout: 60_000 })

/** The doctor's requests are held while `held.holding` is set, so the page shows Running doctor… for as long as a picture needs. */
type Hold = { holding: boolean; held: Array<string | Buffer>; server: { send: (message: string | Buffer) => void } | undefined }

const holdDoctor = (page: Page) =>
  Effect.promise(async () => {
    const hold: Hold = { holding: false, held: [], server: undefined }
    await page.routeWebSocket(
      () => true,
      ws => {
        if (ws.protocols().includes('vite-hmr')) {
          ws.connectToServer()
          return
        }
        const server: WebSocketRoute = ws.connectToServer()
        hold.server = server
        ws.onMessage(message => {
          if (hold.holding && message.toString().includes('"installation.doctor"')) {
            hold.held.push(message)
            return
          }
          server.send(message)
        })
      },
    )
    return hold
  })

const release = (hold: Hold) =>
  Effect.sync(() => {
    hold.holding = false
    for (const message of hold.held.splice(0)) hold.server?.send(message)
  })

/**
 * Settings › Health from a link, the way the owner reaches it: a fresh read of the section. A miss names the call that
 * made it and what the page showed instead: the section's text, the section it drew, the selected row and the page errors.
 */
const openHealth = (page: Page, step: string, pageErrors: ReadonlyArray<string>, phone = false) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.goto(`${new URL(page.url()).origin}/?settings=plugin:health`))
    yield* connected(page)
    // On a phone a deep link shows the section list; the owner's path is to tap the Health row, so the test does that too.
    if (phone) yield* Effect.promise(() => page.locator('[data-settings-section="plugin:health"]').click())
    const selector = '[data-health-action], [data-action="doctor"]'
    const attached = yield* Effect.promise(() =>
      page
        .locator(selector)
        .first()
        .waitFor({ state: 'attached', timeout: 30_000 })
        .then(
          () => true,
          () => false,
        ),
    )
    if (attached) return
    const shown = yield* Effect.promise(() =>
      page.evaluate(() => ({
        text: document.querySelector<HTMLElement>('#settings-section-panel')?.innerText ?? 'no #settings-section-panel',
        section: document.querySelector('[data-settings-section]')?.getAttribute('data-settings-section') ?? 'none',
        selected:
          document.querySelector('[data-settings-section-tab][aria-selected="true"], [data-settings-section-tab][aria-current="true"]')?.textContent?.trim() ??
          'none',
      })),
    )
    throw new Error(
      `${step}: the Health section is not attached (url ${page.url()}); panel text ${JSON.stringify(shown.text.slice(0, 400))}; data-settings-section ${shown.section}; selected row ${shown.selected}; page errors ${JSON.stringify(pageErrors)}`,
    )
  })

/** Run doctor, and the page shows what the doctor answered. */
const runDoctor = (page: Page) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator('[data-action="doctor"]').click())
    yield* waitStep({
      page,
      step: 'the doctor answer',
      locator: page.locator('[data-doctor-ran], [data-doctor-checks]').first(),
      state: 'attached',
      timeout: 60_000,
    })
  })

/** Opens the row's fold when it is shut, so its thread button can be pressed. */
const openRow = (page: Page) =>
  Effect.gen(function* () {
    const opened = yield* Effect.promise(() => page.locator(`[data-health="${row}"]`).getAttribute('data-open'))
    if (opened !== 'true') yield* Effect.promise(() => page.locator(`[data-health-toggle="${row}"]`).click())
  })

/** After a press: the thread's composer shows, or the start's failure does. A miss names what the page showed. */
const threadOrFailure = (page: Page, step: string) =>
  Effect.promise(async () => {
    const shown = await page
      .waitForFunction(() => document.querySelector('#message-draft') !== null || document.querySelector('[id^="health-start-error"]') !== null, undefined, {
        timeout: 60_000,
      })
      .then(
        () => true,
        () => false,
      )
    if (shown && (await page.locator('#message-draft').count()) > 0) return
    const failure = await page.locator('[id^="health-start-error"]').allInnerTexts()
    const starting = await page.getByText('Starting…', { exact: true }).count()
    const seen = await page
      .locator(`[data-health="${row}"]`)
      .innerText()
      .catch(() => 'no row')
    const panels = await page.evaluate(() => ({
      tabs: [...document.querySelectorAll('[id^="wb-tab-"]')].map(tab => tab.id + ':' + (tab.textContent ?? '').slice(0, 40)),
      composers: document.querySelectorAll('#message-draft').length,
      threadViews: document.querySelectorAll('[id^="thread-scroll"]').length,
      starts: [...document.querySelectorAll('[data-health-action]')].map(
        button => button.getAttribute('data-thread-target') + '=' + (button.textContent ?? ''),
      ),
    }))
    throw new Error(
      `${step}: no thread opened (url ${page.url()}); start alert ${JSON.stringify(failure)}; buttons saying Starting…: ${starting}; row ${JSON.stringify(seen)}; page ${JSON.stringify(panels)}`,
    )
  })

/**
 * Every doctor check row lies within the Doctor section's width, and so does its status label: a long line in a row wraps
 * inside it, it never pushes the row or its Warning label past the edge where nobody can see them. The page-level scroll
 * check cannot catch this, because a clipped row does not scroll the page.
 */
const doctorRowsFit = (page: Page, step: string) =>
  Effect.promise(async () => {
    const rows = await page.evaluate(() => {
      const section = document.querySelector('[data-doctor]')?.getBoundingClientRect()
      const within = (inner: DOMRect, outer: DOMRect | undefined) => outer !== undefined && inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5
      // The visible box a label can be seen in: its nearest ancestor that clips its content.
      const clipper = (element: Element): Element | undefined => {
        for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
          const style = getComputedStyle(parent)
          if (style.overflowX !== 'visible' || style.overflowY !== 'visible') return parent
        }
        return undefined
      }
      return [...document.querySelectorAll('[data-doctor-check]')].map(row => {
        const label = row.querySelector('[data-doctor-status]')
        return {
          check: row.getAttribute('data-doctor-check') ?? '',
          rowFits: within(row.getBoundingClientRect(), section),
          // A hint's code and its copy block wrap or scroll inside the section; they never run past its edge.
          codeFits: [...row.querySelectorAll('code, [data-copy-hint]')].every(
            each => each.getClientRects().length === 0 || within(each.getBoundingClientRect(), section),
          ),
          labelFits: label !== null && within(label.getBoundingClientRect(), clipper(label)?.getBoundingClientRect() ?? section),
          rowRight: Math.round(row.getBoundingClientRect().right),
          sectionRight: section === undefined ? null : Math.round(section.right),
        }
      })
    })
    assert.isAbove(rows.length, 0, `${step}: the doctor shows no check row`)
    assert.deepStrictEqual(
      rows.filter(each => !each.rowFits || !each.labelFits || !each.codeFits),
      [],
      `${step}: a doctor row, its Warning label or its command is wider than the Doctor section, or cut off at its right edge`,
    )
  })

/** The thread the page has open, read from its address. */
const openedThread = (page: Page) => Effect.sync(() => new URL(page.url()).searchParams.get('thread'))

/** The composer's text: it is a value element (`#message-draft` has no `inputValue`), read as its `value`. */
const composerText = (page: Page) => Effect.promise(() => page.locator(field).evaluate(found => ('value' in found ? String(found.value) : '')))

const composerHolds = (page: Page, fragment: string, step: string) =>
  Effect.promise(() =>
    page
      .waitForFunction(
        ([selector, expected]) => {
          const found = document.querySelector(selector ?? '')
          return found !== null && 'value' in found && String(found.value).includes(expected)
        },
        [field, fragment] as const,
        { timeout: 30_000 },
      )
      .catch(() => {
        throw new Error(`${step}: the composer does not hold ${JSON.stringify(fragment)}`)
      }),
  )

describe('web: Settings › Health starts a thread with its message written, and sends nothing', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a failing row and a warning check open a thread whose composer holds the text, sent by nobody',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession({
            plugins: { drafts: { enabled: true, config: {} } },
            // The installation's owner may call `health.report`, which `server.expose` does not offer to a paired person.
            mintedOwner: true,
          })
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
          const threadCount = Effect.map(call('owner', 'threads.list', {}), listed => Schema.decodeUnknownSync(Threads)(listed).threads.length)
          const messagesIn = (thread: string) =>
            Effect.map(call('owner', 'messages.list', { thread }), listed => Schema.decodeUnknownSync(Messages)(listed).messages.length)
          // The runs of one thread, from the same read a person's Runs panel makes: a started thread runs nothing.
          const runsIn = (threadId: string) => Effect.map(call('owner', 'runs.list', { threadId }), listed => Schema.decodeUnknownSync(Runs)(listed).length)

          const page = yield* open(desktop, 'Ada desktop')
          const hold = yield* holdDoctor(page)
          const link = yield* loginLink('owner')
          yield* Effect.promise(() => page.goto(link))
          yield* connected(page)

          // Before any failure the doctor's health check passes, so no check offers a thread.
          yield* openHealth(page, 'the Health section before any failure', pageErrors)
          yield* runDoctor(page)
          assert.strictEqual(yield* Effect.promise(() => page.locator(checkStart).count()), 0, 'a passing check offers no thread')

          // One invented failure: the row, and a doctor warning for it.
          yield* call('owner', 'health.report', { source: 'usage.record', problem, hint: 'Check the database with `notre doctor`.' })
          yield* openHealth(page, 'the Health section after the failure', pageErrors)
          yield* runDoctor(page)
          yield* waitStep({ page, step: 'the failing row', locator: page.locator(`[data-health="${row}"]`), state: 'visible' })
          yield* waitStep({ page, step: 'the warning check', locator: page.locator(checkStart), state: 'visible' })
          yield* doctorRowsFit(page, 'the doctor on the desktop')
          yield* shoot(page, 'health-start-after-1280.png')

          // Start a thread on the row: a new thread, its composer holds the text, and nothing is sent.
          yield* openRow(page)
          yield* waitStep({ page, step: 'Start a thread on the row', locator: page.locator(rowStart), state: 'visible' })
          yield* Effect.promise(() => page.locator(rowStart).click())
          yield* threadOrFailure(page, 'Start a thread on the row')
          yield* waitStep({ page, step: 'the thread opened', locator: page.locator(field), state: 'visible', timeout: 60_000 })
          yield* composerHolds(page, rowText, 'the row thread')
          const rowThread = (yield* openedThread(page)) ?? ''
          assert.include(yield* composerText(page), rowText, 'the composer names the failure')
          assert.strictEqual(yield* messagesIn(rowThread), 0, 'the started thread has no message')
          assert.strictEqual(yield* runsIn(rowThread), 0, 'no run was started for the thread')
          assert.strictEqual(yield* threadCount, 1, 'one thread was made')

          // A reload keeps the text in the box.
          yield* Effect.promise(() => page.reload())
          yield* connected(page)
          yield* waitStep({ page, step: 'the composer after a reload', locator: page.locator(field), state: 'visible', timeout: 60_000 })
          assert.include(yield* composerText(page), rowText, 'the text is still in the box after a reload')

          // Open thread on the row finds that same thread, with the text still there and no message.
          yield* openHealth(page, 'the Health section after the reload', pageErrors)
          yield* runDoctor(page)
          yield* openRow(page)
          yield* waitStep({ page, step: 'Open thread on the row', locator: page.locator(rowOpen), state: 'visible' })
          yield* Effect.promise(() => page.locator(rowOpen).click())
          yield* waitStep({ page, step: 'the same thread', locator: page.locator(field), state: 'visible', timeout: 60_000 })
          assert.strictEqual(yield* openedThread(page), rowThread, 'Open thread opens the thread the row started')
          assert.include(yield* composerText(page), rowText)
          assert.strictEqual(yield* messagesIn(rowThread), 0, 'still no message')
          assert.strictEqual(yield* threadCount, 1, 'still one thread')

          // The warning check starts a thread of its own; its second press finds that one.
          yield* openHealth(page, 'the Health section before the check start', pageErrors)
          yield* runDoctor(page)
          yield* waitStep({ page, step: 'Start a thread on the check', locator: page.locator(checkStart), state: 'visible' })
          yield* Effect.promise(() => page.locator(checkStart).click())
          yield* threadOrFailure(page, 'Start a thread on the check')
          yield* waitStep({ page, step: 'the check thread opened', locator: page.locator(field), state: 'visible', timeout: 60_000 })
          const checkThread = (yield* openedThread(page)) ?? ''
          assert.notStrictEqual(checkThread, rowThread, 'the check gets a thread of its own')
          assert.include(yield* composerText(page), 'The NOTREcode doctor reports a warning:')
          yield* openHealth(page, 'the Health section before the check thread opens again', pageErrors)
          yield* runDoctor(page)
          yield* waitStep({ page, step: 'Open thread on the check', locator: page.locator(checkOpen), state: 'visible' })
          yield* Effect.promise(() => page.locator(checkOpen).click())
          yield* waitStep({ page, step: 'the same check thread', locator: page.locator(field), state: 'visible', timeout: 60_000 })
          assert.strictEqual(yield* openedThread(page), checkThread, 'the second press finds the same thread')
          assert.strictEqual(yield* threadCount, 2, 'one thread per failure and per check')

          // The phone: the start button is a touch target, the page does not scroll sideways, and the running state is pictured.
          const phoneView = yield* open(phone, 'Ada phone')
          const phoneHold = yield* holdDoctor(phoneView)
          const phoneLink = yield* loginLink('owner')
          yield* Effect.promise(() => phoneView.goto(phoneLink))
          yield* connected(phoneView)
          yield* openHealth(phoneView, 'the Health section on the phone', pageErrors, true)
          yield* runDoctor(phoneView)
          yield* waitStep({ page: phoneView, step: 'the failing row on the phone', locator: phoneView.locator(`[data-health="${row}"]`), state: 'visible' })
          const sideways = yield* Effect.promise(() =>
            phoneView.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
          )
          assert.strictEqual(sideways.scroll, sideways.client, 'the phone page does not scroll sideways')
          yield* doctorRowsFit(phoneView, 'the doctor on the phone')
          const box = yield* Effect.promise(() => phoneView.locator(checkOpen).boundingBox())
          assert.isAtLeast(box?.height ?? 0, 44, 'the thread button is a 44 px touch target')
          yield* shoot(phoneView, 'health-start-after-390.png')

          // The running state: the doctor's request is held, so the button and the status line show it until release.
          const previousReport = (view: Page) => Effect.promise(() => view.locator('[data-doctor-ran], [data-doctor-checks]').allInnerTexts())
          const phoneReport = yield* previousReport(phoneView)
          assert.lengthOf(phoneReport, 2)
          phoneHold.holding = true
          yield* Effect.promise(() => phoneView.locator('[data-action="doctor"]').click())
          yield* waitStep({
            page: phoneView,
            step: 'Running doctor on the phone',
            locator: phoneView.locator('[data-action="doctor"]', { hasText: 'Running doctor' }),
            state: 'visible',
          })
          assert.deepStrictEqual(yield* previousReport(phoneView), phoneReport)
          yield* shoot(phoneView, 'health-start-running-390.png')
          yield* release(phoneHold)

          yield* openHealth(page, 'the Health section before the desktop doctor run', pageErrors)
          yield* runDoctor(page)
          const desktopReport = yield* previousReport(page)
          assert.lengthOf(desktopReport, 2)
          hold.holding = true
          yield* Effect.promise(() => page.locator('[data-action="doctor"]').click())
          yield* waitStep({
            page,
            step: 'Running doctor on the desktop',
            locator: page.locator('[data-action="doctor"]', { hasText: 'Running doctor' }),
            state: 'visible',
          })
          assert.deepStrictEqual(yield* previousReport(page), desktopReport)
          yield* shoot(page, 'health-start-running-1280.png')
          yield* release(hold)

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // A real `notre serve` with the real doctor, two browser contexts and their reloads.
      300_000,
    )
  })
})
