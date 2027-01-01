import { define, presetConditions, type CsstypePreset } from 'yumcss/preset'
import { colorTokens, sizeTokens, spacingTokens, themeColorPairs } from './tokens.ts'

export { semanticColors, themeNames, type ThemeName } from './tokens.ts'

/**
 * The notrecode design system as data: every `css()` call in the web UI is checked against these tokens and conditions.
 * The raw values and the semantic color table live in `tokens.ts`, which has no build-time dependency, so another
 * renderer (the TUI's paint adapter) resolves the same numbers without loading YumCSS. Views use the semantic names,
 * which follow `prefers-color-scheme`. The values and their reasons are in apps/web/DESIGN.md; the Foldkit theme knobs
 * in apps/web/src/web/entry.ts follow the same accent and ramp.
 */
const tokens = define.tokens({
  colors: colorTokens,
  /** An 8 px scale with quarter steps (a 4 px grid); `px` is the hairline, negative steps pull a row into its gutter. */
  spacing: spacingTokens,
  /**
   * A flat scale (owner, 2026-12-11: "that border radius really looks cheap; get rid of it everywhere"), Linear's and
   * Zed's corners rather than a card kit's: 2 kbd and badges · 3 rows and chips · 4 buttons, inputs and every other
   * control · 6 popovers, menus, dialogs and the composer, never more. Sections and lists have no corner at all: they
   * are separated by space and hairlines, not boxed.
   */
  radii: { px: '1px', xs: '2px', sm: '3px', md: '4px', lg: '6px', xl: '6px', full: '999px', round: '50%' },
  /** The touch seat and the control heights (`tokens.ts`): every control names one, so a density resizes them all. */
  sizes: sizeTokens,
  fonts: {
    /** DSH's pair, self-hosted by the web app (`apps/web/src/web/fonts`); the system faces cover other scripts. */
    sans: "Geist, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif",
    mono: "'Geist Mono', ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Consolas, monospace",
  },
  fontSizes: {
    '3xs': '11px',
    '2xs': '12px',
    xs: '12px',
    sm: '13px',
    /** DSH's density steps (dshfiles plugin-ui `--dshx-density-text-*`): UI 13, prose 14, meta 12, minimum 11. */
    md: '13px',
    base: '14px',
    /** A phone's form control text: 16 px keeps iOS from zooming the page when a field takes focus. */
    field: '16px',
    lg: '18px',
    xl: '22px',
    code: '0.9em',
    heading: '1.2em',
  },
  fontWeights: { normal: '400', medium: '500', semibold: '600' },
  lineHeights: { none: '1', snug: '1.35', tight: '1.5', code: '1.55', base: '1.6' },
  letterSpacings: { normal: '0', open: '0.01em', display: '-0.02em' },
  durations: { instant: '0ms', fast: '120ms', base: '160ms', moderate: '200ms', slow: '280ms', shimmer: '2000ms' },
  easings: {
    out: 'cubic-bezier(0.23, 1, 0.32, 1)',
    'in-out': 'cubic-bezier(0.77, 0, 0.175, 1)',
    drawer: 'cubic-bezier(0.32, 0.72, 0, 1)',
    hover: 'ease',
  },
  /**
   * DSH's elevation steps (dshfiles plugin-ui `--dshx-elevation-1..3`): s1 the composer and raised cards, s2 menus and
   * popovers, s3 the palette and dialogs. A bordered control at rest has none, as in DSH.
   */
  shadows: {
    'raised-light': '0 1px 2px oklch(0.2 0.01 65 / 0.05), 0 4px 12px -6px oklch(0.2 0.01 65 / 0.1)',
    'raised-dark': '0 1px 2px oklch(0 0 0 / 0.4), 0 6px 16px -8px oklch(0 0 0 / 0.6), inset 0 1px 0 oklch(1 0 0 / 0.05)',
    'popover-light': '0 2px 6px -2px oklch(0.2 0.01 65 / 0.08), 0 10px 28px -8px oklch(0.2 0.01 65 / 0.16)',
    'popover-dark': '0 4px 10px -2px oklch(0 0 0 / 0.45), 0 14px 32px -10px oklch(0 0 0 / 0.7), inset 0 1px 0 oklch(1 0 0 / 0.06)',
    'palette-light': '0 4px 12px -4px oklch(0.2 0.01 65 / 0.1), 0 24px 56px -16px oklch(0.2 0.01 65 / 0.26)',
    'palette-dark': '0 8px 20px -6px oklch(0 0 0 / 0.5), 0 28px 64px -16px oklch(0 0 0 / 0.8), inset 0 1px 0 oklch(1 0 0 / 0.06)',
    'control-dark': 'none',
    'control-light': 'none',
    // The message a jump landed on: a bar down its side, the gap to its frame filled, and a tint over its own fill.
    landed: '-4px 0 0 0 var(--notre-color-accent), 0 0 0 4px var(--notre-color-accent-subtle), inset 0 0 0 100vmax var(--notre-color-accent-subtle)',
  },
})

