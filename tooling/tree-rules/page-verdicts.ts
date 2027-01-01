import { Effect } from 'effect'
import { UrlStateCheck } from '../url-state-check/main.ts'
import { glyphs, maskNames, masksFile } from './rules/glyphs.ts'
import { drawnBy, notices, textOnly } from './rules/notices.ts'
import { ownerNames } from './rules/owner-names.ts'
import { pagePolls, plainTimers } from './rules/page-polls.ts'
import { hoverRules, pageWideHasRules, paneBaseline, paneRecipes, tapSeats } from './rules/styles.ts'
import { urlState } from './rules/url-state.ts'
import type { TreeReading } from './tree.ts'
import { type Finding, lineVerdict, type TreeVerdict } from './verdict.ts'

/**
 * The generic glyphs the shell and the launcher draw for a view that names none: the rail's and the thread header's tab
 * (`rail-organize.ts`, `shell-view.ts`) and the launcher's box (`panel.ts`, `panelIcons.box`).
 */
const genericIcons: ReadonlySet<string> = new Set(['tab', 'box'])

/**
 * Names a source draws from a glyph table of its own: the dock's menus type theirs against `MenuGlyph`, and the
 * composer's mention rows resolve `skill` from the mention masks before the page's.
 */
const ownGlyphs = new Map([
  ['plugins/docklayout/src/ui/view.ts', ['openCopy', 'rename', 'revert', 'remove', 'reset']],
  ['plugins/docklayout/src/ui/rail-popovers.ts', ['layout']],
  ['plugins/threads/src/ui/mention-rows.ts', ['skill']],
])

/** The controls that draw the side column's glyph, per file: each shows, hides or moves something into a side column. */
const sideColumnControls = new Map(
  Object.entries({
    // Show or fold the context column, from its strip, its head and the palette.
    'apps/web/src/web/shell-actions.ts': 1,
    'apps/web/src/web/views/context-column-component.ts': 4,
    // The left sidebar's toggle and the right sidebar's.
    'apps/web/src/web/shell/chrome.ts': 2,
    // Move to or add to the left or right sidebar.
    'packages/web-plugin/src/tab-menu-view.ts': 6,
    // Hide the left or right sidebar from its own top bar.
    'plugins/docklayout/src/ui/view.ts': 1,
    // Show or hide the Files panel's tree column.
    'plugins/tools-core/src/ui/files.ts': 1,
    // Show a thread in the side thread panel.
    'plugins/threads/src/ui/thread-list.ts': 1,
    // NOTREt3's phone header button that opens its thread sidebar (t3code's).
    'plugins/notret3-header/src/ui/drawer.ts': 1,
  }),
)

/** The places that draw the branch glyph, per file: each names a branch. */
const branchPlaces = new Map(
  Object.entries({
    // The Branch map: its panel and its card.
    'plugins/branch-map/src/ui-metadata.ts': 2,
    // The Branch map's two empty states.
    'plugins/branch-map/src/ui/branch-map.ts': 2,
    // The Branch line of the Changes card.
    'plugins/workspace/src/ui-metadata.ts': 1,
    // The branch row of NOTREt3's thread details card (t3code's).
    'plugins/notret3-header/src/ui/details.ts': 1,
    // The slash command /tree (Branches).
    'plugins/threads/src/portable.ts': 1,
    // The icon names `git` and `branch` a NOTREui card may write.
    'plugins/notreui/src/ui/components/content-rich.ts': 2,
    // The Start thread button names the pull request's branch in its tip.
    'plugins/pr-cockpit/src/ui/pull-request-detail/pull-request-detail-view.ts': 1,
    // The timeline's branch events: force push, base ref change, head ref deleted or restored.
    'plugins/pr-cockpit/src/ui/pull-request-review/timeline-view.ts': 1,
    // `web.startWorks: branch`: the new thread's start bar names the branch it works on (t3code's).
    'plugins/threads/src/ui/start-bar-component.ts': 1,
    // The Linked pull requests empty state names the thread's branch.
    'plugins/pr-cockpit/src/ui/thread-pull-requests/thread-pull-requests-view.ts': 1,
  }),
)

/** The files that draw one glyph more or less often than listed. */
const miscounted = (drawn: ReadonlyMap<string, number>, listed: ReadonlyMap<string, number>, say: (drawn: number, listed: number) => string) =>
  [...new Set([...drawn.keys(), ...listed.keys()])]
    .filter(file => (drawn.get(file) ?? 0) !== (listed.get(file) ?? 0))
    .map(file => at(file, say(drawn.get(file) ?? 0, listed.get(file) ?? 0)))

