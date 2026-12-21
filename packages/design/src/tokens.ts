/**
 * The raw design values and the semantic color table, as plain data with no build-time dependency: the web preset
 * (`preset.ts`) and another renderer (the TUI's paint adapter) resolve the same numbers from here, so the two channels
 * cannot drift. Only `preset.ts` turns these into YumCSS conditions; importing this module loads no CSS tooling.
 */

/**
 * The raw ramps. A view never reads one: semantic names follow `prefers-color-scheme` and the active theme, these are
 * what they resolve to. `rgb(… / x)` values are translucent by design and cannot paint a terminal cell (see
 * `OpaqueSemanticColor`).
 */
export const colorTokens = {
  /**
   * Tone, light: DSH's own neutral steps (dshfiles `plugin-ui/src/theme/palette.ts`, the default "warm stone" input
   * hue 65, chroma 0.0035, emitted to `ui-styles/src/theme.generated.css` as `--dshx-tone-N`), as sRGB hex. The step
   * number is DSH's, so a value here can be checked against its source line.
   */
  '$tone-0': '#fefcfa',
  '$tone-1': '#f4f2f0',
  '$tone-2': '#ebe9e7',
  '$tone-4': '#dedcda',
  '$tone-5': '#d6d4d2',
  '$tone-8': '#6a6967',
  '$tone-9': '#646362',
  '$tone-10': '#1b1a19',
  '$tone-field': '#89847f',
  '$tone-edge': '#67625d',
  '$tone-primary': '#312d29',
  // Tone, dark: the same steps at chroma 0.007; DSH lifts its navigation column above the page (`--dshx-tone-nav`).
  '$tone-dark-0': '#15120f',
  '$tone-dark-1': '#1b1815',
  '$tone-dark-2': '#23201d',
  '$tone-dark-3': '#292623',
  '$tone-dark-4': '#2f2c29',
  '$tone-dark-5': '#393633',
  '$tone-dark-8': '#94928f',
  '$tone-dark-9': '#a7a4a1',
  '$tone-dark-10': '#eae7e4',
  '$tone-dark-nav': '#1e1b19',
  '$tone-dark-field': '#746f6a',
  '$tone-dark-edge': '#9d9792',
  '$tone-dark-primary': '#dad7d3',
  '$tone-dark-on': '#c6c3c1',
  /**
   * DSH's washes: hover is its text ink at 6 % (light) / 7 % (dark); active is its selected-row wash
   * (`--dshx-selected-wash`) as ink over the page, 8 % / 10 %, since its 10 / 12 % press wash puts `fg-subtle` under 4.5:1.
   * Then the one backdrop behind every overlay, dialog and drop mask, softer than DSH's own mask (black at 24 % light,
   * 50 % dark; owner round 38 item 9: the page behind should stay readable).
   */
  '$shade-hover': 'rgb(27 26 25 / 0.06)',
  '$shade-active': 'rgb(27 26 25 / 0.08)',
  '$light-hover': 'rgb(234 231 228 / 0.07)',
  '$light-active': 'rgb(234 231 228 / 0.1)',
  '$backdrop-light': 'rgb(27 26 25 / 0.18)',
  '$backdrop-dark': 'rgb(0 0 0 / 0.4)',
  // Indigo: DSH's accent (hue 268 / 270); the subtle steps are its 12 % wash composited on the page, so a cell can paint them.
  '$indigo-50': '#e7e9f5',
  '$indigo-500': '#3b5bd4',
  '$indigo-300': '#839ffc',
  '$indigo-950': '#22232b',
  // Cobalt: the high-contrast theme's accent.
  '$cobalt-50': '#eef2fd',
  '$cobalt-950': '#18203a',
  // Status, DSH's trios (hues 150 / 80 / 25); the subtle steps are its 12 % washes composited on the page.
  '$green-50': '#e0ece2',
  '$green-600': '#00792f',
  '$green-400': '#65c67d',
  '$green-950': '#1f281c',
  '$amber-50': '#efe8dc',
  '$amber-700': '#805400',
  '$amber-400': '#dca331',
  '$amber-950': '#2d2313',
  '$red-50': '#f4e4e2',
  '$red-700': '#a83634',
  '$red-400': '#fa8880',
  '$red-950': '#30201d',
  // Info: a cyan trio beside them (hue 215), so a note reads apart from the indigo selection and the green success.
  '$cyan-50': '#dfecf0',
  '$cyan-600': '#0a6a82',
  '$cyan-400': '#5cc4dc',
  '$cyan-950': '#17262b',
  // The model makers' own brand colours (provider marks and dots), as DSH's account glyphs paint them.
  '$brand-anthropic': '#d97757',
  '$brand-openai': '#10a37f',
  '$brand-mistral': '#fa520f',
  '$brand-google': '#4285f4',
  '$brand-deepseek': '#4d6bfe',
  '$brand-opencode': '#3b82f6',
  // Revision graph lanes: one hue per side branch (the trunk is the accent), mid-tone so a 2 px lane reads on light and dark.
  '$graph-teal': '#0e9f8e',
  '$graph-violet': '#8b5cf6',
  '$graph-orange': '#e8710a',
  '$graph-pink': '#d6407e',
  '$graph-olive': '#b8960c',
  '$graph-green': '#2f9e44',
  // Palette row plates (council 2026-12-05..14): one OKLCH lightness and chroma, hue rotated per object kind, so the four
  // tints read at the same weight. Ink L 0.46 / C 0.105 (light), L 0.80 / C 0.09 (dark); plates L 0.885 / C 0.035 and
  // L 0.315 / C 0.045. The glyph reaches 4.8:1 or better on its plate and every plate sits 1.23:1 or more above the page.
  '$kind-hue-thread': '#006384',
  '$kind-hue-thread-dark': '#7acae9',
  '$kind-plate-thread': '#c2dfeb',
  '$kind-plate-thread-dark': '#143643',
  '$kind-hue-message': '#664787',
  '$kind-hue-message-dark': '#cbafed',
  '$kind-plate-message': '#ded4ec',
  '$kind-plate-message-dark': '#372c44',
  '$kind-hue-backlog': '#834510',
  '$kind-hue-backlog-dark': '#ebaf86',
  '$kind-plate-backlog': '#ecd4c4',
  '$kind-plate-backlog-dark': '#432b1b',
  '$kind-hue-file': '#5c5c00',
  '$kind-hue-file-dark': '#c1c37e',
  '$kind-plate-file': '#dadcc1',
  '$kind-plate-file-dark': '#333417',
  // Agent identity slots, DSH's six "balanced" identity tones (oklch L 0.5 / C 0.11 light, L 0.78 / C 0.1 dark; hues 225,
  // 110, 55, 305, 340, 195): azure, olive, copper, violet, magenta, teal.
  '$agent-azure': '#006f92',
  '$agent-azure-dark': '#6ac5e8',
  '$agent-olive': '#686800',
  '$agent-olive-dark': '#bbbd70',
  '$agent-copper': '#925019',
  '$agent-copper-dark': '#e9a679',
  '$agent-violet': '#725195',
  '$agent-violet-dark': '#c6a7eb',
  '$agent-magenta': '#8c4877',
  '$agent-magenta-dark': '#e39ecc',
  '$agent-teal': '#007677',
  '$agent-teal-dark': '#5ecbcb',
  // Each tone at 16 % over the page (20 % over the dark page): the tile an agent's glyph sits on.
  '$agent-azure-subtle': '#d5e5e9',
  '$agent-azure-subtle-dark': '#2b3b3f',
  '$agent-olive-subtle': '#e6e4d2',
  '$agent-olive-subtle-dark': '#3b3927',
  '$agent-copper-subtle': '#ede0d6',
  '$agent-copper-subtle-dark': '#443429',
  '$agent-violet-subtle': '#e8e1ea',
  '$agent-violet-subtle-dark': '#3d3540',
  '$agent-magenta-subtle': '#ecdfe5',
  '$agent-magenta-subtle-dark': '#43333a',
  '$agent-teal-subtle': '#d5e7e5',
  '$agent-teal-subtle-dark': '#283c39',
  '$red-800': '#a11d1d',
  '$red-300': '#ff9b9b',
  '$green-800': '#14532d',
  '$green-300': '#86efac',
  '$amber-800': '#92400e',
  '$amber-300': '#fcd34d',
  '$cyan-800': '#084d5f',
  '$cyan-300': '#93dcec',
  '$cobalt-700': '#1d3fa8',
  '$cobalt-200': '#a9bfff',
  // Stone (warm, light) and umber (warm, dark): the warm theme's neutrals.
  '$stone-0': '#fffdf9',
  '$stone-25': '#faf7f2',
  '$stone-50': '#f3eee6',
  '$stone-75': '#ede6dc',
  '$stone-150': '#e3dace',
  '$stone-200': '#d3c7b8',
  '$stone-500': '#625649',
  '$stone-600': '#4c4238',
  '$stone-900': '#1f1a15',
  '$umber-50': '#efe8de',
  '$umber-400': '#b3a796',
  '$umber-500': '#a59886',
  '$umber-700': '#423a32',
  '$umber-800': '#302a24',
  '$umber-850': '#28231e',
  '$umber-880': '#211d19',
  '$umber-900': '#191613',
  '$umber-950': '#13110e',
  // Clay: the warm theme's accent.
  '$clay-50': '#fbede4',
  '$clay-300': '#f0a47c',
  '$clay-600': '#b4532a',
  '$clay-700': '#9a4420',
  '$clay-950': '#3a2015',
  // Ink: the high-contrast theme's ramp.
  '$ink-0': '#ffffff',
  '$ink-50': '#f2f2f2',
  '$ink-100': '#e6e6e6',
  '$ink-200': '#cccccc',
  '$ink-400': '#9a9a9a',
  '$ink-500': '#6b6b6b',
  '$ink-700': '#333333',
  '$ink-800': '#1f1f1f',
  '$ink-900': '#1a1a1a',
  '$ink-950': '#0a0a0a',
  '$ink-1000': '#000000',
} as const

