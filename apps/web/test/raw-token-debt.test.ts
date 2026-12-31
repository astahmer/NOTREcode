import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, PlatformError } from 'effect'
import { parseSync, type Expression, type ObjectProperty, Visitor } from 'oxc-parser'

/**
 * `$raw` is the one hole in the token types: `css()` checks every token-typed property against the preset, and `$raw`
 * passes its object straight to CSS. It is for a value the preset cannot spell (a safe-area inset, a `dvh`, a gradient
 * over a token) and it stays visible in review; what review cannot do is notice the tenth one.
 *
 * So the escapes are counted: the syntax tree is read for `$raw` object properties, each one is pinned here by module,
 * recipe, property and value, and the guard fails on a new value, a changed one, a repeat of a pinned one and a row that
 * no longer exists. The inventory only shrinks: fix a recipe and lower its row in the same change, never add a row to
 * make a build pass. `test/theme-tokens.test.ts` covers the literal colors and `test/styles.test.ts` the pane durations
 * and viewport rules; neither reads a raw spacing, and this one does not read either of theirs.
 *
 * The scan reads the app's `src` and the UI folder a plugin serves its islands from (`plugins/agent-browser/src/ui`),
 * each identity a path from `apps/web`, because an island a plugin draws renders in this page and escapes the same
 * preset. Only those roots are read: this is not a claim that every plugin's UI has been checked, and a plugin whose
 * island lands in a new folder is added here in the same change as that folder.
 */

/** One authored `$raw` declaration: a value the token types cannot express, now paid for. */
interface RawEscape {
  /** The module that writes it, relative to `apps/web` (`src/web/views/…`). */
  readonly file: string
  /** The recipe that writes it: its declaration and the object keys around the escape (`styles.panel.phone`). */
  readonly recipe: string
  /** The CSS property the escape sets, or `<spread>`, `<computed>` or `<opaque>` when it is not a plain one. */
  readonly property: string
  /** The authored value, as `css()` hands it to the browser. */
  readonly value: string
  /** How many times the module writes exactly this escape. */
  readonly count: number
}

/** A key a recipe writes, with its source range: the ranges around an escape name the recipe that owns it. */
interface RecipeRange {
  readonly name: string
  readonly start: number
  readonly end: number
  /** Whether the range is a declaration: a recipe lives inside the innermost one, not in the helper declaring it. */
  readonly declares: boolean
}

/** A `$raw` value found in a syntax tree, before the recipe around it has a name. */
interface FoundEscape {
  /** Offset of the property that sets the value: the ranges around it name the recipe. */
  readonly start: number
  readonly property: string
  readonly value: string
}

/** What to do with an escape instead of widening the ratchet: a token, or one reviewed exception. */
const hint =
  'raw CSS is for a value the preset cannot spell: use a token instead (spacing is the 8 px scale, `1` = 8 px, `0.5` = 4 px, `px` = 1 px; colors and radii come from @notrecode/design), or, when the browser needs exactly this value, add its row to rawTokenDebt in the same change with a comment saying why — never widen the ratchet to make a build pass'

const staticKey = (property: ObjectProperty): string | undefined => {
  if (property.computed) return undefined
  if (property.key.type === 'Identifier') return property.key.name
  if (property.key.type === 'Literal') return String(property.key.value)
  return undefined
}

/** A value as the preset would hand it to CSS: a string literal's text, else the source of whatever was written. */
const authoredValue = (text: string, expression: Expression | undefined): string => {
  if (expression === undefined) return ''
  if (expression.type === 'Literal' && typeof expression.value === 'string') return expression.value
  return text.slice(expression.start, expression.end)
}

/**
 * The recipe an escape belongs to, from the ranges around it: outermost first, starting at the innermost declaration,
 * so the same `const styles` in two helpers is one name. A range that starts on the escape is the escape's own property
 * (or its `$raw` key), never part of the name.
 */
const recipeOf = (ranges: ReadonlyArray<RecipeRange>, start: number): string => {
  const around = ranges.filter(range => range.start < start && start < range.end).sort((left, right) => right.end - right.start - (left.end - left.start))
  let declaration = 0
  around.forEach((range, index) => {
    if (range.declares) declaration = index
  })
  return (
    around
      .slice(declaration)
      .map(range => range.name)
      .join('.') || '<module>'
  )
}

/**
 * The `$raw` escapes one module writes, read from its syntax tree rather than its text: a comment or an ordinary string
 * that spells `$raw: { paddingInline: '7px' }` writes nothing, and a value reindented or rewrapped keeps its identity.
 */
const rawEscapesIn = (file: string, text: string): ReadonlyArray<Omit<RawEscape, 'count'>> => {
  const parsed = parseSync(file, text, { lang: file.endsWith('.tsx') ? 'tsx' : 'ts' })
  const ranges: Array<RecipeRange> = []
  const found: Array<FoundEscape> = []
  for (const message of parsed.errors.map(error => error.message ?? 'a syntax error')) assert.fail(`${file} parses: ${message}`)
  new Visitor({
    VariableDeclarator(node) {
      if (node.id.type === 'Identifier') ranges.push({ name: node.id.name, start: node.start, end: node.end, declares: true })
    },
    ObjectExpression(node) {
      for (const property of node.properties) {
        if (property.type !== 'Property') continue
        const key = staticKey(property)
        if (key !== '$raw') {
          if (key !== undefined) ranges.push({ name: key, start: property.start, end: property.end, declares: false })
          continue
        }
        // `$raw` itself names no recipe step: the ranges around it are its recipe.
        if (property.value.type !== 'ObjectExpression') {
          found.push({ start: property.start, property: '<opaque>', value: authoredValue(text, property.value) })
          continue
        }
        for (const escape of property.value.properties) {
          if (escape.type !== 'Property') {
            found.push({ start: escape.start, property: '<spread>', value: text.slice(escape.start, escape.end) })
            continue
          }
          found.push({ start: escape.start, property: staticKey(escape) ?? '<computed>', value: authoredValue(text, escape.value) })
        }
      }
    },
  }).visit(parsed.program)
  return found.map(escape => ({
    file,
    recipe: recipeOf(ranges, escape.start),
    property: escape.property,
    value: escape.value,
  }))
}

/** What makes two escapes the same one: the module, the recipe, the property and the exact value. */
const identityOf = (escape: Omit<RawEscape, 'count'>): string => `${escape.file}\u0000${escape.recipe}\u0000${escape.property}\u0000${escape.value}`

/** The escapes, one row per identity and the number of times it is written. */
const tally = (escapes: ReadonlyArray<Omit<RawEscape, 'count'>>): ReadonlyArray<RawEscape> => {
  const rows = new Map<string, RawEscape>()
  for (const escape of escapes) {
    const key = identityOf(escape)
    rows.set(key, { ...escape, count: (rows.get(key)?.count ?? 0) + 1 })
  }
  return [...rows.values()].sort((left, right) => identityOf(left).localeCompare(identityOf(right)))
}

const describeEscape = (escape: Omit<RawEscape, 'count'>): string => `${escape.file} ${escape.recipe} $raw.${escape.property} "${escape.value}"`

