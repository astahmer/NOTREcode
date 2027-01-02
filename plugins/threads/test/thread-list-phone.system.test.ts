import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { openSession, openThreads, platform, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The calm phone options on a 390 px phone (the project header, no landing on the New page): the Threads header keeps
 * every control in the screen and apart from the others, its name whole unless a project's name is long, the slot items
 * are 44 px targets with no words, the New page draws no landing, and the start bar under the composer wraps its chips
 * whole instead of cutting them.
 */

const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const Created = Schema.Struct({ id: Schema.String })
const workspaceName = 'potager-voisin'
const longName = 'potager-du-voisin-vert-et-du-jardin-partage-de-la-grande-ville'

/** Everything wrong with the Threads header's boxes on the current page: each inside the screen, no two controls overlapping. */
const headerProblems = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const problems: string[] = []
      const toolbar = document.querySelector('#thread-list-toolbar')
      if (!(toolbar instanceof HTMLElement)) return ['no thread-list-toolbar']
      const width = window.innerWidth
      const boxOf = (element: Element) => element.getBoundingClientRect()
      for (const child of toolbar.children) {
        if (!(child instanceof HTMLElement)) continue
        const box = boxOf(child)
        if (box.width <= 0 || box.height <= 0) continue
        const name = child.id || child.getAttribute('data-slot-item') || child.getAttribute('data-add-project') || child.tagName
        if (box.left < -0.5 || box.right > width + 0.5) problems.push(`${name} leaves the screen: ${box.left}..${box.right}`)
      }
      const controls = [...toolbar.querySelectorAll('button, a')]
        .map(element => ({ name: element.id || element.getAttribute('aria-label') || element.textContent?.trim() || element.tagName, box: boxOf(element) }))
        .filter(({ box }) => box.width > 0 && box.height > 0)
      for (const { name, box } of controls) {
        if (box.left < -0.5 || box.right > width + 0.5) problems.push(`${name} leaves the screen: ${box.left}..${box.right}`)
      }
      for (const [index, first] of controls.entries()) {
        for (const second of controls.slice(index + 1)) {
          const overlapX = Math.min(first.box.right, second.box.right) - Math.max(first.box.left, second.box.left)
          const overlapY = Math.min(first.box.bottom, second.box.bottom) - Math.max(first.box.top, second.box.top)
          if (overlapX > 1 && overlapY > 1) problems.push(`${first.name} overlaps ${second.name} by ${overlapX} x ${overlapY}`)
        }
      }
      return problems
    }),
  )

/** The view trigger's label measured: its text, whether it is cut, where it ends, and its overflow rule. */
const pickerLabel = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const trigger = document.querySelector('#thread-filters')
      const label = trigger?.querySelector('span')
      if (!(trigger instanceof HTMLElement) || !(label instanceof HTMLElement)) return null
      const box = trigger.getBoundingClientRect()
      return {
        text: label.textContent ?? '',
        scrollWidth: label.scrollWidth,
        clientWidth: label.clientWidth,
        cut: label.scrollWidth > label.clientWidth + 1,
        left: box.left,
        right: box.right,
        viewport: window.innerWidth,
        overflow: getComputedStyle(label).textOverflow,
      }
    }),
  )