/** The panels the default rail shows side by side. */
const rail = ['usage', 'deliverables', 'vcs-history', 'compositions', 'integration-queue', 'backlog.board', 'traces']

/** Entries whose glyph a person asked for by name, as `<tag> <id>`. */
const chosen: ReadonlyArray<readonly [string, string]> = [
  ['PanelKind backlog.board', 'kanban'],
  // Settings listed "You" (the participants' Profile), Profiles and AI accounts under one users glyph, so the list named
  // none of them: each section carries a glyph of its own. The person's own reads @, since Members keeps the users glyph
  // under People & sharing (settings-nav-order.test.ts).
  ['SettingsSection participants.profile', 'at'],
  ['SettingsSection profile', 'layers'],
  ['SettingsSection ai-accounts.accounts', 'key'],
]

const at = (file: string, message: string): Finding => ({ file, message: `${file}: ${message}` })

const glyphFindings = (tree: TreeReading): ReadonlyArray<Finding> => {
  const masks = tree.factsOf(maskNames).get(masksFile)
  if (masks === undefined) return [at(masksFile, 'iconMasks is no longer an object literal here, so no glyph name could be judged')]
  const isMask = (icon: string) => masks.has(icon)
  const facts = [...tree.factsOf(glyphs)]
  const entries = facts.flatMap(([file, fact]) => fact.entries.map(entry => ({ file, ...entry })))
  const iconOf = (key: string) => entries.find(entry => entry.icon !== undefined && `${entry.tag} ${entry.id}` === key)?.icon
  const railIcons = rail.map(id => iconOf(`PanelKind ${id}`))

  return [
    ...entries
      .filter(({ icon }) => icon !== undefined && !isMask(icon))
      .map(({ file, id, icon }) => at(file, `${id} names the icon ${icon}, which is not one of the page's masks (packages/web-plugin/src/icons.ts)`)),
    // Owner 2026-12-19: the Changes card's Review verb drew an empty box: its `diff` icon had no mask, and a head verb hides
    // its words behind its icon. A name the page lacks falls back to a generic glyph at run time, so it fails here.
    ...facts.flatMap(([file, fact]) =>
      fact.names.filter(icon => !isMask(icon) && !ownGlyphs.get(file)?.includes(icon)).map(icon => at(file, `the icon ${icon} is not one of the page's masks`)),
    ),
    // Owner 2026-12-19: Status, Doctor and Context drew the slash menu's `dots` fallback: they named no icon.
    ...facts.flatMap(([file, fact]) => fact.iconless.map(slash => at(file, `the slash command /${slash} names no icon of its own`))),
    // Owner 2026-12-19: See all questions, Split right and Status bar items drew the side column's square, which says "open
    // the side column" and nothing else.
    ...miscounted(
      new Map(facts.map(([file, fact]) => [file, fact.sideColumn])),
      sideColumnControls,
      (drawn, listed) =>
        `draws the side column's glyph ${drawn} time(s), expected ${listed}: give a new control a glyph of its own, or list it in tooling/tree-rules/page-verdicts.ts if it opens a side column`,
    ),
    // The Changes card, the code viewer, commits and Clone all drew the branch glyph for lack of a better one, so two cards
    // under each other looked the same (br4nch7c).
    ...miscounted(
      new Map(facts.map(([file, fact]) => [file, fact.branch])),
      branchPlaces,
      (drawn, listed) =>
        `draws the branch glyph ${drawn} time(s), expected ${listed}: pick the glyph that says what the place is (apps/web/DESIGN.md, Iconography), or list it in tooling/tree-rules/page-verdicts.ts if it names a branch or branches off`,
    ),
    ...entries
      .filter(({ tag, icon }) => tag === 'PanelKind' && (icon === undefined || genericIcons.has(icon)))
      .map(({ file, id, icon }) =>
        at(file, `${id} draws the generic panel square in the rail and the + menu (${icon ?? 'no icon'}): give it its own glyph from iconMasks`),
      ),
    ...chosen
      .filter(([key, icon]) => iconOf(key) !== icon)
      .map(([key, icon]) =>
        at(entries.find(entry => `${entry.tag} ${entry.id}` === key)?.file ?? 'plugins', `${key} draws ${iconOf(key) ?? 'no icon'}, expected ${icon}`),
      ),
    ...rail
      .filter((_, index) => railIcons.indexOf(railIcons[index]) !== index)
      .map(id =>
        at(entries.find(entry => entry.tag === 'PanelKind' && entry.id === id)?.file ?? 'plugins', `the rail panel ${id} shares its glyph with another one`),
      ),
  ]
}

