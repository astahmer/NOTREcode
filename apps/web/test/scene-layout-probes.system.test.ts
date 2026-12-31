import { assert, describe, it } from '@effect/vitest'
import { launchBrowser, platform } from '@notrecode/web-testing'
import type { Browser, Page } from '@playwright/test'
import { Cause, Effect, FileSystem, Path, Schema } from 'effect'
import { sceneIsland } from '../sandbox/islands.ts'
import { sandboxIndex, serveSandbox } from '../sandbox/serve.ts'
import { captureLink, sceneClock, sceneReady } from './scene-captures.ts'

/**
 * Every declared scene at 390 px, measured as a phone uses it (AGENTS.md plugin rule 5): it draws at all, each
 * interactive target is at least 44 × 44 px, the page never scrolls sideways, and a target reached from the keyboard shows a focus ring. One sweep
 * replaces the per-panel 44 px and overflow asserts the browser tests each carried.
 *
 * Today's offenders are frozen in `scene-layout-probes.allow.json` (scene id → counts), each count a ceiling: a scene that
 * gains an offender fails, one that lost some passes and its entry is lowered by hand. A ceiling, not an exact count,
 * because a scene still settling after its ready mark draws a few targets more or fewer from one run to the next (the
 * comments scenes measured 6 and 1 small targets on two runs of one tree). A failure prints the whole measured list.
 */

const phoneWidth = 390
const target = 44

const Counts = Schema.Struct({ refused: Schema.Int, small: Schema.Int, overflow: Schema.Int, noRing: Schema.Int })
type Counts = typeof Counts.Type
const Allowed = Schema.fromJsonString(Schema.Record(Schema.String, Counts))

/** What one page breaks under `root`: the undersized targets, the sideways overflow in px, the targets with no ring. */
interface Findings {
  /** The scene did not draw at 390 px at all: its viewer card, instead of the island. */
  readonly refused?: string
  readonly small: ReadonlyArray<string>
  readonly overflow: number
  readonly noRing: ReadonlyArray<string>
}

/**
 * Measures the page in the page: every drawn, enabled interactive element under `root` is focused after a Tab (so
 * `:focus-visible` applies, as for a person tabbing) and its outline or box shadow is read while focused.
 */
const probe = (page: Page, root: string): Effect.Effect<Findings> =>
  Effect.promise(async () => {
    // A key that is not a modifier gives the page keyboard modality: a later `focus()` then matches `:focus-visible`.
    await page.keyboard.press('Tab')
    return page.evaluate(
      ({ root, target }) => {
        const scope = document.querySelector(root) ?? document.body
        const selector = [
          'a[href]',
          'button',
          'input:not([type="hidden"])',
          'select',
          'textarea',
          'summary',
          '[role="button"]',
          '[role="tab"]',
          '[role="menuitem"]',
          '[role="option"]',
          '[role="checkbox"]',
          '[role="switch"]',
          '[tabindex]:not([tabindex="-1"])',
        ].join(', ')
        const drawn = [...scope.querySelectorAll(selector)].filter(
          (element): element is HTMLElement =>
            element instanceof HTMLElement &&
            element.getClientRects().item(0) !== null &&
            getComputedStyle(element).visibility !== 'hidden' &&
            !element.matches(':disabled') &&
            element.closest('[inert], [aria-hidden="true"]') === null,
        )
        const label = (element: HTMLElement) => {
          const name = (element.getAttribute('aria-label') ?? element.textContent ?? '').trim().replaceAll(/\s+/gu, ' ').slice(0, 24)
          return `${element.tagName.toLowerCase()}${element.id === '' ? '' : `#${element.id}`} "${name}"`
        }
        // A pseudo-element overlay (`::after` inset past the box, the app's fingerReach) is part of the target's hit area.
        const pseudoBoxes = (element: HTMLElement) =>
          (['::before', '::after'] as const).flatMap(pseudo => {
            const style = getComputedStyle(element, pseudo)
            if (style.content === 'none' || style.pointerEvents === 'none' || style.display === 'none') return []
            if (style.position !== 'absolute' && style.position !== 'fixed') return []
            const width = Number.parseFloat(style.width)
            const height = Number.parseFloat(style.height)
            return Number.isFinite(width) && Number.isFinite(height) ? [{ width, height }] : []
          })
        const small = drawn
          .filter(element => {
            // A press anywhere on a checkbox's or radio's label is a press on it: the label's box is the target.
            const pressed = element.matches('input[type="checkbox"], input[type="radio"]') ? (element.closest('label') ?? element) : element
            const box = pressed.getBoundingClientRect()
            const pseudos = pseudoBoxes(pressed)
            const width = Math.max(Math.round(box.width), ...pseudos.map(each => Math.round(each.width)))
            const height = Math.max(Math.round(box.height), ...pseudos.map(each => Math.round(each.height)))
            return width < target || height < target
          })
          .map(label)
        const outlined = (element: Element) => {
          const style = getComputedStyle(element)
          return style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0
        }
        const pseudoRinged = (element: HTMLElement) =>
          (['::before', '::after'] as const).some(pseudo => {
            const style = getComputedStyle(element, pseudo)
            if (style.content === 'none' || style.display === 'none') return false
            return (style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0) || style.boxShadow !== 'none'
          })
        const ringed = (element: HTMLElement) => outlined(element) || getComputedStyle(element).boxShadow !== 'none' || pseudoRinged(element)
        const containers = (element: Element): ReadonlyArray<Element> => {
          const parent = element.parentElement
          return parent === null || !scope.contains(parent) ? [] : [parent, ...containers(parent)]
        }
        const noRing = drawn
          .filter(element => {
            if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
            // A card whose title covers it draws the ring itself while the title has the keys (Discover's cards): an outline a
            // container has only during that focus is the target's ring. One it always has says nothing about focus.
            const plain = containers(element).filter(container => !outlined(container))
            element.focus()
            return document.activeElement === element && !ringed(element) && !plain.some(outlined)
          })
          .map(label)
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
        // The page's own sideways scroll: a strip that scrolls inside its own container is not one.
        return { small, overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth), noRing }
      },
      { root, target },
    )
  })

