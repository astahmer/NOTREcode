import * as NodeServices from '@effect/platform-node/NodeServices'
import type { Browser, Page } from '@playwright/test'
import { assert, describe, it } from '@effect/vitest'
import { launchBrowser } from '@notrecode/web-testing'
import { Effect } from 'effect'
import { serveSandbox } from '../sandbox/serve.ts'
import { captureLink, sceneClock, sceneReady } from './scene-captures.ts'

/**
 * The failed row's cells hold their own words (`plans/sandbox.md` §5, the board's row): at 1280 a work label as long as
 * "Pending revisions: unknown" ran over the state column it sits beside, because that column asked for 9.5rem and the
 * label needs more. Every column of the row now gives way instead, so this opens the scene at a desktop width and at
 * every narrower one until the board stacks the row, and proves no cell's words paint over the cell next to it.
 */

/** The scene whose row failed a removal: its thread, as `plugins/workspace/ui/scenes.ts` declares it. */
const scene = { id: 'workspace-removal-failed', state: 'populated' }
const thread = 'rmv1'

/** 1280 first, then down to the width where the board gives the row one column instead of four. */
const widths = [1280, 1100, 1000, 900, 820, 760, 720, 680, 640, 600, 560, 520, 480]

interface Box {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

interface Measured {
  /** How many columns the row lays out: four while they stand side by side, one once the board stacks it. */
  readonly tracks: number
  readonly columns: ReadonlyArray<string>
  /** The island's own width: the pane a board inside the app would have. The viewer keeps a list beside it. */
  readonly island: number
  readonly row: Box | null
  readonly pending: Box | null
  readonly behind: Box | null
  readonly state: Box | null
  readonly stateLabel: Box | null
  readonly failure: Box | null
  readonly reason: Box | null
  readonly actions: Box | null
  /** What the row says, as a person reads it. */
  readonly failureWords: string
  readonly reasonWords: string
}

/** One page at one width, on the browser the whole case shares. */
const openAt = (browser: Browser, url: string, width: number) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const page = await browser.newPage({ viewport: { width, height: 800 }, reducedMotion: 'reduce', colorScheme: 'dark' })
      await page.clock.setFixedTime(sceneClock)
      await page.goto(`${url}${captureLink('workspace-removal-failed', '1280')}`)
      return page
    }),
    page => Effect.promise(() => page.close()),
  )

/** What the row's boxes are at this width, and what it says. */
const measure = (page: Page): Effect.Effect<Measured> =>
  Effect.promise(() =>
    page.evaluate(wanted => {
      const row = [...document.querySelectorAll('[data-workspace]')].find(each => each.getAttribute('data-workspace') === wanted)
      if (row === undefined || row === null) throw new Error(`the scene drew no row for ${wanted}`)
      const boxOf = (element: Element | null | undefined) => {
        if (element === undefined || element === null) return null
        const rect = element.getBoundingClientRect()

        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
      }
      const find = (selector: string) => row.querySelector(selector)
      const stateLabel = find('[data-workspace-state]')

      return {
        tracks: getComputedStyle(row)
          .gridTemplateColumns.split(' ')
          .filter(each => each !== '').length,
        columns: getComputedStyle(row)
          .gridTemplateColumns.split(' ')
          .filter(each => each !== ''),
        island: document.querySelector('#scene-frame [data-scene-island]')?.getBoundingClientRect().width ?? 0,
        row: boxOf(row),
        pending: boxOf(find('[data-pending]')),
        behind: boxOf(find('[data-behind]')),
        state: boxOf(stateLabel?.parentElement),
        stateLabel: boxOf(stateLabel),
        failure: boxOf(find('[data-workspace-removal-failure]')),
        reason: boxOf(find('[data-workspace-reason]')),
        actions: boxOf(find('[data-workspace-actions]')),
        failureWords: find('[data-workspace-removal-failure]')?.textContent ?? '',
        reasonWords: find('[data-workspace-reason]')?.textContent ?? '',
      }
    }, thread),
  )

/**
 * The island width the row's four floors need (`ui/workspaces.ts`: 9rem, 6rem, 9rem and 2.75rem, with the gaps and the
 * padding). The viewer keeps its own list beside a shrinking frame, so a page narrow enough for the app's board to stack
 * the row still draws it squeezed; below this width the frame says nothing about the app's pane.
 */