/**
 * What separates the tree from the pin: a value nobody pinned, a pinned value written more or fewer times than pinned,
 * and a pinned row the tree no longer writes. Each finding names the module, the recipe, the property and the value.
 */
const rawTokenDiff = (pinned: ReadonlyArray<RawEscape>, found: ReadonlyArray<RawEscape>): ReadonlyArray<string> => {
  const pinnedById = new Map(pinned.map(escape => [identityOf(escape), escape]))
  const foundById = new Map(found.map(escape => [identityOf(escape), escape]))
  const findings: Array<string> = []
  for (const escape of found) {
    const row = pinnedById.get(identityOf(escape))
    if (row === undefined) findings.push(`new ${describeEscape(escape)}`)
    else if (row.count !== escape.count) findings.push(`changed ${describeEscape(escape)}: written ${escape.count}×, pinned ${row.count}×`)
  }
  for (const escape of pinned) if (!foundById.has(identityOf(escape))) findings.push(`stale ${describeEscape(escape)}`)
  return findings.sort()
}

/**
 * The directories the scan reads, each relative to the web root and each identity a module's path relative to that same
 * root: an app module keeps its `src/web/…` name, and an island a plugin serves from its own `ui/` folder keeps its
 * repository path (`../../plugins/agent-browser/src/ui/…`) instead of collapsing into the app's tree. A plugin island is
 * drawn by this page and escapes the same preset, so it pays in the same ratchet; only the UI folders a plugin exposes
 * are read, never the plugin's process-side modules.
 */
const sourceDirectories: ReadonlyArray<string> = [
  'src',
  '../../plugins/agent-browser/src/ui',
  // The Markdown renderer the timeline and plugin islands share.
  '../../packages/web-plugin/src',
  '../../plugins/backlog/src/ui',
  // The page's own views, moved into the plugins they show (`plans/work/web-ui-ownership-audit.md` B1).
  '../../plugins/activity/src/ui',
  '../../plugins/checkpoints/src/ui',
  '../../plugins/code-viewer/src/ui',
  '../../plugins/draft-names/src/ui',
  '../../plugins/instructions/src/ui',
  '../../plugins/invites/src/ui',
  '../../plugins/mcp/src/ui',
  '../../plugins/members/src/ui',
  '../../plugins/memory/src/ui',
  '../../plugins/models/src/ui',
  '../../plugins/plugin-manager/src/ui',
  '../../plugins/portals/src/ui',
  '../../plugins/reviews/src/ui',
  '../../plugins/self-improve/src/ui',
  '../../plugins/sessions/src/ui',
  '../../plugins/side-chat/src/ui',
  '../../plugins/skills/src/ui',
  '../../plugins/team/src/ui',
  // The thread list (PP8 stage a).
  '../../plugins/threads/src/ui',
  '../../plugins/tools-core/src/ui',
  '../../plugins/triggers/src/ui',
]

/** A walk of `sourceDirectories`: the modules it read, and the escapes those modules write. */
interface CollectedSources {
  readonly files: ReadonlyArray<string>
  readonly escapes: ReadonlyArray<Omit<RawEscape, 'count'>>
}

/** Every `$raw` escape the given directories write, read once per directory so a relative identity can name both trees. */
const collectRawEscapes = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
  directories: ReadonlyArray<string>,
): Effect.Effect<CollectedSources, PlatformError.PlatformError> =>
  Effect.gen(function* () {
    const files: Array<string> = []
    const escapes: Array<Omit<RawEscape, 'count'>> = []
    for (const directory of directories) {
      const sources = path.join(root, directory)
      // A fixture tree carries only the folders its case writes.
      if (!(yield* fs.exists(sources))) continue
      const found = (yield* fs.readDirectory(sources, { recursive: true }))
        .filter(file => file.endsWith('.ts') || file.endsWith('.tsx'))
        .map(file => path.join(sources, file))
      files.push(...found)
      for (const file of found) {
        const text = yield* fs.readFileString(file)
        if (!text.includes('$raw')) continue
        escapes.push(...rawEscapesIn(path.relative(root, file), text))
      }
    }

    return { files, escapes }
  })

/**
 * The raw CSS the tree writes today, measured from its syntax tree, one row per module and recipe. Each row is a value
 * the preset cannot spell and the browser needs: a safe-area inset, a `dvh`, a hairline, a gradient over a token, the
 * hand-tuned paddings of the pill and row recipes ported from the design. Counts only ever go down.
 */