const countsOf = (findings: Findings): Counts => ({
  refused: findings.refused === undefined ? 0 : 1,
  small: findings.small.length,
  overflow: findings.overflow,
  noRing: findings.noRing.length,
})

const phonePage = (browser: Browser) =>
  Effect.acquireRelease(
    Effect.promise(() =>
      browser.newPage({ viewport: { width: phoneWidth, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: 'reduce', colorScheme: 'dark' }),
    ),
    page => Effect.promise(() => page.close()),
  )

describe('the 390 px layout probe', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect('flags a 30 px button, a page wider than the phone and a target with no focus ring, and passes a sound one and a card that draws the ring', () =>
      Effect.gen(function* () {
        const browser = yield* launchBrowser()
        const page = yield* phonePage(browser)
        yield* Effect.promise(() =>
          page.setContent(`
            <meta name="viewport" content="width=device-width">
            <main id="bad">
              <button id="tiny" style="width:30px;height:30px">x</button>
              <button id="flat" style="width:48px;height:48px;outline:none;box-shadow:none">ok</button>
              <div style="outline:1px solid red"><button id="framed" style="width:48px;height:48px;outline:none;box-shadow:none">ok</button></div>
              <div style="width:${phoneWidth + 120}px;height:4px"></div>
            </main>`),
        )
        const bad = yield* probe(page, '#bad')
        assert.deepStrictEqual(bad.small, ['button#tiny "x"'])
        assert.include(bad.noRing, 'button#flat "ok"')
        assert.include(bad.noRing, 'button#framed "ok"', 'an outline the container always has is no focus ring')
        assert.isAtLeast(bad.overflow, 120)

        yield* Effect.promise(() =>
          page.setContent(`
            <meta name="viewport" content="width=device-width">
            <style>
              button:focus-visible { outline: 2px solid blue }
              li:has(:focus-visible[data-title]) { outline: 2px solid blue }
              .reached-pseudo { position: relative; width: 32px; height: 32px; border: 0; box-sizing: border-box }
              .reached-pseudo::after { content: ""; position: absolute; inset: -6px }
              .pseudo-ring { position: relative; width: 48px; height: 48px; outline: none }
              .pseudo-ring:focus-visible::after { content: ""; position: absolute; inset: 0; outline: 2px solid blue }
            </style>
            <main id="good">
              <button id="sound" style="width:48px;height:48px">ok</button>
              <button class="reached-pseudo">ok</button>
              <button class="pseudo-ring">ok</button>
              <ul><li><button id="card" data-title style="width:48px;height:48px;outline:none">ok</button></li></ul>
            </main>`),
        )
        assert.deepStrictEqual(yield* probe(page, '#good'), { small: [], overflow: 0, noRing: [] })
      }).pipe(Effect.scoped),
    )

    it.effect(
      'every mountable scene keeps 44 px targets, no sideways scroll and a focus ring at 390 px, beyond the frozen offenders',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const allowFile = path.join(import.meta.dirname, 'scene-layout-probes.allow.json')
          const allowed = Schema.decodeUnknownSync(Allowed)(yield* fs.readFileString(allowFile))
          const pages = yield* serveSandbox()
          const scenes = (yield* sandboxIndex()).filter(entry => sceneIsland(entry.scenes.plugin) !== undefined).flatMap(entry => entry.scenes.scenes)
          assert.isAtLeast(scenes.length, 2, 'the index declares mountable scenes to probe')
          const browser = yield* launchBrowser()
          const measured = yield* Effect.forEach(
            scenes,
            scene =>
              Effect.scoped(
                Effect.gen(function* () {
                  const page = yield* phonePage(browser)
                  yield* Effect.promise(async () => {
                    await page.clock.setFixedTime(sceneClock)
                    await page.goto(`${pages.url}${captureLink(scene.id, '390')}`)
                  })
                  const ready = yield* Effect.exit(sceneReady(page, scene))
                  if (ready._tag === 'Failure') {
                    // An island a phone hides on purpose (the Open in editor split, the ▶ scripts menu) mounts and draws
                    // nothing at 390 px: nothing to measure, not a refusal. A scene the viewer refused stays a finding.
                    const hidden = yield* Effect.promise(() =>
                      page.evaluate(() => {
                        if (document.querySelector('#scene-refusal') !== null) return false
                        const island = document.querySelector('#scene-frame [data-scene-island]')
                        if (!(island instanceof HTMLElement)) return false
                        const style = getComputedStyle(island)
                        return style.display === 'none' || style.visibility === 'hidden'
                      }),
                    )
                    if (hidden) return { scene: scene.id, findings: { small: [], overflow: 0, noRing: [] } }
                    return { scene: scene.id, findings: { refused: Cause.pretty(ready.cause).split('\n')[0] ?? '', small: [], overflow: 0, noRing: [] } }
                  }
                  const findings = yield* probe(page, '#scene-frame')

                  return { scene: scene.id, findings }
                }),
              ),
            // One at a time: four pages at once ran a loaded fleet host past the viewer's own 10 s mount wait.
            { concurrency: 1 },
          )
          const zero: Counts = { refused: 0, small: 0, overflow: 0, noRing: 0 }
          const over = (counts: Counts, ceiling: Counts) =>
            counts.refused > ceiling.refused || counts.small > ceiling.small || counts.overflow > ceiling.overflow || counts.noRing > ceiling.noRing
          const drifted = measured.filter(each => over(countsOf(each.findings), allowed[each.scene] ?? zero))
          const frozen = Object.fromEntries(
            measured
              .filter(each => JSON.stringify(countsOf(each.findings)) !== JSON.stringify(zero))
              .toSorted((one, other) => one.scene.localeCompare(other.scene))
              .map(each => [each.scene, countsOf(each.findings)]),
          )
          assert.deepStrictEqual(
            drifted.map(each => ({ scene: each.scene, allowed: allowed[each.scene] ?? zero, ...each.findings })),
            [],
            `scenes above their frozen ceilings in ${path.basename(allowFile)}; fix the new offenders (today's measured list):\n${JSON.stringify(frozen, null, 2)}`,
          )
          assert.deepStrictEqual(
            Object.keys(allowed).filter(id => !measured.some(each => each.scene === id)),
            [],
            'every frozen scene is still declared and mountable',
          )
        }).pipe(Effect.scoped),
      // Justified: one in-memory Vite build of the viewer, then every mountable scene loaded at 390 px, one at a time.
      600_000,
    )
  })
})
