import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import {
  desktop,
  DevSession,
  fill,
  notreCli,
  pageCaller,
  modKey,
  phone,
  platform,
  press,
  SessionLayer,
  seeAttached,
  seeVisible,
  shootInto,
  type Viewport,
} from '@notrecode/web-testing'
import { door, showThread } from './fixtures/boxes.ts'

/**
 * The stack above the composer scrolls inside a fifth of the window (owner round 17), but a question the run waits on may
 * take up to two fifths, so it stays readable without scrolling (lead decision 2026-12-04). It sits
 * right over the message box: the thread's own agent asks it here (`questions.ask`), which parks its run.
 * Screenshots under `apps/web/artifacts/composer-dock/` with `NOTRECODE_SCREENSHOTS=1`.
 *
 * The same box holds an approval whose call is long (a `shell.run` of a whole script): its answers stay on the glass
 * without the person scrolling the box, and what is cut says so. Only a real browser lays that out, hence here.
 * Screenshots under `apps/web/artifacts/approval-answers/`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** A command whose first line alone wraps most of a card, and whose nine more lines wait behind its preview. */
const longCommand = [
  `set -euo pipefail; for dir in ${Array.from({ length: 12 }, (_, index) => `src/module-${String(index)}`).join(' ')}; do echo "$dir"; done`,
  ...Array.from({ length: 9 }, (_, index) => `echo "step ${String(index + 2)} of a command longer than one card"`),
].join('\n')

/** One line as an agent writes it for a release: flags and paths over several lines of a card. */
const releaseCommand =
  'docker buildx build --platform linux/amd64,linux/arm64 --file deploy/api/Dockerfile --build-arg NODE_VERSION=24.4.1 --build-arg GIT_SHA=8f31c2ab --cache-from type=registry,ref=registry.example.com/api:cache --tag registry.example.com/api:2.18.0 --push .'

const prompt = 'Ask me before you ship'

/** One file, one dev process: the question this file asks, and the two shell calls whose approval it reads. */
const script = JSON.stringify([
  {
    match: prompt,
    toolCalls: [
      {
        name: 'questions_ask',
        params: { questions: [{ question: 'Ship the release?', options: [{ label: 'Yes' }, { label: 'No' }], allowCustom: true }] },
      },
    ],
  },
  { match: prompt, text: ['Noted the answer.'] },
  { match: 'Run the long one', text: ['Running the long one.'], toolCalls: [{ id: 'long', name: 'shell_run', params: { command: longCommand } }] },
  { match: 'Run the short one', text: ['Running the short one.'], toolCalls: [{ id: 'short', name: 'shell_run', params: { command: 'echo hi' } }] },
  // The low-window and keyboard cases: one long call each, matched on the viewport's name (`at phone"` ends the quoted message).
  ...['desktop-low', 'phone-low', 'android-508', 'phone'].map(name => ({
    match: `at ${name}"`,
    text: [`Running the long one at ${name}.`],
    toolCalls: [{ id: 'long', name: 'shell_run', params: { command: longCommand } }],
  })),
  {
    match: 'Run the three',
    text: ['Running the three.'],
    toolCalls: [
      { id: 'one', name: 'shell_run', params: { command: 'pnpm install --frozen-lockfile' } },
      { id: 'two', name: 'shell_run', params: { command: 'pnpm run build\necho "built"' } },
      { id: 'three', name: 'shell_run', params: { command: 'rm -rf dist/cache' } },
    ],
  },
  {
    match: 'Run the release',
    text: ['Preparing the release.'],
    toolCalls: [
      { id: 'image', name: 'shell_run', params: { command: releaseCommand } },
      { id: 'tests', name: 'shell_run', params: { command: 'pnpm exec vitest run packages/api --reporter=dot' } },
      { id: 'clean', name: 'shell_run', params: { command: 'rm -rf dist/cache' } },
    ],
  },
])

/** One dev process and Chromium for both stories of this box (`system-boots`). */
const session = SessionLayer({ script }).pipe(Layer.provide(platform))

const Created = Schema.Struct({ id: Schema.String })
const CreatedThread = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