/** An 8 px scale with quarter steps (a 4 px grid); `px` is the hairline, negative steps pull a row into its gutter. */
export const spacingTokens = {
  // The process list's 2 px rhythm inside the timeline's 12 px gap (owner round 52, DSH's 26 px pitch).
  '-1.25': '-10px',
  '-1.5': '-12px',
  '-1': '-8px',
  0: '0',
  px: '1px',
  0.25: '2px',
  0.5: '4px',
  0.75: '6px',
  1: '8px',
  1.25: '10px',
  1.5: '12px',
  1.75: '14px',
  2: '16px',
  2.5: '20px',
  3: '24px',
  4: '32px',
  5: '40px',
  6: '48px',
} as const

export type SpacingStep = keyof typeof spacingTokens

/** The built-in themes, in the order Settings offers them. `default` is DSH's tone and indigo (apps/web/DESIGN.md). */
export const themeNames = ['default', 'warm', 'contrast'] as const
export type ThemeName = (typeof themeNames)[number]

/** Each semantic color as `[light, dark]` token references, per theme. */
const defaultColors = {
  // DSH's roles: page `tone-bg`, navigation `tone-nav`, popover `bg-layer-2` (the page in light, tone 2 in dark).
  bg: ['colors.$tone-0', 'colors.$tone-dark-0'],
  'bg-sidebar': ['colors.$tone-1', 'colors.$tone-dark-nav'],
  'bg-raised': ['colors.$tone-0', 'colors.$tone-dark-2'],
  // DSH paints chips and bubbles tone 2; dark takes tone 3 so a chip inside a popover (tone 2) still shows.
  'bg-muted': ['colors.$tone-2', 'colors.$tone-dark-3'],
  'bg-code': ['colors.$tone-1', 'colors.$tone-dark-1'],
  'bg-hover': ['colors.$shade-hover', 'colors.$light-hover'],
  'bg-active': ['colors.$shade-active', 'colors.$light-active'],
  'bg-inverse': ['colors.$tone-primary', 'colors.$tone-dark-primary'],
  border: ['colors.$tone-4', 'colors.$tone-dark-4'],
  'border-strong': ['colors.$tone-5', 'colors.$tone-dark-5'],
  // A hairline is decoration (`border`), an edge is information: a field's edge and the edge of a selected row both have
  // to be seen, so they come from the text ramp at 3:1 (WCAG 1.4.11) instead of the surface ramp.
  'field-edge': ['colors.$tone-field', 'colors.$tone-dark-field'],
  'selected-edge': ['colors.$tone-edge', 'colors.$tone-dark-edge'],
  // A control that is on, drawn neutral: the ink, so checked never borrows the accent (selection is indigo).
  'control-on': ['colors.$tone-10', 'colors.$tone-dark-on'],
  'control-on-fg': ['colors.$tone-0', 'colors.$tone-dark-0'],
  fg: ['colors.$tone-10', 'colors.$tone-dark-10'],
  'fg-muted': ['colors.$tone-9', 'colors.$tone-dark-9'],
  'fg-subtle': ['colors.$tone-8', 'colors.$tone-dark-8'],
  'fg-inverse': ['colors.$tone-0', 'colors.$tone-dark-0'],
  backdrop: ['colors.$backdrop-light', 'colors.$backdrop-dark'],
  accent: ['colors.$indigo-500', 'colors.$indigo-300'],
  'accent-fg': ['colors.$tone-0', 'colors.$tone-dark-0'],
  'accent-subtle': ['colors.$indigo-50', 'colors.$indigo-950'],
  'accent-ink': ['colors.$indigo-500', 'colors.$indigo-300'],
  success: ['colors.$green-600', 'colors.$green-400'],
  'success-subtle': ['colors.$green-50', 'colors.$green-950'],
  'success-ink': ['colors.$green-600', 'colors.$green-400'],
  warning: ['colors.$amber-700', 'colors.$amber-400'],
  'warning-subtle': ['colors.$amber-50', 'colors.$amber-950'],
  'warning-ink': ['colors.$amber-700', 'colors.$amber-400'],
  danger: ['colors.$red-700', 'colors.$red-400'],
  'danger-subtle': ['colors.$red-50', 'colors.$red-950'],
  'danger-ink': ['colors.$red-700', 'colors.$red-400'],
  info: ['colors.$cyan-600', 'colors.$cyan-400'],
  'info-subtle': ['colors.$cyan-50', 'colors.$cyan-950'],
  'info-ink': ['colors.$cyan-600', 'colors.$cyan-400'],
  focus: ['colors.$indigo-500', 'colors.$indigo-300'],
  // Selected text (`::selection`), as a browser's Highlight / HighlightText pair paints it: the accent itself, 3:1 off
  // every surface a passage sits on, with the accent's own label ink on it. A 12 % wash (`accent-subtle`) vanished on
  // the composer and the messages (issue #40).
  selection: ['colors.$indigo-500', 'colors.$indigo-300'],
  'selection-fg': ['colors.$tone-0', 'colors.$tone-dark-0'],
  // A model maker's brand colour, for its mark beside an account or a model; the same in every theme.
  'maker-anthropic': ['colors.$brand-anthropic', 'colors.$brand-anthropic'],
  'maker-openai': ['colors.$brand-openai', 'colors.$brand-openai'],
  'maker-mistral': ['colors.$brand-mistral', 'colors.$brand-mistral'],
  'maker-google': ['colors.$brand-google', 'colors.$brand-google'],
  'maker-deepseek': ['colors.$brand-deepseek', 'colors.$brand-deepseek'],
  'maker-opencode': ['colors.$brand-opencode', 'colors.$brand-opencode'],
  // A side branch's lane in the revision graph (History panel); the same in every theme, like a maker's mark.
  'graph-1': ['colors.$graph-teal', 'colors.$graph-teal'],
  'graph-2': ['colors.$graph-violet', 'colors.$graph-violet'],
  'graph-3': ['colors.$graph-orange', 'colors.$graph-orange'],
  'graph-4': ['colors.$graph-pink', 'colors.$graph-pink'],
  'graph-5': ['colors.$graph-olive', 'colors.$graph-olive'],
  'graph-6': ['colors.$graph-green', 'colors.$graph-green'],
  // An agent's identity colour (Agents directory: its glyph tile, swatch and mentions), a slot the person picks; the
  // scheme sets the shade, so a dark page lifts it.
  'agent-1': ['colors.$agent-azure', 'colors.$agent-azure-dark'],
  'agent-2': ['colors.$agent-olive', 'colors.$agent-olive-dark'],
  'agent-3': ['colors.$agent-copper', 'colors.$agent-copper-dark'],
  'agent-4': ['colors.$agent-violet', 'colors.$agent-violet-dark'],
  'agent-5': ['colors.$agent-magenta', 'colors.$agent-magenta-dark'],
  'agent-6': ['colors.$agent-teal', 'colors.$agent-teal-dark'],
  'agent-1-subtle': ['colors.$agent-azure-subtle', 'colors.$agent-azure-subtle-dark'],
  'agent-2-subtle': ['colors.$agent-olive-subtle', 'colors.$agent-olive-subtle-dark'],
  'agent-3-subtle': ['colors.$agent-copper-subtle', 'colors.$agent-copper-subtle-dark'],
  'agent-4-subtle': ['colors.$agent-violet-subtle', 'colors.$agent-violet-subtle-dark'],
  'agent-5-subtle': ['colors.$agent-magenta-subtle', 'colors.$agent-magenta-subtle-dark'],
  'agent-6-subtle': ['colors.$agent-teal-subtle', 'colors.$agent-teal-subtle-dark'],
  // What a palette row's glyph plate is, one slot per object kind (council 2026-12-14): the identity job at one size,
  // its own ramp so agent identity stays a separate thing. The ink reaches 4.5:1 on its own plate and every plate lifts
  // a step above the panel in both schemes (`preset.test.ts` measures every one, not a copy of the table).
  'kind-thread': ['colors.$kind-hue-thread', 'colors.$kind-hue-thread-dark'],
  'kind-thread-subtle': ['colors.$kind-plate-thread', 'colors.$kind-plate-thread-dark'],
  'kind-message': ['colors.$kind-hue-message', 'colors.$kind-hue-message-dark'],
  'kind-message-subtle': ['colors.$kind-plate-message', 'colors.$kind-plate-message-dark'],
  'kind-backlog': ['colors.$kind-hue-backlog', 'colors.$kind-hue-backlog-dark'],
  'kind-backlog-subtle': ['colors.$kind-plate-backlog', 'colors.$kind-plate-backlog-dark'],
  'kind-file': ['colors.$kind-hue-file', 'colors.$kind-hue-file-dark'],
  'kind-file-subtle': ['colors.$kind-plate-file', 'colors.$kind-plate-file-dark'],
} as const

