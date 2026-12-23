import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/**
 * The module specifiers a source text imports, re-exports or reaches with `import()`: both quote styles, and the
 * specifier of a side-effect import (`import 'x'`). A command module that names a plugin this way keeps that package in
 * its own graph whatever the call does with it, so the reading has to come from the source, not from a call site.
 */
const specifiers = (text: string): ReadonlyArray<string> => [...text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*(['"])([^'"\n]+)\1/gu)].map(match => match[2] ?? '')

/** What each command module may no longer name: one row per module, the packages it reads through the kernel instead. */
const readsById: ReadonlyArray<{ readonly module: string; readonly packages: ReadonlyArray<string> }> = [
  {
    module: 'status.ts',
    packages: ['@notrecode/inbox', '@notrecode/models', '@notrecode/runs', '@notrecode/processes', '@notrecode/keep-awake', '@notrecode/leftovers'],
  },
  { module: 'completions.ts', packages: ['@notrecode/agent-loop', '@notrecode/runs', '@notrecode/threads'] },
]

/** The packages one command module imports, of the ones it must now read by operation id. */
const named = (options: { readonly text: string; readonly packages: ReadonlyArray<string> }) =>
  options.packages.filter(plugin => specifiers(options.text).some(specifier => specifier === plugin || specifier.startsWith(`${plugin}/`)))

const StatusJson = Schema.Record(Schema.String, Schema.Unknown)
const decodeStatusJson = Schema.decodeUnknownSync(Schema.fromJsonString(StatusJson))

/** The ids of the status items `--json` carries: one per plugin item with a text now. */
const itemIds = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ statusItems: Schema.Array(Schema.Struct({ id: Schema.String })) })))

describe('a command reads a plugin by operation id, not by import', () => {
  live(
    'status and __complete import none of the plugins they read',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        for (const row of readsById) {
          const text = yield* fs.readFileString(path.join(import.meta.dirname, '..', 'src', 'commands', row.module))
          assert.deepStrictEqual(
            named({ text, packages: row.packages }),
            [],
            `${row.module} imports a plugin it should read by operation id: absent plugins answer nothing, an import cannot`,
          )
        }
      }),
    30_000,
  )

  live(
    'status prints no inbox or model item when those two plugins are off, and the same keys',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

        // Both plugins on: the model is named (a fresh inbox counts nothing, so it has no item) — the baseline the next
        // run is compared with, so a key that merely moved shows up as a difference.
        const on = yield* notre(['status', '--json'])
        assert.isTrue(on.success, on.output)
        const enabled = decodeStatusJson(on.stdout)
        assert.include(
          itemIds(on.stdout).statusItems.map(item => item.id),
          'models.model',
          'the model is named while the models plugin is on',
        )

        // The installation turns both off: their items are gone, never zeroed counts or an empty model, and every key
        // stays exactly where it was.
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({ plugins: { builtin: { inbox: { enabled: false }, models: { enabled: false } } } }),
        )
        const off = yield* notre(['status', '--json'])
        assert.isTrue(off.success, off.output)
        const disabled = decodeStatusJson(off.stdout)
        assert.deepStrictEqual(
          itemIds(off.stdout).statusItems.filter(item => item.id.startsWith('inbox.') || item.id.startsWith('models.')),
          [],
          'a plugin nobody serves contributes no item',
        )
        assert.deepStrictEqual(Object.keys(disabled).sort(), Object.keys(enabled).sort(), 'the same reading, missing nothing else')

        // And the screen a person reads leaves both rows out rather than printing an empty value.
        const block = yield* notre(['status'])
        assert.isTrue(block.success, block.output)
        assert.notMatch(block.stdout, /^ {2}inbox /mu)
        assert.notMatch(block.stdout, /^ {2}model /mu)
      }),
    40_000,
  )
})