/** An element's top and bottom edge on the glass. */
interface Edge {
  readonly top: number
  readonly bottom: number
  readonly height: number
}

/** What an approval card's boxes say: what each box keeps out of sight, and where its answers and its cut sit. */
interface Boxes {
  readonly card: Edge | null
  readonly box: Edge | null
  readonly body: Edge | null
  readonly answers: Edge | null
  /** The message box the composer keeps under the request box: the card must end above its top edge. */
  readonly draft: Edge | null
  /** The whole message box: the field and the row of buttons under it. */
  readonly composer: Edge | null
  /** Where the glass ends for the page: the phone's tab bar while it shows, else the window's foot. */
  readonly floor: number
  /** The request box holds part of itself out of sight: the person must scroll it to answer. */
  readonly boxKeeps: boolean
  /** The card's own copy is longer than its room, so the card scrolls it, not the box. */
  readonly bodyKeeps: boolean
  readonly cutShown: boolean
  /** The title's height and one line of it: two lines is what a card whose block reads the command allows itself. */
  readonly title: number
  readonly line: number
  /** The grey block under the title, and whether any of it is inside the card's visible part. */
  readonly block: Edge | null
  readonly window: number
}

const look = (page: Page) =>
  Effect.promise(() =>
    page.evaluate((): Boxes => {
      const edge = (node: Element | null): Edge | null => {
        if (node === null) return null
        const rect = node.getBoundingClientRect()
        return { top: rect.top, bottom: rect.bottom, height: rect.height }
      }
      const card = document.querySelector<HTMLElement>('#approval')
      const box = card?.closest<HTMLElement>('[data-part="thread-request"]') ?? null
      const body = card?.querySelector<HTMLElement>('[data-part="approval-body"]') ?? null
      const cut = card?.querySelector<HTMLElement>('[data-part="approval-cut"]') ?? null
      return {
        card: edge(card),
        box: edge(box),
        body: edge(body),
        answers: edge(card?.querySelector<HTMLElement>('#approval-actions') ?? null),
        draft: edge(document.querySelector<HTMLElement>('#message-draft')),
        composer: edge(document.querySelector<HTMLElement>('#message-draft')?.closest('form') ?? null),
        floor: Math.min(
          window.innerHeight,
          ...[document.querySelector<HTMLElement>('#phone-nav')]
            .filter(nav => nav !== null && nav.getClientRects().length > 0)
            .map(nav => nav!.getBoundingClientRect().top),
        ),
        boxKeeps: box !== null && box.scrollHeight > box.clientHeight + 1,
        bodyKeeps: body !== null && body.scrollHeight > body.clientHeight + 1,
        cutShown: cut !== null && getComputedStyle(cut).visibility !== 'hidden',
        title: card?.querySelector<HTMLElement>('#approval-title')?.getBoundingClientRect().height ?? 0,
        line: Number.parseFloat(getComputedStyle(card?.querySelector<HTMLElement>('#approval-title') ?? document.body).lineHeight) || 0,
        block: edge(card?.querySelector<HTMLElement>('#approval-preview') ?? null),
        window: window.innerHeight,
      }
    }),
  )

/** Every call of the card is on the page: the card can be drawn a moment before the last call arrives. */
const callsLoaded = (page: Page) =>
  Effect.promise(() => page.locator('#approval-calls').filter({ hasNotText: 'is not loaded on this page yet' }).waitFor({ timeout: 30_000 }))

/** The last listed call, which deletes: what its row says, and whether the whole row is inside the part that shows. */
const deletingRow = (page: Page) =>
  Effect.promise(() =>
    page.locator('#approval').evaluate(card => {
      const row = card.querySelector<HTMLElement>('[data-part="approval-call"]:last-child')
      const body = card.querySelector('[data-part="approval-body"]')
      if (row === null || body === null) return { text: '', inSight: false }
      const [mine, room] = [row.getBoundingClientRect(), body.getBoundingClientRect()]
      return { text: row.innerText, inSight: mine.top >= room.top - 1 && mine.bottom <= room.bottom + 1 }
    }),
  )