type SemanticColorName = keyof typeof defaultColors
type SchemePair = readonly [light: string, dark: string]

/** Warm: stone neutrals and a terracotta accent, after the dshfiles "paper" look; status colors stay the default's. */
const warmColors = {
  ...defaultColors,
  bg: ['colors.$stone-25', 'colors.$umber-900'],
  'bg-sidebar': ['colors.$stone-50', 'colors.$umber-950'],
  'bg-raised': ['colors.$stone-0', 'colors.$umber-880'],
  'bg-muted': ['colors.$stone-75', 'colors.$umber-850'],
  'bg-code': ['colors.$stone-50', 'colors.$umber-950'],
  'bg-inverse': ['colors.$stone-900', 'colors.$umber-50'],
  border: ['colors.$stone-150', 'colors.$umber-800'],
  'border-strong': ['colors.$stone-200', 'colors.$umber-700'],
  'field-edge': ['colors.$stone-500', 'colors.$umber-500'],
  'selected-edge': ['colors.$stone-600', 'colors.$umber-400'],
  'control-on': ['colors.$stone-900', 'colors.$umber-50'],
  'control-on-fg': ['colors.$stone-0', 'colors.$umber-950'],
  fg: ['colors.$stone-900', 'colors.$umber-50'],
  'fg-muted': ['colors.$stone-600', 'colors.$umber-400'],
  'fg-subtle': ['colors.$stone-500', 'colors.$umber-500'],
  'fg-inverse': ['colors.$stone-0', 'colors.$umber-950'],
  accent: ['colors.$clay-600', 'colors.$clay-300'],
  'accent-fg': ['colors.$stone-0', 'colors.$umber-950'],
  'accent-subtle': ['colors.$clay-50', 'colors.$clay-950'],
  'accent-ink': ['colors.$clay-700', 'colors.$clay-300'],
  focus: ['colors.$clay-600', 'colors.$clay-300'],
  selection: ['colors.$clay-600', 'colors.$clay-300'],
  'selection-fg': ['colors.$stone-0', 'colors.$umber-950'],
  'maker-anthropic': ['colors.$brand-anthropic', 'colors.$brand-anthropic'],
  'maker-openai': ['colors.$brand-openai', 'colors.$brand-openai'],
  'maker-mistral': ['colors.$brand-mistral', 'colors.$brand-mistral'],
  'maker-google': ['colors.$brand-google', 'colors.$brand-google'],
  'maker-deepseek': ['colors.$brand-deepseek', 'colors.$brand-deepseek'],
  'maker-opencode': ['colors.$brand-opencode', 'colors.$brand-opencode'],
  'graph-1': ['colors.$graph-teal', 'colors.$graph-teal'],
  'graph-2': ['colors.$graph-violet', 'colors.$graph-violet'],
  'graph-3': ['colors.$graph-orange', 'colors.$graph-orange'],
  'graph-4': ['colors.$graph-pink', 'colors.$graph-pink'],
  'graph-5': ['colors.$graph-olive', 'colors.$graph-olive'],
  'graph-6': ['colors.$graph-green', 'colors.$graph-green'],
} satisfies Readonly<Record<SemanticColorName, SchemePair>>

