import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { buildTimeout, productionBuild } from './production-build.ts'

/** The sheet without its `@media (hover: hover) { … }` blocks (balanced braces, nested media included). */
const outsideHoverMedia = (sheet: string): string => {
  const marker = '@media (hover: hover)'
  let rest = sheet
  let kept = ''
  for (let start = rest.indexOf(marker); start !== -1; start = rest.indexOf(marker)) {
    kept += rest.slice(0, start)
    let depth = 0
    let index = rest.indexOf('{', start)
    for (; index < rest.length; index += 1) {
      if (rest[index] === '{') depth += 1
      if (rest[index] === '}') depth -= 1
      if (depth === 0) break
    }
    rest = rest.slice(index + 1)
  }
  return kept + rest
}

describe('web styles', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'the build emits one atomic stylesheet and folds every css() call',
      () =>
        Effect.gen(function* () {
          const files = yield* productionBuild
          const stylesheets = files.filter(file => file.fileName.endsWith('.css'))
          assert.strictEqual(stylesheets.length, 1, `one stylesheet, got ${stylesheets.map(file => file.fileName).join(', ')}`)
          const sheet = stylesheets[0]?.text ?? ''
          // Atomic: one declaration per class rule, the preset's semantic tokens as variables, light and dark.
          assert.match(sheet, /\.[\w\\ ]+\{display:flex\}/)
          // An island cannot draw the shell's inline SVG (`@effect/ui/html` has no SVG tags): its icon is a CSS mask, and
          // the glyph ships in the same stylesheet as every other atom.
          assert.match(sheet, /mask-image:url\("data:image\/svg\+xml,/)
          // Dark follows the OS until the page picks a scheme (`data-scheme`), then the attribute decides (themes too).
          assert.match(sheet, /@media \(prefers-color-scheme: dark\)\{:root:not\(\[data-scheme\]\) \{--/)
          assert.match(sheet, /:root\[data-scheme="dark"\] \{--/)
          assert.match(sheet, /:root\[data-theme="warm"\]\[data-scheme="dark"\] \{--/)
          assert.match(sheet, /@media \(max-width: 767px\)/)
          assert.notMatch(sheet, /\.(?:thread-row|tool-head|composer|sidebar)\b/, 'no hand-written component classes')
          // Hover tints only where a pointer hovers (plans/17 WB6): a tap fires `:hover` on a phone and the tint stuck. The
          // recipes are held to the same rules without a build by the tree rule `hover-rules` (tooling/tree-rules).
          assert.include(sheet, '@media (hover: hover)')
          assert.deepStrictEqual(outsideHoverMedia(sheet).match(/[^{}]*:hover[^{}]*\{/gu) ?? [], [], 'a :hover rule outside @media (hover: hover)')
          // A pseudo-element cannot be hovered: `_hover: { '&::after': … }` composes to `::after:is(:hover, [data-hover])`,
          // which never matches. A pseudo-element's own hover writes `&:hover::after` under the `hoverable` condition.
          assert.deepStrictEqual(sheet.match(/::(?:before|after)[^{}]*:is\(:hover/gu) ?? [], [], 'a hover written on a pseudo-element, which can never match')
          // Every call was replaced by its class string at build time: the css() runtime and the preset never ship.
          const script = files
            .filter(file => file.kind === 'chunk')
            .map(file => file.text)
            .join('\n')
          assert.notInclude(script, 'requires an explicit CSS unit')
          assert.notInclude(script, 'gray-25')
        }),
      buildTimeout,
    )

    // The plugin styling contract: plugins read these instead of hashed custom properties (README, "Styling a plugin view").
    it.effect(
      'publishes the documented --notre-* token variables',
      () =>
        Effect.gen(function* () {
          const files = yield* productionBuild
          const sheet = files.find(file => file.fileName.endsWith('.css'))?.text ?? ''
          const documented = [
            '--notre-color-bg',
            '--notre-color-bg-raised',
            '--notre-color-fg',
            '--notre-color-fg-muted',
            '--notre-color-border',
            '--notre-color-accent',
            '--notre-color-success',
            '--notre-color-danger',
            '--notre-space-0-5',
            '--notre-space-2',
            '--notre-space-neg-1',
            '--notre-radius-md',
            '--notre-size-tap',
            '--notre-font-sans',
            '--notre-text-base',
            '--notre-weight-semibold',
            '--notre-leading-base',
            '--notre-elevation-raised',
            '--notre-color-accent-subtle',
            '--notre-duration-fast',
            '--notre-ease-out',
            '--notre-tracking-display',
          ]
          for (const name of documented) assert.include(sheet, `${name}:`, `${name} is documented in apps/web/README.md`)
          // Every custom property the sheet declares is part of the contract: a hashed name would leak past the docs.
          const declared = [...sheet.matchAll(/(?:^|[{;\s])(--[^:;\s{}]+)\s*:/gu)].map(match => match[1])
          assert.isAbove(declared.length, 50)
          assert.deepStrictEqual(
            declared.filter(name => !name?.startsWith('--notre-')),
            [],
            'a token without an authored --notre-* name',
          )
          // Light is the base, dark follows the OS, as documented for plugins.
          const dark = sheet.slice(sheet.indexOf('@media (prefers-color-scheme: dark)'))
          assert.include(dark, '--notre-color-fg:')
        }),
      buildTimeout,
    )
  })
})
