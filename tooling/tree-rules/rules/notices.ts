import { treeRule } from '../rule.ts'

/**
 * The owner's rule (2026-12-19, repeated): a warning or error that tells a person what to do offers the button that does
 * it. A view that draws such a hint imports the Notice or HintActions (`@notrecode/web-plugin/hint-actions`), which read
 * its steps.
 */
/** A view file whose strings tell a person to run a fixing command, not counting comments. */
const instruction = /`notre (config set|plugins enable|serve --restart)|\bset `?plugins\.builtin\./u
const comment = /^\s*(\*|\/\/|\/\*)/u
const drawsNotice = /from '(@notrecode\/web-plugin\/(notice|hint-actions)|\.\/(notice|hint-actions)\.ts)'/u

/** `PanelParts.error` draws the buttons of the steps its message names, so a view that draws through it passes. */
const drawsError = /PanelParts\.error\(/u

/** Files that only word a hint another file draws: the drawer is what must draw its buttons. */
export const drawnBy = new Map(
  Object.entries({
    'apps/web/src/web/shell/settings-follow.ts': 'plugins/webmcp/src/web/pairing-strip.ts',
    'packages/web-plugin/src/shared-panel-state.ts': 'plugins/artifacts/src/ui/render-card.ts',
  }),
)

/**
 * Views that still draw a fixing command as text, each with why it is not a button yet. The list only shrinks: a file
 * that gains a Notice must leave it, and a new view that instructs without one fails.
 */
export const textOnly = new Map(
  Object.entries({
    'packages/web-plugin/src/theme-painter.ts': 'a toast carries no buttons: the page painter names the install command when a theme is missing',
    'plugins/models/src/ui/picker.ts': 'the CLI fallback after the same write failed: Retry is the action',
    'plugins/plugin-manager/src/ui/discover/builder.ts': 'the CLI preview of a change the builder applies itself',
  }),
)

const views = /^(?:plugins\/[^/]+\/src\/ui|apps\/web\/src|packages\/web-plugin\/src)\/.*\.ts$/u
const drawers: ReadonlySet<string> = new Set(drawnBy.values())
/** The two modules that draw the buttons themselves. */
const own: ReadonlySet<string> = new Set(['packages/web-plugin/src/notice.ts', 'packages/web-plugin/src/hint-actions.ts'])

/** The views that tell a person to run a fix, and whether each draws the button; a drawer is listed whatever it says. */
export const notices = treeRule({
  id: 'notices',
  reads: path => drawers.has(path) || (views.test(path) && !path.endsWith('.kit.ts') && !own.has(path)),
  scan: file => {
    const instructs = instruction.test(file.text) && file.text.split('\n').some(line => !comment.test(line) && instruction.test(line))
    if (!instructs && !drawers.has(file.path)) return undefined
    return { instructs, draws: drawsNotice.test(file.text) || drawsError.test(file.text) }
  },
})