/** High contrast: pure black and white surfaces, solid borders, 7:1 text and a deeper accent. */
const contrastColors = {
  ...defaultColors,
  bg: ['colors.$ink-0', 'colors.$ink-1000'],
  'bg-sidebar': ['colors.$ink-0', 'colors.$ink-1000'],
  'bg-raised': ['colors.$ink-0', 'colors.$ink-950'],
  'bg-muted': ['colors.$ink-50', 'colors.$ink-900'],
  'bg-code': ['colors.$ink-50', 'colors.$ink-950'],
  'bg-inverse': ['colors.$ink-1000', 'colors.$ink-0'],
  border: ['colors.$ink-500', 'colors.$ink-400'],
  'border-strong': ['colors.$ink-1000', 'colors.$ink-0'],
  'field-edge': ['colors.$ink-700', 'colors.$ink-200'],
  'selected-edge': ['colors.$ink-800', 'colors.$ink-100'],
  'control-on': ['colors.$ink-1000', 'colors.$ink-0'],
  'control-on-fg': ['colors.$ink-0', 'colors.$ink-1000'],
  fg: ['colors.$ink-1000', 'colors.$ink-0'],
  'fg-muted': ['colors.$ink-800', 'colors.$ink-100'],
  'fg-subtle': ['colors.$ink-700', 'colors.$ink-200'],
  'fg-inverse': ['colors.$ink-0', 'colors.$ink-1000'],
  accent: ['colors.$cobalt-700', 'colors.$cobalt-200'],
  'accent-fg': ['colors.$ink-0', 'colors.$ink-1000'],
  'accent-subtle': ['colors.$cobalt-50', 'colors.$cobalt-950'],
  'accent-ink': ['colors.$cobalt-700', 'colors.$cobalt-200'],
  'success-ink': ['colors.$green-800', 'colors.$green-300'],
  'warning-ink': ['colors.$amber-800', 'colors.$amber-300'],
  'danger-ink': ['colors.$red-800', 'colors.$red-300'],
  'info-ink': ['colors.$cyan-800', 'colors.$cyan-300'],
  focus: ['colors.$cobalt-700', 'colors.$cobalt-200'],
  selection: ['colors.$cobalt-700', 'colors.$cobalt-200'],
  'selection-fg': ['colors.$ink-0', 'colors.$ink-1000'],
  'maker-anthropic': ['colors.$brand-anthropic', 'colors.$brand-anthropic'],
  'maker-openai': ['colors.$brand-openai', 'colors.$brand-openai'],
  'maker-mistral': ['colors.$brand-mistral', 'colors.$brand-mistral'],
  'maker-google': ['colors.$brand-google', 'colors.$brand-google'],
  'maker-deepseek': ['colors.$brand-deepseek', 'colors.$brand-deepseek'],
  'maker-opencode': ['colors.$brand-opencode', 'colors.$brand-opencode'],
  'graph-1': ['colors.$graph-teal', 'colors.$graph-teal'],
  'graph-2': ['colors.$graph-violet', 'colors.$graph-violet'],
  'graph-3': ['colors.$graph-orange', 'colors.$graph-orange'],
  'graph-4': ['colors.$graph-pink', 'colors.$graph-pink'],
  'graph-5': ['colors.$graph-olive', 'colors.$graph-olive'],
  'graph-6': ['colors.$graph-green', 'colors.$graph-green'],
} satisfies Readonly<Record<SemanticColorName, SchemePair>>

