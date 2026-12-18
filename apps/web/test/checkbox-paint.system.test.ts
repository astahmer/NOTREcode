import { assert, describe, it } from '@effect/vitest'
import { css } from '@notrecode/design/css'
import { notrecodePreset } from '@notrecode/design/preset'
import { chromium } from '@playwright/test'
import { Effect } from 'effect'
import { createStylesheet } from 'yumcss/css/create-stylesheet'

/**
 * The kit's one checkbox and radio (`packages/design/src/preset.ts`), painted by a real browser from the stylesheet the page
 * loads: a ticked box takes the `control-on` fill and shows its mark, an unticked one keeps the field's raised ground,
 * in light and in dark. Read from computed styles, never from `checked`: the box was checked while it drew empty
 * (YumCSS emits global rules sorted by selector, so the zero-specificity base rule came after the ticked one).
 */

const stylesheet = createStylesheet(notrecodePreset, { tokenVariableNames: 'authored' }).generate([css.raw({ borderRadius: 'md' })])

const page = (scheme: 'light' | 'dark') => `<!doctype html><html data-scheme="${scheme}"><head><style>${stylesheet}</style></head><body>
<input id="on" type="checkbox" checked><input id="off" type="checkbox"><input id="mixed" type="checkbox">
<input id="picked" type="radio" name="r" checked><input id="unpicked" type="radio" name="r">
<span id="on-probe" style="background-color: var(--notre-color-control-on)"></span>
<span id="ground-probe" style="background-color: var(--notre-color-bg-raised)"></span>
<script>document.getElementById('mixed').indeterminate = true</script></body></html>`

const painted = (scheme: 'light' | 'dark') =>
  Effect.acquireUseRelease(
    Effect.promise(() => chromium.launch()),
    browser =>
      Effect.promise(async () => {
        const tab = await browser.newPage()
        await tab.setContent(page(scheme))
        return tab.evaluate(() => {
          const style = (id: string, pseudo?: string) => getComputedStyle(document.getElementById(id) ?? document.body, pseudo ?? null)
          return {
            on: style('on').backgroundColor,
            onMark: style('on', '::before').opacity,
            mixed: style('mixed').backgroundColor,
            mixedMark: style('mixed', '::before').opacity,
            off: style('off').backgroundColor,
            offMark: style('off', '::before').opacity,
            picked: style('picked').backgroundColor,
            pickedMark: style('picked', '::before').opacity,
            unpicked: style('unpicked').backgroundColor,
            unpickedMark: style('unpicked', '::before').opacity,
            fill: style('on-probe').backgroundColor,
            ground: style('ground-probe').backgroundColor,
          }
        })
      }),
    browser => Effect.promise(() => browser.close()),
  )

describe('the kit checkbox and radio paint their state', () => {
  for (const scheme of ['light', 'dark'] as const)
    it.live(
      `${scheme}: ticked, mixed and picked take the control-on fill and show their mark, the rest keep the ground`,
      () =>
        Effect.gen(function* () {
          const seen = yield* painted(scheme)
          assert.notStrictEqual(seen.fill, seen.ground, 'the two tokens differ, so the check below can fail')
          assert.deepStrictEqual(
            {
              on: seen.on,
              onMark: seen.onMark,
              mixed: seen.mixed,
              mixedMark: seen.mixedMark,
              off: seen.off,
              offMark: seen.offMark,
              picked: seen.picked,
              pickedMark: seen.pickedMark,
              unpicked: seen.unpicked,
              unpickedMark: seen.unpickedMark,
            },
            {
              on: seen.fill,
              onMark: '1',
              mixed: seen.fill,
              mixedMark: '1',
              off: seen.ground,
              offMark: '0',
              picked: seen.fill,
              pickedMark: '1',
              unpicked: seen.ground,
              unpickedMark: '0',
            },
          )
        }),
      // One Chromium launch per scheme.
      30_000,
    )
})
