import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { fill, notreCli, openSession, openStatus, platform, press, seeText } from '@notrecode/web-plugin/testing'

/**
 * The Working card above the composer names the tool call the turn runs: while a shell call is held open by a gate file,
 * the card carries the command it runs. The card is not drawn while the turn has no call to name (the empty placeholder an
 * effect test covers: `live-work.effect.test.ts`); this browser check proves the card draws once it has its row.
 *
 * Screenshots under `plugins/agent-loop/artifacts/working-row/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const desktop = { name: 'desktop', width: 1280, height: 800 } as const

/** Writes on the page's root, frame by frame from its first one, each time the Status button comes into sight or leaves it. */
const watchStatusButton = () => {
  let last: boolean | undefined
  let frame = 0
  let previous = ''
  const look = (at: number) => {
    frame += 1
    const button = document.querySelector('[data-ui-item="core:status"] button')
    const drawn = button?.checkVisibility({ visibilityProperty: true })
    const root = document.documentElement
    const seat = button?.parentElement
    const state = JSON.stringify({
      status: drawn === undefined ? 'absent' : drawn ? 'drawn' : 'folded',
      seat: seat ? getComputedStyle(seat).display : null,
      width: innerWidth,
      interrupt: document.querySelector('#interrupt')?.checkVisibility() ?? false,
      ready: document.readyState,
    })
    if (state !== previous) {
      const trace = root.getAttribute('data-status-frames') ?? ''
      root.setAttribute('data-status-frames', `${trace}\nframe ${frame} at ${Math.round(at)}ms ${state}`)
      previous = state
    }
    if (drawn !== undefined && drawn !== last) {
      root.setAttribute('data-status-seen', `${root.getAttribute('data-status-seen') ?? ''} ${drawn ? 'drawn' : 'folded'}`.trim())
      last = drawn
    }
    requestAnimationFrame(look)
  }
  requestAnimationFrame(look)
}

