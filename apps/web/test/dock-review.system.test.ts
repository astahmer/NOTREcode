import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Schema } from 'effect'
import { fill, openMenu, openSession, pairedTools, platform, press, pressKey, seeAttached, seeVisible, type Viewport, waitStep } from '@notrecode/web-testing'

/**
 * The lead's review of round 33 on the real page, at 1280 and 390 px: the status bar's layout chip names the shown
 * layout and its menu switches (the left layout keeps what it showed), reverts, saves as new, renames, deletes and
 * resets; the bottom panel hides whole and maximizes, its status item counts its views; closing a terminal whose shell
 * runs something asks first, and a shell at its prompt closes silently.
 *
 * Then the same page's strip: `web.tabWidth: fixed` holds every tab of a strip at one width, `web.tabProject` names a
 * tab's project before its title while the strip's tabs come from more than one project, and the All tabs switcher
 * previews the row it rests on. Each tab opens through the page command that opens a thread in a tab of its own
 * (`page.thread.open` with `newTab`), never by hunting for a row; a setting's write swaps the plugin generation and
 * withdraws the page's pairing, so the pass pairs again after the write it needs.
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
          const { open, paths, pageErrors } = yield* openSession(script, {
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
            boxes: ReadonlyArray<{ readonly width: number; readonly titleWidth: number; readonly titleGap: number; readonly prefix: boolean; readonly dot: boolean }>,
          ) =>
            boxes.map(box => `${box.width}px/${box.prefix ? 'named' : 'bare'}${box.dot ? ' ·' : ''}/title ${box.titleWidth}px, ${box.titleGap}px free`).join('; ')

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
            assert.isAtLeast(
              (shown?.top ?? 0) - (shown?.tabTop ?? 0),
              shown?.line ?? 0,
              `the cross keeps clear of the tab’s line: ${JSON.stringify(shown)}`,
            )
            // Its cross is always up, so its title reserves the button's room: the words end before it, an ellipsis there.
            assert.isTrue(
              (shown?.titleRight ?? Number.POSITIVE_INFINITY) <= (shown?.left ?? 0),
              `the shown tab’s title ends before its cross: ${JSON.stringify(shown)}`,
            )

            // The same at the pointer: a tab the person points at that is not the shown one, whose cross appears with the
            // tab's own hover colour behind it.
            yield* Effect.promise(() =>
              strip.locator('[data-wb-center] [data-wb-tabs] [data-wb-tab]', { hasText: 'Hover a row in All tabs' }).first().hover(),
            )
            // The pointer's arrival starts two fades (the tab's colour, the button's opacity): read them once they rest.
            yield* Effect.promise(() => strip.waitForTimeout(400))
            const underlined = yield* closeOf(tabTitles[10] ?? '')
            assert.isFalse(letsLettersThrough(underlined), `a pointed-at tab's cross hides the letters too: ${JSON.stringify(underlined)}`)
            yield* paths.shoot(strip, 'dock-review/tabs-close-hover-desktop.png')
            yield* away()

            // Pressed, the cross keeps its box: a button that scales or drops under the finger can be missed.
            const before = yield* closeOf(tabTitles[0] ?? '')
            const cross = strip
              .locator('[data-wb-center] [data-wb-tabs] [data-wb-tab]', { hasText: 'Tab strip: one width' })
              .first()
              .locator('[data-wb-close]')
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
          const named = yield* prefers('web.tabProject', true)
          strip = yield* open(desktop)
          yield* waitStep({ page: strip, step: 'the named strip page connects', locator: strip.locator('#connection[data-status="connected"]'), state: 'attached' })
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
            assert.isTrue(
              wide.filter(box => box.prefix).length === 2,
              `the two tabs from a project name it at 180 px: ${report(wide)}`,
            )
            // A prefix cut at three tenths keeps its dot: inside the name, the ellipsis took it with the letters.
            assert.isTrue(
              wide.filter(box => box.dot).length === 2,
              `a named tab keeps its dot beside the cut name: ${report(wide)}`,
            )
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
            locator: strip.locator('[data-wb-center] [data-wb-tabs] [data-wb-tab] [data-wb-busy], [data-wb-center] [data-wb-tabs] [data-wb-tab] [data-wb-waiting]').first(),
            state: 'attached',
          })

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

          // A fitted strip is what a person who touched no setting has: there the cross stands beside the title, as it
          // always has, and hides nothing. This picture is also the before/after pair with main, whose strips are all
          // fitted — the write is refused there, and the page draws its own fitted strip.
          // The prefix off as well: this picture pairs with main's, where neither setting exists, and the pair is about
          // the strip's widths.
          yield* prefers('web.tabProject', false)
          yield* prefers('web.tabWidth', 'fit')
          strip = yield* open(desktop)
          yield* waitStep({ page: strip, step: 'the fitted strip page connects', locator: strip.locator('#connection[data-status="connected"]'), state: 'attached' })
          const fittedTools = yield* pairedTools(strip, desktop)
          yield* openTab(fittedTools, opened[0] ?? '', 2, false)
          yield* openTab(fittedTools, opened[10] ?? '', 3)
          yield* away()
          yield* paths.shoot(strip, 'dock-review/tabs-fit-desktop.png')
          const fitted = yield* closeOf(tabTitles[0] ?? '')
          assert.isTrue(
            fitted !== undefined && fitted.titleRight <= fitted.left,
            `a fitted strip keeps the cross beside the title, never over it: ${JSON.stringify(fitted)}`,
          )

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