/** Each semantic color as `[light, dark]` token references, for every built-in theme. */
export const themeColorPairs = {
  default: defaultColors,
  warm: warmColors,
  contrast: contrastColors,
} satisfies Readonly<Record<ThemeName, Readonly<Record<SemanticColorName, SchemePair>>>>

/**
 * A semantic color that paints an opaque `#rrggbb`: every one a terminal cell can carry. The translucent hover and
 * backdrop values are excluded, so asking a non-terminal renderer for them is a type error rather than a silent black.
 */
export const opaqueSemanticColorNames = [
  'bg',
  'bg-sidebar',
  'bg-raised',
  'bg-muted',
  'bg-code',
  'bg-inverse',
  'border',
  'border-strong',
  'field-edge',
  'selected-edge',
  'control-on',
  'control-on-fg',
  'fg',
  'fg-muted',
  'fg-subtle',
  'fg-inverse',
  'accent',
  'accent-fg',
  'accent-subtle',
  'accent-ink',
  'success',
  'success-subtle',
  'success-ink',
  'warning',
  'warning-subtle',
  'warning-ink',
  'danger',
  'danger-subtle',
  'danger-ink',
  'info',
  'info-subtle',
  'info-ink',
  'focus',
  'selection',
  'selection-fg',
  'maker-anthropic',
  'maker-openai',
  'maker-mistral',
  'maker-google',
  'maker-deepseek',
  'maker-opencode',
  'graph-1',
  'graph-2',
  'graph-3',
  'graph-4',
  'graph-5',
  'graph-6',
  'agent-1',
  'agent-2',
  'agent-3',
  'agent-4',
  'agent-5',
  'agent-6',
  'agent-1-subtle',
  'agent-2-subtle',
  'agent-3-subtle',
  'agent-4-subtle',
  'agent-5-subtle',
  'agent-6-subtle',
  'kind-thread',
  'kind-thread-subtle',
  'kind-message',
  'kind-message-subtle',
  'kind-backlog',
  'kind-backlog-subtle',
  'kind-file',
  'kind-file-subtle',
] as const
export type OpaqueSemanticColor = (typeof opaqueSemanticColorNames)[number]