/**
 * What a keyboard finds inside the card: the copy takes the focus (a scroller is no Tab stop of a browser's own, and
 * Safari never makes one), shows its ring, Page Down moves it, and Tab goes on to the answers, in that order. The card's
 * own ⌘/Ctrl+Enter is proved after the pictures, since it answers the run.
 */
const keyboardInside = (page: Page) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator('#approval [data-part="approval-body"]').focus())
    const focus = yield* Effect.promise(() =>
      page.evaluate(() => {
        // SAFETY: `document.activeElement` is the element this page just focused, and a document always has a body.
        const node = document.activeElement as HTMLElement | null
        if (node === null) return null
        const style = getComputedStyle(node)
        return { part: node.getAttribute('data-part'), label: node.getAttribute('aria-label'), ring: `${style.outlineStyle} ${style.outlineWidth}` }
      }),
    )
    yield* Effect.promise(() => page.keyboard.press('PageDown'))
    // Chromium animates a key's scroll over a few frames, so the move is read once it lands, not at the press.
    const scrolled = yield* Effect.promise(() =>
      page
        .waitForFunction(
          () => {
            const body = document.querySelector<HTMLElement>('#approval [data-part="approval-body"]')
            return body !== null && body.scrollTop > 0
          },
          undefined,
          { timeout: 2_000 },
        )
        .then(() => true)
        .catch(() => false),
    )
    // Focused again: a repaint of the run may cost a node its focus, and what this proves is the order, not the paint.
    // The card's own copy holds Tab stops of its own (the toggle over the lines it hides), so Tab leaves the copy only
    // once every one of them is behind: each stop the person meets before an answer is named as copy.
    yield* Effect.promise(() => page.locator('#approval [data-part="approval-body"]').focus())
    const stops: Array<string> = []
    for (let step = 0; step < 6 && !stops.some(one => one.startsWith('answers:')); step += 1) {
      yield* Effect.promise(() => page.keyboard.press('Tab'))
      stops.push(
        yield* Effect.promise(() =>
          page.evaluate(() => {
            // SAFETY: as above: a focused element or the document's body, both elements.
            const node = document.activeElement as HTMLElement | null
            if (node === null) return 'nowhere'
            if (node.closest('#approval-actions') !== null) return `answers:${node.id}`
            if (node.closest('#approval [data-part="approval-body"]') !== null) return `copy:${node.tagName.toLowerCase()}`
            return `elsewhere:${node.tagName.toLowerCase()}`
          }),
        ),
      )
    }

    return { focus, scrolled, stops }
  })

/**
 * Whether this page's fade reaches `shown` within a few frames: a box reports the scroll state of the frame after the one
 * it moved in, so a read taken at the scroll itself still says what it said before.
 */
const cutSettles = (page: Page, shown: boolean) =>
  Effect.promise(() =>
    page
      .waitForFunction(
        wanted => {
          const cut = document.querySelector('#approval [data-part="approval-cut"]')
          return cut !== null && (getComputedStyle(cut).visibility !== 'hidden') === wanted
        },
        shown,
        { timeout: 3_000 },
      )
      .then(() => true)
      .catch(() => false),
  )

