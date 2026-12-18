import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * The stylesheet rules read from the recipes, not from a build: `test/styles.test.ts` proves them on the built sheet, but
 * it builds the whole UI against a wall-clock budget and sits in quarantine (plans/17 Q10), so a raw `:hover` reached main
 * on 2026-12-10 with no gate to stop it. This file reads every scanned source in well under a second and gates every
 * landing as a tree guard.
 */

/** What the stylesheet extractor scans (`scannedSources` in src/vite-config.ts), from the repository root. */
const sourceRoots = ['apps/web/src', 'plugins/docklayout/src', 'packages/design/src', 'packages/web-plugin/src']

/** The text without its comments, which name the rules they keep (`&::after:is(:hover)`) without being one. */
const withoutComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//gu, comment => comment.replace(/[^\n]/gu, '')).replace(/^[ \t]*\/\/.*$/gmu, '')

/** The span inside the braces that open at `open`, by balanced braces (a nested rule is part of it). */
const bodyAt = (text: string, open: number) => {
  let depth = 0
  let index = open
  for (; index < text.length; index += 1) {
    if (text[index] === '{') depth += 1
    if (text[index] === '}') depth -= 1
    if (depth === 0) break
  }
  return { start: open + 1, end: index }
}

/** The body of every `name: { … }` condition in the text. */
const bodiesOf = (text: string, name: string): ReadonlyArray<{ readonly start: number; readonly end: number }> =>
  [...text.matchAll(new RegExp(`(?:^|[\\s{,])${name}\\s*:\\s*\\{`, 'gu'))].map(match => bodyAt(text, match.index + match[0].length - 1))

/** A quoted selector key: `'&:not(:hover) > x': {`. */
const selectorKeys = /(?:'([^'\n]*)'|"([^"\n]*)")\s*:\s*\{/gu

const hoverConditions = ['_hover', '_groupHover', '_peerHover']

/**
 * The hover rules a recipe breaks, one line each:
 * 1. a `:hover` selector outside `hoverable` (or a `@media (hover: hover)` key): a tap on a phone fires `:hover` and the
 *    rule sticks until the next tap (plans/17 WB6), so a hover rule is written `_hover` or under `hoverable`;
 * 2. a pseudo-element under a hover condition, or a hover condition under a pseudo-element: both compose to
 *    `::after:is(:hover, …)`, which can never match; a pseudo-element's own hover is `hoverable: { '&:hover::after': … }`.
 */
const hoverOffenders = (file: string, source: string): ReadonlyArray<string> => {
  const text = withoutComments(source)
  const line = (offset: number) => text.slice(0, offset).split('\n').length
  const media = [...bodiesOf(text, 'hoverable'), ...bodiesOf(text, `'@media \\(hover: hover\\)'`)]
  const found: Array<string> = []
  for (const match of text.matchAll(selectorKeys)) {
    const offset = match.index
    const selector = match[1] ?? match[2] ?? ''
    if (selector.includes(':hover') && !media.some(body => offset > body.start && offset < body.end))
      found.push(`${file}:${line(offset)}: '${selector}' is a :hover rule outside hoverable`)
    if (/::(?:before|after)/u.test(selector)) {
      const body = bodyAt(text, offset + match[0].length - 1)
      const inner = text.slice(body.start, body.end)
      if (hoverConditions.some(name => new RegExp(`(?:^|[\\s{,])${name}\\s*:`, 'u').test(inner)))
        found.push(`${file}:${line(offset)}: a hover condition inside '${selector}' can never match`)
    }
  }
  for (const name of hoverConditions)
    for (const body of bodiesOf(text, name))
      for (const match of text.slice(body.start, body.end).matchAll(selectorKeys))
        if (/::(?:before|after)/u.test(match[1] ?? match[2] ?? ''))
          found.push(`${file}:${line(body.start + match.index)}: '${match[1] ?? match[2]}' under ${name} can never match`)
  return found
}

/**
 * The two pane rules a ported recipe keeps (the web design port, WW3). A pane is drawn inside a dock panel that can be
 * 360 px wide on a 1280 px screen, so its own layout cannot be keyed off the viewport: it sizes to its box (a container
 * query, `containerType` + `@container`) and the shell keeps the viewport. And motion spends a duration token
 * (`--notre-duration-fast`), never a number: only `transitionDuration`/`animationDuration` are token-typed, so the
 * `animation` and `transition` shorthands are the ways a literal slips in.
 */
interface PaneStyleDebt {
  /** A duration written as a number instead of a duration token. */
  readonly duration: number
  /** A viewport-driven layout inside a pane recipe: a `phone`/`wide` condition or a width `@media` rule. */
  readonly viewport: number
}