/**
 * Light is the base; dark follows the operating system until the page picks a scheme (`data-scheme` on `<html>`, set by
 * the shell from `web.theme`). A named theme (`data-theme`) repaints the semantic colors in both schemes; the page
 * always sets `data-scheme` with it, so a theme never meets the OS media rule.
 */
const themeConditions = {
  _osDark: ['@media (prefers-color-scheme: dark)', ':root:not([data-scheme]) &'],
  _dark: ':root[data-scheme="dark"] &',
  _warm: ':root[data-theme="warm"] &',
  _warmDark: ':root[data-theme="warm"][data-scheme="dark"] &',
  _contrast: ':root[data-theme="contrast"] &',
  _contrastDark: ':root[data-theme="contrast"][data-scheme="dark"] &',
}

/** A record with each value mapped, keys kept (`Object.fromEntries` would widen them to `string`). */
const mapRecord = <K extends string, A, B>(record: Readonly<Record<K, A>>, map: (value: A, key: K) => B): Record<K, B> => {
  const mapped: Partial<Record<K, B>> = {}
  for (const key in record) mapped[key] = map(record[key], key)
  // SAFETY: the loop wrote every key of `record`, so `mapped` is total.
  return mapped as Record<K, B>
}

const elevationPair = (light: string, dark: string) => ({ base: light, _osDark: dark, _dark: dark })

const themed = tokens.defineSemanticTokens(
  { base: '', ...themeConditions },
  {
    semantic: mapRecord(themeColorPairs.default, ([light, dark], name) => ({
      base: light,
      _osDark: dark,
      _dark: dark,
      _warm: themeColorPairs.warm[name][0],
      _warmDark: themeColorPairs.warm[name][1],
      _contrast: themeColorPairs.contrast[name][0],
      _contrastDark: themeColorPairs.contrast[name][1],
    })),
    elevation: {
      raised: elevationPair('shadows.raised-light', 'shadows.raised-dark'),
      popover: elevationPair('shadows.popover-light', 'shadows.popover-dark'),
      palette: elevationPair('shadows.palette-light', 'shadows.palette-dark'),
      control: elevationPair('shadows.control-light', 'shadows.control-dark'),
      landed: elevationPair('shadows.landed', 'shadows.landed'),
    },
  },
)

/**
 * The plugin styling contract: readable, prefixed custom-property names, emitted because `createCss` asks for
 * `tokenVariableNames: 'authored'`. A plugin's own compiled CSS, plain CSS or Tailwind reads `var(--notre-color-fg)`
 * instead of an opaque hash. Runtime-installed plugins build against these names, so renaming one is a breaking
 * change; the documented list lives in apps/web/README.md ("Styling a plugin view").
 */
/** One token group: plain values, or condition-aware value maps (the semantic layer). */
type TokenGroup = Readonly<Record<string, string | Readonly<Record<string, string>>>>

const authoredNames = (prefix: string, group: TokenGroup): Record<string, string> =>
  Object.fromEntries(
    Object.keys(group).map(name => [
      name,
      `${prefix}-${name
        .replace(/^\$/, '')
        .replace(/^-(?=\d)/, 'neg-')
        .replaceAll('.', '-')}`,
    ]),
  )

