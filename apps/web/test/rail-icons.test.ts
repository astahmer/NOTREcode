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
 * The generic glyphs the shell and the launcher draw for a view that names none: the rail's split-panel square
 * (`rail-organize.ts`) and the launcher's box (`panel.ts`, `panelIcons.box`).
 */
const genericIcons = ['panel', 'box'] as const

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

describe('the glyphs plugins declare', () => {
  it.effect('every icon name a plugin declares is one of the page’s masks', () =>
    Effect.gen(function* () {
      const unknown = (yield* declaredIcons).filter(entry => !isMask(entry.icon)).map(entry => `${entry.file} ${entry.id}: ${entry.icon}`)
      assert.deepStrictEqual(unknown, [])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  // Owner 2026-12-19: the Changes card's Review verb drew an empty box: its `diff` icon had no mask, and a head verb
  // hides its words behind its icon.
  it.effect('every icon a card action, fact or row names in a ui-metadata module is one of the page’s masks', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = path.resolve(import.meta.dirname, '../../../plugins')
      const unknown: Array<string> = []
      for (const plugin of (yield* fs.readDirectory(root)).toSorted()) {
        const file = path.join(root, plugin, 'src', 'ui-metadata.ts')
        if (!(yield* fs.exists(file))) continue
        for (const match of (yield* fs.readFileString(file)).matchAll(/\bicon: '([^']+)'/gu))
          if (!isMask(match[1] ?? '')) unknown.push(`${plugin}/src/ui-metadata.ts: ${match[1]}`)
      }
      assert.deepStrictEqual(unknown, [])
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
  // none of them: each section carries a glyph of its own now, and the person's own keeps the users one.
  it.effect('You, Profiles and AI accounts are three sections with three glyphs', () =>
    Effect.gen(function* () {
      const icons = yield* declaredIcons
      const iconOf = (id: string) => icons.find(entry => entry.tag === 'SettingsSection' && entry.id === id)?.icon
      const glyphs = ['participants.profile', 'profile', 'ai-accounts.accounts'].map(iconOf)
      assert.deepStrictEqual(glyphs, ['users', 'layers', 'key'])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('the board is a kanban, and the default rail’s panels each have a glyph of their own', () =>
    Effect.gen(function* () {
      const icons = yield* declaredIcons
      const iconOf = (id: string) => icons.find(entry => entry.tag === 'PanelKind' && entry.id === id)?.icon
      assert.strictEqual(iconOf('backlog.board'), 'kanban')
      const rail = ['usage', 'goals', 'deliverables', 'vcs-history', 'compositions', 'integration-queue', 'activity', 'backlog.board', 'traces']
      const glyphs = rail.map(iconOf)
      assert.deepStrictEqual(
        rail.filter((_, index) => glyphs.indexOf(glyphs[index]) !== index),
        [],
        `two rail panels share a glyph: ${JSON.stringify(Object.fromEntries(rail.map((id, index) => [id, glyphs[index]])))}`,
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