/** A module that draws the shell itself: it owns the viewport, so it is never a pane recipe. */
const shellModule = /^src\/web\/(?:entry|install|layout-url|theme|shell\/(?!thread\/)[^/]+)\.ts$/u

const viewportConditions: ReadonlyArray<string> = ['phone', 'wide']

/** What a viewport condition may still set in a pane: the 44 px touch seat, which follows the finger, not the window. */
const touchSeats = new Set(['minBlockSize', 'minHeight', 'minInlineSize', 'minWidth'])

const durationDeclarations = new Set(['animation', 'animationDelay', 'animationDuration', 'transition', 'transitionDelay', 'transitionDuration'])

/** A duration written by hand: `120ms`, `.4s`, and never `fast` or `base`. */
const literalDuration = /(?:^|[^\w-])\d+(?:\.\d+)?m?s\b/u

const declaration = /(?:^|[{,\s])([A-Za-z_$][\w$]*)\s*:\s*([^,{}\n]+)/gu

/** A width or height media rule in a pane's own recipe: the viewport standing in for the pane's box. */
const viewportMedia = /@media[^'"`\n]*\((?:max|min)-(?:width|height)\s*:/gu

const paneStyleDebt = (text: string): PaneStyleDebt => {
  let duration = 0
  for (const match of text.matchAll(declaration)) {
    if (!durationDeclarations.has(match[1] ?? '')) continue
    if (literalDuration.test(match[2] ?? '')) duration += 1
  }
  let viewport = 0
  for (const name of viewportConditions) {
    for (const body of bodiesOf(text, name)) {
      const keys = [...text.slice(body.start, body.end).matchAll(declaration)].map(match => match[1] ?? '')
      if (keys.length > 0 && keys.every(key => touchSeats.has(key))) continue
      viewport += 1
    }
  }
  return { duration, viewport: viewport + [...text.matchAll(viewportMedia)].length }
}

/**
 * The debt of the pane recipes in `files`, one row per listed recipe whether the file exists yet or not: a recipe this
 * batch creates is counted as clean from the day it lands, so its first finding fails without editing this guard.
 */
const paneStyleDebtOf = (files: ReadonlyArray<{ readonly path: string; readonly text: string }>, recipes: ReadonlyArray<string>) =>
  Object.fromEntries(
    recipes.map(recipe => {
      const file = files.find(candidate => candidate.path === recipe)
      return [recipe, file === undefined ? { duration: 0, viewport: 0 } : paneStyleDebt(file.text)]
    }),
  )

/** One row of the ledger: the debt measured for one recipe, as the fixture and the tree both spell it. */
const row = (duration: number, viewport: number): PaneStyleDebt => ({ duration, viewport })

/**
 * The pane recipes this batch ports: the inbox, the thread header, and the shared status grammar on the day it exists.
 * Counts only ever go down: fix the recipe and lower its row in the same change; a finding added on top fails.
 */
const paneRecipes: ReadonlyArray<string> = [
  '../../plugins/inbox/src/ui/notifications.ts',
  '../../plugins/threads/src/ui/thread-panel-part.ts',
  'src/web/views/status-marks.ts',
]

/** Measured on the tree this guard landed against, per recipe: only the ported recipes are scanned. */
const paneStyleBaseline = {
  // The header's run dot still uses an animation shorthand with a literal duration. The remaining viewport
  // conditions belong to the header and the composer; the title's phone shape, the conversation padding and the rail
  // follow the pane, and the switcher room the dock counts.
  '../../plugins/threads/src/ui/thread-panel-part.ts': row(0, 7),
  '../../plugins/inbox/src/ui/notifications.ts': row(0, 0),
  'src/web/views/status-marks.ts': row(0, 0),
}

describe('stylesheet rules', () => {
  it('a hover rule lives under hoverable, and never on a pseudo-element', () => {
    const good = `const styles = {
      // \`_hover: { '&::after': … }\` composes to \`::after:is(:hover)\`, which never matches.
      row: css.class({ _hover: { color: 'fg' }, '&:active': { opacity: 0.8 } }),
      rail: css.class({ hoverable: { '&:hover::after': { width: '18px' }, '&:not(:hover) > [data-more]': { opacity: 0 } } }),
      raw: css.class({ '@media (hover: hover)': { '&:hover': { color: 'fg' } } }),
    }`
    assert.deepStrictEqual(hoverOffenders('good.ts', good), [])
    const bad = `const styles = {
      group: css.class({
        color: 'fg-muted',
        '&:not(:hover):not(:focus-within) > [data-more]:not([aria-expanded="true"])': { opacity: 0 },
      }),
      tick: css.class({ _hover: { '&::after': { width: '2px' } } }),
      mark: css.class({ '&::before': { _groupHover: { width: '2px' } } }),
    }`
    assert.deepStrictEqual(hoverOffenders('bad.ts', bad), [
      `bad.ts:4: '&:not(:hover):not(:focus-within) > [data-more]:not([aria-expanded="true"])' is a :hover rule outside hoverable`,
      `bad.ts:7: a hover condition inside '&::before' can never match`,
      `bad.ts:6: '&::after' under _hover can never match`,
    ])
  })

  it.layer(NodeServices.layer)(it => {
    it.effect('every scanned recipe keeps its hover rules to a pointer that hovers', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const repository = path.resolve(import.meta.dirname, '../../..')
        const plugins = yield* fs.readDirectory(path.join(repository, 'plugins'))
        const roots = [...sourceRoots, ...plugins.map(plugin => `plugins/${plugin}/src/ui`)]
        const files: Array<string> = []
        for (const root of roots) {
          const absolute = path.join(repository, root)
          if (!(yield* fs.exists(absolute))) continue
          for (const file of yield* fs.readDirectory(absolute, { recursive: true }))
            if (file.endsWith('.ts') && !file.endsWith('.d.ts')) files.push(path.join(root, file))
        }
        assert.isAbove(files.length, 200, 'the scan reached the views')
        const offenders: Array<string> = []
        for (const file of files) offenders.push(...hoverOffenders(file, yield* fs.readFileString(path.join(repository, file))))
        assert.deepStrictEqual(
          offenders,
          [],
          "a tap on a phone fires :hover and the rule sticks: write it as `_hover`, or under `hoverable: { '&:hover …': … }` for a pseudo-element or a :not(:hover)",
        )
      }),
    )

    // The pane rules, proven on fixtures first so a rule that stopped matching cannot pass as "no debt": a good recipe
    // (container query, duration token, 44 px touch seat) is clean, a bad one is counted, and the shell keeps the viewport.
    it('a pane recipe sizes to its own box and spends a duration token', () => {
      const goodPane = `const styles = {
        card: css.class({ display: 'flex', transitionDuration: 'fast', animationDuration: 'base' }),
        row: css.class({ display: 'grid', containerType: 'inline-size', '@container (min-width: 30rem)': { gridTemplateColumns: '1fr 1fr' } }),
        seat: css.class({ phone: { minHeight: '44px', minWidth: '44px' } }),
      }`
      const badPane = `const styles = {
        dot: css.class({ animation: 'pulse 1.4s ease-in-out infinite' }),
        header: css.class({ display: 'flex', phone: { flexWrap: 'wrap', minHeight: '52px' } }),
        title: css.class({ wide: { position: 'absolute' } }),
      }`
      assert.deepStrictEqual(paneStyleDebt(goodPane), { duration: 0, viewport: 0 }, 'a container query and a duration token are clean')
      assert.deepStrictEqual(paneStyleDebt(badPane), { duration: 1, viewport: 2 }, 'a literal duration and two viewport layouts')
      // The shell may key its own chrome off the window; a pane recipe never may, so no listed recipe is a shell module.
      const shellRecipe = `const appControls = css.class({ display: 'flex', phone: { display: 'none', gridTemplateColumns: 'minmax(0, 1fr)' } })`
      assert.deepStrictEqual(
        paneStyleDebtOf([{ path: 'src/web/shell/chrome.ts', text: shellRecipe }], paneRecipes),
        paneStyleDebtOf([], paneRecipes),
        'the shell keeps the viewport',
      )
      assert.deepStrictEqual(
        paneRecipes.filter(recipe => shellModule.test(recipe)),
        [],
        'a shell module owns the viewport: it cannot be scanned as a pane',
      )
    })

    it.effect('the ported pane recipes hold at their measured debt', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(import.meta.dirname, '..')
        const files: Array<{ path: string; text: string }> = []
        for (const recipe of paneRecipes) {
          const full = path.join(root, recipe)
          if (yield* fs.exists(full)) files.push({ path: recipe, text: yield* fs.readFileString(full) })
        }
        assert.deepStrictEqual(
          paneStyleDebtOf(files, paneRecipes),
          paneStyleBaseline,
          'a pane recipe gained a literal duration or a viewport-driven layout: size it to its box with a container query and spend a duration token, or lower its row here when the debt goes away',
        )
      }),
    )
  })
})
