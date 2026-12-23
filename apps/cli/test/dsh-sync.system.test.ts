import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'

/** A real import boots a runtime, applies the plugin in a confined Node child and reinstalls it: seconds per step. */
const boots = 180_000

/** The real dshfiles checkout, read-only. Without it the test is skipped and names the path to set. */
const dshfiles = `${globalThis.process.env.HOME ?? ''}/dev/dshfiles/plugins/@dshfiles`
const hasDshfiles = await Effect.runPromise(
  FileSystem.FileSystem.use(fs => fs.exists(`${dshfiles}/policies/dist/index.js`)).pipe(
    Effect.orElseSucceed(() => false),
    Effect.provide(NodeServices.layer),
  ),
)

/** The rows `notre --json dsh sync` prints (`SyncRow`), decoded so a shape change fails here instead of reading as no change. */
const SyncRows = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    from: Schema.String,
    to: Schema.String,
    changed: Schema.Boolean,
    added: Schema.Array(Schema.String),
    removed: Schema.Array(Schema.String),
  }),
)
const syncRows = (text: string) => Schema.decodeUnknownSync(SyncRows)(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(text))

describe.skipIf(!hasDshfiles)('notre dsh sync: an upstream rebuild reaches the imported plugin', () => {
  it.live(
    'imports a throwaway copy of a dshfiles package, edits its built Host module, syncs (not a dry run) and reports the operation delta it then serves',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-dsh-sync-' }))
        const home = path.join(root, 'home')
        const project = path.join(root, 'project')
        // A writable upstream: the whole package except `node_modules`, whose resolution is the original's (read-only).
        const source = `${dshfiles}/policies`
        const upstream = path.join(root, 'upstream', 'policies')
        yield* fs.makeDirectory(upstream, { recursive: true })
        yield* fs.makeDirectory(project, { recursive: true })
        const produced = yield* fs.readDirectory(source)
        yield* Effect.forEach(
          produced.filter(entry => entry !== 'node_modules'),
          entry => fs.copy(path.join(source, entry), path.join(upstream, entry)),
          { concurrency: 4 },
        )
        yield* fs.symlink(path.join(source, 'node_modules'), path.join(upstream, 'node_modules'))

        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home, project, args })
        const record = (name: string, args: ReadonlyArray<string>, result: CliResult) =>
          recordOutput({
            directory: 'apps/cli/artifacts',
            name,
            command: `notre ${args.join(' ').replaceAll(root, '<tmp>')}`,
            text: `${result.output}${result.failure === undefined ? '' : `error: ${result.failure.message}\nhint: ${result.failure.hint}\n[exit ${result.exitCode}]\n`}`,
            replace: [
              [root, '<tmp>'],
              [globalThis.process.execPath, '<node>'],
            ],
          })
        const step = (name: string, ...args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result = yield* notre(...args)
            assert.isTrue(result.success, `${args.join(' ')}\n${result.output}${result.failure?.message ?? ''}`)
            yield* record(name, args, result)

            return result
          })

        yield* step('dsh-sync-enable', 'plugins', 'enable', 'dsh-compat')
        const imported = yield* step('dsh-sync-import', 'dsh', 'import', upstream)
        assert.include(imported.output, 'installed dsh-policies')

        const before = yield* step('dsh-sync-before', '--json', 'dsh-policies', 'policy-check', '--tool', 'bash')
        assert.include(before.output, '"denied": false')

        // The upstream edit: the plugin rebuilds with a renamed tool, so the operations it serves change.
        const module = path.join(upstream, 'dist', 'index.js')
        const original = yield* fs.readFileString(module)
        const edited = original.replace('name: "policy_check"', 'name: "policy_audit"')
        assert.notStrictEqual(edited, original, 'the copied policies build no longer declares the policy_check tool: the upstream shape changed')
        yield* fs.writeFileString(module, edited)

        const synced = yield* step('dsh-sync-changed', '--json', 'dsh', 'sync')
        const [row] = syncRows(synced.stdout)
        assert.strictEqual(row?.id, 'dsh-policies')
        assert.isTrue(row?.changed, 'sync reports the edited build as changed')
        assert.notStrictEqual(row?.from, row?.to, 'the build hash is part of the version, so a rebuild is a new version')
        assert.deepStrictEqual(row?.added, ['dsh-policies.policyAudit'])
        assert.deepStrictEqual(row?.removed, ['dsh-policies.policyCheck'])

        // A reinstall, not just a report: the reinstalled child serves the new operation and dropped the old one.
        const after = yield* step('dsh-sync-after', '--json', 'dsh-policies', 'policy-audit', '--tool', 'bash')
        assert.include(after.output, '"denied": false')
        const gone = yield* notre('dsh-policies', 'policy-check', '--tool', 'bash')
        yield* record('dsh-sync-old-command', ['dsh-policies', 'policy-check', '--tool', 'bash'], gone)
        assert.isFalse(gone.success, `the renamed operation is gone:\n${gone.output}`)
        assert.include(`${gone.output}${gone.failure?.message ?? ''}`, 'Unknown subcommand "policy-check" for "notre dsh-policies"')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    boots,
  )
})
