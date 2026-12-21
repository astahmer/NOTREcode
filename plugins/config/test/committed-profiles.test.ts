import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { distributionProfile, ProjectConfigFile, UserProfileFile, distributionBuiltins } from '@notrecode/runtime'
import { Effect, FileSystem, Path, Result, Schema } from 'effect'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

/**
 * plans/17 UP4: a committed profile is decoded before a boot ever applies it, because a switch a plugin no longer has
 * is a refused boot, not a warning (2026-12-08: `inbox.desktopNotifications` was removed while a committed profile
 * still set it, and `notre doctor` refused the whole configuration with `Expected no excess property`, naming a key
 * and no file).
 *
 * The shipped default profile (`packages/runtime/profiles/standard.json`, the base of every layering) is checked here for
 * the same reason, and so is every profile a repository commits under `.notrecode/profiles/`. A person's own file is
 * not read: it lives outside the repository.
 */

const repositoryRoot = `${import.meta.dirname}/../../..`
const projectDir = `${repositoryRoot}/.notrecode`
const profilesDir = `${projectDir}/profiles`

/** Whether a note names the plugin: a whole token, so `workspace` matches `workspace.autoWorkspace`, `goalz` nowhere. */
const namedInNotes = (notes: ReadonlyArray<string>, id: string) => notes.some(note => new RegExp(`(?<![a-z0-9-])${id}(?![a-z0-9-])`, 'u').test(note))

const schemas = new Map(builtinPlugins.map(entry => [entry.id, entry.configSchema]))

/** The plugin switches one document carries, decoded against each built-in's own config Schema at boot. */
const problemsOf = (options: { readonly file: string; readonly switches: ProfileSwitches }): Effect.Effect<Array<string>> =>
  Effect.gen(function* () {
    const problems: Array<string> = []
    for (const [id, entry] of Object.entries(options.switches?.plugins?.builtin ?? {})) {
      const schema = schemas.get(id)
      // An id this build does not ship is skipped, as the boot skips it.
      if (schema === undefined) continue
      const result = yield* Effect.result(Schema.decodeUnknownEffect(schema)(entry.config ?? {}, { onExcessProperty: 'error', errors: 'all' }))
      if (Result.isFailure(result)) problems.push(`${options.file}: plugins.builtin.${id}.config is invalid: ${result.failure.message}`)
    }

    return problems
  })

describe('committed profiles', () => {
  it('the shipped default profile decodes as a notrecode.profile document the runtime reads', () => {
    const document = distributionProfile.document
    assert.strictEqual(document.format, 'notrecode.profile')
    assert.strictEqual(document.version, 1)
    // Neutral: no account, theme or person in the base layer every installation starts from.
    assert.isUndefined(document.accounts)
    assert.isUndefined(document.theme)
  })

  it('names only plugins this build has, or plugins its notes account for', () => {
    const document = distributionProfile.document
    const builtins = new Set(builtinPlugins.map(entry => entry.id))
    const notes = document.notes ?? []
    const named = Object.keys(document.config?.plugins?.builtin ?? {})
    assert.isAtLeast(named.length, 1, 'the shipped default names the built-ins it boots')
    const orphans = named.filter(id => !builtins.has(id) && !namedInNotes(notes, id))
    assert.deepStrictEqual(orphans, [], `these plugin ids are neither a built-in nor named in the profile's notes: ${orphans.join(', ')}`)
  })

  /**
   * The boot decodes `plugins.builtin.<id>.config` with `onExcessProperty: 'error'` (`builtin()` in the runtime), so a
   * setting a plugin no longer has is a refused boot, not a warning. Every committed layer that carries plugin switches
   * — the shipped default and every `.notrecode/profiles/*.json` a repository commits — is decoded the same way here,
   * and a failure names the file and the key.
   */
  it.effect('decodes every committed plugin switch against that built-in Schema', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const problems = yield* problemsOf({ file: distributionProfile.file, switches: distributionProfile.document.config })
      if (yield* fs.exists(profilesDir)) {
        const names = (yield* fs.readDirectory(profilesDir)).filter(name => name.endsWith('.json')).sort()
        for (const name of names) {
          const file = `.notrecode/profiles/${name}`
          const switches = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(UserProfileFile))(
            yield* fs.readFileString(path.join(profilesDir, name)),
          ).pipe(
            Effect.map(document => document.config),
            Effect.mapError(error => new Error(`${file} is not a \`notrecode.profile\` document: ${error.message}`)),
          )
          problems.push(...(yield* problemsOf({ file, switches })))
        }
      }
      const projectConfig = path.join(projectDir, 'config.json')
      if (yield* fs.exists(projectConfig)) {
        const switches = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ProjectConfigFile))(yield* fs.readFileString(projectConfig)).pipe(
          Effect.mapError(error => new Error('.notrecode/config.json is not a project config document: ' + error.message)),
        )
        problems.push(...(yield* problemsOf({ file: '.notrecode/config.json', switches })))
      }
      assert.deepStrictEqual(
        problems,
        [],
        'migrate each named key with the plugin that removed it (or delete the switch), so `notre doctor` and `notre serve` boot',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

/** The shape every layer shares: `config` in a profile, the same key in a project's config file. */
type ProfileSwitches = { readonly plugins?: { readonly builtin?: Readonly<Record<string, { readonly config?: Schema.Json }>> } } | undefined