const tokenVariables = {
  colors: authoredNames('notre-color', tokens.colors),
  spacing: authoredNames('notre-space', tokens.spacing),
  radii: authoredNames('notre-radius', tokens.radii),
  sizes: authoredNames('notre-size', tokens.sizes),
  fonts: authoredNames('notre-font', tokens.fonts),
  fontSizes: authoredNames('notre-text', tokens.fontSizes),
  fontWeights: authoredNames('notre-weight', tokens.fontWeights),
  lineHeights: authoredNames('notre-leading', tokens.lineHeights),
  letterSpacings: authoredNames('notre-tracking', tokens.letterSpacings),
  durations: authoredNames('notre-duration', tokens.durations),
  easings: authoredNames('notre-ease', tokens.easings),
  shadows: authoredNames('notre-shadow', tokens.shadows),
  semantic: authoredNames('notre-color', themed.semantic),
  elevation: authoredNames('notre-elevation', themed.elevation),
}

/** Every standard CSS property; the bindings below make colors, spacing, radii, type and shadows token-only. */
const config: CsstypePreset['_config'] = {}

const color = { $tokens: 'semantic' } as const
const space = { $tokens: 'spacing' } as const
const radius = { $tokens: 'radii' } as const
/** A box size takes a size token (`tap`, `control-md`…) by name and any other length raw. */
const size = { $tokens: 'sizes', $strict: false } as const
/**
 * A logical padding or margin side takes a spacing step by name and any other length raw (the views wrote `'12px'` there
 * long before the sides were mapped); a bare number that is no step stays a type error, as on a physical side.
 */
const sideSpace = { $tokens: 'spacing', $strict: false } as const

