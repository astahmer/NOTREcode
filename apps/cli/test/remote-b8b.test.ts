import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Config, Effect, FileSystem, Option, Path } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'
import { notre, remoteParity } from './parity.ts'
import { writeRecording } from '@notrecode/cli-testing/scrub'

/**
 * Batch B8b of the remote-command plan (VISION §10.5): `share`, `accept` and the config commands that read or write this
 * machine (`config set`, `config export --out`, `config import`). A file or stdin stays on this machine and its CONTENT
 * is what travels; the work happens on the server. Two recordings: the transcript recorded before the migration, and
 * the same command run locally and with `--remote-url`.
 */

/** The import document every import case reads: one setting `notre config set` would otherwise have written. */
const importDocument = JSON.stringify(
  {
    format: 'notrecode.config',
    version: 1,
    exportedAt: '2026-01-01T00:00:00.000Z',
    selection: { plugins: null, keys: null },
    settings: [{ key: 'runs.pollIntervalMillis', scope: 'installation', value: 250 }],
    plugins: null,
    secrets: [],
  },
  null,
  2,
)

const artifactDirectory = Path.Path.pipe(Effect.map(path => path.resolve(import.meta.dirname, '..', 'artifacts', 'render-parity')))

/** `NOTRECODE_RENDER_BASELINE`: `1` records every case, a comma-separated list records those names only. */
const captureMode = Config.option(Config.String('NOTRECODE_RENDER_BASELINE')).pipe(
  Effect.map(option => Option.getOrElse(option, () => '')),
  Effect.orElseSucceed(() => ''),
)

/** The ids, paths, times and epoch millis `parity.ts` normalizes, plus the invitation's random signature. */
const normalized = (text: string, dirs: Scratch) =>
  text
    .replaceAll(dirs.root, '<root>')
    .replaceAll(dirs.home, '<home>')
    .replaceAll(dirs.project, '<project>')
    .replace(/"signature":"[^"]+"/gu, '"signature":"<sig>"')
    // The installation's did:key is generated per home: its shape is what the baseline pins.
    .replace(/did:key:[A-Za-z0-9]+/gu, 'did:key:<did>')
    .replace(/notre:\/\/[A-Za-z0-9]+\//gu, 'notre://<did>/')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/gu, '<time>')
    .replace(/\b1\d{12}\b/gu, '<ms>')

/**
 * Records (or compares) one command's transcript. `shown` is what the case's first line prints when the arguments hold
 * a value only this run produced (the invitation `share` signed); ids, paths and times are placeholders either way.
 */
const record = (options: {
  readonly dirs: Scratch
  readonly name: string
  readonly args: ReadonlyArray<string>
  readonly shown?: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string>>
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const capture = yield* captureMode
    const directory = yield* artifactDirectory
    yield* fs.makeDirectory(directory, { recursive: true })
    const result: CliResult = yield* runCliIn({ home: options.dirs.home, project: options.dirs.project, args: options.args, env: options.env ?? {} })
    const shown = options.shown ?? options.args
    const text = normalized(
      [
        `$ notre ${shown.map(arg => (/\s/u.test(arg) ? `'${arg}'` : arg)).join(' ')}`,
        result.output,
        result.failure === undefined ? '' : `[exit ${result.exitCode}] ${result.failure.message}\n`,
      ].join('\n'),
      options.dirs,
    )
    const file = path.join(directory, `${options.name}.txt`)
    if (capture === '1' || capture.split(',').includes(options.name)) yield* writeRecording({ file, text })
    else {
      const baseline = yield* fs.readFileString(file)
      if (baseline !== text) return yield* Effect.fail(new Error(`${options.name}\n--- baseline\n${baseline}\n--- now\n${text}`))
    }

    return result
  })

/** A scratch home where federation is on and one thread is shared: what `share`, `accept` and the config cases read. */
const seed = (dirs: Scratch) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(
      path.join(dirs.home, 'config.json'),
      JSON.stringify({ plugins: { builtin: { federation: { enabled: true, config: { publicUrl: 'http://127.0.0.1:7340' } } } } }),
    )
    const document = path.join(dirs.root, 'import.json')
    yield* fs.writeFileString(document, importDocument)
    const identity = yield* notre(dirs, ['federation', 'id'])
    assert.isTrue(identity.success, identity.output)
    const did = identity.stdout.split('\n')[0] ?? ''
    const created = yield* notre(dirs, ['threads', 'new', 'shared from one installation'])

    assert.isTrue(created.success, created.output)
    const thread = created.stdout.split('\n')[0] ?? ''
    return { document, did, thread }
  })

const shared = (dirs: Scratch, args: ReadonlyArray<string>) => record({ dirs, name: 'b8b-share', args, shown: ['share', '<thread>', '--with', '<did>'] })

describe('B8b keeps its hand-written output', () => {
  it.live(
    'config, share and accept print their recorded baseline',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const seeded = yield* seed(dirs)

        yield* record({ dirs, name: 'b8b-config-set', args: ['config', 'set', 'tui.mouse', 'false'] })
        yield* record({ dirs, name: 'b8b-config-set-string', args: ['config', 'set', 'approvals.mode', 'auto-edit'] })
        yield* record({ dirs, name: 'b8b-config-set-invalid', args: ['config', 'set', 'runs.pollIntervalMillis', '1'] })
        yield* record({ dirs, name: 'b8b-config-export', args: ['config', 'export'] })
        yield* record({ dirs, name: 'b8b-config-export-out', args: ['config', 'export', '--out', `${dirs.root}/exported.json`] })
        yield* record({ dirs, name: 'b8b-config-import', args: ['config', 'import', seeded.document] })
        yield* record({ dirs, name: 'b8b-config-import-apply', args: ['config', 'import', seeded.document, '--apply', '--yes'] })
        yield* record({ dirs, name: 'b8b-config-import-missing', args: ['config', 'import', `${dirs.root}/nope.json`] })

        const invitation = (yield* shared(dirs, ['share', seeded.thread, '--with', seeded.did])).stdout.split('\n')[0] ?? ''
        yield* record({ dirs, name: 'b8b-accept', args: ['accept', invitation], shown: ['accept', '<invitation>'] })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // About ten in-process boots of the core CLI profile: over 2 s at load 30.
    120_000,
  )
})

