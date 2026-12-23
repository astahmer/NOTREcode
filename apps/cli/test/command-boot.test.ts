import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { runtimeInfo } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, Stdio, Stream, Terminal } from 'effect'
import { commandBuiltins, invokedCommand } from '../src/exposed/command-boot.ts'
import { exposedManifest } from '../src/exposed/manifest.ts'
import { stdioOutput } from '../src/output.ts'
import type { Capability } from '../src/profile.ts'
import { type CliRequirements, withCliRuntime } from '../src/runtime.ts'

describe('the boot set a hand-written command derives', () => {
  it.live('names the entries its operations need, and refuses when it is unsure', () =>
    onScratch(() =>
      Effect.gen(function* () {
        const derived = (command: ReadonlyArray<string>) => commandBuiltins({ command, bundled: true })
        for (const command of [
          ['config', 'get'],
          ['threads', 'show'],
          ['skills', 'show'],
        ]) {
          const only = yield* derived(command)
          assert.isTrue(Option.isSome(only), `notre ${command.join(' ')} derives a boot set`)
          assert.includeMembers([...Option.getOrThrow(only)], ['runs', 'plugin-manager'])
        }
        for (const command of [
          ['config', 'set'],
          ['config', 'unset'],
          ['config', 'undo'],
        ])
          assert.isTrue(Option.isNone(yield* derived(command)), `notre ${command.join(' ')} is a write nobody compared: it boots every built-in`)
        // `runtime.info` describes what booted, so a narrowed boot would print a different list: never narrow it.
        assert.isTrue(Option.isNone(yield* derived(['status'])), 'status reads the booted set')
        // A write whose plan reaches an entry nobody can bound (a keyed secret store), a row that names no operation, and
        // from sources the snapshot is the last build's: all three boot everything.
        assert.isTrue(Option.isNone(yield* derived(['secrets', 'set'])), 'a write into a keyed store boots everything')
        assert.isTrue(Option.isNone(yield* derived(['threads', 'list'])), 'a generated command derives its own set')
        assert.isTrue(Option.isNone(yield* derived(['ops', 'run'])), 'a command that names no operation of its own never narrows')
        assert.isTrue(Option.isNone(yield* derived(['not-a-command'])), 'an unknown command narrows nothing')
        assert.isTrue(Option.isNone(yield* commandBuiltins({ command: ['config', 'get'], bundled: false })), 'a source checkout never narrows')
      }),
    ),
  )

  it.live(
    'a config that names a plugin narrows on no snapshot set: on nothing until a current manifest records its own',
    () =>
      onScratch(dirs =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          // The write `notre config set tracing.…` or `notre plugins enable tracing` makes: the plugin may now sit in any plan.
          yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin: { tracing: { enabled: true } } } }))
          assert.isTrue(
            Option.isNone(yield* commandBuiltins({ command: ['config', 'get'], bundled: true })),
            'the snapshot was read for a default installation: with no current manifest the command boots every built-in',
          )
          // A full boot writes this installation's manifest, as the next generated command does: its set is the one used.
          const written = yield* withCliRuntime(({ kernel }) => exposedManifest.write(kernel))
          const recorded = written.find(each => each.operation === 'config.get')?.builtins
          assert.isDefined(recorded, 'config.get derives a set on this installation too')
          assert.deepStrictEqual(Option.getOrUndefined(yield* commandBuiltins({ command: ['config', 'get'], bundled: true })), recorded)
          // The next config write makes it stale again: nothing is trusted until a boot rewrites it.
          yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin: { tracing: { enabled: true, config: {} } } } }))
          assert.isTrue(Option.isNone(yield* commandBuiltins({ command: ['config', 'get'], bundled: true })), 'a stale manifest names no set')
        }),
      ),
    60_000,
  )

  it.effect('an operation has a boot set only when its narrowed call was compared with the full one', () =>
    Effect.gen(function* () {
      const { builtinOperations } = yield* Effect.promise(() => import('../src/exposed/builtin-operations.gen.ts'))
      const narrowed = builtinOperations.filter(each => each.builtins !== undefined)
      assert.include(
        narrowed.map(each => each.operation),
        'threads.list',
        'a compared read has its set',
      )
      // It answered without the accounts plugin, so every provider that needs a key read as unavailable (2026-12-23).
      assert.notInclude(
        narrowed.map(each => each.operation),
        'models.providers',
        'a read nobody compared boots every built-in',
      )
      assert.deepStrictEqual(
        narrowed.filter(each => each.kind === 'mutation').map(each => each.operation),
        [],
        'no write was compared, so none narrows',
      )
    }),
  )

  it.effect('sending mail boots every built-in on a default installation', () =>
    Effect.gen(function* () {
      // `notre agents send … --via peer` said "Enable federation" with federation on: the shipped set had left it out.
      const { builtinOperations } = yield* Effect.promise(() => import('../src/exposed/builtin-operations.gen.ts'))
      const row = builtinOperations.find(each => each.operation === 'agents.send')
      assert.isDefined(row, 'agents.send is exposed')
      assert.isUndefined(row?.builtins, 'a peer is reached through federation, and a woken agent may call any plugin')
    }),
  )

  it.live(
    'an operation that calls other plugins by id boots the plugins its contract names, or every built-in when it names none',
    () =>
      onScratch(dirs =>
        Effect.gen(function* () {
          // On the 2026-12-21 side servers the narrowed boot held one plugin and lost what it calls by id: `notre inbox
          // email set-address` stopped on "config.set is not registered" (M51), the bundled test mail never printed the
          // router's answer, and the owner's `notre multiplayer exposure` came back empty with every source "not loaded"
          // (M56). `notre sessions search` said "no sessions matched" for a thread that existed (2026-12-23). Each contract
          // declares `callsOthersById`: the row of one that names them holds their plugins, and one that says `true` no set.
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const relay = { smtp: { host: '127.0.0.1', port: 2525, security: 'none' }, from: 'notre@home.test', recipients: { local: 'me@home.test' } }
          yield* fs.writeFileString(
            path.join(dirs.home, 'config.json'),
            JSON.stringify({
              sharing: true,
              profile: { default: 'team' },
              // The plugins a contract below names are on, so each name is found and its plugin is expected in the set.
              plugins: {
                builtin: { inbox: { config: { email: relay } }, policies: { enabled: true }, 'share-links': { enabled: true }, tunnel: { enabled: true } },
              },
            }),
          )
          const written = yield* withCliRuntime(({ kernel }) => exposedManifest.write(kernel))
          const setOf = (operation: string) => {
            const row = written.find(each => each.operation === operation)
            assert.isDefined(row, `${operation} is exposed on this installation`)
            return row?.builtins
          }
          // The last five gather from whatever is registered, so a plugin left out is no missing name: the card list came back
          // empty and the feature map read our own features as absent (all 268 narrowed reads compared, 2026-12-23).
          for (const operation of [
            'inbox.email.setAddress',
            'inbox.email.test',
            'multiplayer.revoke',
            'multiplayer.revokeAll',
            'threads.replay',
            'ui.contextCards',
            'ui.statusItems',
            'watchtower.diff',
            'watchtower.featuremap',
          ])
            assert.isUndefined(setOf(operation), `${operation} cannot name what it calls and must not narrow`)
          const named: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
            ['multiplayer.exposure', ['multiplayer', 'config', 'invites', 'members', 'participants', 'share-links', 'threads', 'tunnel', 'web-auth']],
            ['multiplayer.status', ['multiplayer', 'config', 'invites', 'members', 'participants', 'share-links', 'threads', 'tunnel', 'web-auth']],
            ['multiplayer.summary', ['multiplayer', 'config', 'invites', 'members', 'share-links', 'web-auth']],
            ['reviews.threadDiff', ['reviews', 'workspace']],
            ['sessions.search', ['sessions', 'ai-accounts', 'threads']],
            ['sessions.settings.preview', ['sessions', 'config', 'mcp', 'models', 'policies']],
            ['sessions.show', ['sessions', 'threads']],
            ['sessions.sources', ['sessions', 'ai-accounts']],
            ['skills.diff', ['skills', 'workspace']],
            ['skills.history', ['skills', 'workspace']],
          ]
          for (const [operation, plugins] of named) {
            const builtins = setOf(operation)
            // No set is right too, only slower: a plugin it names may be one no set can bound.
            if (builtins !== undefined) assert.includeMembers([...builtins], [...plugins], `${operation} boots what it names`)
          }
          // A name no contract declares would be ignored as a plugin that is off, and the command would answer with less.
          const operations = yield* withCliRuntime(({ kernel }) => kernel.operations)
          const declared = new Set(operations.map(operation => operation.id))
          const unknown = operations.flatMap(operation => {
            const calls = operation.callsOthersById
            return calls === undefined || calls === true ? [] : calls.filter(id => !declared.has(id)).map(id => `${operation.id} names ${id}`)
          })
          assert.deepStrictEqual(unknown, [], 'callsOthersById names an operation no contract declares')
          // `accounts.rank` is a seam, so it opens the accounts plugin to writes only: these loaded every built-in before.
          for (const operation of ['accounts.list', 'sessions.search', 'sessions.show', 'sessions.sources'])
            assert.isDefined(setOf(operation), `${operation} is a read and starts only the plugins it names`)
          assert.isUndefined(setOf('accounts.add'), 'a write boots every entry')
        }),
      ),
    60_000,
  )

  it.effect('the workstream history command boots its own plan, and a read that fans out over seams still boots everything', () =>
    Effect.gen(function* () {
      // The 6.5 s `notre workstream history` of 2026-12-12 was its read, not its boot: the command's boot set is its plan,
      // and a row that widens it (an unbounded entry, no recorded set) makes the boot pay for 66-80 plugins again. The
      // tracker seam (`workstream.backend.apply`) is a `seam`, so it cannot widen a read: a query never reaches one.
      const { builtinOperations } = yield* Effect.promise(() => import('../src/exposed/builtin-operations.gen.ts'))
      const row = builtinOperations.find(each => each.operation === 'workstream.history')
      assert.isDefined(row, 'workstream.history is exposed')
      assert.deepStrictEqual([...(row.builtins ?? [])].toSorted(), ['plugin-manager', 'runs', 'workstream'])
      // A read that reports `kinds it could not read` fans out over the seam implementations other plugins register: a
      // narrowed boot would report every contributor it left out as unavailable, so it never narrows.
      for (const operation of ['leftovers.list', 'activity.list']) {
        const fanned = builtinOperations.find(each => each.operation === operation)
        assert.isDefined(fanned, `${operation} is exposed`)
        assert.isUndefined(fanned.builtins, `${operation} fans out over seams and must not narrow`)
      }
      // A write into a keyed store still boots everything: only a read pays nothing for a seam.
      const write = builtinOperations.find(each => each.operation === 'secrets.set')
      assert.isDefined(write, 'secrets.set is exposed')
      assert.isUndefined(write.builtins, 'a write through a seam backend keeps booting every entry')
    }),
  )

  it('reads the command from argv, and never from a flag or its value', () => {
    assert.deepStrictEqual(invokedCommand(['config', 'get', '--json']), ['config', 'get'])
    assert.deepStrictEqual(invokedCommand(['status', '--remote']), ['status'])
    assert.deepStrictEqual(invokedCommand(['--help']), [])
    assert.deepStrictEqual(invokedCommand(['-p', 'summarize this']), [])
    assert.deepStrictEqual(invokedCommand([]), [])
  })
})

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-command-boot-' })
  const dirs = { home: path.join(root, 'home'), project: path.join(root, 'project') }
  yield* fs.makeDirectory(dirs.home, { recursive: true })
  yield* fs.makeDirectory(dirs.project, { recursive: true })

  return dirs
})