export const notrecodePreset = define.preset(
  define.theme({ config, tokens: themed }),
  {
    conditions: {
      ...presetConditions,
      ...themeConditions,
      /**
       * Hover tints only where a pointer can hover: a tap on a phone fires `:hover` and the tint stuck until the next
       * tap (plans/17 WB6). Press feedback stays `:active`, which touch has.
       */
      _hover: ['@media (hover: hover)', '&:is(:hover, [data-hover])'],
      _groupHover: ['@media (hover: hover)', '.group:is(:hover, [data-hover]) &'],
      _peerHover: ['@media (hover: hover)', '.peer:is(:hover, [data-hover]) ~ &'],
      /** The phone layout: the sidebar is a drawer and every control is a `tap` target (44 px). */
      phone: '@media (max-width: 767px)',
      /** Everything wider than a phone: the sidebar is a column and rows reveal their actions on hover. */
      wide: '@media (min-width: 768px)',
      /**
       * Inside the dock's phone layout (`data-phone` on its root): one panel fills the screen. A pane's recipe keys its
       * phone shape off the layout it is drawn in, never the viewport (`tooling/tree-rules/rules/styles.ts`).
       */
      phoneLayout: '[data-phone] &',
      /**
       * Inside a dock group drawn without its tab strip (`data-wb-stripless`, a layout's `tabs: false`): no tab names the
       * panel, so a panel's own header names it (a thread's project and title, t3code's breadcrumb).
       */
      stripless: '[data-wb-stripless] &',
      /** The compact density (`web.density`, `data-density` on the root): what a recipe draws tighter than its sizes alone. */
      densityCompact: ':root[data-density="compact"] &',
      /**
       * A pane is not the viewport: two dock panels of the same app sit side by side in a 1280 px window, and one of
       * them is 360 px wide on a desk. These ask the nearest inline-size container instead of the window (W1).
       */
      paneNarrow: '@container (inline-size < 28rem)',
      paneCompact: '@container (inline-size < 42rem)',
      /**
       * A pane too tight for a table's columns: each row folds into a stacked card (name, then its facts on one line), and
       * the column header hides. Wider than `paneCompact`, because a table's fixed columns and a readable name need 52rem.
       */
      paneTable: '@container (inline-size < 52rem)',
      /** A thread pane too tight for the composer's whole row: the folder chip folds into ⋯, the model chip shortens. */
      paneTight: '@container (inline-size < 22rem)',
      /**
       * The composer's row (`thread-panel-part.ts`) while it holds more than a phone has room for: every way to send a
       * draft beside Stop, or plan mode's chip and Approve. Only in the phone layout: names and words go, or fold into ⋯.
       */
      composerFull: '[data-phone] [data-part="composer-bar"]:is([data-every-send], :has([data-mode="plan"])) &',
      /** The same row while Stop, Steer and Queue stand side by side in it. */
      composerSends: '[data-phone] [data-part="composer-bar"][data-every-send] &',
      /** The model chip in a pane: its words stand beside the mark only where a few letters of the name fit. */
      composerWords: '[data-part="composer-bar"]:not([data-phone] *) &',
      /** The same with a mouse, in a row wide enough to name the effort too (`paneCompact` hides it), which needs more room. */
      composerWordsWide: ['@container (inline-size >= 42rem)', '@media (hover: hover)', '[data-part="composer-bar"]:not([data-phone] *) &'],
      /**
       * The composer's row in a desktop pane, by its own width; a phone uses `composerFull` and `composerSends`. Each step
       * keeps what the wider ones did. In plan mode the folder chip, the auto-retry tick and the context gauge fold into ⋯ first.
       */
      composerCompact: ['@container (inline-size < 45rem)', '[data-part="composer-bar"]:not([data-phone] *):has([data-mode="plan"]) &'],
      /** The same with touch in every mode: its buttons are 44 px. Without either, `paneCompact` folds them. */
      composerTouchCompact: ['@container (inline-size < 45rem)', '@media (hover: none)', '[data-part="composer-bar"]:not([data-phone] *) &'],
      /**
       * Then the words of Send, the running tool's chip and Status go. A thread beside its context column in a 1280 px window
       * has a row of 472 px, which holds them all: this step stays under it.
       */
      composerCramped: ['@container (inline-size < 29rem)', '[data-part="composer-bar"]:not([data-phone] *) &'],
      /** Plan mode's chip and Approve take the room of those words earlier. */
      composerPaneCramped: ['@container (inline-size < 36rem)', '[data-part="composer-bar"]:not([data-phone] *):has([data-mode="plan"]) &'],
      /** And the room of Status. */
      composerPaneFolded: ['@container (inline-size < 30rem)', '[data-part="composer-bar"]:not([data-phone] *):has([data-mode="plan"]) &'],
      /** With touch the running tool's chip goes earlier too. */
      composerTouchCramped: ['@container (inline-size < 36rem)', '@media (hover: none)', '[data-part="composer-bar"]:not([data-phone] *) &'],
      /** And Status, with the model chip's arrow. */
      composerTouchFolded: ['@container (inline-size < 30rem)', '@media (hover: none)', '[data-part="composer-bar"]:not([data-phone] *) &'],
      /**
       * A touch pane's row that holds every way to send a draft beside Stop, or plan mode's chip and Approve: what
       * `composerFull` is on a phone. The model, the agent and the approval mode are their marks alone.
       */
      composerTouchFull: [
        '@container (inline-size < 45rem)',
        '@media (hover: none)',
        '[data-part="composer-bar"]:not([data-phone] *):is([data-every-send], :has([data-mode="plan"])) &',
      ],
      /** That row a step narrower: Status, the agent and the approval mode fold into ⋯. */
      composerTouchLess: [
        '@container (inline-size < 36rem)',
        '@media (hover: none)',
        '[data-part="composer-bar"]:not([data-phone] *):is([data-every-send], :has([data-mode="plan"])) &',
      ],
      /** Last, Approve folds into ⋯ and plan mode's chip loses its ×, so the sends stay whole. */
      composerTouchLeast: [
        '@container (inline-size < 27rem)',
        '@media (hover: none)',
        '[data-part="composer-bar"]:not([data-phone] *):is([data-every-send], :has([data-mode="plan"])) &',
      ],
      /** Then Approve folds into ⋯ and the approval mode is its mark alone. */
      composerTight: ['@container (inline-size < 28rem)', '[data-part="composer-bar"]:not([data-phone] *) &'],
      /** Then the agent is its mark alone, and with touch the model too. */
      composerBare: ['@container (inline-size < 24rem)', '[data-part="composer-bar"]:not([data-phone] *) &'],
      /** Last, the model is its mark alone with a mouse too, and plan mode's chip goes: ⋯ turns the mode off. */
      composerMark: ['@container (inline-size < 18rem)', '[data-part="composer-bar"]:not([data-phone] *) &'],
      /**
       * Where the model keeps a readable name while a turn runs: down to the width that leaves only its mark, and not beside
       * every send or plan mode's chip. The row is named here, above the chip: a chip asking `:not(row:has(…) *)` itself
       * made a browser restyle the whole page for each node put anywhere.
       */
      composerRunning: [
        '@container (18rem <= inline-size < 42rem)',
        '@media (hover: hover)',
        '[data-part="composer-bar"]:not([data-phone] *):not([data-every-send], :has([data-mode="plan"])) &',
      ],
      /** The same with touch, whose 44 px buttons leave the mark alone earlier. */
      composerRunningTouch: [
        '@container (24rem <= inline-size < 42rem)',
        '@media (hover: none)',
        '[data-part="composer-bar"]:not([data-phone] *):not([data-every-send], :has([data-mode="plan"])) &',
      ],
      /** Plan mode's row where its chip and Approve take the running tool's room. */
      composerPaneRunning: ['@container (inline-size < 43.5rem)', '[data-part="composer-bar"]:not([data-phone] *):has([data-mode="plan"]) &'],
      /** Plan mode's row a step narrower: Plan and Approve keep their glyphs. */
      composerPane: ['@container (inline-size < 40rem)', '[data-part="composer-bar"]:not([data-phone] *):has([data-mode="plan"]) &'],
      /** Plan mode's desktop row with no readable room for the model's name: its mark alone. */
      composerPaneBare: ['@container (inline-size < 24rem)', '[data-part="composer-bar"]:not([data-phone] *):has([data-mode="plan"]) &'],
      /** The same row while Stop, Steer and Queue stand side by side in it: the model is its mark alone. */
      composerPaneSends: ['@container (inline-size < 30rem)', '[data-part="composer-bar"][data-every-send]:not([data-phone] *):has([data-mode="plan"]) &'],
      /** That row with room for the sends alone: Approve and the chip's × fold into ⋯. */
      composerPaneSendsTight: ['@container (inline-size < 24rem)', '[data-part="composer-bar"][data-every-send]:not([data-phone] *):has([data-mode="plan"]) &'],
      /** A pointer that cannot hover: hover-revealed controls stay visible. */
      touch: '@media (hover: none)',
      /**
       * A pointer that can hover, for the rules `_hover` cannot reach: it composes `&::before` into `::before:is(:hover)`,
       * which never matches, so a pseudo-element's own hover writes `&:hover::before` under this condition instead.
       */
      hoverable: '@media (hover: hover)',
    },
    tokenVariables,
    properties: {
      $all: true,
      color,
      backgroundColor: color,
      borderColor: color,
      borderTopColor: color,
      borderBottomColor: color,
      borderLeftColor: color,
      borderRightColor: color,
      // The logical sides and their shorthands too: unmapped, a `borderInlineStartColor: 'border'` rule painted the
      // text's own ink (apps/web/test/styles.test.ts checks the built sheet for any colour left as a bare token name).
      borderInlineColor: color,
      borderBlockColor: color,
      borderInlineStartColor: color,
      borderInlineEndColor: color,
      borderBlockStartColor: color,
      borderBlockEndColor: color,
      outlineColor: color,
      textDecorationColor: color,
      accentColor: color,
      caretColor: color,
      fill: color,
      stroke: color,
      boxShadow: { $tokens: 'elevation' },
      padding: space,
      paddingInline: space,
      paddingBlock: space,
      paddingTop: space,
      paddingRight: space,
      paddingBottom: space,
      paddingLeft: space,
      margin: space,
      marginInline: space,
      marginBlock: space,
      marginTop: space,
      marginRight: space,
      marginBottom: space,
      marginLeft: space,
      // The logical sides too: unmapped, `marginInlineStart: 1.75` type-checked and then failed the stylesheet build.
      paddingInlineStart: sideSpace,
      paddingInlineEnd: sideSpace,
      paddingBlockStart: sideSpace,
      paddingBlockEnd: sideSpace,
      marginInlineStart: sideSpace,
      marginInlineEnd: sideSpace,
      marginBlockStart: sideSpace,
      marginBlockEnd: sideSpace,
      gap: space,
      rowGap: space,
      columnGap: space,
      width: size,
      height: size,
      minWidth: size,
      minHeight: size,
      inlineSize: size,
      blockSize: size,
      minInlineSize: size,
      minBlockSize: size,
      flexBasis: size,
      borderRadius: radius,
      borderTopLeftRadius: radius,
      borderTopRightRadius: radius,
      borderBottomLeftRadius: radius,
      borderBottomRightRadius: radius,
      fontFamily: { $tokens: 'fonts' },
      fontSize: { $tokens: 'fontSizes' },
      fontWeight: { $tokens: 'fontWeights' },
      lineHeight: { $tokens: 'lineHeights' },
      letterSpacing: { $tokens: 'letterSpacings' },
      transitionDuration: { $tokens: 'durations' },
      transitionTimingFunction: { $tokens: 'easings' },
      animationDuration: { $tokens: 'durations' },
      animationTimingFunction: { $tokens: 'easings' },
    },
  },
  {
    globals: {
      ':root': { colorScheme: 'light dark' },
      // An iPhone home-screen window shorter than the screen leaves a band under it that iOS paints with the body's
      // background (measured in the simulator: the root's alone is ignored): the bottom bar's colour carries on into
      // it. The shell paints its own background over the window, so nothing else shows this one.
      ':root[data-ios-standalone], :root[data-ios-standalone] body': { backgroundColor: 'bg-sidebar' },
      // mobile-native baseline: no tap flash, no font inflation, no pull-to-refresh hijacking the app's own scrollers.
      html: { height: '100%', WebkitTapHighlightColor: 'transparent', WebkitTextSizeAdjust: '100%', overscrollBehavior: 'none' },
      body: {
        height: '100%',
        margin: 0,
        backgroundColor: 'bg',
        color: 'fg',
        fontFamily: 'sans',
        fontSize: 'base',
        lineHeight: 'base',
        WebkitFontSmoothing: 'antialiased',
      },
      ':focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
      // A phone's open menu or picker (a top-layer popover) blurs and dims the app behind it, as iOS's menus do: the page is
      // out of reach while it is open, and a tap on it lands outside the menu, which closes it (owner, 2026-12-16). Only a
      // phone draws the bottom bar, so the rule keys on the attribute the shell writes while it does (`data-phone-nav`):
      // globals take no media condition, and `:root:has(#phone-nav)` made each node put anywhere restyle the whole page. A
      // tooltip is a popover too, and leaves the page as it is.
      ':root[data-phone-nav] :popover-open:not([role="tooltip"])::backdrop': {
        backgroundColor: 'backdrop',
        backdropFilter: 'blur(6px)',
        WebkitBackdropFilter: 'blur(6px)',
      },
      /*
       * Form controls draw in the page's face (owner round 40: "these form components are UGLY"): a browser gives them
       * its own 13.33 px system font. `:where()` keeps these at zero specificity, so a view's class always wins.
       */
      ':where(button, input, select, textarea)': { fontFamily: 'inherit', fontSize: 'inherit', color: 'inherit' },
      // A field a view left unstyled still looks like the kit's (`panelClasses.input`), not the platform's.
      ':where(input:not([class], [type="checkbox"], [type="radio"], [type="range"], [type="color"], [type="file"], [type="hidden"]), textarea:not([class]))': {
        boxSizing: 'border-box',
        minHeight: 'control-md',
        paddingInline: 1.25,
        paddingBlock: 0.75,
        borderWidth: '1px',
        borderStyle: 'solid',
        borderColor: 'field-edge',
        borderRadius: 'md',
        backgroundColor: 'bg-raised',
        color: 'fg',
        fontSize: 'sm',
        lineHeight: 'tight',
      },
      ':where(input:not([class], [type="checkbox"], [type="radio"]), textarea:not([class])):focus-visible': { outlineOffset: '-1px' },
      ':where(input:not([class]), textarea:not([class]))::placeholder': { color: 'fg-subtle' },
      /*
       * One checkbox (DSH's, as its kit draws it): a 16 px box with the field's 3:1 edge and a 4 px corner, the switch's
       * "on" fill (`control-on`) and its check when on, a dash when mixed. The native control keeps its keys, form value and
       * label click. The base is zero-specificity (any class restyles it) and each state is one pseudo-class above it:
       * YumCSS sorts global rules by selector, so a `:where(…:checked)` state of equal weight came before the base rule
       * and a ticked box drew empty.
       */
      ':where(input[type="checkbox"])': {
        appearance: 'none',
        flex: 'none',
        display: 'inline-grid',
        placeContent: 'center',
        boxSizing: 'border-box',
        width: '16px',
        height: '16px',
        margin: 0,
        borderWidth: '1px',
        borderStyle: 'solid',
        borderColor: 'field-edge',
        borderRadius: 'sm',
        backgroundColor: 'bg-raised',
        verticalAlign: 'middle',
        cursor: 'pointer',
        transitionProperty: 'background-color, border-color',
        transitionDuration: 'fast',
        transitionTimingFunction: 'hover',
      },
      ':where(input[type="checkbox"])::before': {
        content: '""',
        width: '12px',
        height: '12px',
        backgroundColor: 'control-on-fg',
        maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='3' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 6 9 17l-5-5'/%3E%3C/svg%3E")`,
        maskSize: 'contain',
        maskRepeat: 'no-repeat',
        maskPosition: 'center',
        opacity: 0,
      },
      ':where(input[type="checkbox"]):checked, :where(input[type="checkbox"]):indeterminate': { backgroundColor: 'control-on', borderColor: 'control-on' },
      ':where(input[type="checkbox"]):checked::before': { opacity: 1 },
      ':where(input[type="checkbox"]):indeterminate::before': {
        opacity: 1,
        maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='3' stroke-linecap='round'%3E%3Cpath d='M6 12h12'/%3E%3C/svg%3E")`,
      },
      ':where(input[type="checkbox"]):disabled': { opacity: 0.5, cursor: 'not-allowed' },
      // The radio beside it, as the kit's `choiceMark.radio` draws one: the same box made round, a dot when picked.
      ':where(input[type="radio"])': {
        appearance: 'none',
        flex: 'none',
        display: 'inline-grid',
        placeContent: 'center',
        boxSizing: 'border-box',
        width: '16px',
        height: '16px',
        margin: 0,
        borderWidth: '1px',
        borderStyle: 'solid',
        borderColor: 'field-edge',
        borderRadius: 'full',
        backgroundColor: 'bg-raised',
        verticalAlign: 'middle',
        cursor: 'pointer',
        transitionProperty: 'background-color, border-color',
        transitionDuration: 'fast',
        transitionTimingFunction: 'hover',
      },
      ':where(input[type="radio"])::before': { content: '""', width: '6px', height: '6px', borderRadius: 'full', backgroundColor: 'control-on-fg', opacity: 0 },
      ':where(input[type="radio"]):checked': { backgroundColor: 'control-on', borderColor: 'control-on' },
      ':where(input[type="radio"]):checked::before': { opacity: 1 },
      ':where(input[type="radio"]):disabled': { opacity: 0.5, cursor: 'not-allowed' },
      'p:empty': { display: 'none' },
      // `selectionColors` (tokens.ts), spelled out: the stylesheet keeps a global rule only when its values are literals.
      '::selection': { backgroundColor: 'selection', color: 'selection-fg' },
      // Quoted passages (`@notrecode/web-plugin/quote-marks`, CSS Custom Highlights): a draft annotation is underlined in
      // the accent, the one its pin or popover points at and a passage a quote reveals take the accent's wash.
      '::highlight(notre-quote)': { textDecorationLine: 'underline', textDecorationColor: 'accent', textDecorationThickness: '2px' },
      // One the server does not hold yet: the same place, grey and broken, so it never passes for a saved one.
      '::highlight(notre-quote-saving)': {
        textDecorationLine: 'underline',
        textDecorationStyle: 'dashed',
        textDecorationColor: 'fg-subtle',
        textDecorationThickness: '1px',
      },
      '::highlight(notre-quote-active)': { backgroundColor: 'accent-subtle', color: 'fg' },
      '::highlight(notre-quote-flash)': { backgroundColor: 'accent-subtle', color: 'fg' },
      // A code block's buttons (Copy, Run in terminal) sit inside a passage that runs across the block, but no selection
      // holds them: they take no mark. Each element is named, since the rules above match every one of them.
      ':is([data-markdown-code] button, [data-markdown-code] button *)::highlight(notre-quote)': { textDecorationLine: 'none' },
      ':is([data-markdown-code] button, [data-markdown-code] button *)::highlight(notre-quote-saving)': { textDecorationLine: 'none' },
      ':is([data-markdown-code] button, [data-markdown-code] button *)::highlight(notre-quote-active)': { backgroundColor: 'transparent' },
      ':is([data-markdown-code] button, [data-markdown-code] button *)::highlight(notre-quote-flash)': { backgroundColor: 'transparent' },
      // Find in thread (`@notrecode/web-plugin/find-marks`, CSS Custom Highlights): every occurrence of the query in a soft
      // amber, the one the bar points at in the accent, as a browser's find bar marks its matches.
      '::highlight(notre-draft-name)': { backgroundColor: 'warning-subtle', color: 'warning-ink' },
      '::highlight(notre-find)': { backgroundColor: 'warning-subtle', color: 'warning-ink' },
      '::highlight(notre-find-current)': { backgroundColor: 'accent', color: 'accent-fg' },
      // The message a jump landed on (`call-reveal.ts`), for a moment: tinted and framed, the frame thick on its left side.
      // Inset, the tint covers the message's own fill; outside, nothing moves and no word is covered.
      '[data-landed]': {
        outlineWidth: '2px',
        outlineStyle: 'solid',
        outlineColor: 'accent',
        outlineOffset: '4px',
        boxShadow: 'landed',
      },
      // A plugin's UI item shown where it lives (`page.ui.locate`): outlined in the accent until the next press or key.
      '[data-ui-located]': {
        outlineWidth: '2px',
        outlineStyle: 'solid',
        outlineColor: 'accent',
        outlineOffset: '2px',
        borderRadius: 'sm',
        animationName: 'pulse',
        animationDuration: 'slow',
        animationIterationCount: 3,
      },
      // A control's label is not content: no long-press selection, no double-tap zoom delay.
      'button, [role="button"], [role="tab"]': {
        touchAction: 'manipulation',
        userSelect: 'none',
        WebkitUserSelect: 'none',
        transitionProperty: 'background-color, color, border-color, box-shadow, transform, opacity',
        transitionDuration: 'fast',
        transitionTimingFunction: 'out',
      },
      // Press feedback on every button: the fill shifts by the active wash (Linear, Raycast, macOS), laid over whatever
      // fill the variant paints, so a raised or ghost control reads pressed without a colour of its own. `:where` keeps
      // it at a class's weight: a filled variant, where an ink wash on an ink fill shows nothing, steps its own fill.
      ':where(button:not(:disabled, [aria-disabled="true"]), [role="button"]:not([aria-disabled="true"])):active': {
        // Two washes deep (about 16 % of the ink): a phone has no hover, so the press is the only feedback a finger gets.
        backgroundImage:
          'linear-gradient(var(--notre-color-bg-active), var(--notre-color-bg-active)), linear-gradient(var(--notre-color-bg-active), var(--notre-color-bg-active))',
      },
      // Foldkit Plus tabs read the app's text roles, so an unselected tab keeps 4.5:1 on the dialog in both schemes.
      '[role="tab"]': { color: 'fg-muted' },
      '[role="tab"][aria-selected="true"]': { color: 'fg' },
    },
    keyframes: {
      pulse: { '50%': { opacity: 0.35 } },
      /** Overlays enter with a short fade and a few pixels of rise; never from scale(0). */
      enter: { from: { opacity: 0, transform: 'translateY(4px) scale(0.98)' } },
      fade: { from: { opacity: 0 } },
      /** A bar's fill on first show: it grows from its start to its value once (set transform-origin on the fill). */
      grow: { from: { transform: 'scaleX(0)' } },
      /** A decision just recorded (an answered question): a success tint that fades back to the row's own ground. */
      settled: { from: { backgroundColor: 'success-subtle' } },
      /** The composer's send progress, the context ring beside Send, the one spinner DESIGN.md allows: one turn, linear, repeated. */
      spin: { to: { transform: 'rotate(360deg)' } },
      /** Working words: a quiet sweep of light across the text, repeated. */
      shimmer: { from: { backgroundPosition: '100% 0' }, to: { backgroundPosition: '0% 0' } },
      /** A toast rising from the list's bottom edge: it moves sideways, so it cannot land on a control above it. */
      rise: { from: { opacity: 0, transform: 'translateX(8px)' } },
      /** The phone's quick actions button opening its fan: the close mark turns into place from a plus. */
      unturn: { from: { transform: 'rotate(-45deg)' }, to: { transform: 'rotate(0deg)' } },
      /**
       * The rows of a finished batch folding into one stack (the thread list's archive): each rises by its own height,
       * once per place it holds in the pile (`--fold-index`), onto the first row's line, and thins out.
       */
      fold: { to: { opacity: 0, transform: 'translateY(calc(-1 * var(--fold-index, 0) * 100%)) scaleY(0.12)' } },
    },
  },
)
