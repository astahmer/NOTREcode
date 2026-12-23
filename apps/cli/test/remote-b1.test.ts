import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'
import { notre, parityRecorder, remoteParity } from './parity.ts'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/**
 * One config file for both cases: `notre federation id` is an installation identity command, and with federation off it
 * explains how to turn it on instead of printing the did:key. One built-in setting is written, so the scoped
 * `config get` baseline prints a modified row (`*`) beside its defaults. The parity server merges its own `server`
 * section into it.
 */
const federationOn = {
  plugins: {
    builtin: {
      federation: { enabled: true, config: { publicUrl: 'http://127.0.0.1:7340' } },
      threads: { config: { autoArchive: false } },
    },
  },
}

const writeHomeConfig = (dirs: { readonly home: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify(federationOn, null, 2))
  })

/**
 * The cases whose baseline was recorded from the hand-written commands before they learned `--remote`: reads of the
 * registry, the report empty state, an unknown operation and an invalid duration. Every one is a command this batch
 * made reachable over `--remote-url`.
 */
const cases: ReadonlyArray<{ readonly name: string; readonly args: ReadonlyArray<string> }> = [
  // Scoped to one built-in: an unscoped `config get` or `config schema` prints every setting the installation has, so its
  // baseline moved whenever a built-in, a built-in setting or a runtime setting was added. These two prove the format of
  // a listing (marker, value, source, default, scopes), and the full-set assertion lives in `remote-plugins.test.ts`.
  { name: 'b1-config-get', args: ['config', 'get', '--plugin', 'threads'] },
  { name: 'b1-config-get-key', args: ['config', 'get', 'server.port'] },
  { name: 'b1-config-get-missing', args: ['config', 'get', 'nope.nope'] },
  { name: 'b1-config-search', args: ['config', 'search', 'port'] },
  { name: 'b1-config-search-none', args: ['config', 'search', 'zzzunmatched'] },
  { name: 'b1-config-schema', args: ['config', 'schema', '--plugin', 'runs'] },
  { name: 'b1-config-diff-default', args: ['config', 'diff'] },
  { name: 'b1-config-unset-absent', args: ['config', 'unset', 'server.port'] },
  { name: 'b1-usage', args: ['usage'] },
  { name: 'b1-usage-report', args: ['usage', 'report', '--by', 'thread'] },
  { name: 'b1-usage-since-invalid', args: ['usage', '--since', 'bogus'] },
  { name: 'b1-decisions', args: ['decisions'] },
  { name: 'b1-decisions-limit', args: ['decisions', '--limit', '5'] },
  { name: 'b1-ops-explain', args: ['ops', 'explain', 'usage.report'] },
  { name: 'b1-ops-explain-guarded', args: ['ops', 'explain', 'processes.start'] },
  { name: 'b1-ops-explain-unknown', args: ['ops', 'explain', 'nonexistent.id'] },
]

/**
 * The same cases after `notre config set server.port 8081`: a modified setting is where the diff, the one-key detail and
 * the unset reset print their extra lines, so the baseline covers both states. The one-key detail prints the layer's
 * file, inside the temp home, in a row it wraps at the terminal width (`printsRoot`).
 */
const afterWrite: ReadonlyArray<{ readonly name: string; readonly args: ReadonlyArray<string>; readonly printsRoot?: true }> = [
  { name: 'b1-config-diff', args: ['config', 'diff'] },
  { name: 'b1-config-get-modified', args: ['config', 'get', 'server.port'], printsRoot: true },
  { name: 'b1-config-unset', args: ['config', 'unset', 'server.port'] },
  { name: 'b1-config-unset-again', args: ['config', 'unset', 'server.port'] },
]

