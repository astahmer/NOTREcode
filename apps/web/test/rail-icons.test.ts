import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { isMask } from '@notrecode/web-plugin/icons'
import { Effect, FileSystem, Path } from 'effect'

/**
 * Owner round 28 #3: the board's rail item drew a generic panel square. A plugin names its glyph as data (`icon:
 * 'kanban'`); a name the page has no mask for silently draws the fallback, so every declared name must be a mask, and
 * the panels the rail shows side by side must not share one.
 */

/**
 * The generic glyphs the shell and the launcher draw for a view that names none: the rail's and the thread header's tab
 * (`rail-organize.ts`, `shell-view.ts`) and the launcher's box (`panel.ts`, `panelIcons.box`).
 */
const genericIcons = ['tab', 'box'] as const

/** One `PanelKind`, as a plugin's source declares it: the file, the id it sits on and the glyph it names, if any. */
interface DeclaredKind {
  readonly file: string
  readonly id: string
  readonly tag: string
  readonly icon: string | undefined
}

/**
 * The fields of one entry: what it declares before its body's `source`, its own `actions` or the next entry begins. A
 * `PanelKind` writes its `icon` before those, so an action's glyph or a body's tag never counts as the view's own.
 */
const ownFields = (block: string): string => {
  const cuts = ['source:', 'actions:', "_tag: '"].map(marker => block.indexOf(marker)).filter(index => index >= 0)
  return block.slice(0, cuts.length === 0 ? block.length : Math.min(...cuts))
}

/**
 * Every entry a built-in plugin declares in its `src`, with the panel kind or entry id it sits on. The walk reads every
 * module, not only `ui-metadata.ts`: a plugin may declare its panel beside its operations (`task-collab/src/plugin.ts`),
 * and a declaration the walk skips is exactly the one that reaches the page without a glyph.
 */
const declaredEntries = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(import.meta.dirname, '../../../plugins')
  const found: Array<DeclaredKind> = []
  for (const plugin of (yield* fs.readDirectory(root)).toSorted()) {
    const src = path.join(root, plugin, 'src')
    if (!(yield* fs.exists(src))) continue
    for (const name of (yield* fs.readDirectory(src, { recursive: true })).toSorted()) {
      if (!name.endsWith('.ts')) continue
      const text = yield* fs.readFileString(path.join(src, name))
      for (const block of text.split(/_tag: '/u).slice(1)) {
        const tag = block.slice(0, block.indexOf("'"))
        const own = ownFields(block)
        // A quoted `id` is what tells a declaration from a type listing (`readonly _tag: 'PanelKind'`) in a comment or an
        // interface, which names its id as `string`.
        const id = /\bid: '([^']+)'/u.exec(own)?.[1]
        if (id === undefined) continue
        found.push({ file: `${plugin}/src/${name}`, id, tag, icon: /\bicon: '([^']+)'/u.exec(own)?.[1] })
      }
    }
  }

  return found
})

/** Every `icon: '<name>'` a plugin declares, with the panel kind or entry id it sits on. */
const declaredIcons = Effect.gen(function* () {
  const icons: Array<{ readonly file: string; readonly id: string; readonly tag: string; readonly icon: string }> = []
  for (const entry of yield* declaredEntries) if (entry.icon !== undefined) icons.push({ ...entry, icon: entry.icon })

  return icons
})

/** The `.ts` sources under `roots` and under each workspace of `groups` (`plugins` → `plugins/<each>/src`), generated tables left out. */
const repoSources = Effect.fn('repoSources')(function* (options: { readonly roots: ReadonlyArray<string>; readonly groups: ReadonlyArray<string> }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const repo = path.resolve(import.meta.dirname, '../../..')
  const roots = [...options.roots]
  for (const group of options.groups) roots.push(...(yield* fs.readDirectory(path.join(repo, group))).map(workspace => `${group}/${workspace}/src`))
  const found: Array<{ readonly file: string; readonly text: string }> = []
  for (const root of roots.toSorted()) {
    if (!(yield* fs.exists(path.join(repo, root)))) continue
    for (const name of (yield* fs.readDirectory(path.join(repo, root), { recursive: true })).toSorted())
      if (name.endsWith('.ts') && !name.endsWith('.gen.ts'))
        found.push({ file: `${root}/${name}`, text: yield* fs.readFileString(path.join(repo, root, name)) })
  }

  return found
})

/** The web's own sources: the page, the shared plugin kit, the runtime's built-ins and every plugin's `src`. */
const webSources = repoSources({ roots: ['apps/web/src', 'packages/web-plugin/src', 'packages/runtime/src'], groups: ['plugins'] })

/** Every workspace's sources: each app, package and plugin, where a slash command can be declared. */
const workspaceSources = repoSources({ roots: [], groups: ['apps', 'packages', 'plugins'] })

/**
 * Names a source draws from a glyph table of its own: the dock's menus type theirs against `MenuGlyph`, and the
 * composer's mention rows resolve `skill` from the mention masks before the page's.
 */
const ownGlyphs = new Map([
  ['plugins/docklayout/src/ui/view.ts', ['openCopy', 'rename', 'revert', 'remove', 'reset']],
  ['plugins/docklayout/src/ui/rail-popovers.ts', ['layout']],
  ['plugins/threads/src/ui/mention-rows.ts', ['skill']],
])

