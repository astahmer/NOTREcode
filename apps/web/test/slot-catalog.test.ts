import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { slotCatalog } from '@notrecode/runtime-contracts/ui'
import { Effect, FileSystem, Path } from 'effect'
import { ShellRegions } from '../src/web/shell/regions.ts'
import { shellSlots } from '../src/web/shell/shell-layout.ts'
import { composerPopoverSlot, ThreadRegions } from '@notrecode/threads/web/thread-regions'

/**
 * A plugin author finds where UI can go in `slotCatalog`, not by reading the shell: every slot the page draws and every
 * slot a first-party plugin fills is listed there with the params its items receive. A slot the shell starts drawing
 * or a plugin starts filling without a catalog row fails here.
 */

/** `slot: 'a.b'` and `slot: \`a.b:${x}\``: a templated name is read up to its `:`, as the catalog's `<…>` rows are. */
/** A slot an item fills (`slot: 'x'`), or one a list draws for others to fill (the thread list's `listSlot('x')`). */
const slotLiteral = /\b(?:slot:\s*|listSlot\(\s*)(?:'([a-z][a-zA-Z0-9.:-]*)'|`([a-z][a-zA-Z0-9.-]*:)\$\{)/gu

const catalogued = (name: string) =>
  slotCatalog.some(entry => {
    const template = entry.name.indexOf(':<')
    return template === -1 ? entry.name === name : name.startsWith(entry.name.slice(0, template + 1))
  })

/**
 * Slots the catalog keeps for plugins although nothing draws or fills them yet (owner, 2026-12-04): the reverse check
 * lets them through, and each one has to stay catalogued.
 */
const reservedSlots = ['shell.threads', 'palette.actions', 'sidebar.sections']

const sourcesUnder = Effect.fn('slotCatalog.sourcesUnder')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if (!(yield* fs.exists(root))) return []
  const files = yield* fs.readDirectory(root, { recursive: true })
  return yield* Effect.forEach(
    files.filter(file => file.endsWith('.ts')),
    file => Effect.map(fs.readFileString(path.join(root, file)), text => ({ file: path.join(root, file), text })),
  )
})

const slotsIn = (sources: ReadonlyArray<{ readonly file: string; readonly text: string }>) =>
  sources.flatMap(({ file, text }) => [...text.matchAll(slotLiteral)].map(match => ({ file, name: match[1] ?? match[2] ?? '' })))

describe('slotCatalog', () => {
  it('lists every slot and region the shell draws', () => {
    const drawn = [...Object.values(ShellRegions), ...Object.values(ThreadRegions), ...Object.values(shellSlots)]
    assert.deepStrictEqual(
      drawn.filter(name => !catalogued(name)),
      [],
    )
  })

  it.effect('lists every slot a view of the page or a first-party plugin names', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const repo = path.resolve(import.meta.dirname, '../../..')
      const fs = yield* FileSystem.FileSystem
      const web = yield* sourcesUnder(path.join(repo, 'apps/web/src'))
      const plugins = yield* Effect.forEach(yield* fs.readDirectory(path.join(repo, 'plugins')), plugin =>
        sourcesUnder(path.join(repo, 'plugins', plugin, 'src')),
      )
      const missing = slotsIn([...web, ...plugins.flat()]).filter(slot => !catalogued(slot.name))
      assert.deepStrictEqual(
        missing.map(slot => `${slot.name} (${path.relative(repo, slot.file)})`),
        [],
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('draws or fills every catalogued slot', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const repo = path.resolve(import.meta.dirname, '../../..')
      const fs = yield* FileSystem.FileSystem
      // The shared Markdown renderer (`markdown.code:<language>`) draws from the plugin kit.
      const roots = [path.join(repo, 'apps/web/src'), path.join(repo, 'packages/web-plugin/src')]
      const plugins = (yield* fs.readDirectory(path.join(repo, 'plugins'))).map(plugin => path.join(repo, 'plugins', plugin, 'src'))
      const sources = (yield* Effect.forEach([...roots, ...plugins], sourcesUnder)).flat()
      const used = new Set([
        ...Object.values(ShellRegions),
        ...Object.values(ThreadRegions),
        composerPopoverSlot,
        ...Object.values(shellSlots),
        ...slotsIn(sources).map(slot => slot.name),
      ])
      const unused = slotCatalog
        .map(entry => entry.name)
        .filter(name => !reservedSlots.includes(name))
        .filter(name => {
          const template = name.indexOf(':<')
          return template === -1 ? !used.has(name) : ![...used].some(slot => slot.startsWith(name.slice(0, template + 1)))
        })
      assert.deepStrictEqual(unused, [])
      assert.deepStrictEqual(
        reservedSlots.filter(name => !catalogued(name)),
        [],
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it('names each slot once, with what its items receive', () => {
    const names = slotCatalog.map(entry => entry.name)
    assert.strictEqual(new Set(names).size, names.length)
    for (const entry of slotCatalog) assert.isAbove(entry.what.length, 0, entry.name)
  })

  it('lists the shell setup slots with the params their items read', () => {
    assert.deepStrictEqual(slotCatalog.find(entry => entry.name === 'shell.first-run')?.params, ['compact', 'remote', 'dismissed'])
    assert.deepStrictEqual(slotCatalog.find(entry => entry.name === 'shell.first-visit')?.params, [])
  })
})