describe('B1 config and usage commands keep their hand-written output', () => {
  live(
    'every recorded baseline still prints, before and after a setting is written',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* writeHomeConfig(dirs)
        const parity = yield* parityRecorder(dirs)
        const check = parity.check
        for (const each of cases) yield* check(each.name, each.args)
        // `federation id` prints the did:key this home generated, so the transcript cannot be a baseline: its shape is.
        const identity = yield* notre(dirs, ['federation', 'id'])
        assert.isTrue(identity.success, identity.output)
        assert.match(identity.stdout, /^did:key:[A-Za-z0-9]+\nhttp:\/\//u)
        const written = yield* notre(dirs, ['config', 'set', 'server.port', '8081'])
        assert.isTrue(written.success, written.output)
        for (const each of afterWrite) yield* check(each.name, each.args, {}, { printsRoot: each.printsRoot === true })
        assert.deepStrictEqual(parity.mismatches, [])
      }),
    // Each case boots a full CLI profile in this process: twenty-one boots read the fixture home's SQLite file.
    120_000,
  )
})

/**
 * The cases where local and server must print the same text. `config get` (every setting) and `config schema` list the
 * profile's built-ins: a one-shot command writes the capabilities it did not load as `enabled = false`, the server as
 * `enabled = true`, so those two compare the same text except for rows about which profile is loaded (asserted below).
 */
const parityCases: ReadonlyArray<{ readonly name: string; readonly args: ReadonlyArray<string> }> = [
  ...cases.filter(each => each.name !== 'b1-config-get' && each.name !== 'b1-config-schema' && each.name !== 'b1-config-get-missing'),
  ...afterWrite,
]

describe('B1 config and usage commands print the same with --remote-url', () => {
  live(
    'local and server calls agree on every command this batch made remote',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* writeHomeConfig(dirs)
        const parity = yield* remoteParity(dirs, { expose: ['@default', '@admin', '@ui'] })
        // The identity command's did:key is this home's own: both calls read that one home.
        for (const each of [...parityCases, { name: 'b1-federation-id', args: ['federation', 'id'] }]) yield* parity.check(each.name, each.args)
        assert.deepStrictEqual(parity.mismatches, [])

        // A failed remote call names the operation (`config.get failed:`) and takes its code from the encoded error; the
        // local call renders the operation's own typed error. The message is the same (see the report).
        const missing = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env: { NOTRECODE_SECRET_ME: 'me-token' } })
        const localMissing = yield* missing(['config', 'get', 'nope.nope'])
        const remoteMissing = yield* missing(['config', 'get', 'nope.nope', '--remote-url', parity.url])
        assert.isFalse(localMissing.success, localMissing.output)
        assert.isFalse(remoteMissing.success, remoteMissing.output)
        assert.include(remoteMissing.failure?.message ?? '', 'no setting is named nope.nope')

        // The server answers with the profile it runs, so the capability it loaded reads enabled while the one-shot
        // command, which loaded only `config`, writes it disabled.
        const remoteCapability = yield* missing(['config', 'get', 'models.enabled', '--remote-url', parity.url])
        const localCapability = yield* missing(['config', 'get', 'models.enabled'])
        assert.include(remoteCapability.stdout, 'models.enabled = true')
        assert.include(localCapability.stdout, 'models.enabled = false')

        // A write really happens on the server: this home sets a setting, the remote unset resets it there. (`tui.mouse`,
        // not `server.port`: a live-applying port setting would make the running server rebind mid-test.)
        assert.isTrue((yield* notre(dirs, ['config', 'set', 'tui.mouse', 'false'])).success)
        const remoteUnset = yield* missing(['config', 'unset', 'tui.mouse', '--remote-url', parity.url])
        assert.isTrue(remoteUnset.success, remoteUnset.output)
        assert.include(remoteUnset.stdout, 'tui.mouse reset: false')
        const reset = yield* missing(['config', 'get', 'tui.mouse', '--json'])
        assert.include(reset.stdout, '"value": true')
        assert.include(reset.stdout, '"modified": false')
      }),
    // `notre serve` plus two full CLI profiles for each case, all booting the whole installation in this process.
    120_000,
  )
})