describe('web: the composer makes room for a request waiting on a person', () => {
  // One dev process and Chromium for both stories (`system-boots`): each test opens its own pages.
  it.layer(session, { excludeTestServices: true, timeout: '240 seconds' })(it => {
    it.effect(
      'an open question takes up to 40 % of the window, not the stack’s 20 %',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors, home } = yield* DevSession
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1') {
            const fs = yield* FileSystem.FileSystem
            const path = yield* Path.Path
            yield* fs.makeDirectory(path.join(paths.artifacts, 'composer-dock'), { recursive: true })
          }
          yield* notreCli(home, ['config', 'set', 'agent-loop.agents', JSON.stringify([{ id: 'default', tools: ['questions.ask'] }])])
          const setup = yield* open(viewports[0]!)
          const call = yield* pageCaller(setup)
          const created = yield* call('threads.create', { title: 'Dock question scratch thread' })
          const thread = Schema.decodeUnknownSync(Created)(created.body).id
          yield* Effect.promise(() => setup.close())

          let asked = false
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* Effect.promise(() => page.goto(`${page.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(thread)}`))
            const panel = `[data-thread-panel="${thread}"]`
            if (!asked) {
              yield* fill(page, `${panel} #message-draft`, prompt)
              yield* press(page, `${panel} #message-draft`, 'Enter')
              asked = true
            }
            const row = `${panel} [data-part="composer-dock"] [data-question="open"][data-dock-approval]`
            yield* seeVisible(page, row, 30_000)
            const cap = yield* Effect.promise(() =>
              page.evaluate(selector => {
                const dock = document.querySelector(selector)?.closest<HTMLElement>('[data-part="composer-dock"]')
                return dock === null || dock === undefined ? Number.NaN : Number.parseFloat(globalThis.getComputedStyle(dock).maxHeight)
              }, row),
            )
            assert.isAbove(cap, viewport.height * 0.2 + 1, `a row waiting on a person lifts the 20 % cap (${cap} of ${viewport.height})`)
            assert.isAtMost(cap, viewport.height * 0.4 + 1, `the stack still takes at most 40 % (${cap} of ${viewport.height})`)
            yield* paths.shoot(page, `composer-dock/${viewport.name}-01-open-question.png`)
          }
          assert.deepStrictEqual(pageErrors, [])
        }),
      // Justified: two viewports of one page.
      120_000,
    )

    it.effect(
      'a card too long for its box scrolls its own copy and keeps Reject and Allow once on the glass, at 1280 and at 390, in light and in dark',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { home, open, pageErrors } = yield* DevSession
          yield* notreCli(home, ['config', 'set', 'agent-loop.agents', JSON.stringify([{ id: 'default', tools: ['shell.run'] }])])
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts', 'approval-answers') })

          const page = yield* open(desktop)
          const call = yield* door(page)
          const created = (title: string) =>
            call('threads.create', { title }).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(CreatedThread)),
              Effect.map(answer => answer.id),
            )
          const long = yield* created('Long command')
          const short = yield* created('Short command')
          /** A step that gives up says what the page read. */
          const sayPage = (target: Page, step: string) =>
            Effect.tapCause(() =>
              Effect.flatMap(
                Effect.promise(() => target.locator('body').innerText()),
                seen => Effect.logError(`${step}: ${seen.slice(-1_500)}`),
              ),
            )
          /** Opens `thread` and asks the words its agent answers with the call: the run then parks on its approval. */
          const ask = (target: Page, thread: string, words: string) =>
            Effect.gen(function* () {
              yield* showThread(target, thread)
              yield* fill(target, '#message-draft', words)
              yield* press(target, '#message-draft', 'Enter')
              yield* seeVisible(target, '#approval #approve', 30_000).pipe(sayPage(target, `no card for "${words}"`))
            })
          /** Opens the thread a page already asked: its run is still parked, so its card is there to read. */
          const shows = (target: Page, thread: string) =>
            Effect.gen(function* () {
              yield* showThread(target, thread).pipe(sayPage(target, 'the thread did not open'))
              yield* seeVisible(target, '#approval #approve', 30_000)
            })

          yield* ask(page, long, 'Run the long one')
          const desktopLong = yield* look(page)
          yield* shoot(page, 'desktop-light-01-long.webp')
          const keyboard = yield* keyboardInside(page)
          yield* ask(page, short, 'Run the short one')
          const desktopShort = yield* look(page)
          yield* shoot(page, 'desktop-light-03-short.webp')

          const three = yield* created('Three commands')
          yield* ask(page, three, 'Run the three')
          yield* seeVisible(page, '#approval-calls')
          yield* callsLoaded(page)
          const together = yield* Effect.promise(() => page.locator('#approval [data-part="approval-call"]').allInnerTexts())
          yield* shoot(page, 'desktop-light-06-several.webp')

          const release = yield* created('Release commands')
          yield* ask(page, release, 'Run the release')
          yield* callsLoaded(page)
          const releaseOnDesktop = yield* deletingRow(page)
          yield* shoot(page, 'desktop-light-08-several-long.webp')

          const small = yield* open(phone)
          yield* shows(small, three)
          yield* seeVisible(small, '#approval-calls')
          yield* callsLoaded(small)
          const effectsOnPhone = yield* Effect.promise(() =>
            small.locator('#approval').evaluate(card => {
              const line = card.querySelector('#approval-effects')
              const body = card.querySelector('[data-part="approval-body"]')
              if (line === null || body === null) return { text: '', clear: false }
              return { text: line.textContent, clear: line.getBoundingClientRect().bottom <= body.getBoundingClientRect().top }
            }),
          )
          const threeOnPhone = yield* deletingRow(small)
          yield* shoot(small, 'phone-light-07-several.webp')
          yield* shows(small, release)
          yield* callsLoaded(small)
          const releaseOnPhone = yield* deletingRow(small)
          yield* shoot(small, 'phone-light-09-several-long.webp')
          yield* shows(small, long)
          // Scrolled by hand to its end: the fade leaves once nothing more waits under it.
          const cutAtStart = yield* cutSettles(small, true)
          yield* Effect.promise(() =>
            small.evaluate(() => {
              const body = document.querySelector<HTMLElement>('#approval [data-part="approval-body"]')
              if (body !== null) body.scrollTop = body.scrollHeight
            }),
          )
          const cutLeftAtEnd = yield* cutSettles(small, false)
          yield* Effect.promise(() =>
            small.evaluate(() => {
              const body = document.querySelector<HTMLElement>('#approval [data-part="approval-body"]')
              if (body !== null) body.scrollTop = 0
            }),
          )
          yield* cutSettles(small, true)
          const phoneLong = yield* look(small)
          yield* shoot(small, 'phone-light-04-long.webp')
          yield* shows(small, short)
          const phoneShort = yield* look(small)
          yield* shoot(small, 'phone-light-05-short.webp')

          // The dark one last: the scheme is kept, so the page reads it back on its next load.
          yield* shows(page, long)
          yield* Effect.promise(() => page.locator('#theme-switch').click())
          yield* seeAttached(page, '#theme-switch[data-theme-mode="light"][data-theme-saved="true"]')
          yield* Effect.promise(() => page.locator('#theme-switch').click())
          yield* seeAttached(page, '#theme-switch[data-theme-mode="dark"][data-theme-saved="true"]')
          yield* seeAttached(page, 'html[data-scheme="dark"]')
          const desktopDark = yield* look(page)
          yield* shoot(page, 'desktop-dark-02-long.webp')

          // The card's own key answers from inside the copy it scrolls, as it does from anywhere in the card.
          yield* shows(page, short)
          const answeredFromCopy = yield* Effect.promise(async () => {
            await page.locator('#approval [data-part="approval-body"]').focus()
            await page.keyboard.press(`${modKey}+Enter`)
            // The answer went through: the card it was given on is gone, whatever the call then did.
            await page.locator('#approval').waitFor({ state: 'detached', timeout: 30_000 })
            return true
          })

          const longs: ReadonlyArray<readonly [string, Boxes]> = [
            ['at 1280 in light', desktopLong],
            ['at 1280 in dark', desktopDark],
            ['at 390', phoneLong],
          ]
          for (const [where, seen] of longs) {
            assert.isNotNull(seen.card, `the card is drawn ${where}`)
            assert.isFalse(seen.boxKeeps, `the box over the composer keeps nothing out of sight ${where}`)
            assert.isTrue(seen.bodyKeeps, `the card scrolls its own copy ${where}`)
            assert.isNotNull(seen.answers, `the answers are drawn ${where}`)
            assert.isNotNull(seen.body, `the scrolling part is drawn ${where}`)
            if (seen.card === null || seen.box === null || seen.body === null || seen.answers === null) continue
            assert.isAtMost(
              seen.answers.bottom,
              seen.box.bottom + 1,
              `Reject and Allow once are on the glass ${where} (${seen.answers.bottom} of ${seen.box.bottom})`,
            )
            assert.isAtLeast(seen.answers.top, seen.body.bottom - 1, `the answers sit under the cut copy, never over it ${where}`)
            assert.isAtLeast(seen.card.top, -1, `the card starts on the glass ${where}`)
            assert.isAtMost(seen.card.bottom, seen.window + 1, `the card ends on the glass ${where}`)
            assert.isNotNull(seen.draft, `the message box is drawn ${where}`)
            if (seen.draft === null) continue
            assert.isAtMost(
              seen.card.bottom,
              seen.draft.top + 1,
              `the card does not cover the message box ${where} (card ends ${seen.card.bottom}, box starts ${seen.draft.top}, window ${seen.window})`,
            )
            assert.isAtMost(seen.draft.bottom, seen.window + 1, `the message box is whole on the glass ${where}`)
            assert.isTrue(seen.cutShown, `the cut copy says so ${where}`)
            // The command reads twice: the title keeps two lines, and the block under it holds the rest whole.
            assert.isAtMost(seen.title, seen.line * 2 + 2, `the title keeps to two lines ${where} (${seen.title} of ${seen.line} a line)`)
            assert.isNotNull(seen.block, `the block under the title reads the command ${where}`)
            if (seen.block === null) continue
            assert.isBelow(seen.block.top, seen.body.bottom - 1, `and part of it is on the glass ${where}`)
          }
          assert.match(effectsOnPhone.text ?? '', /^Deletes files: 1 \(call 3\) · /u, 'what one call does beyond the others reads first, by its number')
          assert.isTrue(effectsOnPhone.clear, 'and stays above the calls that scroll, covering none of them')
          for (const [where, row] of [
            ['three commands at 390', threeOnPhone],
            ['a long command at 1280', releaseOnDesktop],
            ['a long command at 390', releaseOnPhone],
          ] as const) {
            assert.match(row.text, /^3\s*rm -rf dist\/cache\s*Deletes files$/u, `the deleting call keeps its number: ${where}`)
            assert.isTrue(row.inSight, `and is on the glass before anyone scrolls: ${where}`)
          }
          assert.strictEqual(together.length, 3, 'one card reads the three commands of one step')
          for (const [index, command] of ['pnpm install', 'pnpm run build', 'rm -rf dist/cache'].entries()) assert.include(together[index], command)
          assert.strictEqual(keyboard.focus?.part, 'approval-body', 'the copy the card scrolls takes the focus')
          assert.strictEqual(keyboard.focus?.label, 'What this asks to do', 'and says what it is')
          assert.match(keyboard.focus?.ring ?? '', /solid 2px/u, 'with the focus ring drawn inside its edge')
          assert.isTrue(keyboard.scrolled, 'Page Down moves the copy')
          assert.isTrue(
            keyboard.stops.every(one => !one.startsWith('elsewhere:')),
            `Tab never leaves the card before an answer (${keyboard.stops.join(' ')})`,
          )
          assert.include(keyboard.stops, 'answers:reject', `and reaches the first answer from it (${keyboard.stops.join(' ')})`)
          assert.isTrue(answeredFromCopy, '⌘/Ctrl+Enter from inside the copy still allows once')
          assert.isTrue(cutAtStart, 'the phone card shows the fade while more waits under it')
          assert.isTrue(cutLeftAtEnd, 'and drops it once its end is reached')

          for (const [where, seen] of [
            ['at 1280', desktopShort],
            ['at 390', phoneShort],
          ] as const) {
            assert.isNotNull(seen.card, `the short card is drawn ${where}`)
            if (seen.card === null || seen.box === null || seen.answers === null) continue
            assert.isFalse(seen.boxKeeps, `a short card needs no scrolling of its box ${where}`)
            assert.isFalse(seen.bodyKeeps, `a short card shows everything ${where}`)
            assert.isFalse(seen.cutShown, `and draws no edge ${where}`)
            assert.isAtMost(seen.answers.bottom, seen.card.bottom + 1, `its answers sit at the foot of the card ${where}`)
          }

          assert.deepStrictEqual(pageErrors, [])
        }),
      // Justified: two sizes, a scheme switch and two parked runs of one session.
      180_000,
    )

    it.effect(
      'a long card on a window 600 px high, and on a phone with the keyboard up, keeps its answers and the message box in sight',
      () =>
        Effect.gen(function* () {
          const { home, open, paths, pageErrors } = yield* DevSession
          yield* notreCli(home, ['config', 'set', 'agent-loop.agents', JSON.stringify([{ id: 'default', tools: ['shell.run'] }])])
          const first = yield* open(desktop)
          const call = yield* door(first)
          // The iPhone keyboard keeps the page at 844 and sets `--app-height` to the visible 508 px; the Android one shrinks the page to 508.
          const keyboardUp = 508
          const cases: ReadonlyArray<{ readonly where: string; readonly viewport: Viewport; readonly keyboard: number | null }> = [
            { where: 'at 1280 on a window 600 high', viewport: { name: 'desktop-low', width: 1280, height: 600 }, keyboard: null },
            { where: 'at 390 on a window 600 high', viewport: { name: 'phone-low', width: 390, height: 600, touch: true }, keyboard: null },
            {
              where: 'at 390 with the Android keyboard, a window 508 high',
              viewport: { name: 'android-508', width: 390, height: 508, touch: true },
              keyboard: null,
            },
            { where: 'at 390 with the iPhone keyboard up over 844', viewport: phone, keyboard: keyboardUp },
          ]
          for (const item of cases) {
            const thread = yield* call('threads.create', { title: `Long card ${item.viewport.name}` }).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(CreatedThread)),
              Effect.map(answer => answer.id),
            )
            const page = yield* open(item.viewport)
            yield* showThread(page, thread)
            // Each case has its own scripted turn (the `at <name>"` match): the file's one `Run the long one` turn is spent above.
            yield* fill(page, '#message-draft', `Work the card at ${item.viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeVisible(page, '#approval #approve', 30_000)
            // The soft keyboard as the shell sees it (`theme-boot.js`): `data-keyboard` and `--app-height` = the visible height.
            if (item.keyboard !== null) {
              const height = item.keyboard
              yield* Effect.promise(() =>
                page.evaluate(px => {
                  const root = document.documentElement
                  root.dataset.keyboard = ''
                  root.style.setProperty('--app-height', `${String(px)}px`)
                }, height),
              )
            }
            const visible = item.keyboard ?? item.viewport.height
            const seen = yield* look(page)
            yield* paths.shoot(page, `approval-answers/${item.viewport.name}-long.png`)
            assert.isNotNull(seen.card, `the card is drawn ${item.where}`)
            assert.isNotNull(seen.answers, `the answers are drawn ${item.where}`)
            assert.isNotNull(seen.draft, `the message box is drawn ${item.where}`)
            if (seen.card === null || seen.answers === null || seen.draft === null) continue
            assert.isAtMost(seen.answers.bottom, visible + 1, `Reject and Allow once are on the glass ${item.where} (${seen.answers.bottom} of ${visible})`)
            assert.isAtMost(seen.card.bottom, seen.draft.top + 1, `the card does not cover the message box ${item.where}`)
            assert.isAtMost(seen.draft.bottom, visible + 1, `the message box is whole on the glass ${item.where} (${seen.draft.bottom} of ${visible})`)
            assert.isNotNull(seen.composer, `the message box's form is drawn ${item.where}`)
            const floor = Math.min(visible, seen.floor)
            assert.isAtMost(
              seen.composer?.bottom ?? 0,
              floor + 1,
              `the message box and its buttons end above the tab bar ${item.where} (${seen.composer?.bottom} of ${floor})`,
            )
            assert.isTrue(seen.bodyKeeps, `the card scrolls its own copy ${item.where}`)
            assert.isTrue(seen.cutShown, `the fade says more is under the copy ${item.where}`)
          }
          assert.deepStrictEqual(pageErrors, [])
        }),
      // Justified: three pages, each with its own parked run, on two window heights and one keyboard state.
      240_000,
    )
  })
})
