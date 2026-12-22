import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type Plugin } from '@notrecode/kernel/plugin'
import { Effect, FileSystem, Layer, Option, Path, PubSub } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { makePluginHost, type PluginHostOptions, type ReloadOutcome } from '../src/index.ts'
import { basePlugin } from './fixtures.ts'

export const platform = Layer.mergeAll(NodeServices.layer, Digest.layerWebCrypto)

export interface Version {
  readonly id?: string
  /** Declared version; the plugin implements `demo.greet` with it. */
  readonly greeting?: string
  readonly delayMillis?: number
  readonly tick?: string
  /** `demo.greet` throws: a bug, not a typed failure. */
  readonly broken?: boolean
  /** `demo.explode` throws. */
  readonly bomb?: boolean
  /** A pass-through `around` on `demo.explode` and `demo.crash`. */
  readonly around?: boolean
  /** `demo.born` answers a token drawn when the module was imported. */
  readonly born?: boolean
  readonly check?: { readonly fail: string } | { readonly gate: string }
  readonly setupFails?: boolean
  /** Imports `./helper.ts` from its own directory, for its side effects. */
  readonly helper?: boolean
  /**
   * Greets with the value `./helper.ts` exports, so editing that file alone changes what the plugin answers: the case
   * `plugins.imports: 'closure'` serves and the plain loader cannot.
   */
  readonly fromHelper?: boolean
  /** Where `fromHelper` imports the helper from, relative to the plugin file. Default `./helper.ts`. */
  readonly helperAt?: string
  /** What the file exports as `notificationKinds`, for a host given `declarations`. */
  readonly declares?: string
}

const pluginSource = (version: Version) => {
  const contributions = [
    version.greeting === undefined || version.fromHelper === true
      ? ''
      : `contribute(greet).impl({
      name: 'custom',
      run: input => ${version.broken ? `Effect.sync(() => { throw new Error('bug in ${version.greeting}') })` : `Effect.as(Effect.sleep('${version.delayMillis ?? 0} millis'), '${version.greeting} ' + input.name)`},
    }),
    contribute(ticker).finalize({ name: 'label', map: value => Effect.succeed(value + ' (${version.tick ?? version.greeting})') }),`,
    version.bomb ? `contribute(explode).impl({ name: 'bomb', run: () => Effect.sync(() => { throw new Error('boom') }) }),` : '',
    version.around
      ? `contribute(explode).around({ name: 'pass', wrap: next => input => next(input) }),
    contribute(crash).around({ name: 'pass', wrap: next => input => next(input) }),`
      : '',
    version.fromHelper === true ? `contribute(greet).impl({ name: 'helper', run: input => Effect.succeed(helperGreeting + ' ' + input.name) }),` : '',
    version.born ? `contribute(born).impl({ name: 'born', run: () => Effect.succeed(token) }),` : '',
  ].join('\n    ')
  const check =
    version.check === undefined
      ? ''
      : 'fail' in version.check
        ? `export const check = Effect.fail('${version.check.fail}')`
        : `export const check = gate('${version.check.gate}')`
  return `
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect } from 'effect'
import { born, crash, explode, gate, greet, ticker } from '../../../test/fixtures.ts'
${version.helper ? "import './helper.ts'" : ''}
${version.fromHelper === true ? `import { helperGreeting } from '${version.helperAt ?? './helper.ts'}'` : ''}

const token = Math.random()
${check}
${version.declares === undefined ? '' : `export const notificationKinds = ${JSON.stringify(version.declares)}`}

export default definePlugin({
  id: '${version.id ?? 'greeter'}',
  version: '${version.greeting ?? '1.0.0'}',
  setup: ${version.setupFails ? "Effect.fail('setup exploded')" : `Effect.succeed([\n    ${contributions}\n  ])`},
})
`
}

/** Two plugin sources inside the package (so plugin imports resolve) plus a history directory, fresh per test. */
export const workspace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const runtime = path.join(import.meta.dirname, '..', '.runtime')
  yield* fs.makeDirectory(runtime, { recursive: true })
  const root = yield* fs.makeTempDirectory({ directory: runtime })
  const sources = [
    { name: 'installation', directory: path.join(root, 'installation') },
    { name: 'project', directory: path.join(root, 'project') },
  ]
  yield* Effect.forEach(sources, source => fs.makeDirectory(source.directory, { recursive: true }), { discard: true })
  yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(root, { recursive: true })))

  const fileOf = (source: 'installation' | 'project', name: string) => path.join(root, source, name)
  const write = (source: 'installation' | 'project', name: string, version: Version) => fs.writeFileString(fileOf(source, name), pluginSource(version))
  const read = (source: 'installation' | 'project', name: string) => fs.readFileString(fileOf(source, name))
  const remove = (source: 'installation' | 'project', name: string) => fs.remove(fileOf(source, name))
  const history = path.join(root, 'history')
  /** A fresh kernel and host over these directories: what a process start does. */
  const boot = (
    options: Partial<Omit<PluginHostOptions, 'kernel' | 'sources' | 'historyDirectory' | 'base'>> & { readonly base?: ReadonlyArray<Plugin> } = {},
  ) =>
    Effect.gen(function* () {
      const base = options.base ?? [basePlugin]
      const kernel = yield* makeKernel(base)
      const host = yield* makePluginHost({ kernel, sources, historyDirectory: history, ...options, base })

      return { kernel, host }
    })
  return { write, read, remove, fileOf, boot }
})

/**
 * The next outcome that changed something, after `edit` landed. The subscription is made before the edit (the caller's
 * `host.subscribe`), so an outcome published while the edit runs is buffered, not missed. One write is enough because
 * the host reconciles a source the moment the OS arms its watcher (`plugin-host.ts`): this never re-applies the edit,
 * since a retry would hide a lost event behind a second save. Every save can report `Unchanged` first (the arming
 * reload, a save that changed nothing), so the ones that follow are skipped. The bound is the live clock (`it.live`).
 */
export const untilOutcome = <E, R>(edit: Effect.Effect<void, E, R>, outcomes: PubSub.Subscription<ReloadOutcome>) =>
  edit.pipe(
    Effect.andThen(
      Effect.suspend(function loop(): Effect.Effect<ReloadOutcome> {
        return Effect.flatMap(PubSub.take(outcomes), outcome => (outcome._tag === 'Unchanged' ? loop() : Effect.succeed(outcome)))
      }),
    ),
    Effect.timeoutOption('10 seconds'),
    Effect.map(Option.getOrThrowWith(() => new Error('no reload outcome within 10 s of the edit: the watcher missed it'))),
  )

/** Narrows an outcome for assertions, failing the test with the outcome it got instead. */
export const expectTag = <Tag extends ReloadOutcome['_tag']>(outcome: ReloadOutcome, tag: Tag) => {
  const matches = (candidate: ReloadOutcome): candidate is Extract<ReloadOutcome, { readonly _tag: Tag }> => candidate._tag === tag
  return matches(outcome) ? Effect.succeed(outcome) : Effect.die(new Error(`expected ${tag}, got ${JSON.stringify(outcome)}`))
}
