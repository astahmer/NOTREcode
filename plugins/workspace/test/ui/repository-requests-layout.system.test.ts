import * as NodeServices from '@effect/platform-node/NodeServices'
import { chromium, type Page } from '@playwright/test'
import { assert, describe, it } from '@effect/vitest'
import { sceneCapture } from '@notrecode/web-plugin/testing'
import { Effect, FileSystem, Path } from 'effect'

/**
 * The project page's pull request tab, pull request detail panel and pinned History tab in Chromium, at 1280 and 390
 * px, from the scenes of `plugins/workspace/ui/scenes.ts`: every row is at least 44 px tall on a phone, nothing
 * scrolls the page or the panel sideways at 390 px, and the pictures of mockups 34, 35 and 38 are written under
 * `plugins/workspace/artifacts/repository-requests/` when `NOTRECODE_SCREENSHOTS=1`.
 */

const fixtureRoot = '/dev/potager'

interface Shot {
  readonly scene: string
  readonly viewport: '1280' | '390'
  readonly name: string
  readonly root: string
  readonly ready: string
  readonly rows: ReadonlyArray<string>
  readonly words: ReadonlyArray<string>
}

const shots: ReadonlyArray<Shot> = [
  {
    scene: 'workspace-project-pull-requests-populated',
    viewport: '1280',
    name: '34-pull-requests-desktop',
    root: '#repository-pull-requests',
    ready: '[data-pr-row="42"]',
    rows: ['[data-pr-row]'],
    words: ['Count tax once in the cart', 'Seed calendar in French', 'Update the payment library', 'Merged', '+22 −4'],
  },
  {
    scene: 'workspace-project-pull-requests-phone',
    viewport: '390',
    name: '34-pull-requests-phone',
    root: '#repository-pull-requests',
    ready: '[data-pr-row="42"]',
    rows: ['[data-pr-row]'],
    words: ['Count tax once in the cart', 'Merged', '+22 −4'],
  },
  {
    scene: 'workspace-pull-request-populated',
    viewport: '1280',
    name: '35-pull-request-desktop',
    root: '#repository-pull-request-panel',
    ready: '[data-pull-request-detail-number]',
    rows: ['[data-pull-request-check]', '[data-pull-request-file]'],
    words: [
      '#42',
      'Count tax once in the cart',
      'cart-tax',
      'main',
      'Unit tests',
      '41s',
      'Open on github.com',
      'cart-total.ts',
      'Ready to merge into main',
      'Squash and merge',
    ],
  },
  {
    scene: 'workspace-pull-request-phone',
    viewport: '390',
    name: '35-pull-request-phone',
    root: '#repository-pull-request-panel',
    ready: '[data-pull-request-detail-number]',
    rows: ['[data-pull-request-check]', '[data-pull-request-file]'],
    words: ['#42', 'Count tax once in the cart', 'Unit tests', '41s', 'Open on github.com', 'Squash and merge'],
  },
  {
    scene: 'workspace-pull-request-blocked',
    viewport: '390',
    name: '35-pull-request-blocked-phone',
    root: '#repository-pull-request-panel',
    ready: '[data-pull-request-detail-number]',
    rows: ['[data-pull-request-check]', '[data-pull-request-file]'],
    words: ['1 of 4 passed', '1 failing', '1 running', '1 not started', '1m 12s so far', 'main needs its required checks to pass first.'],
  },
  {
    scene: 'workspace-pull-request-blocked',
    viewport: '1280',
    name: '35-pull-request-blocked-desktop',
    root: '#repository-pull-request-panel',
    ready: '[data-pull-request-detail-number]',
    rows: ['[data-pull-request-check]', '[data-pull-request-file]'],
    words: ['1 of 4 passed', '1 failing', '1 running', '1 not started', 'updates by itself'],
  },
  {
    scene: 'workspace-history-populated',
    viewport: '1280',
    name: '38-history-desktop',
    root: '#vcs-history-panel',
    ready: '[data-vcs-fetched]',
    rows: ['[data-vcs-revision]'],
    words: ['Count tax once in the cart', 'Fetched 2m ago', '#42', 'Resize product photos on upload', '#38', 'main'],
  },
  {
    scene: 'workspace-history-phone',
    viewport: '390',
    name: '38-history-phone',
    root: '#vcs-history-panel',
    ready: '[data-vcs-fetched]',
    rows: ['[data-vcs-revision]'],
    words: ['Count tax once in the cart', 'Fetched 2m ago', '#42', 'main'],
  },
]

