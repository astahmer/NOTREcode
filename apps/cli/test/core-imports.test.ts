import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { contextVariables as pluginContextVariables } from '@notrecode/tools-core/written-command'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { contextVariables } from '../src/context-env.ts'

/**
 * The core seams the CLI boots on: the shared server it hosts, the profile it composes and the runtime it builds. They
 * are assembled from `packages/`, never from a plugin — `@notrecode/runtime` depends on every plugin, so a plugin specifier
 * in one of these files closes a cycle, and a distribution that ships without that plugin cannot start the command at
 * all. What a plugin owns reaches these files three ways instead: an operation id (the daemon names `agent.interrupt` and
 * the runs reads by id), a service tag in `@notrecode/runtime-contracts`, or the built-in entry the distribution declares
 * (its `./builtin` subpath, which the runtime imports).
 *
 * `/builtin` subpaths stay allowed on purpose: those modules are the entry point a profile hands the runtime, they carry
 * no plugin implementation and the runtime resolves the plugin itself when the entry is turned on.
 */

/** The package a specifier names: `@notrecode/models/settings` → `@notrecode/models`. */
const packageOf = (specifier: string) => specifier.split('/').slice(0, 2).join('/')

/** Every `@notrecode/...` specifier a source names, with the line it sits on, so a failure points at the import. */
const specifiersIn = (source: string): ReadonlyArray<{ readonly line: number; readonly specifier: string }> =>
  [...source.matchAll(/(?:from|import)\s*\(?\s*'(@notrecode\/[^']+)'/gu)].map(match => ({
    line: source.slice(0, match.index).split('\n').length,
    specifier: match[1] ?? '',
  }))

/** What a core file may name: a package or any `/builtin` entry. A plugin package, and every other subpath of one, is refused. */
const allowed = (specifier: string, plugins: ReadonlySet<string>): boolean => specifier.endsWith('/builtin') || !plugins.has(packageOf(specifier))

/**
 * Known debt: `file specifier` for each plugin import a core seam still names. The thin REPL runs the cli-repl loop over the shared server's
 * connection with agent-loop's turn calls; both leave when `@notrecode/cli-plugin` carries the `ReplHost` reference that
 * makes the REPL a contributed row of cli-repl (tooling/composition/README.md, the guards). Only shrinks.
 */
const knownDebt = [
  'apps/cli/src/shared-server/thin-repl-attach.ts @notrecode/agent-loop/cli/turn',
  'apps/cli/src/shared-server/thin-repl-attach.ts @notrecode/cli-repl/loop',
  'apps/cli/src/shared-server/thin-repl.ts @notrecode/agent-loop/cli/turn',
  'apps/cli/src/shared-server/thin-repl.ts @notrecode/cli-repl/loop',
]

const root = `${import.meta.dirname}/../../..`

const manifestName = Schema.fromJsonString(Schema.Struct({ name: Schema.String }))

/** Every plugin package of the workspace: the names a core file may not name. */
const pluginNames = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directories = yield* fs.readDirectory(path.join(root, 'plugins'))
  const names = yield* Effect.forEach(directories, directory =>
    Effect.gen(function* () {
      const file = path.join(root, 'plugins', directory, 'package.json')
      if (!(yield* fs.exists(file))) return undefined
      const manifest = yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(manifestName)))

      return manifest.name
    }).pipe(Effect.orDie),
  )

  return new Set(names.filter((name): name is string => name !== undefined))
})

/** The guarded files: the two the CLI boots on, and every module of the shared server it hosts. */
const guardedFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.join(root, 'apps/cli/src/shared-server')
  const shared = yield* fs.readDirectory(directory)

  return [
    ...shared.filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts')).map(name => `apps/cli/src/shared-server/${name}`),
    'apps/cli/src/profile.ts',
    'apps/cli/src/runtime.ts',
  ]
}).pipe(Effect.orDie)

describe('the CLI core names no plugin', () => {
  it.effect('the shared server, the profile and the runtime import packages, never a plugin implementation', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const plugins = yield* pluginNames
      const files = yield* guardedFiles
      assert.isAbove(files.length, 2, 'the shared server has no modules: the walk found nothing to guard')
      const named = yield* Effect.forEach(files, file =>
        Effect.gen(function* () {
          const source = yield* fs.readFileString(`${root}/${file}`)

          return specifiersIn(source)
            .filter(entry => !allowed(entry.specifier, plugins))
            .map(entry => ({ file, ...entry }))
        }).pipe(Effect.orDie),
      )
      const isDebt = (entry: { readonly file: string; readonly specifier: string }) => knownDebt.includes(`${entry.file} ${entry.specifier}`)
      assert.deepStrictEqual(
        named
          .flat()
          .filter(entry => !isDebt(entry))
          .map(entry => `${entry.file}:${entry.line} names ${entry.specifier}, which a plugin package owns`),
        [],
        'a core seam imports a plugin: call its operation by id, read its tag from @notrecode/runtime-contracts, or let the profile load it as a built-in entry',
      )
      assert.deepStrictEqual(
        [
          ...new Set(
            named
              .flat()
              .filter(isDebt)
              .map(entry => `${entry.file} ${entry.specifier}`),
          ),
        ].toSorted(),
        knownDebt,
        'a known-debt import is gone: delete it from `knownDebt` so the list only shrinks',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('the turn context', () => {
  it.effect('the CLI reports the variables the tools plugin exports, not a list of its own', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(
        [...contextVariables],
        [...pluginContextVariables],
        'the two lists drifted: `notre status` would report a variable no shell call exports, or miss one it does',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