describe('B8b prints the same text locally and over --remote-url', () => {
  it.live(
    'local and --remote-url output match for config set, export, import, share and accept',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const seeded = yield* seed(dirs)
        // `config.export` and `capabilities.grant` are in no exposure group: a server answers them only when its
        // `server.expose` names them, which a controlled client may do.
        const parity = yield* remoteParity(dirs, {
          expose: ['@default', '@admin', '@ui', 'config.export', 'capabilities.grant', 'capabilities.accept'],
        })
        const check = parity.check
        // A write says what its process knew: a one-shot run names the watcher, the remote run says the server gave no live
        // answer. Those two lines are the only difference allowed; everything else of the transcript must match.
        const oneShot = 'Saved. A running `notre serve` picks it up by itself; add --remote to have it confirm.'
        const unconfirmed = 'Saved on the server. It did not say whether the change is live yet.'
        const configSet = (name: string, args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            // The token the parity server accepts, as `check` sends it to both sides.
            const env = { NOTRECODE_SECRET_ME: 'me-token' }
            const local = yield* notre(dirs, args, env)
            const remote = yield* notre(dirs, [...args, '--remote-url', parity.url], env)
            assert.include(local.output, oneShot, `${name}: a one-shot write names the watcher`)
            assert.include(remote.output, unconfirmed, `${name}: a remote write with no live answer says it is saved, not live`)
            const [here, there] = [
              normalized(local.output.replace(oneShot, '<answer>'), dirs),
              normalized(remote.output.replace(unconfirmed, '<answer>'), dirs),
            ]
            if (here !== there) parity.mismatches.push(`${name}\n--- local\n${here}\n--- remote\n${there}`)
          })

        yield* configSet('b8b-config-set', ['config', 'set', 'tui.mouse', 'false'])
        yield* configSet('b8b-config-set-string', ['config', 'set', 'approvals.mode', 'auto-edit'])
        yield* check('b8b-config-export', ['config', 'export'])
        yield* check('b8b-config-export-out', ['config', 'export', '--out', `${dirs.root}/exported.json`])
        yield* check('b8b-config-import', ['config', 'import', seeded.document])

        // Applying writes the setting: the local run does it, the remote run would find nothing to change, so the reset in
        // between unsets it (both transcripts then print the same `set` line and hint).
        const applied = (args: ReadonlyArray<string>) => notre(dirs, args, { NOTRECODE_SECRET_ME: 'me-token' })
        const localApplied = yield* applied(['config', 'import', seeded.document, '--apply', '--yes'])
        yield* applied(['config', 'unset', 'runs.pollIntervalMillis'])
        const remoteApplied = yield* applied(['config', 'import', seeded.document, '--apply', '--yes', '--remote-url', parity.url])
        const [here, there] = [
          normalized(
            [
              `$ notre config import <document> --apply --yes`,
              localApplied.output,
              localApplied.failure === undefined ? '' : localApplied.failure.message,
            ].join('\n'),
            dirs,
          ),
          normalized(
            [
              `$ notre config import <document> --apply --yes`,
              remoteApplied.output,
              remoteApplied.failure === undefined ? '' : remoteApplied.failure.message,
            ].join('\n'),
            dirs,
          ),
        ]
        if (here !== there) parity.mismatches.push(`b8b-config-import-apply\n--- local\n${here}\n--- remote\n${there}`)

        // `share` signs a fresh capability on each side: the invitation's random signature is masked, everything else
        // printed (the resource, the grantee, the operations and the TTL status line) must match.
        const shareArgs = (url: string | undefined) => ['share', seeded.thread, '--with', seeded.did, ...(url === undefined ? [] : ['--remote-url', url])]
        const shown = ['share', '<thread>', '--with', '<did>']
        const localShare = yield* notre(dirs, shareArgs(undefined), { NOTRECODE_SECRET_ME: 'me-token' })
        const remoteShare = yield* notre(dirs, shareArgs(parity.url), { NOTRECODE_SECRET_ME: 'me-token' })
        const [localShareText, remoteShareText] = [
          normalized([`$ notre ${shown.join(' ')}`, localShare.output, localShare.failure?.message ?? ''].join('\n'), dirs),
          normalized([`$ notre ${shown.join(' ')}`, remoteShare.output, remoteShare.failure?.message ?? ''].join('\n'), dirs),
        ]
        if (localShareText !== remoteShareText) parity.mismatches.push(`b8b-share\n--- local\n${localShareText}\n--- remote\n${remoteShareText}`)

        // `accept` verifies and stores an invitation; accepting the same one twice is idempotent, so both sides print it.
        const invitation = (localShare.stdout.split('\n')[0] ?? '').trim()
        assert.isTrue(localShare.success, localShare.output)
        yield* check('b8b-accept', ['accept', invitation])

        assert.deepStrictEqual(parity.mismatches, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One `notre serve`, a thread, two boots per case and two accept runs: over 2 s at load 30.
    120_000,
  )
})