describe('web: the project Threads header and the New page on a phone', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the header fits 390 px, and the New page wraps its chips',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-phone-header-' })
          const workspace = path.join(root, workspaceName)
          const long = path.join(root, longName)
          yield* fs.makeDirectory(workspace, { recursive: true })
          yield* fs.makeDirectory(long, { recursive: true })
          const session = yield* openSession(JSON.stringify([{ text: ['Done.'] }]), {
            devArgs: ['--project', workspace],
            env: { NOTRECODE_TRUST_ALL: '1' },
            lastFolder: workspace,
          })
          yield* session.invoke('config.set', { key: 'threads.phoneHeader', value: 'project' })
          yield* session.invoke('config.set', { key: 'threads.phoneLanding', value: false })
          yield* session.invoke('config.set', { key: 'starters.screens', value: 'none' })
          yield* session.invoke('config.set', { key: 'threads.newPageHeading', value: true })
          yield* session.invoke('config.set', { key: 'threads.newPageTint', value: true })
          yield* session.invoke('config.set', {
            key: 'threads.listDisplay',
            value: { dense: false, creators: false, projectIcon: true, largeIcon: 'phone', quietHead: true, filterRow: false, modelLogos: false },
          })
          yield* session.invoke('config.set', { key: 'web.phoneBar', value: { places: ['threads', 'new', 'projects', 'search'] } })
          yield* session.invoke('projects.add', { path: workspace })
          yield* session.invoke('projects.add', { path: long })
          const created = yield* Effect.flatMap(
            session.invoke('threads.create', { title: 'Cart counts tax twice', project: workspace }),
            Schema.decodeUnknownEffect(Created),
          )
          yield* session.invoke('messages.send', { thread: created.id, parts: [{ _tag: 'Text', text: 'Cart counts tax twice' }] })

          const page = yield* session.open(phone)
          yield* openThreads(page, phone)
          yield* seeVisible(page, '#thread-list-toolbar', 20_000)
          yield* seeVisible(page, '#thread-list [data-thread]', 20_000)
          yield* session.paths.shoot(page, 'thread-list-phone/phone-threads-header.png')

          assert.deepStrictEqual(yield* headerProblems(page), [])
          // A panel's own phone bar (a nav with data-panel-bottom-bar) takes the app bar's place once it has keys: an empty
          // one keeps the app's bar, and closing the panel brings it back.
          const barWith = (keys: number | null) =>
            Effect.promise(() =>
              page.evaluate(count => {
                document.querySelector('#probe-own-phone-bar')?.remove()
                if (count !== null) {
                  const own = document.createElement('nav')
                  own.id = 'probe-own-phone-bar'
                  own.setAttribute('data-panel-bottom-bar', '')
                  for (let index = 0; index < count; index++) own.append(document.createElement('button'))
                  document.body.append(own)
                }
                const bar = document.querySelector('#phone-nav')
                return bar === null ? 'no bar' : getComputedStyle(bar).display
              }, keys),
            )
          assert.strictEqual(yield* barWith(0), 'grid', 'an empty own bar leaves the app bar')
          assert.strictEqual(yield* barWith(1), 'none', 'an own bar with keys takes its place')
          assert.strictEqual(yield* barWith(null), 'grid', 'the app bar comes back')

          const label = yield* pickerLabel(page)
          assert.isNotNull(label)
          if (label !== null) {
            assert.strictEqual(label.text, 'Threads')
            assert.isFalse(label.cut, `the picker's name reads whole: ${label.scrollWidth} > ${label.clientWidth}`)
            assert.isAtLeast(label.left, -0.5)
            assert.isAtMost(label.right, label.viewport + 0.5)
            assert.notStrictEqual(label.overflow, 'clip')
          }

          // The title names the project the list is narrowed to; a long name is the one thing it cuts, with an ellipsis.
          yield* Effect.promise(() => page.locator('#thread-filters').click())
          yield* seeVisible(page, '[data-list-option="view:project"]', 10_000)
          yield* Effect.promise(() => page.locator('[data-list-option="view:project"]').click())
          yield* seeVisible(page, `[data-project-option="${long}"]`, 10_000)
          yield* Effect.promise(() => page.locator(`[data-project-option="${long}"]`).click())
          // The phone shows the filters as a bottom sheet that stays open for more choices; Done puts it away.
          yield* Effect.promise(() => page.locator('[data-sheet-done="Filter"]').click())
          yield* Effect.promise(() => page.locator('#thread-filters-menu').waitFor({ state: 'hidden', timeout: 5_000 }))
          const longLabel = yield* pickerLabel(page)
          assert.isNotNull(longLabel)
          if (longLabel !== null) {
            assert.strictEqual(longLabel.text, longName)
            assert.isTrue(longLabel.cut, `a long project name is cut: ${longLabel.scrollWidth} > ${longLabel.clientWidth}`)
            assert.strictEqual(longLabel.overflow, 'ellipsis')
            assert.isAtLeast(longLabel.left, -0.5)
            assert.isAtMost(longLabel.right, longLabel.viewport + 0.5)
          }
          assert.deepStrictEqual(yield* headerProblems(page), [])
          yield* session.paths.shoot(page, 'thread-list-phone/phone-threads-long-project.png')

          // The New page with no landing: no landing, no toolbar items, and two whole choosers on one line (the default works choice is in ⋯).
          yield* Effect.promise(() => page.locator('#phone-nav-new').click())
          yield* seeVisible(page, '[data-thread-empty="true"]', 15_000)
          yield* seeVisible(page, '[data-part="start-bar-row"] [data-project-chip]', 20_000)
          yield* seeVisible(page, '[data-part="start-bar-row"] [data-start-host]', 20_000)
          yield* session.paths.shoot(page, 'thread-list-phone/phone-new-page.png')
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('[data-landing-threads] #thread-list-island').count()),
            0,
            'the New page draws no landing list',
          )

          const startProblems = yield* Effect.promise(() =>
            page.evaluate(() => {
              const problems: string[] = []
              const row = document.querySelector('[data-part="start-bar-row"]')
              if (!(row instanceof HTMLElement)) return ['no start-bar-row']
              if (row.scrollWidth > row.clientWidth + 1) problems.push(`the start bar scrolls sideways: ${row.scrollWidth} > ${row.clientWidth}`)
              const chips = [...row.querySelectorAll('[data-project-chip], [data-start-where], [data-start-host]')].filter(element => {
                const box = element.getBoundingClientRect()
                return box.width > 0 && box.height > 0
              })
              if (chips.length !== 2) problems.push(`expected two chips, got ${chips.length}`)
              const tops = new Set<number>()
              for (const chip of chips) {
                const box = chip.getBoundingClientRect()
                tops.add(Math.round(box.top))
                const name = chip.getAttribute('aria-label') ?? chip.textContent?.trim() ?? chip.tagName
                if (box.left < -0.5 || box.right > window.innerWidth + 0.5) problems.push(`${name} is cut at the screen edge: ${box.left}..${box.right}`)
                if (chip.scrollWidth > chip.clientWidth + 1) problems.push(`${name} is cut inside: ${chip.scrollWidth} > ${chip.clientWidth}`)
                for (const span of chip.querySelectorAll('span')) {
                  if (span.getAttribute('aria-hidden') === 'true') continue
                  if (span.scrollWidth > span.clientWidth + 1)
                    problems.push(`${name} text is cut: ${span.textContent} ${span.scrollWidth} > ${span.clientWidth}`)
                }
              }
              if (tops.size !== 1) problems.push(`the chips are not on one line: ${[...tops].join(',')}`)
              return problems
            }),
          )
          // The default agent’s chip says nothing in the row under the quiet settings; its menu stays reachable in ⋯.
          const agentChip = yield* Effect.promise(() =>
            page.evaluate(() => {
              const chip = document.querySelector('[data-thread-tools]')
              return chip instanceof HTMLElement
                ? { visibility: getComputedStyle(chip).visibility, visible: chip.checkVisibility({ visibilityProperty: true }) }
                : null
            }),
          )
          assert.isNotNull(agentChip, 'the default agent chip is drawn for its anchor')
          if (agentChip !== null) {
            assert.isFalse(agentChip.visible, 'the default agent chip is not drawn in the row')
            assert.strictEqual(agentChip.visibility, 'hidden')
          }
          yield* Effect.promise(() => page.locator('[data-part="composer-bar"] button[id^="composer-more"]').click())
          yield* seeVisible(page, '[data-more-entry="page:agent"]', 10_000)
          assert.include((yield* Effect.promise(() => page.locator('[data-more-entry="page:agent"]').textContent())) ?? '', 'Agent')
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          assert.deepStrictEqual(startProblems, [], 'each chip is whole, on one line under the composer')
          // Z20: the New page's quiet measurements, read from the boxes.
          const quiet = yield* Effect.promise(() =>
            page.evaluate(() => {
              const panel = document.querySelector('[data-thread-panel][data-new-page-choosers]')
              const card = panel?.querySelector('[data-part="composer-card"]')
              const row = panel?.querySelector('[data-part="start-bar-row"]')
              const heading = panel?.querySelector('[data-part="new-page-heading"]')
              const mark = heading?.querySelector('[data-project-mark]')
              const headline = heading?.querySelector('h2')
              const field = panel?.querySelector('#message-draft, [data-part="composer-editor"]')
              const plus = panel?.querySelector('[data-context-island="plus"] button')
              const send = panel?.querySelector('[data-part="composer-seat"] button')
              const chip = row?.querySelector('[data-chip], [data-project-chip]')
              if (
                !(panel instanceof HTMLElement) ||
                !(card instanceof HTMLElement) ||
                !(row instanceof HTMLElement) ||
                !(field instanceof HTMLElement) ||
                !(plus instanceof HTMLElement) ||
                !(send instanceof HTMLElement)
              )
                return null
              const cardBox = card.getBoundingClientRect()
              const chipBox = row.querySelector('[data-project-chip]')?.getBoundingClientRect()
              const markBox = mark?.getBoundingClientRect()
              const headlineBox = headline?.getBoundingClientRect()
              const plusGlyph = plus.querySelector('span')
              return {
                cardHeight: cardBox.height,
                chooserGap: chipBox === undefined ? null : chipBox.top - cardBox.bottom,
                headingGap: markBox === undefined || headlineBox === undefined ? null : headlineBox.top - markBox.bottom,
                placeholder: getComputedStyle(field, '::before').content,
                plus: {
                  width: plus.getBoundingClientRect().width,
                  height: plus.getBoundingClientRect().height,
                  fill: getComputedStyle(plus).backgroundColor,
                  border: getComputedStyle(plus).borderTopWidth,
                  glyph: plusGlyph?.getBoundingClientRect().width ?? 0,
                },
                send: {
                  width: send.getBoundingClientRect().width,
                  height: send.getBoundingClientRect().height,
                  radius: getComputedStyle(send).borderTopLeftRadius,
                },
                chipTag: chip?.tagName ?? null,
              }
            }),
          )
          assert.isNotNull(quiet, 'the New page draws its quiet panel, card, chooser row, field, plus and send')
          if (quiet !== null) {
            assert.isAtLeast(quiet.cardHeight, 108, `the New page card is taller: ${quiet.cardHeight}`)
            assert.isAtMost(quiet.cardHeight, 124, `the New page card is about 116 px: ${quiet.cardHeight}`)
            assert.isNotNull(quiet.chooserGap)
            assert.closeTo(quiet.chooserGap ?? 0, 14, 1, 'the chooser row sits 14 px under the composer card')
            assert.isNotNull(quiet.headingGap)
            assert.closeTo(quiet.headingGap ?? 0, 20, 1, 'the project picture and the headline are 20 px apart')
            assert.include(quiet.placeholder, 'Describe it in your words')
            assert.isAtLeast(quiet.plus.width, 44)
            assert.isAtLeast(quiet.plus.height, 44)
            assert.strictEqual(quiet.plus.fill, 'rgba(0, 0, 0, 0)')
            assert.strictEqual(quiet.plus.border, '0px')
            assert.closeTo(quiet.plus.glyph, 20, 0.5)
            assert.closeTo(quiet.send.width, 36, 0.5)
            assert.closeTo(quiet.send.height, 36, 0.5)
            assert.strictEqual(quiet.send.radius, '4px')
          }
          yield* Effect.promise(() => page.close())

          // The desktop list is a narrow column too: a control past its edge is out of reach.
          const wide = yield* session.open(desktop)
          yield* seeVisible(wide, '#thread-filters', 20_000)
          const cut = yield* Effect.promise(() =>
            wide.evaluate(() => {
              const list = document.querySelector('#thread-list')?.getBoundingClientRect()
              return ['#thread-filters'].filter(name => {
                const box = document.querySelector(name)?.getBoundingClientRect()
                return list === undefined || box === undefined || box.width < 24 || box.left < list.left - 0.5 || box.right > list.right + 0.5
              })
            }),
          )
          assert.deepStrictEqual(cut, [], 'the filters are whole inside the desktop list')
          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      240_000,
    )
  })
})