const narrowestFit = 520

/** Whether two boxes share a pixel. */
const overlaps = (one: Box, other: Box) =>
  one.x < other.x + other.width && other.x < one.x + one.width && one.y < other.y + other.height && other.y < one.y + one.height

describe('the failed row of the Workspaces board', () => {
  it.live(
    'keeps every cell’s words inside its own column at 1280 and at every width down to the one the row stacks at',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { url } = yield* serveSandbox()
          const browser = yield* launchBrowser()
          const measured = yield* Effect.forEach(
            widths,
            width =>
              Effect.gen(function* () {
                const page = yield* openAt(browser, url, width)
                yield* sceneReady(page, scene)
                const found = yield* measure(page)

                return { width, found }
              }),
            { concurrency: 1 },
          )
          assert.lengthOf(measured, widths.length, 'every width drew the row')

          const sideBySide = measured.filter(({ found }) => found.tracks === 4)
          const stacked = measured.filter(({ found }) => found.tracks === 1)
          assert.isAbove(sideBySide.length, 0, `1280 lays the row out in four columns: ${JSON.stringify(measured[0]?.found.columns)}`)
          assert.isAbove(stacked.length, 0, 'a narrow enough page gives the row one column')
          const narrowest = Math.min(...sideBySide.map(({ width }) => width))
          const widest = Math.max(...sideBySide.map(({ width }) => width))
          assert.strictEqual(widest, 1280, 'the desktop width the pictures are taken at still stands side by side')

          for (const { width, found } of measured) {
            const where = `${width} px page, ${found.island} px island, columns ${JSON.stringify(found.columns)}`
            // The four columns need about 484 px: past that every cell keeps to the row, and below it the app's own pane is
            // so narrow that the board stacks the row (the viewer keeps its list beside a shrinking frame instead).
            if (found.island >= narrowestFit)
              for (const [name, cell] of [
                ['pending', found.pending],
                ['behind', found.behind],
                ['state label', found.stateLabel],
                ['failure', found.failure],
                ['reason', found.reason],
                ['actions', found.actions],
              ] as const)
                if (cell !== null && found.row !== null) {
                  assert.isAtLeast(cell.x, found.row.x - 0.5, `${where}: ${name} starts left of its row, ${JSON.stringify(found)}`)
                  assert.isAtMost(cell.x + cell.width, found.row.x + found.row.width + 0.5, `${where}: ${name} runs past its row, ${JSON.stringify(found)}`)
                }
            if (found.tracks !== 4) continue
            const work = [found.pending, found.behind].filter((cell): cell is Box => cell !== null)
            const state = [found.stateLabel, found.failure, found.reason].filter((cell): cell is Box => cell !== null)
            for (const one of work)
              for (const other of state)
                assert.isFalse(
                  overlaps(one, other),
                  `${where}: ${JSON.stringify(one)} and ${JSON.stringify(other)} share a pixel: the work column runs into the state column`,
                )
            // The failure is what the row is about: it comes before the state's few words, not under them.
            if (found.failure !== null && found.reason !== null)
              assert.isBelow(found.failure.y + found.failure.height, found.reason.y + 0.5, `${where}: the failure is said first`)
          }

          // What a person reads there, at the width the pictures are taken at.
          const desktop = measured.find(({ width }) => width === 1280)?.found
          assert.isDefined(desktop?.failureWords)
          assert.strictEqual(desktop?.failureWords, 'Could not delete the folder: directory not empty. Close what still uses it, then choose Remove again.')
          assert.notInclude(desktop?.failureWords ?? '', '`', 'no backtick reaches the row')
          assert.strictEqual(desktop?.reasonWords, 'Its revisions could not be read.')
          // The widths checked cover the whole range: the row stands side by side down to `narrowest`, and stacks below it.
          assert.isBelow(narrowest, 1280, `the row still stands side by side at ${narrowest} px, below the width the pictures take`)
          // At the width the pictures are taken at, every column is wide enough to read: nothing is squeezed to nothing.
          for (const [index, narrowestColumn] of (desktop?.columns ?? []).entries())
            assert.isAtLeast(Number.parseFloat(narrowestColumn), 120, `column ${index} of the desktop row is ${narrowestColumn} wide`)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    240_000,
  )
})
