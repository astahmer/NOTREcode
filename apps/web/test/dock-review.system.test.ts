import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Schema } from 'effect'
import {
  fill,
  openMenu,
  openSession,
  openSettings,
  pairedTools,
  platform,
  press,
  pressKey,
  seeAttached,
  seeVisible,
  type Viewport,
  waitStep,
} from '@notrecode/web-testing'

/**
 * The lead's review of round 33 on the real page, at 1280 and 390 px: the status bar's layout chip names the shown
 * layout and its menu switches (the left layout keeps what it showed), reverts, saves as new, renames, deletes and
 * resets; the bottom panel hides whole and maximizes, its status item counts its views; closing a terminal whose shell
 * runs something asks first, and a shell at its prompt closes silently.
 *
 * Then the same page's strip: by default (`web.tabWidth: adaptive`) a tab takes the width its title asks for, up to
 * `web.tabWidthCap`, and once seven no longer fit the widest give way first, down to the 104 px floor where twelve stand
 * and the row scrolls; a close under the pointer keeps every other width until the pointer leaves; `web.tabWidth: fixed`
 * holds every tab of a strip at one width; `web.tabProject` names a tab's project before its title — its mark, its two
 * letters or its folder name — while the strip's tabs come from more than one project, and steps out under 150 px of
 * tab; the All tabs switcher previews the row it rests on. Each tab opens through the page command that opens a thread
 * in a tab of its own (`page.thread.open` with `newTab`), never by hunting for a row; a setting's write swaps the plugin
 * generation and withdraws the page's pairing, so the pass pairs again after the write it needs.
 *
 * A page older than these settings answers `config.set` with "no setting is named web.tabWidth": the strip is then
 * drawn as that page has it (each tab as wide as its title, no prefix, no preview), which is what the before pictures
 * are, and the pass asserts only what the page it runs on can show.
 * `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/dock-review/*.png`.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'
const Created = Schema.Struct({ id: Schema.String })
const Presets = Schema.Struct({ presets: Schema.Array(Schema.Struct({ name: Schema.String, panels: Schema.Int })) })
/**
 * Twelve thread names as a person's own threads read, 30 to 50 characters: the strip's pictures are read as titles, so a
 * name a person would never write ("Tab 1") would hide what a cut tab costs.
 */
const tabTitles: ReadonlyArray<string> = [
  'Tab strip: one width per tab and a project prefix',
  'The All tabs switcher previews the row it rests on',
  'Dock review round 33: the layout chip and its menu',
  'A terminal that asks before it closes under a run',
  'Project prefixes that never crowd out the title',
  'Pinned tabs keep the width their own mark needs',
  'The bottom panel hides whole and comes back as it was',
  'Rename a thread and its tab keeps its place exactly',
  'Twelve tabs at one width, and what a phone draws',
  'Presets: save this arrangement and come back to it',
  'Hover a row in All tabs and read its last lines',
  'The close button lies over the end of a long title',
]

type Paired = Effect.Success<ReturnType<typeof pairedTools>>

const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

const click = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

const openTerminal = (page: Page) =>
  Effect.gen(function* () {
    yield* pressKey(page, `${modKey}+k`)
    yield* seeAttached(page, '#palette-input')
    yield* fill(page, '#palette-input', 'Open a terminal')
    yield* click(page, '#palette-list [data-value="action:panel.open:terminal"]')
  })

const typeInto = (page: Page, screen: string, text: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator(`${screen} .xterm-screen`).first().click())
    yield* Effect.promise(() => page.keyboard.type(text))
    yield* pressKey(page, 'Enter')
  })