const noticeFindings = (tree: TreeReading): ReadonlyArray<Finding> => {
  const facts = tree.factsOf(notices)
  const offends = (file: string) => facts.get(file)?.instructs === true && facts.get(drawnBy.get(file) ?? file)?.draws !== true
  return [
    ...[...facts.keys()]
      .filter(file => offends(file) && !textOnly.has(file))
      .map(file => at(file, 'draw the hint with Notice.hint or HintActions.buttons (@notrecode/web-plugin/hint-actions)')),
    ...[...textOnly.keys()]
      .filter(file => !offends(file))
      .map(file => at(file, 'no longer instructs without a Notice: drop it from textOnly in tooling/tree-rules/rules/notices.ts')),
  ]
}

const pollFindings = (tree: TreeReading): ReadonlyArray<Finding> => {
  const facts = tree.factsOf(pagePolls)
  return [
    ...[...facts]
      .filter(([file]) => !plainTimers.has(file))
      .flatMap(([file, lines]) =>
        lines.map(line => ({
          file,
          message: `${file}:${line} starts a timer that goes on in a hidden tab: pace a read with PageVisibility.poll or PageVisibility.rereads (@notrecode/web-plugin/visibility), or name a clock in tooling/tree-rules/rules/page-polls.ts`,
        })),
      ),
    ...[...plainTimers.keys()]
      .filter(file => !facts.has(file))
      .map(file => at(file, 'starts no timer any more: drop it from plainTimers in tooling/tree-rules/rules/page-polls.ts')),
  ]
}

const paneFindings = (tree: TreeReading): ReadonlyArray<Finding> =>
  [...paneBaseline].flatMap(([file, row]) => {
    const debt = tree.factsOf(paneRecipes).get(file) ?? { duration: 0, viewport: 0 }
    if (debt.duration === row.duration && debt.viewport === row.viewport) return []
    return [
      at(
        file,
        `${debt.duration} literal duration(s) and ${debt.viewport} viewport layout(s), expected ${row.duration} and ${row.viewport}: size the pane to its box with a container query and spend a duration token, or lower its row in tooling/tree-rules/rules/styles.ts when the debt goes away`,
      ),
    ]
  })

const urlFindings = (tree: TreeReading): ReadonlyArray<Finding> => {
  const views = tree.factsOf(urlState)
  return [
    ...UrlStateCheck.judge({ views, keys: UrlStateCheck.keys }).map(finding => ({ file: finding.path, message: UrlStateCheck.describe(finding) })),
    // An exemption for a module that moved or went away would quietly cover nothing.
    ...[...UrlStateCheck.outsideTheUrl.keys()]
      .filter(file => !views.has(file))
      .map(file => at(file, 'is exempted in tooling/url-state-check/main.ts but is no view module of this checkout')),
  ]
}

const verdict = (id: string, title: string, findings: (tree: TreeReading) => ReadonlyArray<Finding>): TreeVerdict => ({
  id,
  title,
  judge: ({ tree }) => Effect.sync(() => findings(tree)),
})

/** What the page's sources and every shipped file must keep: glyphs, notices, styles, the address bar, no one person's names. */
export const pageVerdicts: ReadonlyArray<TreeVerdict> = [
  verdict(glyphs.id, 'every glyph is one of the page’s masks, and every view, slash command and rail panel has its own', glyphFindings),
  verdict(notices.id, 'a view that tells a person to run a fix draws it as a Notice', noticeFindings),
  lineVerdict(
    hoverRules,
    'every scanned recipe keeps its hover rules to a pointer that hovers',
    "write it as `_hover`, or under `hoverable: { '&:hover …': … }` for a pseudo-element or a :not(:hover)",
  ),
  lineVerdict(
    pageWideHasRules,
    'no style rule restyles the whole page for each node put in it',
    'write an attribute on the ancestor and key on that, or name the ancestor in front: `[data-row]:has(…) &`',
  ),
  lineVerdict(
    tapSeats,
    'every scanned recipe names its touch seats with the tap token',
    "write `'tap'` (raw CSS: `var(--notre-size-tap)`) instead of `'44px'`",
  ),
  verdict(pagePolls.id, 'a page in a hidden tab reads nothing on a timer', pollFindings),
  verdict(paneRecipes.id, 'the ported pane recipes hold at their measured debt', paneFindings),
  verdict(urlState.id, 'every view module keeps its shareable choices in the URL', urlFindings),
  lineVerdict(ownerNames, 'no shipped source or skill names the maintainer’s accounts, machines or home path', 'use a neutral placeholder'),
]