/** `test` on a scratch home and project: the derivation reads the installation's config and manifest. */
const onScratch = (test: (dirs: { readonly home: string; readonly project: string }) => Effect.Effect<void, unknown, CliRequirements>) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    yield* test(dirs).pipe(Effect.provide(environment(dirs)))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const environment = (dirs: { readonly home: string; readonly project: string }) =>
  Layer.mergeAll(
    NodeServices.layer,
    ConfigProvider.layer(
      ConfigProvider.fromEnv({ env: { HOME: dirs.home, NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project, NOTRECODE_SHARED_SERVER: 'off' } }),
    ),
    stdioOutput.pipe(Layer.provideMerge(Stdio.layerTest({ stdin: Stream.empty }))),
    Layer.succeed(
      Terminal.Terminal,
      Terminal.make({
        columns: Effect.succeed(80),
        rows: Effect.succeed(24),
        size: Effect.die('not a terminal'),
        readInput: Effect.die('not a terminal'),
        readLine: Effect.die('not a terminal'),
        display: () => Effect.void,
      }),
    ),
  )

interface Case {
  readonly command: ReadonlyArray<string>
  readonly operation: string
  readonly capabilities: ReadonlyArray<Capability>
}

/** The same call, once on every enabled entry and once on the entries the command's row names. */
const compared = (options: Case) =>
  Effect.gen(function* () {
    const only = Option.getOrThrow(yield* commandBuiltins({ command: options.command, bundled: true }))

    const capabilities = options.capabilities
    const call = ({ kernel }: { readonly kernel: KernelShape }) => kernel.invokeEncoded(options.operation, {})
    const ids = ({ kernel }: { readonly kernel: KernelShape }) => Effect.map(kernel.invoke(runtimeInfo, {}), info => info.plugins.builtin)
    return {
      only,
      full: yield* withCliRuntime(call, { capabilities }),
      narrowed: yield* withCliRuntime(call, { capabilities, onlyBuiltins: only }),
      fullIds: yield* withCliRuntime(ids, { capabilities }),
      narrowedIds: yield* withCliRuntime(ids, { capabilities, onlyBuiltins: only }),
    }
  })

describe('a narrowed hand-written boot answers like the full one', () => {
  // Two boots per case (the full one and the narrowed one), each opening the scratch home's SQLite file.
  const live = (name: string, test: () => Effect.Effect<void, unknown, CliRequirements>) =>
    it.live(
      name,
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* test().pipe(Effect.provide(environment(dirs)))
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      60_000,
    )

  live('config get and config diff print what the full boot prints', () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<Case> = [
        { command: ['config', 'get'], operation: 'config.get', capabilities: ['config'] },
        { command: ['config', 'diff'], operation: 'config.diff', capabilities: ['config'] },
      ]
      for (const each of cases) {
        const result = yield* compared(each)
        assert.deepStrictEqual(result.narrowed, result.full, `notre ${each.command.join(' ')} answers the same`)
        assert.isBelow(result.narrowedIds.length, result.fullIds.length, `notre ${each.command.join(' ')} boots fewer built-ins`)
        // Every entry its row derived is up; the boot may add one a derived entry requires.
        for (const id of result.only) assert.include(result.narrowedIds, id, `${id} was derived but not booted`)
      }
    }),
  )
})
