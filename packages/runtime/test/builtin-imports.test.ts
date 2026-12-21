import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * A built-in entry ships its config Schema and manifest as data and loads its plugin code through `load: async () => …`.
 * A static, value import of a package is therefore an implementation import the boot chunk always pays for, whatever
 * entry it enables: the static closure of `src/builtins.ts` was 433 file modules, 74 of them a plugin's own code. Only a
 * settings-bearing subpath may sit in that position.
 */
const settingsSubpaths = new Set(['config', 'contracts', 'options', 'schemas', 'settings'])

/** The plugin API itself, not a built-in: every entry and every settings Schema uses `definePlugin`/`defineOperation`. */
// `@notrecode/host` is the platform service tag (OS, addresses), not a plugin implementation.
const allowedPackages = new Set(['@notrecode/kernel', '@notrecode/host'])

/** Packages that hold contracts and nothing else (Schemas and operation declarations over the kernel): any subpath is one. */
const contractPackages = new Set(['@notrecode/runtime-contracts'])

/** `builtins.ts`, `*-builtin.ts` and `*-builtins.ts` (one module may hold a family of entries). */
const entryFile = /(?:^|\/)(?:builtins|[\w-]+-builtins?)\.ts$/u
const comment = /\/\*[\s\S]*?\*\/|\/\/.*$/gmu
const staticImport = /^import\s+(?!type\b)([^'"]*?)\s*from\s*['"]([^'"]+)['"]/gmu

/** The value specifiers of one `import { type A, b } from '…'`: an all-type clause is erased and loads nothing. */
const loadsValue = (clause: string) => {
  const braces = clause.match(/\{([\s\S]*)\}/u)
  if (braces === null || braces[1] === undefined) return true
  return braces[1].split(',').some(specifier => specifier.trim() !== '' && !/^type\s/u.test(specifier.trim()))
}

const offenders = (file: string, source: string) =>
  Array.from(source.replace(comment, '').matchAll(staticImport)).flatMap(match => {
    const specifier = match[2]
    const clause = match[1]
    if (specifier === undefined || clause === undefined) return []
    if (!specifier.startsWith('@notrecode/') || !loadsValue(clause)) return []
    if (allowedPackages.has(specifier.split('/').slice(0, 2).join('/'))) return []
    if ([...contractPackages].some(name => specifier.startsWith(`${name}/`))) return []
    const packageName = specifier.slice('@notrecode/'.length)
    const subpath = packageName.slice(packageName.indexOf('/') + 1)
    if (packageName.includes('/') && settingsSubpaths.has(subpath)) return []
    const line = source.slice(0, match.index).split('\n').length
    return [`${file}:${line}: ${specifier}`]
  })

const runtimeSources = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(yield* path.fromFileUrl(new URL('../../..', import.meta.url)))
  const sources = yield* fs.glob('src/**/*.ts', { root: path.join(root, 'packages/runtime') })
  assert.isNotEmpty(sources, 'the scan reached the runtime sources')
  const files = sources.filter(file => entryFile.test(file))
  return yield* Effect.forEach(files, file => Effect.map(fs.readFileString(path.join(root, 'packages/runtime', file)), source => offenders(file, source)), {
    concurrency: 16,
  })
})

describe('built-in entries', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('import only settings Schemas and manifests statically, never a plugin implementation', () =>
      Effect.gen(function* () {
        assert.deepStrictEqual((yield* runtimeSources).flat(), [])
      }),
    )

    it('tell a value import from a type-only one', () => {
      const flagged = [
        "import { healthPlugin } from '@notrecode/observability'",
        "import { usagePlugin, type UsageStore } from '@notrecode/observability'",
        "import { agentPresetsBuiltin } from '@notrecode/agent-presets/builtin'",
        "import { SecretStoresOptions } from '@notrecode/secret-stores'",
        "import { MembersOptions } from '@notrecode/members/plugin'",
      ]
      const allowed = [
        "import type { DecisionRing } from '@notrecode/observability'",
        "import { type UsageStore, type DecisionRing } from '@notrecode/observability'",
        "import { BacklogSettings } from '@notrecode/backlog/settings'",
        "import { Tuning } from '@notrecode/mcp/contracts'",
        "import { definePlugin } from '@notrecode/kernel/plugin'",
        "import { Effect, Schema } from 'effect'",
      ]
      assert.deepStrictEqual(
        flagged.filter(line => offenders('entry.ts', line).length === 0),
        [],
      )
      assert.deepStrictEqual(
        allowed.filter(line => offenders('entry.ts', line).length > 0),
        [],
      )
    })
  })
})
