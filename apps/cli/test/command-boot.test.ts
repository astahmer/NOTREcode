import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { runtimeInfo } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, Schema, Stdio, Stream, Terminal } from 'effect'
import { commandBuiltins, invokedCommand } from '../src/exposed/command-boot.ts'
import { exposedManifest } from '../src/exposed/manifest.ts'
import { knownWidened, unlessWidened } from '../src/exposed/widened.ts'
import { stdioOutput } from '../src/output.ts'
import type { Capability } from '../src/profile.ts'
import { type CliRequirements, withCliRuntime } from '../src/runtime.ts'

describe('the boot set a hand-written command derives', () => {
  it.live('names the entries its operations need, and refuses when it is unsure', () =>
    onScratch(() =>
      Effect.gen(function* () {
        const derived = (command: ReadonlyArray<string>) => commandBuiltins({ command, bundled: true })
        for (const command of [['config', 'get'], ['usage'], ['skills', 'show']]) {
          const only = yield* derived(command)
          assert.isTrue(Option.isSome(only), `notre ${command.join(' ')} derives a boot set`)
          assert.includeMembers([...Option.getOrThrow(only)], ['runs', 'plugin-manager'])
        }
        // A write derives its set from its plan like a read: `config set` boots the settings registry, the guard and the
        // timing wrapper its plan names, and nothing else. Nobody lists it by hand.
        const { builtinOperations } = yield* Effect.promise(() => import('../src/exposed/builtin-operations.gen.ts'))
        const planned = builtinOperations.find(each => each.operation === 'config.set')?.builtins
        assert.includeMembers([...(planned ?? [])], ['config', 'plugin-manager', 'runs'])
        for (const command of [
          ['config', 'set'],
          ['config', 'unset'],
          ['config', 'undo'],
        ])
          assert.deepStrictEqual(Option.getOrUndefined(yield* derived(command)), planned, `notre ${command.join(' ')} boots config.set's plan`)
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

  it.effect('every operation listed as needing more than its plan is one this build exposes with a derived set', () =>
    Effect.gen(function* () {
      // A call that missed after its write began is recorded per installation; one seen in the field moves to `knownWidened`.
      const { builtinOperations, builtinPlacements } = yield* Effect.promise(() => import('../src/exposed/builtin-operations.gen.ts'))
      // An operation a built-in serves only once its config names it (the email relay's `inbox.email.*`) is in no
      // default snapshot: the built-in that declares it is what this build still ships.
      const declared = (operation: string) =>
        builtinPlacements.some(entry =>
          entry.operations.some(prefix => (prefix.endsWith('.*') ? operation.startsWith(prefix.slice(0, -1)) : prefix === operation)),
        )
      for (const operation of knownWidened) {
        const row = builtinOperations.find(each => each.operation === operation)
        assert.isTrue(row === undefined ? declared(operation) : row.builtins !== undefined, `${operation} derives no set any more: drop it from knownWidened`)
      }
    }),
  )

  it.live('`notre inbox email set-address` boots every built-in: it writes the address through config.set, outside its plan', () =>
    onScratch(() =>
      Effect.gen(function* () {
        // On the 2026-12-21 side server the narrowed boot loaded the email plugin without the config plugin, and the
        // command stopped with "config.set is not registered in this generation" instead of saving the address.
        const narrowed = Option.some(['inbox', 'plugin-manager', 'runs'])
        assert.isTrue(Option.isNone(yield* unlessWidened({ operations: ['inbox.email.setAddress'], only: narrowed })))
        assert.isTrue(Option.isSome(yield* unlessWidened({ operations: ['inbox.email.status'], only: narrowed })), 'a read of the status still narrows')
      }),
    ),
  )

  it.live('`notre inbox email test` boots every built-in: the rules it reports are the router, outside its plan (M56)', () =>
    onScratch(() =>
      Effect.gen(function* () {
        // M51's side proof: from the bundle the narrowed boot left notification-routing out, so the test mail went and the
        // line "your rules for email now" never printed; through the serve (`--remote`) it did.
        const narrowed = Option.some(['inbox', 'plugin-manager', 'runs'])
        assert.isTrue(Option.isNone(yield* unlessWidened({ operations: ['inbox.email.test'], only: narrowed })))
      }),
    ),
  )

  it.live('`notre multiplayer` boots every built-in: its list reads share-links, invites and members by id (M56)', () =>
    onScratch(() =>
      Effect.gen(function* () {
        // M56's side proof: from the bundle the narrowed boot held multiplayer alone, so the owner's list came back empty
        // with every source "not loaded" while the serve listed them. Its plan cannot see the plugins it calls by id.
        const narrowed = Option.some(['multiplayer', 'plugin-manager', 'runs'])
        for (const operation of ['multiplayer.status', 'multiplayer.exposure', 'multiplayer.revoke', 'multiplayer.revokeAll', 'multiplayer.summary'])
          assert.isTrue(Option.isNone(yield* unlessWidened({ operations: [operation], only: narrowed })), operation)
      }),
    ),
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

  live('config set writes on the boot its plan derives, and boots fewer built-ins', () =>
    Effect.gen(function* () {
      const only = Option.getOrThrow(yield* commandBuiltins({ command: ['config', 'set'], bundled: true }))
      const ids = ({ kernel }: { readonly kernel: KernelShape }) => Effect.map(kernel.invoke(runtimeInfo, {}), info => info.plugins.builtin)
      const set = Schema.decodeUnknownSync(Schema.Struct({ key: Schema.String, value: Schema.Json, scope: Schema.String, restartRequired: Schema.Boolean }))
      const settings = Schema.decodeUnknownSync(Schema.Struct({ settings: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Json })) }))
      const written = set(
        yield* withCliRuntime(({ kernel }) => kernel.invokeEncoded('config.set', { key: 'runs.pollIntervalMillis', value: 1500 }), {
          capabilities: ['config'],
          onlyBuiltins: only,
        }),
      )
      assert.deepStrictEqual(
        { key: written.key, value: written.value, scope: written.scope, restartRequired: written.restartRequired },
        { key: 'runs.pollIntervalMillis', value: 1500, scope: 'installation', restartRequired: false },
      )
      const read = settings(
        yield* withCliRuntime(({ kernel }) => kernel.invokeEncoded('config.get', { key: 'runs.pollIntervalMillis' }), {
          capabilities: ['config'],
          onlyBuiltins: only,
        }),
      )
      assert.deepStrictEqual(
        read.settings.map(({ key, value }) => ({ key, value })),
        [{ key: 'runs.pollIntervalMillis', value: 1500 }],
      )
      const narrowedIds = yield* withCliRuntime(ids, { capabilities: ['config'], onlyBuiltins: only })
      assert.isBelow(narrowedIds.length, (yield* withCliRuntime(ids, { capabilities: ['config'] })).length, 'the derived boot boots fewer built-ins')
      for (const id of only) assert.include(narrowedIds, id, `${id} was derived but not booted`)
    }),
  )

  live('config get and review list print what the full boot prints', () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<Case> = [
        { command: ['config', 'get'], operation: 'config.get', capabilities: ['config'] },
        { command: ['review', 'list'], operation: 'reviews.list', capabilities: [] },
      ]
      for (const each of cases) {
        const result = yield* compared(each)
        assert.deepStrictEqual(result.narrowed, result.full, `notre ${each.command.join(' ')} answers the same`)
        assert.isBelow(result.narrowedIds.length, result.fullIds.length, `notre ${each.command.join(' ')} boots fewer built-ins`)
        // Every entry its row derived is up; the boot may add one a derived entry requires (`reviews` requires `threads`).
        for (const id of result.only) assert.include(result.narrowedIds, id, `${id} was derived but not booted`)
      }
    }),
  )
})
