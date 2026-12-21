import { describe, expect, it } from '@effect/vitest'
import { BrowserEngines, browserEngines, type Engine, type Trial } from '../src/checks/browser-engines.ts'

/**
 * plans/17 AT4, RL3, SR2: the web suite launched Chromium only, so the real-clipboard paste, the relay pairing and the
 * replay page on a phone proved their claim on one engine. `verification/src/checks/browser-engines.ts` reruns those
 * three files on WebKit and Firefox. This is its verdict over vitest's own output — fixture in, verdict out — so an
 * engine that fails is named here, without booting a browser.
 */

const clipboard = 'apps/web/test/clipboard-image.system.test.ts'
const relay = 'plugins/relay/test/pair-browser.system.test.ts'
const replay = 'plugins/replay/test/web/replay-phone.system.test.ts'

/** vitest's stdout for one file that reported a single passing test: the lines a recorded run carries. */
const green = (file: string) => `
 RUN  v5.1.1 /repo

 ✓  system  ${file} (1 test) 4763ms
   ✓ the suite those files share (1)

 Test Files  1 passed (1)
      Tests  1 passed (1)
`

/**
 * The recorded WebKit failure of `clipboard-image`, verbatim from this machine on 2026-11-30 with the paste handler's
 * files branch removed (`const files = []` in `apps/web/src/web/views/attachments.ts`): the tray never draws the chip,
 * so the wait times out.
 */
const webkitClipboardRed = `
 RUN  v5.1.1 /repo

 FAIL  system  ${clipboard} > web: an image pasted from the real clipboard > copy an image, press paste in the composer, and see the chip and the artifact the turn sends
TimeoutError: locator.waitFor: Timeout 5000ms exceeded.
Call log:
  - waiting for locator('#attachment-tray [data-part="pending-file"] img') to be visible

 ❯  system  ${clipboard} (1 test | 1 failed) 8587ms
   ❯ web: an image pasted from the real clipboard (1)
     × copy an image, press paste in the composer, and see the chip and the artifact the turn sends 8586ms

 Test Files  1 failed (1)
      Tests  1 failed (1)
`

/** A file whose tests were all skipped: exit 0, nothing proved — the one way a green run could prove nothing. */
const skipped = (file: string) => `
 RUN  v5.1.1 /repo

 ↓  system  ${file} (1 test | 1 skipped)

 Test Files  1 skipped (1)
      Tests  1 skipped (1)
`

const trial = (engine: Engine, file: string, stdout: string, exitCode = 0): Trial => ({ engine, file, stdout, stderr: '', exitCode })

/** All six engine × file runs green, in the order the check runs them. */
const allGreen = (): ReadonlyArray<Trial> => [
  trial('webkit', clipboard, green(clipboard)),
  trial('webkit', relay, green(relay)),
  trial('webkit', replay, green(replay)),
  trial('firefox', clipboard, green(clipboard)),
  trial('firefox', relay, green(relay)),
  trial('firefox', replay, green(replay)),
]

describe('browser-engines verdict', () => {
  it('fails naming the engine, the file and the ledger row when WebKit cannot paste the image', () => {
    const verdict = BrowserEngines.verdict(
      allGreen().map(each => (each.engine === 'webkit' && each.file === clipboard ? trial('webkit', clipboard, webkitClipboardRed, 1) : each)),
    )
    expect(verdict.status).toBe('failed')
    expect(verdict.detail).toContain('webkit')
    expect(verdict.detail).toContain('clipboard-image.system.test.ts')
    expect(verdict.detail).toContain('AT4')
    // The way back in: the one command that reproduces it on that engine.
    expect(verdict.hint).toContain('NOTRECODE_BROWSER=webkit')
    expect(verdict.hint).toContain(clipboard)
    // The assertion itself, not a count: the report says what the browser did not do.
    expect(verdict.evidence).toContain('#attachment-tray [data-part="pending-file"] img')
  })

  it('passes when every engine ran every file green, and shows the six runs', () => {
    const verdict = BrowserEngines.verdict(allGreen())
    expect(verdict.status).toBe('passed')
    expect(verdict.detail).toContain('6')
    for (const file of [clipboard, relay, replay]) expect(verdict.evidence).toContain(file)
    expect(verdict.evidence).toContain('webkit')
    expect(verdict.evidence).toContain('firefox')
  })

  it('fails an engine × file that never ran, so a half run cannot pass', () => {
    const verdict = BrowserEngines.verdict(allGreen().filter(each => !(each.engine === 'firefox' && each.file === replay)))
    expect(verdict.status).toBe('failed')
    expect(verdict.detail).toContain('firefox')
    expect(verdict.detail).toContain('replay-phone.system.test.ts')
    expect(verdict.detail).toContain('SR2')
  })

  it('fails a file whose tests were all skipped, which exits 0 and proves nothing', () => {
    const verdict = BrowserEngines.verdict(
      allGreen().map(each => (each.engine === 'firefox' && each.file === relay ? trial('firefox', relay, skipped(relay), 0) : each)),
    )
    expect(verdict.status).toBe('failed')
    expect(verdict.detail).toContain('firefox')
    expect(verdict.detail).toContain(relay)
  })

  it('names the ledger rows it closes and the engines beyond Chromium', () => {
    expect(BrowserEngines.targets.map(target => target.ledger)).toEqual(['AT4', 'RL3', 'SR2'])
    expect(BrowserEngines.engines).toEqual(['webkit', 'firefox'])
  })

  it('is the check the periodic runner lists: one id, the three rows, and six browser runs', () => {
    expect(browserEngines.id).toBe('web/browser-engines')
    expect(browserEngines.ledger).toBe('AT4, RL3, SR2')
    expect(browserEngines.cost).toBe('machine')
    expect(browserEngines.slow).toBe(true)
    expect(browserEngines.requires.binaries).toEqual(['pnpm'])
  })

  it('reads the count through the colour escapes vitest writes into a pipe', () => {
    // The first recorded run of the check failed every row on `reports no passing test`: vitest coloured the count
    // (`Tests` escape `1 passed` escape), and a pattern that reads the raw stream never sees it.
    const coloured = '\u001B[2m      Tests \u001B[22m \u001B[1m\u001B[32m1 passed\u001B[39m\u001B[22m \u001B[2m(1)\u001B[22m'
    expect(BrowserEngines.passedOf(coloured)).toBe(1)
    const verdict = BrowserEngines.verdict(allGreen().map(each => trial(each.engine, each.file, `\u001B[2m${each.stdout}\u001B[22m`)))
    expect(verdict.status).toBe('passed')
  })
})
