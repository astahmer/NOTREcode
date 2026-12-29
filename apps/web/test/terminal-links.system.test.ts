import { assert, describe, it } from '@effect/vitest'
import { launchBrowser } from '@notrecode/web-testing'
import { Effect } from 'effect'
import { build } from 'vite'

/**
 * An http(s) address the shell printed, in the terminal panel's own emulator (`xterm-view.ts`) on a real browser: a click
 * opens it in a new tab, and dragging over it selects it and opens nothing. A long replay is drawn while it fills in.
 * The module is mounted alone, with no shell behind it: what prints the text does not matter here.
 */

const address = 'http://links.test/ready?from=terminal'

/** The emulator module and its stylesheet, built as the page's chunk is. */
const emulator = Effect.promise(async () => {
  const built = await build({
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: { entry: new URL('../../../plugins/terminal/src/ui/xterm-view.ts', import.meta.url).pathname, formats: ['iife'], name: 'emulator' },
    },
  })
  const files = (Array.isArray(built) ? built : 'output' in built ? [built] : []).flatMap(each => each.output)
  return {
    script: files.flatMap(file => (file.type === 'chunk' ? [file.code] : [])).join('\n'),
    style: files.flatMap(file => (file.type === 'asset' ? [String(file.source)] : [])).join('\n'),
  }
})

describe('an address in the terminal', () => {
  it.live(
    'opens in a new tab on a click, and is only selected by a drag',
    () =>
      Effect.gen(function* () {
        const { script, style } = yield* emulator
        const browser = yield* launchBrowser()
        yield* Effect.promise(async () => {
          const context = await browser.newContext()
          await context.route('http://links.test/**', route =>
            route.fulfill({ contentType: 'text/html', body: '<div id="host" style="width:800px;height:300px"></div>' }),
          )
          const page = await context.newPage()
          await page.goto('http://links.test/')
          await page.addStyleTag({ content: style })
          await page.addScriptTag({ content: script })
          await page.evaluate(`
            window.selected = ''
            window.opens = 0
            document.addEventListener('click', event => {
              if (event.target instanceof HTMLAnchorElement) window.opens += 1
            })
            emulator.attach(document.querySelector('#host'), {
              onData: () => {},
              onResize: () => {},
              onSelection: excerpt => { window.selected = excerpt?.text ?? '' },
              onSendSelection: () => {},
            }).write(${JSON.stringify(`${address} is up`)})
          `)
          const row = page.locator('.xterm-rows > div', { hasText: address })
          const box = await row.boundingBox()
          if (box === null) throw new Error('the row with the address is not drawn')
          const y = box.y + box.height / 2
          // xterm finds the link under the pointer before a press can open it, and says so with the pointer cursor.
          const hovered = page.locator('.xterm-cursor-pointer')

          await page.mouse.move(box.x + 20, y)
          await hovered.waitFor()
          await page.mouse.down()
          await page.mouse.move(box.x + 120, y, { steps: 5 })
          await page.locator('.xterm-selection > div').first().waitFor({ state: 'attached' })
          // Drawing the selection forgets the link until the pointer moves again: released on the link, as a person does.
          await page.mouse.move(box.x + 130, y)
          await hovered.waitFor()
          await page.mouse.up()
          await page.waitForFunction('window.selected !== ""')
          assert.strictEqual(await page.evaluate('window.opens'), 0, 'the drag opened nothing')

          await page.mouse.move(box.x + 60, y + 100)
          await hovered.waitFor({ state: 'detached' })
          await page.mouse.move(box.x + 60, y)
          await hovered.waitFor()
          const opened = context.waitForEvent('page')
          await page.mouse.click(box.x + 60, y)
          const tab = await opened
          await tab.waitForURL(address)
          assert.strictEqual(await tab.evaluate('window.opener'), null)
        })
      }).pipe(Effect.scoped),
    // Builds the emulator's chunk and launches a browser.
    60_000,
  )
})

describe('the saved output a reload replays', () => {
  it.live(
    'is drawn while it fills in, down to its newest line',
    () =>
      Effect.gen(function* () {
        const { script, style } = yield* emulator
        const browser = yield* launchBrowser()
        const lines = Array.from({ length: 1_500 }, (_, index) => `line ${index} of an invented build`)
        const replay = [...lines, 'the newest line'].join('\r\n')
        const screens = yield* Effect.promise(async () => {
          const page = await browser.newPage()
          await page.setContent('<div id="host" style="width:800px;height:300px"></div>')
          await page.addStyleTag({ content: style })
          await page.addScriptTag({ content: script })
          // xterm ends a turn by the clock: it steps on every read, so the turns depend on the writes, not on the machine.
          await page.evaluate(`
            let clock = 0
            performance.now = () => (clock += 4)
            window.screens = new Set()
            new MutationObserver(() => {
              const drawn = document.querySelector('.xterm-rows')?.textContent.trim()
              if (drawn) window.screens.add(drawn)
            }).observe(document.querySelector('#host'), { childList: true, subtree: true, characterData: true })
            window.typed = ''
            window.terminal = emulator.attach(document.querySelector('#host'), {
              onData: text => { window.typed += text },
              onResize: () => {},
              onSelection: () => {},
              onSendSelection: () => {},
            })
            window.terminal.write(${JSON.stringify(replay)})
          `)
          // A person types and the shell answers while the replay still fills in: neither overtakes what came before it.
          await page.evaluate('window.terminal.focus()')
          await page.keyboard.type('typed')
          await page.evaluate(`window.terminal.write('\\r\\nthe answer')`)
          await page.locator('.xterm-rows > div', { hasText: 'the answer' }).waitFor()
          assert.strictEqual(await page.evaluate('window.typed'), 'typed')
          const drawn = await page.locator('.xterm-rows > div').allTextContents()
          assert.deepStrictEqual(
            drawn
              .map(row => row.trim())
              .filter(Boolean)
              .slice(-3),
            [lines.at(-1), 'the newest line', 'the answer'],
            'the answer stands below the replay',
          )
          return Number(await page.evaluate('window.screens.size'))
        })
        assert.isAtLeast(screens, 5, 'the page draws the output while it fills in, not only once it is all parsed')
      }).pipe(Effect.scoped),
    // Builds the emulator's chunk and launches a browser.
    60_000,
  )
})