/** Every `icon: '<name>'` the web's sources write. */
const iconNames = Effect.map(webSources, sources =>
  sources.flatMap(each => [...each.text.matchAll(/\bicon: '([^']+)'/gu)].map(match => ({ file: each.file, icon: match[1] ?? '' }))),
)

/** The controls that draw the side column's glyph, per file: each shows, hides or moves something into a side column. */
const sideColumnControls = {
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
}

describe('the glyphs plugins declare', () => {
  it.effect('every icon name a plugin declares is one of the page’s masks', () =>
    Effect.gen(function* () {
      const unknown = (yield* declaredIcons).filter(entry => !isMask(entry.icon)).map(entry => `${entry.file} ${entry.id}: ${entry.icon}`)
      assert.deepStrictEqual(unknown, [])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  // Owner 2026-12-19: the Changes card's Review verb drew an empty box: its `diff` icon had no mask, and a head verb
  // hides its words behind its icon. A name the page lacks falls back to a generic glyph at run time, so it fails here.
  it.effect('every icon name the web’s sources write is one of the page’s masks', () =>
    Effect.gen(function* () {
      const unknown = (yield* iconNames).filter(each => !isMask(each.icon) && !ownGlyphs.get(each.file)?.includes(each.icon))
      assert.deepStrictEqual(
        unknown.map(each => `${each.file}: ${each.icon}`),
        [],
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  // Owner 2026-12-19: Status, Doctor and Context drew the slash menu's `dots` fallback: they named no icon.
  it.effect('every slash command the repository declares names its own icon', () =>
    Effect.gen(function* () {
      const iconless = (yield* workspaceSources).flatMap(each =>
        each.text
          .split("_tag: 'ComposerCommand',")
          .slice(1)
          .map(declaration => declaration.slice(0, declaration.indexOf('run:')))
          .filter(declaration => !/\bicon: /u.test(declaration))
          .map(declaration => `${each.file}: /${/slash: ['`]([^'`]+)/u.exec(declaration)?.[1] ?? '?'}`),
      )
      assert.deepStrictEqual(iconless, [])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  // Owner 2026-12-19: See all questions, Split right and Status bar items drew the side column's square, which says
  // "open the side column" and nothing else.
  it.effect('the side column’s glyph is drawn only by controls that show, hide or move into a side column', () =>
    Effect.gen(function* () {
      const drawn: Record<string, number> = {}
      for (const each of yield* webSources) {
        const count = [...each.text.matchAll(/icon: '(?:sidebar|panel)'|iconMasks\.(?:sidebar|panel)\b|glyph\('sidebar'\)/gu)].length
        if (count > 0) drawn[each.file] = count
      }
      assert.deepStrictEqual(
        drawn,
        sideColumnControls,
        'a new use of the side column’s glyph: give it a glyph of its own, or list it here if it opens a side column',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('no built-in view shares a generic fallback glyph: each names one of its own', () =>
    Effect.gen(function* () {
      const kinds = (yield* declaredEntries).filter(entry => entry.tag === 'PanelKind')
      const generic = kinds
        .filter(entry => entry.icon === undefined || genericIcons.some(icon => icon === entry.icon) || !isMask(entry.icon))
        .map(entry => `${entry.file} ${entry.id}: ${entry.icon ?? 'no icon'}`)
      assert.deepStrictEqual(generic, [], 'a view draws the generic panel square in the rail and the + menu: give it its own glyph from iconMasks')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  // Settings listed "You" (the participants' Profile), Profiles and AI accounts under one users glyph, so the list named
  // none of them: each section carries a glyph of its own now. The person's own reads @, since Members keeps the users
  // glyph under People & sharing (settings-nav-order.test.ts).
  it.effect('You, Profiles and AI accounts are three sections with three glyphs', () =>
    Effect.gen(function* () {
      const icons = yield* declaredIcons
      const iconOf = (id: string) => icons.find(entry => entry.tag === 'SettingsSection' && entry.id === id)?.icon
      const glyphs = ['participants.profile', 'profile', 'ai-accounts.accounts'].map(iconOf)
      assert.deepStrictEqual(glyphs, ['at', 'layers', 'key'])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('the board is a kanban, and the default rail’s panels each have a glyph of their own', () =>
    Effect.gen(function* () {
      const icons = yield* declaredIcons
      const iconOf = (id: string) => icons.find(entry => entry.tag === 'PanelKind' && entry.id === id)?.icon
      assert.strictEqual(iconOf('backlog.board'), 'kanban')
      // The Goals and Activity panels were removed (their readings live elsewhere), so the rail no longer carries them.
      const rail = ['usage', 'deliverables', 'vcs-history', 'compositions', 'integration-queue', 'backlog.board', 'traces']
      const glyphs = rail.map(iconOf)
      assert.deepStrictEqual(
        rail.filter((_, index) => glyphs.indexOf(glyphs[index]) !== index),
        [],
        `two rail panels share a glyph: ${JSON.stringify(Object.fromEntries(rail.map((id, index) => [id, glyphs[index]])))}`,
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