describe('web: the dock after the lead’s review of round 33', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'switches layouts from the status bar chip, hides and maximizes the bottom panel, asks before closing a busy terminal, and draws a strip at one width with projects and a preview',
      () =>
        Effect.gen(function* () {
          // What this session's model plays: a line it says, then a question, which parks its run on the person. The All
          // tabs preview then has both a state to name and words to show, and the run stays there while the pictures are
          // taken instead of ending between two frames.
          const script = JSON.stringify([
            {
              text: ['Reading the tab strip’s widths.'],
              toolCalls: [
                {
                  id: 'c1',
                  name: 'questions_ask',
                  params: {
                    questions: [
                      {
                        header: 'Tab width',
                        question: 'One width for every tab of the strip, or each as wide as its title?',
                        options: [{ label: 'One width', recommended: true }, { label: 'Each as wide as its title' }],
                      },
                    ],
                  },
                },
              ],
            },
            { text: ['Waiting on your answer about the width.'] },
          ])
          const { open, openAt, paths, pageErrors } = yield* openSession(script, {
            devArgs: ['--token', 'web-test-owner'],
            // A shell's own prompt prints `user@host`, and a picture may not carry this machine's name: the login shell
            // starts with a prompt that names neither, and sets it again before every prompt it draws.
            env: { NOTRECODE_WEB_OWNER: '1', PS1: '$ ', PROMPT_COMMAND: 'PS1="$ "' },
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* (yield* FileSystem.FileSystem).makeDirectory(`${paths.artifacts}/dock-review`, { recursive: true })

          const page = yield* open(desktop)
          const call = yield* door(page)
          const thread = Schema.decodeUnknownSync(Schema.fromJsonString(Created))(yield* call('threads.create', { title: 'Dock review' }))
          yield* Effect.promise(() => page.goto(`${new URL(page.url()).origin}/?view=thread&thread=${thread.id}`))
          yield* waitStep({ page, step: 'the page connects', locator: page.locator('#connection[data-status="connected"]'), state: 'attached' })

          // A terminal at its prompt in the bottom panel, saved as "Review"; a second layout "Write" without it.
          yield* openTerminal(page)
          const screen = '[data-wb-bottom] [data-terminal-screen]'
          yield* seeVisible(page, `${screen} .xterm-screen`, 60_000)
          // The shell's own startup lines name this machine's dotfiles: cleared before any screenshot shows them.
          yield* typeInto(page, screen, 'clear')
          yield* click(page, '[data-wb-layout-chip]')
          // Owner round 38: the name field is asked for, not always in the menu.
          yield* click(page, '[data-wb-preset-new]')
          yield* fill(page, '[data-wb-preset-name="new"]', 'Review')
          yield* click(page, '[data-wb-preset-save]')
          yield* seeAttached(page, '[data-wb-layout-chip="Review"]')

          // Hide takes the panel away whole; the status item counts its view and brings it back as it was.
          yield* click(page, '[data-wb-bottom-hide]')
          yield* seeAttached(page, '[data-wb-bottom][data-collapsed="true"]')
          yield* seeVisible(page, '[data-wb-bottom-chip][aria-pressed="false"]', 30_000)
          yield* paths.shoot(page, 'dock-review/bottom-hidden-desktop.png')
          yield* click(page, '[data-wb-bottom-chip]')
          yield* seeVisible(page, `${screen} .xterm-screen`, 30_000)
          yield* typeInto(page, screen, 'clear')
          yield* click(page, '[data-wb-bottom-maximize]')
          yield* seeAttached(page, '[data-wb-center][data-bottom-maximized]')
          yield* paths.shoot(page, 'dock-review/bottom-maximized-desktop.png')
          yield* click(page, '[data-wb-bottom-maximize]')

          // A running command: closing its terminal asks first, and Cancel keeps it.
          yield* typeInto(page, screen, 'clear; sleep 120')
          // The panel learns what its shell runs from the next foreground read (about a second): its tab says so.
          yield* seeAttached(page, '[data-wb-bottom] [data-wb-tab][data-wb-asks-close]')
          yield* click(page, '[data-wb-bottom] button[aria-label="Close Terminal"]')
          yield* seeVisible(page, '[role="alertdialog"][data-wb-close-prompt]', 30_000)
          yield* paths.shoot(page, 'dock-review/close-prompt-desktop.png')
          yield* pressKey(page, 'Escape')
          yield* seeAttached(page, `${screen}`)

          // Switching to "Write" saves the arrangement into "Review" first; switching back finds it.
          yield* click(page, '[data-wb-layout-chip]')
          // Owner round 38: the name field is asked for, not always in the menu.
          yield* click(page, '[data-wb-preset-new]')
          yield* fill(page, '[data-wb-preset-name="new"]', 'Write')
          yield* click(page, '[data-wb-preset-save]')
          yield* seeAttached(page, '[data-wb-layout-chip="Write"]')
          yield* click(page, '[data-wb-layout-chip]')
          yield* seeVisible(page, '[data-wb-menu-popover] [role="menu"] [data-wb-preset="Review"]', 30_000)
          yield* paths.shoot(page, 'dock-review/layout-chip-menu-desktop.png')
          yield* click(page, '[data-wb-preset="Review"]')
          yield* seeAttached(page, '[data-wb-layout-chip="Review"]')
          const presets = Schema.decodeUnknownSync(Schema.fromJsonString(Presets))(yield* call('docklayout.presets.list', {}))
          assert.sameMembers(
            presets.presets.map(preset => preset.name),
            ['Review', 'Write'],
          )

          const small = yield* open(phone)
          yield* waitStep({ page: small, step: 'the phone connects', locator: small.locator('#connection[data-status="connected"]'), state: 'attached' })
          // A phone draws its status items on the More sheet instead of a bar.
          yield* openMenu(small, phone)
          yield* click(small, '[data-statusbar] [data-wb-layout-chip]')
          yield* seeVisible(small, '[data-wb-menu-popover] [role="menu"] [data-wb-preset="Review"]', 30_000)
          yield* paths.shoot(small, 'dock-review/layout-chip-menu-phone.png')
          // The strip's own look, on a page of its own: the dock's terminal would sit under these pictures, and this
          // page's own New thread tab leads a strip that holds nothing else until the pass opens threads in it.
          let strip = yield* open(desktop)
          yield* waitStep({ page: strip, step: 'the strip page connects', locator: strip.locator('#connection[data-status="connected"]'), state: 'attached' })

          // Whether this page has the setting at all: a refused write is the older page, and draws its own strip.
          const prefers = (key: string, value: Schema.Json) =>
            call('config.set', { key, value }).pipe(
              Effect.as(true),
              Effect.catchCause(() => Effect.succeed(false)),
            )
          yield* prefers('web.maxTabs', 12)
          const sized = yield* prefers('web.tabWidth', 'fixed')

          // Two projects, the second named as a real folder would be: nine tabs of one, three of the other.
          const longName = 'a-workspace-folder-with-an-awkwardly-long-name'
          const opened: Array<string> = []
          for (const [index, title] of tabTitles.entries()) {
            const reply = yield* call('threads.create', { title, project: index < 9 ? 'notrecode' : longName })
            opened.push(Schema.decodeUnknownSync(Schema.fromJsonString(Created))(reply).id)
          }

          // The strip's tabs, as the page draws them: its New thread tab leads, then one per thread opened in a tab.
          const tabs = (count: number) =>
            Effect.promise(() =>
              strip.waitForFunction(wanted => document.querySelectorAll('[data-wb-center] [data-wb-tabs] [data-wb-tab]').length === wanted, count, {
                timeout: 30_000,
              }),
            )
          const away = () => Effect.promise(() => strip.mouse.move(2, 2))
          const openTab = (tools: Paired, threadId: string, count: number, background = true) =>
            Effect.gen(function* () {
              yield* tools.call('page.thread.open', { threadId, newTab: true, background })
              yield* tabs(count)
            })

          /**
           * Every tab's box as the page draws it, its project and where its title ends: the numbers a person reads off the
           * strip. `titleGap` is the room between the title's right edge and the tab's, so a title that reserves a close
           * button's place shows it.
           */
          const tabBoxes = () =>
            Effect.promise(() =>
              strip.evaluate(() =>
                [...document.querySelectorAll('[data-wb-center] [data-wb-tabs] [data-wb-tab]')]
                  .filter(tab => tab.closest('[data-wb-bottom]') === null)
                  .map(tab => {
                    const box = tab.getBoundingClientRect()
                    const close = tab.querySelector('[data-wb-close]')
                    const children = [...tab.children]
                    const title = close === null ? undefined : children[children.indexOf(close) - 1]
                    const project = tab.querySelector('[data-wb-tab-project]')
                    const titleBox = title === undefined ? undefined : title.getBoundingClientRect()
                    return {
                      id: tab.getAttribute('data-wb-tab') ?? '',
                      width: Math.round(box.width),
                      titleWidth: Math.round(titleBox?.width ?? 0),
                      titleGap: titleBox === undefined ? -1 : Math.round(box.right - titleBox.right),
                      prefix: project !== null && project.getBoundingClientRect().width > 0,
                      dot: (tab.querySelector('[data-wb-tab-project-dot]')?.getBoundingClientRect().width ?? 0) > 0,
                      closeInFlow: close !== null && getComputedStyle(close).position === 'static',
                    }
                  }),
              ),
            )
          const report = (
            boxes: ReadonlyArray<{
              readonly width: number
              readonly titleWidth: number
              readonly titleGap: number
              readonly prefix: boolean
              readonly dot: boolean
            }>,
          ) =>
            boxes
              .map(box => `${box.width}px/${box.prefix ? 'named' : 'bare'}${box.dot ? ' ·' : ''}/title ${box.titleWidth}px, ${box.titleGap}px free`)
              .join('; ')

          /**
           * One tab's close button as the page paints it: the colour behind its glyph, how visible it is, and where its box
           * sits against the title's. A cross drawn through the letters shows as a background that lets them through, and a
           * button that stands beside the title has its box clear of it. `titleRight` is where the title's *text* ends, its
           * reserved room taken off, since a box that keeps its edge while the words stop short is the point of that room.
           * `line` is the shown tab's focus line, the tab's own first pixels, which the button must not cross.
           */
          const closeOf = (title: string) =>
            Effect.promise(() =>
              strip.evaluate(text => {
                const tab = [...document.querySelectorAll('[data-wb-center] [data-wb-tabs] [data-wb-tab]')].find(each =>
                  (each.textContent ?? '').includes(text),
                )
                const close = tab?.querySelector('[data-wb-close]')
                const children = tab === undefined ? [] : [...tab.children]
                const label = close === undefined || close === null || tab === undefined ? undefined : children[children.indexOf(close) - 1]
                if (tab === undefined || close === undefined || close === null || label === undefined) return undefined
                const box = close.getBoundingClientRect()
                const titleBox = label.getBoundingClientRect()
                const style = getComputedStyle(close)
                const reserved = Number.parseFloat(getComputedStyle(label).paddingRight) || 0
                const tabTop = tab.getBoundingClientRect().top
                return {
                  background: style.backgroundColor,
                  opacity: style.opacity,
                  left: Math.round(box.left),
                  top: Math.round(box.top),
                  right: Math.round(box.right),
                  bottom: Math.round(box.bottom),
                  titleRight: Math.round(titleBox.right - reserved),
                  line: Math.round((Number.parseFloat(getComputedStyle(tab, '::before').height) || 0) * 10) / 10,
                  tabTop: Math.round(tabTop),
                }
              }, title),
            )
          /**
           * A fill the title's letters show through: none at all, or any wash short of whole. Inheriting the tab's own
           * colour once read as `rgba(27, 26, 25, 0.07)`, which is not `transparent` and still let them through.
           */
          const letsLettersThrough = (close: { readonly background: string } | undefined) => {
            if (close === undefined || close.background === '') return true
            if (!/^rgba?\(/u.test(close.background)) return true
            const parts = close.background.match(/[\d.]+/gu) ?? []
            return parts.length >= 4 && Number(parts[3]) < 0.99
          }

          // Three tabs at one width, the prefix still off as it ships: one of each project waits behind them.
          const paired = yield* pairedTools(strip, desktop)
          yield* openTab(paired, opened[0] ?? '', 2, false)
          yield* openTab(paired, opened[10] ?? '', 3)
          yield* away()
          yield* paths.shoot(strip, 'dock-review/tabs-fixed-3-desktop.png')

          if (sized) {
            // A cross drawn through the title's letters shows as a background that lets them through: on the shown tab,
            // whose cross is always up, its own fill must hide them.
            const shown = yield* closeOf(tabTitles[0] ?? '')
            assert.isTrue(shown !== undefined && shown.opacity !== '0', `the shown tab shows its cross: ${JSON.stringify(shown)}`)
            assert.isFalse(letsLettersThrough(shown), `the cross paints over the letters under it: ${JSON.stringify(shown)}`)
            // The shown tab's focus line is the tab's own first 2 px, and a button over it cut the accent line in two.
            assert.isAtLeast(shown?.line ?? 0, 2, `the shown tab draws its focus line: ${JSON.stringify(shown)}`)
            assert.isAtLeast((shown?.top ?? 0) - (shown?.tabTop ?? 0), shown?.line ?? 0, `the cross keeps clear of the tab’s line: ${JSON.stringify(shown)}`)
            // Its cross is always up, so its title reserves the button's room: the words end before it, an ellipsis there.
            assert.isTrue(
              (shown?.titleRight ?? Number.POSITIVE_INFINITY) <= (shown?.left ?? 0),
              `the shown tab’s title ends before its cross: ${JSON.stringify(shown)}`,
            )

            // The same at the pointer: a tab the person points at that is not the shown one, whose cross appears with the
            // tab's own hover colour behind it.
            yield* Effect.promise(() => strip.locator('[data-wb-center] [data-wb-tabs] [data-wb-tab]', { hasText: 'Hover a row in All tabs' }).first().hover())
            // The pointer's arrival starts two fades (the tab's colour, the button's opacity): read them once they rest.
            yield* Effect.promise(() => strip.waitForTimeout(400))
            const underlined = yield* closeOf(tabTitles[10] ?? '')
            assert.isFalse(letsLettersThrough(underlined), `a pointed-at tab's cross hides the letters too: ${JSON.stringify(underlined)}`)
            yield* paths.shoot(strip, 'dock-review/tabs-close-hover-desktop.png')
            yield* away()

            // Pressed, the cross keeps its box: a button that scales or drops under the finger can be missed.
            const before = yield* closeOf(tabTitles[0] ?? '')
            const cross = strip.locator('[data-wb-center] [data-wb-tabs] [data-wb-tab]', { hasText: 'Tab strip: one width' }).first().locator('[data-wb-close]')
            yield* Effect.promise(() => cross.hover())
            // Under the pointer the button wears its own hover colour: a wash there brings the title's letters back.
            yield* Effect.promise(() => strip.waitForTimeout(400))
            const pointed = yield* closeOf(tabTitles[0] ?? '')
            assert.isFalse(letsLettersThrough(pointed), `the cross keeps an opaque fill under the pointer: ${JSON.stringify(pointed)}`)
            yield* Effect.promise(() => strip.mouse.down())
            const pressed = yield* closeOf(tabTitles[0] ?? '')
            yield* Effect.promise(() => strip.mouse.move(2, 2))
            yield* Effect.promise(() => strip.mouse.up())
            assert.deepStrictEqual(
              [pressed?.left, pressed?.top, pressed?.right, pressed?.bottom],
              [before?.left, before?.top, before?.right, before?.bottom],
              `the cross keeps its box while pressed: ${JSON.stringify({ before, pressed })}`,
            )
          }

          // The same three tabs naming the two projects they come from. Its write swaps the plugin generation, which leaves
          // a page that was already drawn naming no model in its header until the settings chunk answers again: the picture
          // of the prefix comes from a page opened after the write, whose first render already has it.
          const named = yield* prefers('web.tabProject', 'full')
          strip = yield* open(desktop)
          yield* waitStep({
            page: strip,
            step: 'the named strip page connects',
            locator: strip.locator('#connection[data-status="connected"]'),
            state: 'attached',
          })
          const again = yield* pairedTools(strip, desktop)
          yield* openTab(again, opened[0] ?? '', 2, false)
          yield* openTab(again, opened[10] ?? '', 3)
          if (named) {
            yield* waitStep({ page: strip, step: 'a prefix', locator: strip.locator('[data-wb-center] [data-wb-tab-project]').first(), state: 'attached' })
            yield* away()
            yield* paths.shoot(strip, 'dock-review/tabs-project-desktop.png')

            // 180 px is the tab, not the tab plus its padding, and a tab this wide still names its project.
            const wide = yield* tabBoxes()
            assert.deepStrictEqual(
              wide.map(box => box.width),
              [180, 180, 180],
              `three tabs of one width: ${report(wide)}`,
            )
            assert.isTrue(wide.filter(box => box.prefix).length === 2, `the two tabs from a project name it at 180 px: ${report(wide)}`)
            // A prefix cut at three tenths keeps its dot: inside the name, the ellipsis took it with the letters.
            assert.isTrue(wide.filter(box => box.dot).length === 2, `a named tab keeps its dot beside the cut name: ${report(wide)}`)
            assert.isTrue(
              wide.every(box => !box.closeInFlow),
              `no tab keeps a close button's place: ${report(wide)}`,
            )
          }

          // Nine more tabs: the strip holds twelve at one width, and the shown tab stays in view.
          for (const [index, threadId] of opened.slice(1, 10).entries()) yield* openTab(again, threadId, 4 + index)
          yield* away()
          yield* paths.shoot(strip, 'dock-review/tabs-fixed-12-desktop.png')

          if (named) {
            // At the 104 px floor a project would leave the title a stub, so the prefix steps out (`@container`, not a
            // measurement in code) and the title reaches the tab's own edge: the close button lies over its end instead
            // of standing in the line.
            const narrow = yield* tabBoxes()
            assert.isTrue(
              narrow.every(box => box.width === 104),
              `twelve tabs of one width, all at the floor: ${report(narrow)}`,
            )
            assert.isTrue(
              narrow.every(box => !box.prefix && !box.dot),
              `a tab at the floor shows no project, nor its dot: ${report(narrow)}`,
            )
            assert.isTrue(
              narrow.every(box => box.titleGap <= 8),
              `the title reaches the tab's end, no close button's room kept: ${report(narrow)}`,
            )
          }

          // The thread the switcher previews: it said something, and its run holds on the question it asked. The page's
          // front tab is this one, so its composer is on screen.
          yield* fill(strip, '#message-draft:visible', 'Plan the tab strip’s widths')
          yield* press(strip, '#message-draft:visible', 'Enter')
          yield* waitStep({
            page: strip,
            step: 'the tab of the run that holds',
            locator: strip
              .locator('[data-wb-center] [data-wb-tabs] [data-wb-tab] [data-wb-busy], [data-wb-center] [data-wb-tabs] [data-wb-tab] [data-wb-waiting]')
              .first(),
            state: 'attached',
          })

          // A busy tab can still hold only the prompt until the first reply arrives.
          yield* waitStep({ page: strip, step: 'the scripted reply', locator: strip.getByText('Reading the tab strip’s widths.').first(), state: 'attached' })

          // All tabs: resting on a row draws what that tab holds under the list — its project, what it is doing, and the
          // last lines its thread said.
          yield* click(strip, '[data-wb-center] [data-wb-tabs-menu]')
          yield* waitStep({ page: strip, step: 'the All tabs list', locator: strip.locator('[data-wb-tab-list-item]').first(), state: 'attached' })
          yield* Effect.promise(() => strip.locator('[data-wb-tab-list-item]', { hasText: 'Tab strip: one width' }).first().hover())
          if (named) {
            yield* waitStep({ page: strip, step: 'the preview’s last lines', locator: strip.locator('[data-wb-tab-preview] p').first(), state: 'attached' })
            const preview = yield* Effect.promise(() => strip.locator('[data-wb-tab-preview]').first().innerText())
            assert.match(preview, /notrecode · (Needs your answer|Waits for you|Working)/u, `the preview names the state: ${preview}`)
            assert.match(preview, /Reading the tab strip’s widths\./u, `the preview shows the last lines it said: ${preview}`)
          }
          yield* paths.shoot(strip, 'dock-review/switcher-desktop.png')
          yield* pressKey(strip, 'Escape')

          /**
           * Every tab of the strip as the page draws it, with the width the fitter wrote (`data-wb-fit-width`, `null`
           * while the tabs fit) and what its title needs: the numbers the adaptive strategy is judged by, read off the
           * browser rather than the styles.
           */
          const fittedBoxes = () =>
            Effect.promise(() =>
              strip.evaluate(() => {
                const tabs = [...document.querySelectorAll('[data-wb-center] [data-wb-tabs] [data-wb-tab]')].filter(
                  tab => tab.closest('[data-wb-bottom]') === null,
                )
                return tabs.map(tab => {
                  const title = tab.querySelector('[data-wb-tab-title]')
                  const box = tab.getBoundingClientRect()
                  const titleBox = title?.getBoundingClientRect()
                  const fit = tab.getAttribute('data-wb-fit-width')
                  return {
                    id: tab.getAttribute('data-wb-tab') ?? '',
                    width: Math.round(box.width),
                    fit: fit === null ? null : Number(fit),
                    need: title === null || titleBox === undefined ? Math.round(box.width) : Math.round(title.scrollWidth + (box.width - titleBox.width)),
                    cut: title === null ? false : title.scrollWidth > title.clientWidth + 1,
                  }
                })
              }),
            )
          const widths = (boxes: ReadonlyArray<{ readonly width: number }>) => boxes.map(box => box.width).join('/')

          // Adaptive is the default: each tab takes the width its title needs, up to the cap, and nobody shrinks while
          // they all fit. A short title beside a long one shows what that buys.
          const adaptive = yield* prefers('web.tabWidth', 'adaptive')
          yield* prefers('web.tabWidthCap', 240)
          yield* prefers('web.tabProject', 'off')
          const made = (title: string) =>
            Effect.map(call('threads.create', { title, project: 'notrecode' }), reply => Schema.decodeUnknownSync(Schema.fromJsonString(Created))(reply).id)
          // Three tabs whose titles fit side by side: a short one, a medium one and a long one cut at the cap.
          const shortId = yield* made('Fix flaky test')
          const longId = yield* made('Hover a row in All tabs and read its last lines')
          strip = yield* open(desktop)
          yield* waitStep({
            page: strip,
            step: 'the adaptive strip page connects',
            locator: strip.locator('#connection[data-status="connected"]'),
            state: 'attached',
          })
          const adaptiveTools = yield* pairedTools(strip, desktop)
          // The page's own New thread tab leads the strip: a short title and a long one beside it make three.
          yield* openTab(adaptiveTools, shortId, 2)
          yield* openTab(adaptiveTools, longId, 3)
          yield* away()
          yield* paths.shoot(strip, 'dock-review/tabs-adaptive-3-desktop.png')
          if (adaptive) {
            // Three tabs that fit: no width written, each as wide as its need, and the short one narrower than the long.
            const three = yield* fittedBoxes()
            assert.isTrue(
              three.every(box => box.fit === null),
              `a strip that fits writes no width: ${widths(three)}`,
            )
            // Only the cap cuts a title here: a tab at 240 px may be, and one under it may not.
            assert.isTrue(
              three.every(box => !box.cut || box.width >= 240),
              `only the cap cuts a title while the tabs fit: ${widths(three)}`,
            )
            assert.isTrue((three[1]?.width ?? 0) < (three[2]?.width ?? 0), `the short title is a narrower tab: ${widths(three)}`)
            assert.isTrue(
              three.every(box => box.width <= 241),
              `no tab grows past its cap of 240 px: ${widths(three)}`,
            )
          }

          // Four more tabs: seven no longer fit, so the widest give way — and never a title that is whole while a wider
          // tab stands beside it.
          for (const [index, threadId] of opened.slice(1, 5).entries()) yield* openTab(adaptiveTools, threadId, 4 + index)

          yield* tabs(7)
          yield* away()
          yield* paths.shoot(strip, 'dock-review/tabs-adaptive-7-desktop.png')
          const seven = yield* fittedBoxes()
          if (adaptive) {
            assert.isTrue(
              seven.every(box => !box.cut || seven.every(other => other.width >= box.width - 1)),
              `the widest gave way first: ${widths(seven)}`,
            )
            // A short title is never cut while a longer tab is still wider than it.
            for (const box of seven)
              if (!box.cut)
                assert.isTrue(
                  seven.filter(other => other.width < box.width - 1).every(other => other.cut),
                  `a whole title beside a narrower cut one: ${widths(seven)}`,
                )

            // A close under the pointer keeps every other width where it was, until the pointer leaves the strip.
            const before = yield* fittedBoxes()
            const closing = strip
              .locator('[data-wb-center] [data-wb-tabs] [data-wb-tab]', { hasText: 'Hover a row in All tabs' })
              .first()
              .locator('[data-wb-close]')
            yield* Effect.promise(() => closing.hover())
            yield* Effect.promise(() => closing.click())
            yield* tabs(6)
            yield* Effect.promise(() => strip.waitForTimeout(300))
            const held = yield* fittedBoxes()
            assert.deepStrictEqual(
              held.map(box => box.width),
              before.filter(box => held.some(each => each.id === box.id)).map(box => box.width),
              `the widths hold under the pointer: before ${widths(before)}, after ${widths(held)}`,
            )
            // Leaving the strip measures again: the six tabs take the room the seventh had.
            yield* away()
            yield* Effect.promise(() => strip.waitForTimeout(400))
            const refitted = yield* fittedBoxes()
            assert.isTrue(
              refitted.every(box => box.width >= (held.find(each => each.id === box.id)?.width ?? 0)),
              `the widths grow once the pointer leaves: held ${widths(held)}, refitted ${widths(refitted)}`,
            )
          }

          // Six more tabs: twelve at the floor, every one the same width, and the row scrolls rather than going narrower.
          for (const [index, threadId] of opened.slice(5, 11).entries()) yield* openTab(adaptiveTools, threadId, 7 + index)
          yield* tabs(12)
          yield* away()
          yield* paths.shoot(strip, 'dock-review/tabs-adaptive-12-desktop.png')
          if (adaptive) {
            const twelve = yield* fittedBoxes()
            assert.isTrue(
              twelve.every(box => box.width === 104),
              `twelve tabs stand at the 104 px floor: ${widths(twelve)}`,
            )
            assert.isTrue(
              twelve.every(box => box.fit === 104),
              `the fitter wrote the floor: ${JSON.stringify(twelve.map(box => box.fit))}`,
            )
            assert.isTrue(
              yield* Effect.promise(() =>
                strip.evaluate(() => {
                  const list = document.querySelector('[data-wb-center] [data-wb-tabs]')
                  return list === null ? false : list.scrollWidth > list.clientWidth + 1
                }),
              ),
              'the row scrolls once the floor does not fit',
            )
          }

          /**
           * Every pair of capitals in a mark of this page, against that mark's inner width: the mark is the shared one
           * (`@notrecode/web-plugin/project-mark`), so this reads both a tab's and a thread row's. The clone carries the
           * mark's classes and nothing else, and the widest pair is the one that has to fit.
           */
          const airOfPairs = (page: Page, selector: string) =>
            Effect.promise(() =>
              page.evaluate(where => {
                const sample = document.querySelector(where)
                if (sample === null) return { pairs: 0, tightest: '', slack: 0 }
                const probe = sample.cloneNode(false)
                // The clone is the page's own element: a node of the document is an `HTMLElement` here.
                if (!(probe instanceof HTMLElement)) return { pairs: 0, tightest: '', slack: 0 }
                probe.style.position = 'absolute'
                probe.style.visibility = 'hidden'
                probe.style.left = '-1000px'
                const text = document.createTextNode('')
                probe.append(text)
                document.body.append(probe)
                const range = document.createRange()
                const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
                let pairs = 0
                let tightest = ''
                let slack = Number.POSITIVE_INFINITY
                for (const first of letters) {
                  for (const second of letters) {
                    text.data = `${first}${second}`
                    range.selectNodeContents(probe)
                    // Read once the pair is in the box: its inner width (`clientWidth`, the padding box) against the
                    // letters they are, so what is left over is the air on both sides together.
                    const air = probe.clientWidth - range.getBoundingClientRect().width
                    pairs += 1
                    if (air < slack) {
                      slack = air
                      tightest = text.data
                    }
                  }
                }
                probe.remove()
                return { pairs, tightest, slack: Math.round(slack * 10) / 10 }
              }, selector),
            )

          // A project on a strip this crowded: a prefix at the floor would leave the title a stub, so each tab asks its
          // own width and the prefix steps out — the rule a fixed strip's tab answers, which a tab the fitter gave a
          // width to answers as well.
          const crowdedNamed = yield* prefers('web.tabProject', 'full')
          strip = yield* open(desktop)
          yield* waitStep({
            page: strip,
            step: 'the crowded strip page connects',
            locator: strip.locator('#connection[data-status="connected"]'),
            state: 'attached',
          })
          const crowded = yield* pairedTools(strip, desktop)
          for (const [index, threadId] of opened.slice(0, 11).entries()) yield* openTab(crowded, threadId, 2 + index)
          yield* tabs(12)
          yield* away()
          if (crowdedNamed) {
            yield* waitStep({
              page: strip,
              step: 'a prefix that steps out',
              locator: strip.locator('[data-wb-center] [data-wb-tab-project]').first(),
              state: 'attached',
            })
            yield* paths.shoot(strip, 'dock-review/tabs-adaptive-12-project-desktop.png')
            const crowdedBoxes = yield* tabBoxes()
            assert.isTrue(
              crowdedBoxes.every(box => box.width === 104),
              `twelve named tabs stand at the floor: ${report(crowdedBoxes)}`,
            )
            assert.isTrue(
              crowdedBoxes.every(box => !box.prefix && !box.dot),
              `a tab at the floor shows no project, nor its dot: ${report(crowdedBoxes)}`,
            )
          }

          // The project's mark, its two letters, or its folder name before the title: three pictures, one write each,
          // and every one of them a page opened after the write that swaps the plugin generation. `withProject` stays
          // true while the page the pictures come from draws a project at all, which is what the marks below need.
          let withProject = false
          for (const [show, picture] of [
            ['icon', 'tabs-project-icon-desktop'],
            ['short', 'tabs-project-short-desktop'],
            ['full', 'tabs-project-full-desktop'],
          ] as const) {
            withProject = yield* prefers('web.tabProject', show)
            strip = yield* open(desktop)
            yield* waitStep({
              page: strip,
              step: `the ${show} strip page connects`,
              locator: strip.locator('#connection[data-status="connected"]'),
              state: 'attached',
            })
            const marks = yield* pairedTools(strip, desktop)
            yield* openTab(marks, opened[0] ?? '', 2, false)
            yield* openTab(marks, opened[10] ?? '', 3)
            // The project a thread is in is read after the page is drawn: wait for the part each mode draws, so a
            // picture is never of a strip whose names have not arrived.
            const drawn = show === 'icon' ? '[data-wb-tab-project-mark]' : show === 'short' ? '[data-wb-tab-project]' : '[data-wb-tab-project-dot]'
            if (withProject)
              yield* waitStep({ page: strip, step: `a ${show} mark`, locator: strip.locator(`[data-wb-center] ${drawn}`).first(), state: 'attached' })
            // The mark's own width was the fault: `AW` lost its left edge and `NO` touched both sides. Every pair of
            // capitals keeps a pixel of air inside the mark now, in the tab and in the thread list, which share it.
            if (withProject && show === 'icon') {
              const tabPairs = yield* airOfPairs(strip, '[data-wb-center] [data-wb-tab-project-mark]')
              assert.isTrue(
                tabPairs.pairs === 676 && tabPairs.slack >= 1,
                `a tab's mark holds 676 pairs with air, the tightest ${tabPairs.tightest} by ${tabPairs.slack}px: ${JSON.stringify(tabPairs)}`,
              )
            }
            yield* away()
            yield* paths.shoot(strip, `dock-review/${picture}.png`)
          }

          // The thread list's own marks, grouped by project: the same square as a tab's, so a person sees one mark for one
          // folder on both surfaces. Grouped by its address, which is how a link to that list reads.
          const grouped = yield* openAt(desktop, '/?p.threads.group=project')
          yield* waitStep({ page: grouped, step: 'the project groups', locator: grouped.locator('[data-project-mark]').first(), state: 'attached' })
          if (withProject) {
            const rowPairs = yield* airOfPairs(grouped, '[data-project-mark]')
            assert.isTrue(
              rowPairs.pairs === 676 && rowPairs.slack >= 1,
              `a thread row's mark holds 676 pairs with air, the tightest ${rowPairs.tightest} by ${rowPairs.slack}px: ${JSON.stringify(rowPairs)}`,
            )
          }
          yield* Effect.promise(() => grouped.mouse.move(2, 2))
          yield* paths.shoot(grouped, 'dock-review/thread-marks-desktop.png')
          yield* Effect.promise(() => grouped.close())

          // The settings rows a person reads: plain words for the width, its cap and the project before a tab.
          yield* prefers('web.tabProject', 'off')
          const withRows = yield* prefers('web.tabWidthCap', 240)
          strip = yield* open(desktop)
          yield* waitStep({
            page: strip,
            step: 'the settings page connects',
            locator: strip.locator('#connection[data-status="connected"]'),
            state: 'attached',
          })
          yield* openSettings(strip, desktop)
          // The picture is of the three rows where a person meets them, in the Layout topic, read by their first line:
          // the name they carry is a word, never a key.
          if (withRows) {
            yield* waitStep({
              page: strip,
              step: 'the tab width row',
              locator: strip.locator('[data-setting-choice="web.tabWidth"]').first(),
              state: 'attached',
            })
            yield* waitStep({ page: strip, step: 'the project row', locator: strip.locator('[data-key="web.tabProject"]').first(), state: 'attached' })
            const rowNames = yield* Effect.promise(async () => {
              await strip.locator('[data-key="web.tabWidth"]').first().scrollIntoViewIfNeeded()
              const line = async (key: string) => (await strip.locator(`[data-key="${key}"] label`).first().innerText()).split('\n')[0] ?? ''
              return { width: await line('web.tabWidth'), cap: await line('web.tabWidthCap'), project: await line('web.tabProject') }
            })
            assert.deepStrictEqual(
              rowNames,
              { width: 'Tab width', cap: 'Widest a tab grows', project: 'Project before a tab' },
              `the three rows read in plain words: ${JSON.stringify(rowNames)}`,
            )
          }
          yield* paths.shoot(strip, 'dock-review/settings-tabs-desktop.png')
          yield* pressKey(strip, 'Escape')

          // Once in the dark: the same strip, its tabs as wide as their titles need.
          yield* prefers('web.theme', { mode: 'dark', name: 'default' })
          strip = yield* open({ ...desktop, colorScheme: 'dark' })
          yield* waitStep({
            page: strip,
            step: 'the dark strip page connects',
            locator: strip.locator('#connection[data-status="connected"]'),
            state: 'attached',
          })
          // `data-scheme` on the root is what every `--notre-*` variable reads: the picture waits for the dark one.
          yield* Effect.promise(() => strip.waitForFunction(() => document.documentElement.dataset['scheme'] === 'dark', undefined, { timeout: 30_000 }))
          const dark = yield* pairedTools(strip, desktop)
          yield* openTab(dark, shortId, 2)
          yield* openTab(dark, longId, 3)
          yield* away()
          yield* paths.shoot(strip, 'dock-review/tabs-adaptive-3-dark-desktop.png')

          // A phone draws no strip: its tabs are the rows of the sheet the drawer holds, and no row previews anything.
          const sheet = yield* open(phone)
          yield* waitStep({ page: sheet, step: 'the phone connects', locator: sheet.locator('#connection[data-status="connected"]'), state: 'attached' })
          const sheetTools = yield* pairedTools(sheet, phone)
          for (const threadId of [opened[0] ?? '', opened[10] ?? '', opened[1] ?? ''])
            yield* sheetTools.call('page.thread.open', { threadId, newTab: true, background: true })
          yield* openMenu(sheet, phone)
          yield* waitStep({ page: sheet, step: 'the phone’s tab rows', locator: sheet.locator('[data-wb-tab-list-item]').first(), state: 'attached' })
          yield* Effect.promise(() => sheet.locator('[data-wb-tab-list-item]').nth(1).hover())
          assert.equal(yield* Effect.promise(() => sheet.locator('[data-wb-tab-preview]').count()), 0, 'a phone row previews nothing')
          yield* paths.shoot(sheet, 'dock-review/switcher-phone.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process with a real supervisor and Chromium at four pages, twelve threads created; the first
      // terminal waits for Vite.
      240_000,
    )
  })
})