const rawTokenDebt: ReadonlyArray<RawEscape> = [
  // Markdown: Safari's prefixed spelling of an inline code chip split by a line end (it has no unprefixed one), DSH's
  // 1.25 em list indent (it follows the reader's font size) and the fade under a table's scroll bar.
  { file: '../../packages/web-plugin/src/markdown-blocks.ts', recipe: 'codeSpan', property: 'WebkitBoxDecorationBreak', value: 'clone', count: 1 },
  { file: '../../packages/web-plugin/src/markdown-blocks.ts', recipe: 'prose.& ul, & ol', property: 'paddingLeft', value: '1.25em', count: 1 },
  {
    file: '../../packages/web-plugin/src/markdown-blocks.ts',
    recipe: 'tableFrame.&::after',
    property: 'backgroundImage',
    value: 'linear-gradient(to right, transparent, var(--notre-color-bg))',
    count: 1,
  },
  // Safari selects by the prefixed property only: what a copy says to a screen reader stays out of a selected passage.
  { file: '../../packages/web-plugin/src/markdown-blocks.ts', recipe: 'codeStatus', property: 'WebkitUserSelect', value: 'none', count: 1 },
  // The tab strip's selected underline sits on the row's hairline: a negative 1 px offset no spacing token spells.
  { file: '../../packages/web-plugin/src/tab-strip.ts', recipe: 'tabStrip.tab', property: 'marginBottom', value: '-1px', count: 1 },
  // The working words' sweep (owner, 2026-12-16: no spinner): a token gradient clipped to the text and three times
  // its width, so the light can travel across it; WebKit still needs the prefixed clip.
  {
    file: '../../packages/web-plugin/src/text-shimmer.ts',
    recipe: 'textShimmer.@media (prefers-reduced-motion: no-preference)',
    property: 'backgroundClip',
    value: 'text',
    count: 1,
  },
  {
    file: '../../packages/web-plugin/src/text-shimmer.ts',
    recipe: 'textShimmer.@media (prefers-reduced-motion: no-preference)',
    property: 'WebkitBackgroundClip',
    value: 'text',
    count: 1,
  },
  {
    file: '../../packages/web-plugin/src/text-shimmer.ts',
    recipe: 'textShimmer.@media (prefers-reduced-motion: no-preference)',
    property: 'backgroundSize',
    value: '300% 100%',
    count: 1,
  },
  {
    file: '../../packages/web-plugin/src/text-shimmer.ts',
    recipe: 'textShimmer.@media (prefers-reduced-motion: no-preference)',
    property: 'backgroundImage',
    value: 'linear-gradient(90deg, var(--notre-color-fg-muted) 40%, var(--notre-color-fg) 50%, var(--notre-color-fg-muted) 60%)',
    count: 1,
  },
  // The same sweep resting in full ink, for the small word on a picture being read.
  {
    file: '../../packages/web-plugin/src/text-shimmer.ts',
    recipe: 'textShimmerInk.@media (prefers-reduced-motion: no-preference)',
    property: 'backgroundClip',
    value: 'text',
    count: 1,
  },
  {
    file: '../../packages/web-plugin/src/text-shimmer.ts',
    recipe: 'textShimmerInk.@media (prefers-reduced-motion: no-preference)',
    property: 'WebkitBackgroundClip',
    value: 'text',
    count: 1,
  },
  {
    file: '../../packages/web-plugin/src/text-shimmer.ts',
    recipe: 'textShimmerInk.@media (prefers-reduced-motion: no-preference)',
    property: 'backgroundSize',
    value: '300% 100%',
    count: 1,
  },
  {
    file: '../../packages/web-plugin/src/text-shimmer.ts',
    recipe: 'textShimmerInk.@media (prefers-reduced-motion: no-preference)',
    property: 'backgroundImage',
    value: 'linear-gradient(90deg, var(--notre-color-fg) 40%, var(--notre-color-fg-muted) 50%, var(--notre-color-fg) 60%)',
    count: 1,
  },
  // Shared button recipes, read since the scan covers `@notrecode/web-plugin` (where the Markdown renderer moved): hover
  // tints mixed over a token, and the square buttons' zero font size that hides their label for the glyph.
  {
    file: '../../packages/web-plugin/src/button-classes.ts',
    recipe: 'accentHover',
    property: 'backgroundColor',
    value: 'color-mix(in oklab, var(--notre-color-accent) 90%, var(--notre-color-fg))',
    count: 1,
  },
  {
    file: '../../packages/web-plugin/src/button-classes.ts',
    recipe: 'primaryHover',
    property: 'backgroundColor',
    value: 'color-mix(in oklab, var(--notre-color-fg) 85%, var(--notre-color-bg))',
    count: 1,
  },
  // The filled buttons' press: their fill a step deeper than at rest (an ink wash on an ink fill shows nothing).
  {
    file: '../../packages/web-plugin/src/button-classes.ts',
    recipe: 'accentPress',
    property: 'backgroundColor',
    value: 'color-mix(in oklab, var(--notre-color-accent) 78%, black)',
    count: 1,
  },
  {
    file: '../../packages/web-plugin/src/button-classes.ts',
    recipe: 'primaryPress',
    property: 'backgroundColor',
    value: 'color-mix(in oklab, var(--notre-color-fg) 78%, black)',
    count: 1,
  },
  // The replay's phone sheet is docked to the screen's bottom: it clears the home indicator, which no token spells.
  {
    file: '../../plugins/threads/src/ui/scrubber.ts',
    recipe: 'styles.sheet',
    property: 'paddingBottom',
    value: 'max(16px, env(safe-area-inset-bottom))',
    count: 1,
  },
  // The iPhone home-screen app clears the status bar, which no token spells.
  {
    file: 'src/web/shell/chrome.ts',
    recipe: 'shellStyles.app.phone',
    property: 'paddingTop',
    value: 'calc(env(safe-area-inset-top) + var(--ios-top-extra, 0px))',
    count: 1,
  },
  { file: 'src/web/shell/chrome.ts', recipe: 'shellStyles.app.phone', property: 'paddingBottom', value: 'env(safe-area-inset-bottom)', count: 1 },
  // While the iPhone keyboard is up the shell is as tall as the visible viewport (`theme-boot.js` sets the variable).
  { file: 'src/web/shell/chrome.ts', recipe: 'shellStyles.app.phone', property: 'height', value: 'var(--app-height, 100dvh)', count: 1 },
  { file: 'src/web/shell/chrome.ts', recipe: 'shellStyles.app.phone', property: 'top', value: 'var(--app-top, 0px)', count: 1 },
  // iPhone Safari leaves its keyboard over the layout viewport: the phone bottom sheets sit on it (`theme-boot.js`).
  {
    file: '../../packages/web-plugin/src/anchored-panel.ts',
    recipe: 'anchoredPanel.popup.phone',
    property: 'bottom',
    value: 'var(--keyboard-inset, 0px)',
    count: 1,
  },
  {
    file: '../../packages/web-plugin/src/anchored-panel.ts',
    recipe: 'anchoredPanel.popup.phone',
    property: 'maxHeight',
    value: 'min(85dvh, calc(var(--app-height, 100dvh) - 24px))',
    count: 1,
  },
  { file: '../../plugins/threads/src/ui/project-picker.ts', recipe: 'styles.popup.phone', property: 'bottom', value: 'var(--keyboard-inset, 0px)', count: 1 },
  {
    file: '../../plugins/threads/src/ui/project-picker.ts',
    recipe: 'styles.popup.phone',
    property: 'maxHeight',
    value: 'min(80dvh, calc(var(--app-height, 100dvh) - 24px))',
    count: 1,
  },
  // The solid strip over the status bar's band is exactly as tall as the band iOS reports.
  { file: 'src/web/shell/chrome.ts', recipe: 'shellStyles.app.phone.&::before', property: 'height', value: 'env(safe-area-inset-top)', count: 1 },
  // The open Status box: every row draws a hairline over itself, so the first one's is lifted under the box's own edge.
  // The overlap is exactly that hairline, and the scale has no negative of `px`.
  {
    file: '../../plugins/threads/src/ui/status-place.ts',
    recipe: 'styles.box.&[data-open]:not(:has([data-dock-approval]))::before',
    property: 'marginBottom',
    value: '-1px',
    count: 1,
  },
  // A phone's turn arrows sit over the composer (owner, 2026-12-16): the composer's top moves with the draft and the dock,
  // and they live in another box, so CSS anchor positioning is the one way to follow it; the preset has no anchor tokens.
  // The filter row runs to both edges of the phone: a negative margin.
  {
    file: '../../plugins/threads/src/ui/thread-list.ts',
    recipe: 'styles.filterRow.phone',
    property: 'marginInline',
    value: '-16px',
    count: 1,
  },
  // The bar and the rows run to the phone's edges the same way and give the 16 px back as padding.
  {
    file: '../../plugins/threads/src/ui/thread-list.ts',
    recipe: 'styles.bar.phone',
    property: 'marginInline',
    value: '-16px',
    count: 1,
  },
  {
    file: '../../plugins/threads/src/ui/thread-list.ts',
    recipe: 'styles.rows.phone',
    property: 'marginInline',
    value: '-16px',
    count: 1,
  },
  // Newest at the bottom: each block takes its place from its index, so the newest stands lowest; `order` has no token.
  {
    file: '../../plugins/threads/src/ui/thread-list.ts',
    recipe: 'styles.risen.phone.[data-bottom] &.& > li',
    property: 'order',
    value: 'calc(-1 * var(--at, 0))',
    count: 1,
  },
  // A floating New (56 px and its 8 px gap) stands over the bar's end: the search and the chips end before it.
  {
    file: '../../plugins/threads/src/ui/thread-list.ts',
    recipe: 'styles.searchBox.body:has(#phone-nav:not([data-phone-dock]) #phone-nav-new:not([data-phone-nav-item])) [data-list-bar] &.phone',
    property: 'marginInlineEnd',
    value: '64px',
    count: 1,
  },
  {
    file: '../../plugins/threads/src/ui/thread-list.ts',
    recipe: 'styles.filterRow.body:has(#phone-nav:not([data-phone-dock]) #phone-nav-new:not([data-phone-nav-item])) [data-list-bar] &.phone',
    property: 'marginInlineEnd',
    value: '64px',
    count: 1,
  },
  // The More sheet's head clears the status bar viewport-fit=cover draws it under.
  { file: 'src/web/shell/chrome.ts', recipe: 'shellStyles.sidebarHead.phone', property: 'paddingTop', value: 'env(safe-area-inset-top)', count: 1 },
  { file: '../../packages/web-plugin/src/button-classes.ts', recipe: 'squareHeader', property: 'fontSize', value: '0', count: 1 },
  { file: '../../packages/web-plugin/src/button-classes.ts', recipe: 'squareMd', property: 'fontSize', value: '0', count: 1 },
  { file: '../../packages/web-plugin/src/button-classes.ts', recipe: 'squareSm', property: 'fontSize', value: '0', count: 1 },
  // Safari selects by the prefixed property only: a linked file's name is part of the sentence, so a quote or a copy holds it.
  { file: '../../plugins/threads/src/ui/timeline-component.ts', recipe: 'styles.pathOpen', property: 'WebkitUserSelect', value: 'text', count: 1 },
  // The New page's heading is 26 px semibold (approved mockup 50-new): one step over the scale's 22 px `xl`.
  {
    file: '../../plugins/threads/src/ui/thread-panel-part.ts',
    recipe: 'styles.newPageHeadline',
    property: 'fontSize',
    value: '26px',
    count: 1,
  },
  // A long message's fold: the mask fades its last lines into the bubble, and no token spells a mask.
  {
    file: '../../plugins/threads/src/ui/timeline-component.ts',
    recipe: 'styles.foldedBubble',
    property: 'maskImage',
    value: 'linear-gradient(to bottom, var(--notre-color-fg) calc(100% - 3lh), transparent)',
    count: 1,
  },
  // `web.fontSize`: the thread panel sets the conversation's size per installation (13–18 px) on a custom property, and
  // a token would resolve it at the root instead of at the panel that sets it.
  {
    file: '../../plugins/threads/src/ui/timeline-component.ts',
    recipe: 'styles.timeline',
    property: 'fontSize',
    value: 'var(--notre-conversation-text, 14px)',
    count: 1,
  },
  // DSH's phone prose step: the reader's own size, never under 15 px on a phone.
  {
    file: '../../plugins/threads/src/ui/timeline-component.ts',
    recipe: 'styles.timeline.phone',
    property: 'fontSize',
    value: 'max(var(--notre-conversation-text, 14px), 15px)',
    count: 1,
  },
  {
    file: '../../plugins/threads/src/ui/composer-component.ts',
    recipe: 'styles.input',
    property: 'fontSize',
    value: 'var(--notre-conversation-text, 14px)',
    count: 1,
  },
  // Follow mode's tag stands on a page's floor, in another box: CSS anchor positioning needs a name there, and the preset
  // has no anchor tokens.
  { file: '../../plugins/threads/src/ui/composer-component.ts', recipe: 'styles.field', property: 'anchorName', value: '--notre-phone-floor', count: 1 },
  { file: 'src/web/shell/phone-nav.ts', recipe: 'styles.bar.phone', property: 'anchorName', value: '--notre-phone-nav', count: 1 },
  // The notch and the home bar: no token can read the device's insets, and a sheet is where they bite.
  {
    file: 'src/web/shell/settings-dialog.ts',
    recipe: 'styles.sheet.phone',
    property: 'paddingBottom',
    value: 'max(16px, env(safe-area-inset-bottom))',
    count: 1,
  },
  { file: 'src/web/shell/settings-dialog.ts', recipe: 'styles.sheet.phone', property: 'paddingTop', value: 'max(16px, env(safe-area-inset-top))', count: 1 },
  // The phone's bottom bar and its More sheet sit on the home bar (research/mobile-nav-2026-12-15.md): no token
  // reads the device's inset.
  // The bar reaches the screen's bottom edge and keeps its row just over the home indicator.
  { file: 'src/web/shell/phone-nav.ts', recipe: 'styles.bar.phone', property: 'marginBottom', value: 'calc(-1 * env(safe-area-inset-bottom, 0px))', count: 1 },
  {
    file: 'src/web/shell/phone-nav.ts',
    recipe: 'styles.bar.phone',
    property: 'paddingBottom',
    value: 'max(0px, calc(env(safe-area-inset-bottom, 0px) - 18px))',
    count: 1,
  },
  { file: 'src/web/shell/chrome.ts', recipe: 'shellStyles.sidebar.phone', property: 'paddingBottom', value: 'env(safe-area-inset-bottom, 0px)', count: 1 },
  // The picker's phone sheet sits on the home bar: its last row keeps clear of it (no token spells an env() inset).
  // The home indicator inset comes from the browser and can exceed the sheet's 12 px minimum.
  {
    file: '../../packages/web-plugin/src/design.ts',
    recipe: 'menuSheet.phone',
    property: 'paddingBottom',
    value: 'max(12px, env(safe-area-inset-bottom))',
    count: 1,
  },
  {
    file: '../../plugins/models/src/ui/picker.ts',
    recipe: 'styles.panel.phone',
    property: 'paddingBottom',
    value: 'max(12px, env(safe-area-inset-bottom))',
    count: 1,
  },
  // The context column's phone sheet sits on the home bar too: its last card keeps clear of it.
  {
    file: 'src/web/views/context-column-component.ts',
    recipe: 'styles.sheet',
    property: 'paddingBottom',
    value: 'max(12px, env(safe-area-inset-bottom))',
    count: 1,
  },
  // A context row's text clamps at two lines: line-clamp has no token and still needs its -webkit-box pair.
  { file: 'src/web/views/context-column-component.ts', recipe: 'styles.rowClamp', property: 'WebkitLineClamp', value: '2', count: 1 },
  { file: 'src/web/views/context-column-component.ts', recipe: 'styles.rowClamp', property: 'WebkitBoxOrient', value: 'vertical', count: 1 },
  // A detail its card lets wrap clamps at three lines, for the same reason.
  { file: 'src/web/views/context-column-component.ts', recipe: 'styles.rowDetailClamp', property: 'WebkitLineClamp', value: '3', count: 1 },
  { file: 'src/web/views/context-column-component.ts', recipe: 'styles.rowDetailClamp', property: 'WebkitBoxOrient', value: 'vertical', count: 1 },
  // What's new, narrow pane: an area's name sits nearer its own lines than the ones above, between two spacing tokens.
  { file: '../../plugins/plugin-manager/src/ui/whats-new.ts', recipe: 'styles.area.paneCompact', property: 'marginBottom', value: '-3px', count: 1 },
  // Discover's filter sheet is a phone sheet on the home bar: its last group keeps clear of it (no token spells an
  // env() inset, and the spacing scale is numeric).
  {
    file: '../../plugins/plugin-manager/src/ui/discover/discover.ts',
    recipe: 'styles.sheet',
    property: 'paddingBottom',
    value: 'max(12px, env(safe-area-inset-bottom))',
    count: 1,
  },
  // The quick actions' replace sheet sits on the home bar too: Cancel keeps clear of it (no token spells an env() inset).
  {
    file: 'src/web/shell/quick-actions-replace-view.ts',
    recipe: 'styles.sheet.phone',
    property: 'paddingBottom',
    value: 'max(24px, env(safe-area-inset-bottom))',
    count: 1,
  },
  // The page dialog's phone sheet sits on the home bar: its answers keep clear of it.
  {
    file: 'src/web/shell/page-dialog-view.ts',
    recipe: 'styles.popup.phone',
    property: 'paddingBottom',
    value: 'max(24px, env(safe-area-inset-bottom))',
    count: 1,
  },
  // The shared anchored panel (Add a machine…, Clone a repository…) is a phone sheet on the home bar: its footer keeps
  // clear of it (no token spells an env() inset).
  {
    file: '../../packages/web-plugin/src/anchored-panel.ts',
    recipe: 'anchoredPanel.popup.phone',
    property: 'paddingBottom',
    value: 'env(safe-area-inset-bottom)',
    count: 1,
  },
  {
    file: '../../plugins/threads/src/ui/thread-panel-part.ts',
    recipe: 'styles.composerColumn',
    property: 'paddingBottom',
    value: 'max(16px, env(safe-area-inset-bottom))',
    count: 1,
  },
  // The line under a new thread's composer takes back its own room on a phone, a `dvh` no token spells: the composer keeps
  // its place when the line comes and goes.
  {
    file: '../../plugins/threads/src/ui/thread-panel-part.ts',
    recipe: 'styles.startRoom.phoneLayout',
    property: 'marginBottom',
    value: '-12dvh',
    count: 1,
  },
  // The phone's context sheet is a docked tray: while it is open the timeline reserves the tray's stop (a `dvh`, which no
  // token spells) less what already sits under the timeline, so the newest turn stays above the tray.
  {
    file: '../../plugins/threads/src/ui/thread-panel-part.ts',
    recipe: 'styles.scroll.body:has([data-part="context-sheet"]) &',
    property: 'paddingBottom',
    value: 'max(0px, calc(50dvh - 240px))',
    count: 1,
  },
  {
    file: '../../plugins/threads/src/ui/thread-panel-part.ts',
    recipe: 'styles.scroll.body:has([data-part="context-sheet"][data-tall]) &',
    property: 'paddingBottom',
    value: 'max(0px, calc(92dvh - 240px))',
    count: 1,
  },
  // The card tone bar: the inset offset is a hairline, only the color is a token.
  {
    file: '../../packages/web-plugin/src/card-tones.ts',
    recipe: 'cardTones.accent',
    property: 'boxShadow',
    value: 'inset 2px 0 0 var(--notre-color-accent)',
    count: 1,
  },
  {
    file: '../../packages/web-plugin/src/card-tones.ts',
    recipe: 'cardTones.danger',
    property: 'boxShadow',
    value: 'inset 2px 0 0 var(--notre-color-danger)',
    count: 1,
  },
  {
    file: '../../packages/web-plugin/src/card-tones.ts',
    recipe: 'cardTones.success',
    property: 'boxShadow',
    value: 'inset 2px 0 0 var(--notre-color-success)',
    count: 1,
  },
  {
    file: '../../packages/web-plugin/src/card-tones.ts',
    recipe: 'cardTones.warning',
    property: 'boxShadow',
    value: 'inset 2px 0 0 var(--notre-color-warning)',
    count: 1,
  },
  // A QR code's quiet zone is four modules, and a module's whole-pixel size depends on the code (`qr.ts`).
  { file: '../../packages/web-plugin/src/qr.ts', recipe: 'qrClasses.plate', property: 'padding', value: 'var(--qr-quiet)', count: 1 },
  // The kit's bottom sheet clears a phone's home indicator.
  {
    file: '../../packages/web-plugin/src/dialog-chrome.ts',
    recipe: 'dialogClasses.sheet.phone',
    property: 'paddingBottom',
    value: 'calc(16px + env(safe-area-inset-bottom, 0px))',
    count: 1,
  },
  // The pill recipes ported from the design: a 7 px side pad between the 4 px and 8 px steps.
  { file: '../../plugins/instructions/src/ui/instructions.ts', recipe: 'pillBase', property: 'paddingInline', value: '7px', count: 1 },
  { file: '../../plugins/memory/src/ui/memory.ts', recipe: 'pillBase', property: 'paddingInline', value: '7px', count: 1 },
  // The memory review view: the folded proposal clamps at three lines with Safari's prefixed box, the folded rows keep a fixed 20 px line box,
  // and a changed word tints the line's own hue with a color-mix no token spells.
  { file: '../../plugins/memory/src/ui/memory.ts', recipe: 'styles.folding', property: 'WebkitLineClamp', value: '3', count: 1 },
  { file: '../../plugins/memory/src/ui/memory.ts', recipe: 'styles.folding', property: 'WebkitBoxOrient', value: 'vertical', count: 1 },
  { file: '../../plugins/memory/src/ui/memory.ts', recipe: 'styles.fate', property: 'lineHeight', value: '20px', count: 1 },
  // The draft names drawer: its question and its close mark share one fixed 20 px line box.
  { file: '../../plugins/draft-names/src/ui/draft-drawer.ts', recipe: 'styles.top', property: 'lineHeight', value: '20px', count: 1 },
  {
    file: '../../plugins/draft-names/src/ui/draft-drawer.ts',
    recipe: 'styles.button.&[data-draft-name="close"]',
    property: 'lineHeight',
    value: '20px',
    count: 1,
  },
  {
    file: '../../plugins/memory/src/ui/memory.ts',
    recipe: 'styles.word.[data-line="removed"] &',
    property: 'backgroundColor',
    value: 'color-mix(in srgb, var(--notre-color-danger) 22%, transparent)',
    count: 1,
  },
  {
    file: '../../plugins/memory/src/ui/memory.ts',
    recipe: 'styles.word.[data-line="added"] &',
    property: 'backgroundColor',
    value: 'color-mix(in srgb, var(--notre-color-success) 22%, transparent)',
    count: 1,
  },
  { file: '../../plugins/models/src/ui/models.ts', recipe: 'styles.badge', property: 'paddingInline', value: '7px', count: 1 },
  { file: '../../plugins/sessions/src/ui/past-sessions.ts', recipe: 'pillBase', property: 'paddingInline', value: '7px', count: 1 },
  { file: '../../plugins/skills/src/ui/skills.ts', recipe: 'pillBase', property: 'paddingInline', value: '7px', count: 1 },
  // The phone sheets sit off the dock's own inset: an 8 px gutter each side.
  // A thread row is a 44 px floor with the archive affordance inside it, so its text pad is asymmetric.
  { file: '../../plugins/threads/src/ui/thread-list.ts', recipe: 'styles.hitSelect', property: 'paddingBlock', value: '7px', count: 1 },
  { file: '../../plugins/threads/src/ui/thread-list.ts', recipe: 'styles.hitSelect', property: 'paddingRight', value: '44px', count: 1 },
  // The inline rename field reaches 4 px left of the title, less its 1 px outline: 3 px keeps the text where the title was.
  { file: '../../plugins/threads/src/ui/thread-list.ts', recipe: 'styles.rename', property: 'paddingInline', value: '3px', count: 1 },
  // The tool body's rail: 3 px of hairline offset beside the 8 px indent.
  { file: '../../plugins/threads/src/ui/timeline-component.ts', recipe: 'styles.toolBody', property: 'marginLeft', value: '3px', count: 1 },
  // Team's open tab underline sits on the tab strip's 1 px border; the scale has no negative hairline.
  { file: '../../plugins/team/src/ui/team.ts', recipe: 'styles.tab', property: 'marginBottom', value: '-1px', count: 1 },
  // An MCP server's details line up under its name: the 32 px glyph plus the row's 12 px gap.
  { file: '../../plugins/mcp/src/ui/servers.ts', recipe: 'styles.details', property: 'paddingLeft', value: '44px', count: 1 },
  // The MCP servers' phone sheet sits on the home bar: its last row keeps clear of it (no token spells an env() inset).
  { file: '../../plugins/mcp/src/ui/servers.ts', recipe: 'styles.popup.phone', property: 'paddingBottom', value: 'env(safe-area-inset-bottom)', count: 1 },
  // The servers list's scroll shadows: covers in the surface color scroll with the content, shades stay at the edges;
  // no token spells a layered background.
  {
    file: '../../plugins/mcp/src/ui/servers.ts',
    recipe: 'styles.body',
    property: 'background',
    value:
      'linear-gradient(var(--notre-color-bg-raised) 30%, transparent) center top / 100% 24px no-repeat local, linear-gradient(transparent, var(--notre-color-bg-raised) 70%) center bottom / 100% 24px no-repeat local, radial-gradient(farthest-side at 50% 0, rgb(0 0 0 / 0.12), transparent) center top / 100% 8px no-repeat scroll, radial-gradient(farthest-side at 50% 100%, rgb(0 0 0 / 0.12), transparent) center bottom / 100% 8px no-repeat scroll',
    count: 1,
  },
  // A phone's pushed server screen: its Back bar reaches both edges through the screen's 16 px pad, and the scale's
  // negative steps stop at -12 px.
  { file: '../../plugins/mcp/src/ui/servers.ts', recipe: 'styles.detailsBar.phone', property: 'marginInline', value: '-16px', count: 1 },
  // The wake menu is anchored under a 48 px header and hangs over the phone sheet's gutter.
  // A backlog item's title, renamed in place, grows with its text like the heading it replaces; the preset has no
  // `field-sizing`.
  { file: '../../plugins/backlog/src/ui/board.ts', recipe: 'styles.titleField', property: 'fieldSizing', value: 'content', count: 1 }, // A project's badge takes its colour from the project's own hue (`--project-hue`), which no palette token holds.
  {
    file: '../../plugins/threads/src/ui/project-mark.ts',
    recipe: 'styles.badge',
    property: 'color',
    value: 'color-mix(in oklch, oklch(0.72 0.14 var(--project-hue)) 72%, var(--notre-color-fg))',
    count: 1,
  },
  {
    file: '../../plugins/threads/src/ui/project-mark.ts',
    recipe: 'styles.badge',
    property: 'backgroundColor',
    value: 'oklch(0.72 0.14 var(--project-hue) / 0.18)',
    count: 1,
  },
  // The project search keeps room for its key hint drawn over the field's right edge; the scale stops at 48 px.
  { file: '../../plugins/threads/src/ui/project-picker.ts', recipe: 'styles.searchHinted', property: 'paddingRight', value: '96px', count: 1 },
  // The messages run on behind the row of buttons above the message box, by that row's own height (`jumps`: 32 px, and 52 px
  // where a finger presses it), which is no spacing step.
  { file: '../../plugins/threads/src/ui/thread-panel-part.ts', recipe: 'styles.underJumps', property: 'marginBottom', value: '-32px', count: 1 },
  { file: '../../plugins/threads/src/ui/thread-panel-part.ts', recipe: 'styles.underJumps.paneNarrow', property: 'marginBottom', value: '-52px', count: 1 },
  { file: '../../plugins/threads/src/ui/thread-panel-part.ts', recipe: 'styles.underJumps.phoneLayout', property: 'marginBottom', value: '-52px', count: 1 },
  {
    file: '../../plugins/threads/src/ui/thread-panel-part.ts',
    recipe: 'styles.underJumps.[data-thread-empty="true"] &',
    property: 'marginBottom',
    value: '0',
    count: 1,
  },
  // The buttons that float over the messages: an edge of the page's colour on three sides only, since the message box's focus
  // ring runs below them. An outline goes all the way round, and a border would take 2 px from the button's own fill.
  {
    file: '../../plugins/threads/src/ui/thread-edge.ts',
    recipe: 'surface',
    property: 'boxShadow',
    value: '0 -2px 0 0 var(--notre-color-bg), -2px 0 0 0 var(--notre-color-bg), 2px 0 0 0 var(--notre-color-bg)',
    count: 1,
  },
  // A thread's glyph: the halo of a run waiting on the person is a ring no shadow token draws.
  {
    file: '../../plugins/threads/src/ui/thread-glyph.ts',
    recipe: 'style.&[data-state="waiting"]::before',
    property: 'boxShadow',
    value: '0 0 0 3px color-mix(in srgb, var(--notre-color-warning) 16%, transparent)',
    count: 1,
  },
  // The dashed ring of a thread not checked yet: four dashes over a token need a gradient and a mask, which no token spells
  // (a dashed border draws uneven dashes at 8 px).
  {
    file: '../../plugins/threads/src/ui/thread-glyph.ts',
    recipe: 'style.&[data-state="unchecked"]::before',
    property: 'background',
    value: 'repeating-conic-gradient(from -30deg, var(--notre-color-fg-muted) 0 60deg, transparent 60deg 90deg)',
    count: 1,
  },
  {
    file: '../../plugins/threads/src/ui/thread-glyph.ts',
    recipe: 'style.&[data-state="unchecked"]::before',
    property: 'mask',
    value: 'radial-gradient(circle closest-side, transparent calc(100% - 1.75px), black calc(100% - 1.25px))',
    count: 1,
  },
  // The desktop selection bar borrows 6 px from each gutter to fit the label on one line without shrinking the buttons.
  // The preset's smallest negative step is -8 px, which would take the whole gutter.
  { file: '../../plugins/threads/src/ui/thread-list.ts', recipe: 'styles.selectionBar', property: 'marginInline', value: '-6px', count: 1 },
  // The thread list's rows lay several classes on one element; these escapes override the row's own values, which a
  // token class can lose to by stylesheet order (atomic classes resolve by sheet order, not by class order).
  { file: '../../plugins/threads/src/ui/thread-list.ts', recipe: 'styles.detail', property: 'marginTop', value: '-4px', count: 1 },
  { file: '../../plugins/threads/src/ui/thread-list.ts', recipe: 'styles.nested', property: 'marginLeft', value: 'calc(var(--tree-depth) * 30px)', count: 1 },
  // A folder steps in 14 px per level from its depth, a custom property no spacing token can multiply.
  {
    file: '../../plugins/threads/src/ui/thread-list.ts',
    recipe: 'styles.folderIndent',
    property: 'paddingInlineStart',
    value: 'calc(var(--folder-depth, 0) * 14px)',
    count: 1,
  },
  { file: '../../plugins/threads/src/ui/thread-list.ts', recipe: 'styles.search', property: 'paddingRight', value: '52px', count: 1 },
  { file: '../../plugins/threads/src/ui/thread-list.ts', recipe: 'styles.sectionHeader', property: 'minHeight', value: 'auto', count: 1 },
  { file: '../../plugins/threads/src/ui/thread-list.ts', recipe: 'styles.sectionHeader', property: 'paddingTop', value: '14px', count: 1 },
  { file: '../../plugins/threads/src/ui/thread-list.ts', recipe: 'styles.sectionHeader', property: 'paddingBottom', value: '6px', count: 1 },
  {
    file: '../../plugins/threads/src/ui/thread-list.ts',
    recipe: 'styles.sectionHeader.phone',
    property: 'minHeight',
    value: 'var(--notre-size-tap)',
    count: 1,
  },
  { file: '../../plugins/threads/src/ui/thread-list.ts', recipe: 'styles.sectionHeader.phone', property: 'paddingTop', value: '0', count: 1 },
  { file: '../../plugins/threads/src/ui/thread-list.ts', recipe: 'styles.sectionHeader.phone', property: 'paddingBottom', value: '0', count: 1 },
  { file: '../../plugins/threads/src/ui/thread-list.ts', recipe: 'styles.menuEntry.phone', property: 'fontSize', value: '15px', count: 1 },
  // The quiet thread head's page title is 20 px, between the 18 px and 22 px type steps.
  { file: '../../plugins/threads/src/ui/thread-list.ts', recipe: 'styles.quietTitle', property: 'fontSize', value: '20px', count: 1 },
  // The filters sheet on a phone clears the home indicator, which no token spells.
  {
    file: '../../plugins/threads/src/ui/thread-list.ts',
    recipe: 'styles.filtersPopup.phone',
    property: 'paddingBottom',
    value: 'max(12px, env(safe-area-inset-bottom))',
    count: 1,
  },
  // A menu row's focus and picked rings are drawn inside the row so a scrolled menu never clips them.
  {
    file: '../../plugins/threads/src/ui/thread-list.ts',
    recipe: 'styles.menuEntry.&:focus-visible',
    property: 'boxShadow',
    value: 'inset 0 0 0 2px var(--notre-color-accent)',
    count: 1,
  },
  {
    file: '../../plugins/threads/src/ui/thread-list.ts',
    recipe: 'styles.menuPick.&[data-checked][data-highlighted]',
    property: 'boxShadow',
    value: 'inset 0 0 0 1px var(--notre-color-accent)',
    count: 1,
  },
  // The code viewer (plugins/code-viewer): the selected phone bar button's top edge, the tree row and definition row's
  // accent edge (inset shadows draw an edge without shifting content, like `cardTones`), the tree's indent guides (one
  // 1 px line per depth from a custom property no spacing token spells), and the phone reference snippet's two-line clamp,
  // which only the prefixed `-webkit-box` spelling does.
  {
    file: '../../plugins/code-viewer/src/ui/viewer.ts',
    recipe: 'styles.barButton.&[aria-pressed="true"]',
    property: 'boxShadow',
    value: 'inset 0 2px 0 var(--notre-color-accent)',
    count: 1,
  },
  {
    file: '../../plugins/code-viewer/src/ui/viewer.ts',
    recipe: 'styles.definitionRow',
    property: 'boxShadow',
    value: 'inset 2px 0 0 var(--notre-color-accent)',
    count: 1,
  },
  {
    file: '../../plugins/code-viewer/src/ui/viewer.ts',
    recipe: 'styles.row',
    property: 'backgroundImage',
    value: 'repeating-linear-gradient(to right, transparent 0 5px, var(--notre-color-border) 5px 6px, transparent 6px 12px)',
    count: 1,
  },
  {
    file: '../../plugins/code-viewer/src/ui/viewer.ts',
    recipe: 'styles.row',
    property: 'backgroundPositionX',
    value: '8px',
    count: 1,
  },
  {
    file: '../../plugins/code-viewer/src/ui/viewer.ts',
    recipe: 'styles.row',
    property: 'backgroundRepeat',
    value: 'no-repeat',
    count: 1,
  },
  {
    file: '../../plugins/code-viewer/src/ui/viewer.ts',
    recipe: 'styles.row',
    property: 'backgroundSize',
    value: 'calc(var(--tree-depth, 0) * 12px) 100%',
    count: 1,
  },
  {
    file: '../../plugins/code-viewer/src/ui/viewer.ts',
    recipe: 'styles.row.&[aria-current="true"]',
    property: 'boxShadow',
    value: 'inset 3px 0 0 var(--notre-color-accent)',
    count: 1,
  },
  {
    file: '../../plugins/code-viewer/src/ui/viewer.ts',
    recipe: 'styles.snippet.phone',
    property: 'WebkitBoxOrient',
    value: 'vertical',
    count: 1,
  },
  {
    file: '../../plugins/code-viewer/src/ui/viewer.ts',
    recipe: 'styles.snippet.phone',
    property: 'WebkitLineClamp',
    value: '2',
    count: 1,
  },
  // The Messages list: the row the keys are on has the card tones' hairline bar, the list keeps the height it was measured
  // at while the search narrows it, and a phone's title clamps at two lines with Safari's prefixed box.
  {
    file: '../../plugins/threads/src/ui/message-list-component.ts',
    recipe: 'styles.list.&[data-by-keys] [aria-selected="true"]',
    property: 'boxShadow',
    value: 'inset 2px 0 0 var(--notre-color-accent)',
    count: 1,
  },
  {
    file: '../../plugins/threads/src/ui/message-list-component.ts',
    recipe: 'styles.list.&[data-narrowed]',
    property: 'height',
    value: 'var(--messages-height)',
    count: 1,
  },
  {
    file: '../../plugins/threads/src/ui/message-list-component.ts',
    recipe: 'styles.title.phone',
    property: 'WebkitBoxOrient',
    value: 'vertical',
    count: 1,
  },
  {
    file: '../../plugins/threads/src/ui/message-list-component.ts',
    recipe: 'styles.title.phone',
    property: 'WebkitLineClamp',
    value: '2',
    count: 1,
  },
]

