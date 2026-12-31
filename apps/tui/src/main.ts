#!/usr/bin/env node
import * as NodeChildProcessSpawner from '@effect/platform-node/NodeChildProcessSpawner'
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeStdio from '@effect/platform-node/NodeStdio'
import * as NodeTerminal from '@effect/platform-node/NodeTerminal'
import { Host } from '@notrecode/host'
import type { Connection } from '@notrecode/sdk/client'
import { Console, Deferred, Effect, Layer, Option, Path, Stdio, Stream } from 'effect'
import * as Terminal from 'effect/Terminal'
import { mouseEnabled, parseArguments, type TuiArguments, usage } from './arguments.ts'
import { FirstFrame } from './app/first-frame.ts'
import type { Model } from './app/model.ts'
import type { Frame } from './app/view.ts'
import { processEditor } from './editor.ts'
import { processInput } from './input/stdin.ts'
import { lazyConnection, TuiConnectFailed } from './lazy-connection.ts'
import { installationHomeOf, readFileSettings } from '@notrecode/runtime-contracts/cli-settings'
import { tuiKeymapOf } from './setting.ts'
import { rememberFrames } from './remember-frames.ts'
import { type HotCandidate } from './hot/swap.ts'
import { hotSource } from './hot/vite-source.ts'

/** The local connection's target fields, filled in only for the flags the TUI was given. */
interface LocalTarget {
  home?: string
  project?: string
}

/** A `--url` server that refused the connect: what it refused with, and where its address is written down. */
const remoteUnreachable = (url: string, error: unknown) =>
  new TuiConnectFailed({
    message: `could not open the remote connection to ${url}: ${String(error)}`,
    hint: `Check that \`notre serve\` listens on ${url}: \`notre server status\` prints the address it bound, and \`notre serve\` starts one. Then retry, or run \`notre tui\` without \`--url\` to stay in this process.`,
  })

/** A local runtime that did not boot: the failing step, and the two ways forward (`notre doctor`, or a server that runs). */
const localUnreachable = (error: unknown) =>
  new TuiConnectFailed({
    message: `could not open the local connection: ${String(error)}`,
    hint: 'Run `notre doctor` to see why this installation cannot boot its runtime, or pass `--url` to attach the TUI to a server that already runs.',
  })

const connectionFor = (options: TuiArguments): Connection => {
  const url = options.url
  if (url !== undefined)
    return lazyConnection({
      channel: 'remote',
      load: Effect.tryPromise({
        try: () =>
          import('@notrecode/sdk/client')
            .then(sdk => sdk.connect(url, { token: options.token ?? '', client: { kind: 'tui', name: 'notre tui' } }))
            .then(client => client.effect),
        catch: error => remoteUnreachable(url, error),
      }),
    })
  const local: LocalTarget = {}
  if (options.home !== undefined) local.home = options.home
  if (options.project !== undefined) local.project = options.project
  // The `config` built-in, so Settings › Profile is a palette row and switching applies live here too.
  return lazyConnection({
    channel: 'local',
    load: Effect.tryPromise({
      try: () => import('@notrecode/sdk').then(sdk => sdk.localConnection({ ...local, config: true })),
      catch: error => localUnreachable(error),
    }),
  })
}

const run = Effect.fn('tui run')(function* (options: TuiArguments, env: Readonly<Record<string, string | undefined>>) {
  const ready = yield* Deferred.make<void>()
  const timings: Record<string, number> = {}
  const path = yield* Path.Path
  // One read for the whole `tui` section: `--mouse` wins over `tui.mouse`, and `tui.statusItems` has no flag to win over it.
  const read = Option.getOrUndefined(yield* Effect.option(readFileSettings({ home: installationHomeOf({ env, path, home: options.home }) })))
  const mouse = mouseEnabled({ flag: options.mouse, setting: read?.settings.tui?.mouse, env })
  const statusItems = read?.settings.tui?.statusItems ?? []
  const statusLine = read?.settings.tui?.statusLine ?? null
  const terminalTitle = read?.settings.tui?.terminalTitle ?? null
  const look = read?.settings.tui?.look ?? {}
  const keymap = read === undefined ? [] : yield* tuiKeymapOf(read.settings)
  const vim = read?.settings.tui?.composer?.vim ?? false
  const interfaceMode = read?.settings.cli?.defaultInterface ?? null
  // The first frame comes from the file the previous session left: one file read, then a paint. Nothing has loaded a
  // screen, a transport or a kernel, so the terminal shows the app instead of holding a blank screen.
  // `target` is the server this start connects to: a remote session keeps its rows in its own file, so they never
  // show up as a local start's threads.
  yield* FirstFrame.paint({
    home: options.home,
    env,
    color: options.color,
    mouse,
    target: options.url,
  })
  timings['firstFrameMs'] = performance.now()
  // The loop, its screens and the transport load after that frame: nothing they carry is needed to draw it.
  const connection = connectionFor(options)
  const { runTui } = yield* Effect.promise(() => import('./runtime.ts'))
  const remember = yield* rememberFrames({ home: options.home, env, target: options.url })
  const base = {
    connection,
    color: options.color,
    mouse,
    statusItems,
    statusLine,
    terminalTitle,
    look,
    keymap,
    project: options.project ?? null,
    vim,
    interfaceMode,
    input: processInput,
    editor: processEditor(env),
    onFrame: (frame: Frame, model: Model) =>
      Effect.gen(function* () {
        timings['firstFrameMs'] ??= performance.now()
        if (model.connection === 'connecting') return
        timings['connectedMs'] ??= performance.now()
        yield* Deferred.succeed(ready, undefined)
        yield* remember(frame, model)
      }),
  }
  const draw = (hot: Stream.Stream<HotCandidate> | undefined) => runTui(hot === undefined ? base : { ...base, hot })
  // `--hot` serves this checkout's screen modules: the Vite server lives as long as the loop, so the loop owns the scope.
  const tui =
    options.hot === true
      ? Effect.scoped(
          Effect.gen(function* () {
            const hot = yield* hotSource()
            return yield* draw(hot)
          }),
        ).pipe(Effect.catchTag('HotSourceFailed', failure => Console.error(`${failure.message}\n${failure.hint}`)))
      : draw(undefined)
  if (!options.measure) return yield* tui.pipe(Effect.ensuring(connection.close))
  // `--measure`: start, draw until connected, leave, and report how long each took (verification/bench/startup.ts reads it).
  yield* Effect.raceFirst(tui, Deferred.await(ready)).pipe(Effect.ensuring(connection.close))
  yield* Console.error(JSON.stringify(timings))
})

const program = Effect.gen(function* () {
  const host = yield* Host
  const env = yield* host.env
  const parsed = parseArguments(yield* (yield* Stdio.Stdio).args, env)
  if (parsed._tag === 'Help') return yield* Console.log(usage)
  if (parsed._tag === 'Invalid') {
    yield* Console.error(`${parsed.message}\n\n${usage}`)
    return yield* host.setExitCode(2)
  }
  return yield* run(parsed.options, env)
})

// Esc, Ctrl+C and Ctrl+D are keys the TUI handles, so the terminal's input never ends on them.
const terminalLayer = Layer.effect(
  Terminal.Terminal,
  NodeTerminal.make(() => false),
)
const spawnerLayer = NodeChildProcessSpawner.layer.pipe(Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)))
NodeRuntime.runMain(program.pipe(Effect.provide(Layer.mergeAll(terminalLayer, NodeStdio.layer, NodeFileSystem.layer, NodePath.layer, spawnerLayer))))