describe('web: the Working card names the tool call it holds', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws the Working card with the running command while a tool call runs',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-working-row-' })
          const gate = path.join(gates, 'open')
          yield* Effect.addFinalizer(() => Effect.ignore(fs.writeFileString(gate, '')))
          const script = JSON.stringify([
            // One quick call first, so the card's island is mounted before the call it will name arrives.
            { match: 'Think first', toolCalls: [{ id: 'warm', name: 'shell_run', params: { command: 'sleep 0.5' } }] },
            {
              match: 'Think first',
              toolCalls: [
                {
                  id: 'think-1',
                  name: 'shell_run',
                  params: { command: `while [ ! -e ${gate} ] && [ -d ${gates} ]; do sleep 0.05; done` },
                },
              ],
            },
            { match: 'Think first', text: ['Done.'] },
          ])
          yield* fs.makeDirectory(path.join(project, 'artifacts', 'working-row'), { recursive: true })
          const { open, paths, pageErrors, home } = yield* openSession(script, {
            devArgs: ['--project', project],
            artifacts: path.join(project, 'artifacts'),
          })
          for (const args of [
            ['config', 'set', 'agent-loop.agents', JSON.stringify([{ id: 'default', tools: ['shell.run'] }])],
            ['config', 'set', 'approvals.mode', 'full-access'],
            // The command stays in the turn however slow the host is: by default it leaves it after 30 s.
            ['config', 'set', 'tools.shellDetachAfterMs', '0'],
          ])
            yield* notreCli(home, args)
          const page = yield* open(desktop)
          yield* fill(page, '#message-draft', 'Think first')
          yield* press(page, '#message-draft', 'Enter')
          yield* Effect.promise(() =>
            page.locator('#messages [data-part="calls-head"][data-status="running"]', { hasText: 'while' }).waitFor({ timeout: 60_000 }),
          )
          // The card is folded into the thread's one line until Status is opened.
          yield* openStatus(page, '', '[data-part="working-items"] [data-part="working-detail"]')
          yield* Effect.promise(() =>
            page.waitForFunction(
              () => (document.querySelector('[data-part="working-items"] [data-part="working-detail"]')?.textContent ?? '').includes('while'),
              undefined,
              { timeout: 30_000 },
            ),
          )
          const card = page.locator('[data-part="working-items"] [data-part="working"]')
          const detail = yield* Effect.promise(() => card.locator('[data-part="working-detail"]').innerText())

          // Owner 2026-12-16: no spinner anywhere but the composer's send progress. The Working card and the timeline's
          // Working line sweep light across their words; under reduced motion the words hold a still tint.
          const working = ['[data-part="working-items"] [data-part="working"]', '#messages [data-part="working"]']
          const marks = (motion: 'reduce' | 'no-preference') =>
            Effect.promise(async () => {
              await page.emulateMedia({ reducedMotion: motion })
              return page.evaluate(
                selectors =>
                  selectors.map(selector => {
                    const region = document.querySelector(selector)
                    const elements = region === null ? [] : [region, ...region.querySelectorAll('*')]
                    const animations = elements.flatMap(element => [null, '::before', '::after'].map(pseudo => getComputedStyle(element, pseudo).animationName))
                    const word = region?.querySelector('[data-shimmer]')
                    return {
                      selector,
                      loops: animations.filter(name => name !== 'none' && name !== 'shimmer'),
                      word:
                        word === null || word === undefined ? null : { animation: getComputedStyle(word).animationName, color: getComputedStyle(word).color },
                    }
                  }),
                working,
              )
            })
          const reduced = yield* marks('reduce')
          const moving = yield* marks('no-preference')
          yield* Effect.promise(() => page.emulateMedia({ reducedMotion: 'reduce' }))
          for (const region of moving) {
            assert.deepStrictEqual(region.loops, [], `${region.selector} moves nothing but its words`)
            assert.strictEqual(region.word?.animation, 'shimmer', `${region.selector} sweeps its words`)
          }
          for (const region of reduced) {
            assert.strictEqual(region.word?.animation, 'none', `${region.selector} holds still under reduced motion`)
            assert.notStrictEqual(region.word?.color, 'rgba(0, 0, 0, 0)', `${region.selector} keeps its words visible under reduced motion`)
          }
          // Nothing else turns while the turn runs: the thread list row and the subagent rows draw a still accent dot, the
          // tab keeps its icon under a still ring, and the running calls' head sweeps its "Running".
          yield* Effect.promise(() => page.emulateMedia({ reducedMotion: 'no-preference' }))
          const still = yield* Effect.promise(() =>
            page.evaluate(() => {
              const spinning = [...document.querySelectorAll('*')].flatMap(element =>
                [null, '::before', '::after'].flatMap(pseudo =>
                  getComputedStyle(element, pseudo).animationName === 'spin' && element.closest('[data-running-tool]') === null
                    ? [`${element.tagName.toLowerCase()}${pseudo ?? ''} ${element.getAttribute('data-part') ?? element.className}`]
                    : [],
                ),
              )
              const glyph = document.querySelector('[data-part="run-state"][data-state="running"], [data-part="row-glyph"][data-state="running"]')
              const glyphMark = glyph === null ? null : getComputedStyle(glyph, '::before')
              const ring = document.querySelector('[data-wb-busy] [data-wb-busy-ring]')
              const head = document.querySelector('#messages [data-part="calls-head"][data-status="running"]')
              const headWord = head?.querySelector('[data-shimmer]')
              const headIcon = head?.querySelector('[data-part="calls-icon"]')
              return {
                spinning,
                glyph: glyphMark === null ? null : { animation: glyphMark.animationName, width: glyphMark.width, background: glyphMark.backgroundColor },
                ring: ring === null ? null : getComputedStyle(ring).animationName,
                tabIcons: document.querySelector('[data-wb-busy]')?.children.length ?? 0,
                headWord:
                  headWord === null || headWord === undefined ? null : { text: headWord.textContent, animation: getComputedStyle(headWord).animationName },
                headIcon: headIcon === null || headIcon === undefined ? null : getComputedStyle(headIcon).animationName,
              }
            }),
          )
          yield* Effect.promise(() => page.emulateMedia({ reducedMotion: 'reduce' }))
          assert.deepStrictEqual(still.spinning, [], 'nothing spins but the composer send progress')
          assert.deepStrictEqual(still.glyph?.animation, 'none', 'the thread list row draws a still mark')
          assert.strictEqual(still.glyph?.width, '8px', 'the thread list row draws the 8 px state mark')
          assert.notStrictEqual(still.glyph?.background, 'rgba(0, 0, 0, 0)', 'the thread list dot is filled')
          assert.strictEqual(still.ring, 'none', 'the busy tab wears a still ring')
          assert.isAtLeast(still.tabIcons, 2, 'the busy tab keeps its icon beside the ring')
          assert.deepStrictEqual(still.headWord, { text: 'Running', animation: 'shimmer' }, 'the running calls head sweeps its word')
          assert.strictEqual(still.headIcon, 'none', 'the running calls head icon holds still')
          yield* paths.shoot(page, 'working-row/desktop-01-running-tool.png')
          // Unfolded: the command that runs stands above the finished one, whose time says it is over.
          yield* Effect.promise(() => card.locator('[data-part="working-toggle"]').click())
          const steps = yield* Effect.promise(() => card.locator('[data-step]').evaluateAll(rows => rows.map(row => row.getAttribute('data-status'))))
          assert.deepStrictEqual(steps, ['running', 'done'])
          yield* paths.shoot(page, 'working-row/desktop-03-unfolded.png')
          // Loaded while a turn runs, the page draws Status once where it stays: a phone drew it in the row and folded it into
          // ⋯ a moment later, so a press in between was lost.
          yield* Effect.promise(() => page.addInitScript(watchStatusButton))
          const seenOnLoad = Effect.fn('status button seen on load')(function* (expected: string, reason: string) {
            yield* Effect.promise(() => page.reload())
            yield* Effect.promise(() => page.locator('#interrupt').waitFor())
            const snapshot = yield* Effect.promise(() =>
              page.locator('html').evaluate(root => ({
                seen: root.getAttribute('data-status-seen'),
                frames: root.getAttribute('data-status-frames'),
              })),
            )
            assert.strictEqual(snapshot.seen, expected, `${reason}\nStatus frames: ${snapshot.frames ?? 'none sampled'}`)
          })
          yield* seenOnLoad('drawn', 'a desktop keeps the button in the row')
          yield* Effect.promise(() => page.setViewportSize({ width: 390, height: 844 }))
          yield* seenOnLoad('folded', 'a phone never draws the button it folds')
          // A phone that loads the page mid-command heard nothing start: its card still names the command, and stays unfolded as
          // the person left it (`StripFold`).
          yield* Effect.promise(() => page.reload())
          yield* openStatus(page, '', '[data-part="working-items"] [data-part="working-toggle"]')
          yield* Effect.promise(() => card.locator('[data-part="working-toggle"][aria-expanded="true"]').waitFor())
          yield* Effect.promise(() => card.locator('[data-part="working-detail"]', { hasText: 'while' }).waitFor())
          yield* Effect.promise(() => card.locator('[data-step][data-status="done"]').waitFor())
          yield* paths.shoot(page, 'working-row/phone-03-unfolded.png')
          yield* Effect.promise(() => card.locator('[data-part="working-toggle"]').click())
          yield* Effect.promise(() => card.locator('[data-part="working-toggle"][aria-expanded="false"]').waitFor())
          yield* paths.shoot(page, 'working-row/phone-01-running-tool.png')
          const word = yield* Effect.promise(() => card.locator('[data-part="working-detail"]').evaluate(element => element.getBoundingClientRect().width))
          assert.isAtLeast(word, 140, 'a phone still reads what the turn waits for')
          yield* Effect.promise(() => page.setViewportSize({ width: desktop.width, height: desktop.height }))

          yield* fs.writeFileString(gate, '')
          yield* seeText(page, '#messages', 'Done.')
          yield* Effect.promise(() => page.setViewportSize({ width: 390, height: 844 }))
          yield* Effect.promise(() => page.reload())
          yield* Effect.promise(() => page.locator('[data-ui-item="core:status"] button').waitFor())
          yield* paths.shoot(page, 'working-row/phone-02-done.png')
          yield* Effect.promise(() => page.setViewportSize({ width: desktop.width, height: desktop.height }))
          yield* paths.shoot(page, 'working-row/desktop-02-done.png')

          assert.include(detail, 'while', 'the card names the running command')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      120_000,
    )
  })
})