const openShot = (page: Page, url: string, shot: Shot) =>
  Effect.promise(async () => {
    await page.goto(`${url}${sceneCapture.captureLink(shot.scene, shot.viewport)}`)
    await page.locator(`#scene-frame[data-scene-mount="mounted"] ${shot.ready}`).waitFor({ state: 'visible', timeout: 60_000 })
  })

const measure = (page: Page, shot: Shot) =>
  Effect.promise(() =>
    page.evaluate(
      ({ root, rows, fixtureRoot }) => {
        const element = document.querySelector(root)
        if (!(element instanceof HTMLElement)) return null
        const rowBoxes = rows.flatMap(selector =>
          [...element.querySelectorAll(selector)].map(row => {
            const box = row.getBoundingClientRect()
            return { selector, height: box.height, left: box.left, right: box.right, width: box.width }
          }),
        )
        return {
          rootScroll: element.scrollWidth,
          rootClient: element.clientWidth,
          docScroll: document.documentElement.scrollWidth,
          docClient: document.documentElement.clientWidth,
          innerWidth: window.innerWidth,
          rowBoxes,
          text: element.textContent ?? '',
          hasFixtureRoot: fixtureRoot.length > 0,
        }
      },
      { root: shot.root, rows: shot.rows, fixtureRoot },
    ),
  )

describe('project pull requests and history in Chromium', () => {
  it.effect(
    'rows are 44 px or taller on a phone, nothing scrolls sideways at 390 px, and mockups 34, 35 and 38 capture',
    () =>
      Effect.gen(function* () {
        const { url } = yield* sceneCapture.serveSandbox()
        const browser = yield* Effect.acquireRelease(
          Effect.promise(() => chromium.launch()),
          closed => Effect.promise(() => closed.close()),
        )
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = path.resolve(import.meta.dirname, '../../artifacts/repository-requests')
        const capture = globalThis.process.env.NOTRECODE_SCREENSHOTS === '1'

        for (const pageSize of ['1280', '390'] as const) {
          const page = yield* Effect.acquireRelease(
            Effect.promise(async () => {
              const created = await browser.newPage({
                viewport: sceneCapture.captureViewport(pageSize),
                reducedMotion: 'reduce',
                colorScheme: 'dark',
              })
              await created.clock.setFixedTime(sceneCapture.sceneClock)
              return created
            }),
            created => Effect.promise(() => created.close()),
          )
          for (const shot of shots.filter(candidate => candidate.viewport === pageSize)) {
            yield* openShot(page, url, shot)
            const measured = yield* measure(page, shot)
            assert.isNotNull(measured, `${shot.name}: the view root ${shot.root} is drawn`)
            if (measured === null) continue
            for (const word of shot.words) assert.include(measured.text, word, `${shot.name}: shows ${word}`)
            assert.isAtMost(
              measured.docScroll,
              Math.max(measured.docClient, measured.innerWidth) + 1,
              `${shot.name}: the page never scrolls sideways (${measured.docScroll} > ${measured.docClient})`,
            )
            assert.isAtMost(
              measured.rootScroll,
              measured.rootClient + 1,
              `${shot.name}: the view never scrolls sideways (${measured.rootScroll} > ${measured.rootClient})`,
            )
            if (pageSize === '390') {
              assert.isAtLeast(measured.rowBoxes.length, 1, `${shot.name}: has rows to measure`)
              for (const row of measured.rowBoxes) {
                assert.isAtLeast(row.height, 44, `${shot.name}: ${row.selector} is at least 44 px tall, got ${row.height}`)
                assert.isAtLeast(row.left, -1, `${shot.name}: ${row.selector} starts inside the 390 px screen`)
                assert.isAtMost(row.right, 391, `${shot.name}: ${row.selector} ends inside the 390 px screen`)
              }
            }
            if (capture) {
              yield* fs.makeDirectory(directory, { recursive: true })
              const bytes = yield* sceneCapture.capturePicture(page, '390')
              yield* fs.writeFile(path.join(directory, `${shot.name}.png`), bytes)
            }
          }
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    180_000,
  )
})
