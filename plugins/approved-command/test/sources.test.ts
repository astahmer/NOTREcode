import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { Effect, FileSystem, Path, Ref } from 'effect'
import { ApprovedCommandFailure, removeSetup, statusOf } from '../src/contracts.ts'
import { findProgram, installationPrograms } from '../src/plugin.ts'
import { prepareMachine as prepareTheMachine } from '../src/prepare.ts'
import { sourcesFolderOf } from '../src/programs.ts'
import { boot, type ConfigWrite, live, programsOf, scratch, script, word } from './harness.ts'

/**
 * Where the built app finds `mac/`, `native/` and `install/`: the plugin's own folder in a checkout, the folder beside the
 * bundle's `chunks/` (or beside its entry) in a build, and the folder beside a single-file binary. Real folders, no mocks.
 */
describe('the sources folder of the code that runs', () => {
  it.live(
    'is the plugin folder from a checkout',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const plugin = dir.path('plugins/approved-command')
          yield* fs.makeDirectory(`${plugin}/src`, { recursive: true })
          yield* fs.makeDirectory(`${plugin}/mac`)

          const chosen = sourcesFolderOf({ modulePath: `${plugin}/src/plugin.ts`, execPath: dir.path('bin/notre'), path })

          assert.strictEqual(chosen, plugin)
          assert.isTrue(yield* fs.exists(`${chosen}/mac`))
        }),
      ),
    20_000,
  )

  it.live(
    'is the folder beside the bundle, from a chunk and from its entry',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const dist = dir.path('dist')
          const shipped = `${dist}/approved-command`
          yield* fs.makeDirectory(`${dist}/chunks`, { recursive: true })
          yield* fs.makeDirectory(`${shipped}/mac`, { recursive: true })

          const fromChunk = sourcesFolderOf({ modulePath: `${dist}/chunks/approved-command-a1b2.mjs`, execPath: dir.path('bin/notre'), path })
          const fromEntry = sourcesFolderOf({ modulePath: `${dist}/notre-plugins.mjs`, execPath: dir.path('bin/notre'), path })

          assert.strictEqual(fromChunk, shipped)
          assert.strictEqual(fromEntry, shipped)
          assert.isTrue(yield* fs.exists(`${fromChunk}/mac`))
        }),
      ),
    20_000,
  )

  it.live(
    'is the folder beside a single-file binary, which has no code path on disk',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          yield* fs.makeDirectory(dir.path('bin/approved-command/mac'), { recursive: true })

          const chosen = sourcesFolderOf({ modulePath: '/$bunfs/root/notre.mjs', execPath: dir.path('bin/notre'), path })

          assert.strictEqual(chosen, dir.path('bin/approved-command'))
          assert.isTrue(yield* fs.exists(`${chosen}/mac`))
        }),
      ),
    20_000,
  )

  it.live(
    'refuses to set a machine up when the folder has no sources, before anything is built or written',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const absent = dir.path('nowhere/approved-command')
          const programs = programsOf(dir, { platform: 'darwin', sources: absent, data: dir.path('data') })

          const failed = yield* Effect.scoped(prepareTheMachine({ programs, machine: 'box', target: 'me@box', services: ['nginx.service'] })).pipe(Effect.flip)

          assert.instanceOf(failed, ApprovedCommandFailure)
          assert.include(failed.message, absent)
          assert.include(failed.message, 'mac')
          assert.include(failed.hint, 'approved-command')
          assert.include(failed.hint, 'source checkout')
          assert.isFalse(yield* fs.exists(programs.data))
        }),
      ),
    20_000,
  )
})

/** A server started outside a login shell often has a `PATH` without Nix, while Nix is where its installer put it. */
describe('a program this plugin looks for', () => {
  it.live(
    'is the one on PATH first, then the one in its standard folder, then none',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          yield* fs.makeDirectory(dir.path('on-path'))
          yield* fs.makeDirectory(dir.path('standard'))
          const onPath = yield* script(dir, 'on-path/nix', 'exit 0')
          const standard = yield* script(dir, 'standard/nix', 'exit 0')
          const folders = [dir.path('standard')]

          assert.strictEqual(yield* findProgram(`relative:${dir.path('on-path')}`, 'nix', folders), onPath)
          assert.strictEqual(yield* findProgram(dir.path('empty'), 'nix', folders), standard)
          assert.strictEqual(yield* findProgram(undefined, 'nix', folders), standard)
          assert.isNull(yield* findProgram(dir.path('empty'), 'nix'))
        }),
      ),
    20_000,
  )

  it.live(
    'is Nix where its installer puts it, for a server whose PATH lacks it',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const host = yield* Host
          const standard = '/nix/var/nix/profiles/default/bin/nix'

          const programs = yield* installationPrograms.pipe(
            Effect.provideService(Host, { ...host, env: Effect.succeed({ PATH: dir.path('empty') }) }),
            Effect.provideService(RuntimeConfig, {
              home: dir.root,
              project: null,
              participant: { id: 'owner', kind: 'human' },
              dataDir: dir.path('data'),
              sqlite: dir.path('data/none.sqlite'),
              approvals: { mode: 'ask' },
              // SAFETY: the lookup reads the fields of the shared shape alone; the runtime's own sections stay away.
            } as typeof RuntimeConfig.Service),
          )

          assert.isNull(programs.go)
          assert.strictEqual(programs.nix, (yield* fs.exists(standard)) ? standard : null)
        }),
      ),
    20_000,
  )
})

describe('the folder of the approval window', () => {
  it.live(
    'is below the person’s home, not below the installation’s folder: status sees the key there and remove leaves nothing',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const host = yield* Host
          // Where macOS gives the window its folder (`mac/SupportFiles.swift`), written out here on purpose.
          const support = dir.path('person/Library/Application Support/NOTREcode approved command')
          const key = `${support}/key.blob`
          yield* fs.makeDirectory(support, { recursive: true })
          yield* fs.writeFileString(key, 'key')
          yield* fs.writeFileString(`${support}/installation`, `${dir.path('installation/data/approved-command')}\n`)
          yield* fs.makeDirectory(dir.path('installation/data/approved-command'), { recursive: true })
          yield* script(dir, 'installation/data/approved-command/approve-command', `[ "$1" = remove ] && rm ${word(key)}`)
          const programs = yield* installationPrograms.pipe(
            Effect.provideService(Host, {
              ...host,
              platform: 'darwin',
              env: Effect.succeed({ HOME: dir.path('person'), PATH: dir.path('empty') }),
            }),
            Effect.provideService(RuntimeConfig, {
              home: dir.path('installation'),
              project: null,
              participant: { id: 'owner', kind: 'human' },
              dataDir: dir.path('installation/data'),
              sqlite: dir.path('installation/data/none.sqlite'),
              approvals: { mode: 'ask' },
              // SAFETY: the lookup reads the fields of the shared shape alone; the runtime's own sections stay away.
            } as typeof RuntimeConfig.Service),
          )
          const writes = yield* Ref.make<ReadonlyArray<ConfigWrite>>([])
          const kernel = yield* boot({ dir, programs, machines: { box: { ssh: 'me@box' } }, writes })

          const before = yield* kernel.invoke(statusOf, {})
          assert.isTrue(before.keyMade)
          assert.notInclude(
            before.missing.map(each => each.part),
            'key',
          )

          const removed = yield* kernel.invoke(removeSetup, { everything: true, confirm: true })
          assert.isTrue(removed.removed)
          assert.isFalse(yield* fs.exists(support))
        }),
      ),
    20_000,
  )
})