describe('raw css escapes', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('every raw CSS escape in the tree is a pinned one, written exactly as often as pinned', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(import.meta.dirname, '..')
        const { files, escapes } = yield* collectRawEscapes(fs, path, root, sourceDirectories)
        assert.isAbove(files.length, 100)
        const identities = rawTokenDebt.map(identityOf)
        assert.deepStrictEqual(
          identities.filter((identity, index) => identities.indexOf(identity) !== index),
          [],
          'a raw escape is pinned once: its count carries the repeats',
        )
        assert.deepStrictEqual(rawTokenDiff(rawTokenDebt, tally(escapes)), [], hint)
      }),
    )

    // A CodeMirror theme (`EditorView.theme`) is a style object the `css()` scan does not read: its colours must still be
    // the preset's tokens, mixed at most with transparent (the diff tints), never a literal colour of its own.
    it.effect('the shared code view’s CodeMirror theme spells every colour with a token', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const theme = yield* fs.readFileString(path.resolve(import.meta.dirname, '../../../packages/web-plugin/src/code-view-cm.ts'))
        const literal = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\(|\b(?:black|white|red|green|blue|gray|grey)\b/iu
        const lines = theme.split('\n').filter(line => !/^\s*(?:\/\/|\*|\/\*)/u.test(line))
        assert.deepStrictEqual(
          lines.filter(line => literal.test(line)),
          [],
        )
        assert.include(theme, 'var(--notre-color-', 'the guard reads the theme module, not an empty file')
      }),
    )

    // The scan is proven over a real tree, not over a list of module names: a scratch repository has the same shape as
    // this one, so a collector that reads only the app's `src` misses the island and fails here before it misses a real
    // one. The island's finding carries the repository path a plugin author can act on, the tokenized island beside it
    // and the plugin's process-side module stay clean, and the app module keeps the identity it had without the plugin.
    it.effect('the scan reaches a plugin-owned island, named by its path from the web root', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const repository = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-raw-token-' })
        const root = path.join(repository, 'apps', 'web')
        const write = (file: string, text: string) =>
          Effect.gen(function* () {
            const full = path.join(repository, file)
            yield* fs.makeDirectory(path.dirname(full), { recursive: true })
            yield* fs.writeFileString(full, text)
          })
        yield* write('apps/web/src/web/views/demo.ts', `const styles = { row: css.class({ $raw: { paddingInline: '7px' } }) }`)
        yield* write('apps/web/src/web/views/clean.ts', `const styles = { row: css.class({ paddingInline: 1 }) }`)
        yield* write('plugins/agent-browser/src/ui/island.ts', `const styles = {\n  frame: css.class({ display: 'flex', $raw: { paddingInline: '7px' } }),\n}`)
        yield* write('plugins/agent-browser/src/ui/tokenized.ts', `const styles = { frame: css.class({ paddingInline: 1 }) }`)
        yield* write('plugins/agent-browser/src/driver.ts', `const styles = { window: css.class({ $raw: { paddingInline: '7px' } }) }`)
        const { files, escapes } = yield* collectRawEscapes(fs, path, root, sourceDirectories)
        assert.isBelow(files.length, 100, 'the fixture is a scratch repository, not this one')
        assert.deepStrictEqual(rawTokenDiff([], tally(escapes)), [
          'new ../../plugins/agent-browser/src/ui/island.ts styles.frame $raw.paddingInline "7px"',
          'new src/web/views/demo.ts styles.row $raw.paddingInline "7px"',
        ])
      }),
    )
  })

  // The rule, proven on fixtures first so a guard that stopped matching cannot pass as "no debt": a tokenized recipe is
  // clean, an escape beside one is caught, and the finding names the module, the recipe, the property and the value.
  it('a raw spacing escape beside a tokenized one is the finding, named by recipe and property', () => {
    const source = `const styles = {
      row: css.class({ display: 'flex', gap: 1, paddingInline: 1, $raw: { paddingInline: '7px' } }),
    }`
    const found = tally(rawEscapesIn('src/web/views/demo.ts', source))
    assert.deepStrictEqual(found, [{ file: 'src/web/views/demo.ts', recipe: 'styles.row', property: 'paddingInline', value: '7px', count: 1 }])
    assert.deepStrictEqual(rawTokenDiff([], found), ['new src/web/views/demo.ts styles.row $raw.paddingInline "7px"'])
    assert.deepStrictEqual(rawTokenDiff(found, found), [], 'the pinned row is clean')
  })

  it('a comment or ordinary text that spells $raw writes no escape', () => {
    const source = `// $raw: { paddingInline: '7px' } is left for the preset to grow a token for
    /* $raw: { marginLeft: '3px' } */
    const note = "css.class({ $raw: { paddingTop: '12px' } })"
    const styles = { row: css.class({ paddingInline: 1 }) }`
    assert.deepStrictEqual(tally(rawEscapesIn('src/web/views/demo.ts', source)), [])
  })

  it('a repeat of a pinned escape changes its row, and a write it no longer makes is stale', () => {
    const once = `const styles = { row: css.class({ $raw: { paddingInline: '7px' } }) }`
    // The same recipe name in two helpers is one identity written twice: the count carries it.
    const twice = `const first = () => {
      const styles = { row: css.class({ $raw: { paddingInline: '7px' } }) }
      return styles
    }
    const second = () => {
      const styles = { row: css.class({ $raw: { paddingInline: '7px' } }) }
      return styles
    }`
    const pinned = tally(rawEscapesIn('src/web/views/demo.ts', once))
    assert.strictEqual(pinned[0]?.count, 1)
    assert.deepStrictEqual(
      tally(rawEscapesIn('src/web/views/demo.ts', twice)).map(escape => escape.count),
      [2],
    )
    assert.deepStrictEqual(rawTokenDiff(pinned, tally(rawEscapesIn('src/web/views/demo.ts', twice))), [
      'changed src/web/views/demo.ts styles.row $raw.paddingInline "7px": written 2×, pinned 1×',
    ])
    assert.deepStrictEqual(
      rawTokenDiff(
        [{ file: 'src/web/views/demo.ts', recipe: 'styles.row', property: 'paddingInline', value: '7px', count: 1 }],
        tally(rawEscapesIn('src/web/views/demo.ts', `const styles = { row: css.class({ paddingInline: 1 }) }`)),
      ),
      ['stale src/web/views/demo.ts styles.row $raw.paddingInline "7px"'],
      'a row the tree no longer writes is stale: lower the inventory when a recipe is fixed',
    )
  })

  it('a changed value is one new row and one stale row, so a fix and a drift both show', () => {
    const pinned = [{ file: 'src/web/views/demo.ts', recipe: 'styles.row', property: 'paddingInline', value: '7px', count: 1 }]
    const drifted = `const styles = { row: css.class({ paddingInline: 1, $raw: { paddingInline: '8px' } }) }`
    assert.deepStrictEqual(rawTokenDiff(pinned, tally(rawEscapesIn('src/web/views/demo.ts', drifted))), [
      'new src/web/views/demo.ts styles.row $raw.paddingInline "8px"',
      'stale src/web/views/demo.ts styles.row $raw.paddingInline "7px"',
    ])
  })

  it('an escape written opaquely still counts, so a value cannot ride in behind a variable', () => {
    const source = `const inset = '7px'
    const styles = { row: css.class({ $raw: { paddingInline: inset, ...more } }) }`
    assert.deepStrictEqual(
      tally(rawEscapesIn('src/web/views/demo.ts', source)).map(escape => `${escape.recipe} $raw.${escape.property} "${escape.value}"`),
      ['styles.row $raw.<spread> "...more"', 'styles.row $raw.paddingInline "inset"'],
    )
  })
})