/** The pair selected text paints (`::selection`): its background and its text, in every theme a page shows. */
export const selectionColors = { background: 'selection', text: 'selection-fg' } as const satisfies Readonly<Record<string, OpaqueSemanticColor>>

const colorByToken = new Map<string, string>(Object.entries(colorTokens))
const resolveColor = (reference: string): string => colorByToken.get(reference.replace(/^colors\./, '')) ?? reference

/** A record with each value mapped, keys kept (`Object.fromEntries` would widen them to `string`). */
const mapValues = <K extends string, A, B>(record: Readonly<Record<K, A>>, map: (value: A, key: K) => B): Record<K, B> => {
  const mapped: Partial<Record<K, B>> = {}
  for (const key in record) mapped[key] = map(record[key], key)
  // SAFETY: the loop wrote every key of `record`, so `mapped` is total.
  return mapped as Record<K, B>
}

const paintedBy = (colors: Readonly<Record<SemanticColorName, SchemePair>>, scheme: 0 | 1): Record<SemanticColorName, string> =>
  mapValues(colors, pair => resolveColor(pair[scheme]))

/** Each semantic color as the value a scheme paints, for checks (contrast, DESIGN.md agreement) and other renderers. */
export const semanticColors = {
  light: paintedBy(themeColorPairs.default, 0),
  dark: paintedBy(themeColorPairs.default, 1),
  /** Every built-in theme, both schemes. */
  themes: mapValues(themeColorPairs, colors => ({ light: paintedBy(colors, 0), dark: paintedBy(colors, 1) })),
}
