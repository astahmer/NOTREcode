import { Host } from '@notrecode/host'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import type { HotUpdatePatch } from '@notrecode/runtime-contracts/serve-restart'
import { Clock, Config, Duration, Effect, FileSystem, Option, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { makeWebBuildNews } from './web-build-news.ts'

/**
 * `notre serve --hot`, the web half (docs/guide/hot-reload.md): the web UI rebuilt on every save and swapped into the
 * open pages without a reload.
 *
 * A child runs the production web build in watch mode (`apps/web/src/build.ts --watch`) into the directory the server
 * serves (`NOTRECODE_WEB_DIST`, else `apps/web/dist`, as the web-app reads it). Each completed build refreshes the kernel's
 * generation: the web-app re-reads its assets per generation, and a page that sees a generation after its first checks
 * the served build (`apps/web/src/web/build-skew.ts`) and swaps the views that changed, or offers Reload when the shell
 * did. Only a checkout has the build script; a bundle reports that and serves what it embedded. Runs, and owns the
 * child, until it is interrupted.
 */
/**
 * The watch child's old space, about twice the ~360 MB it keeps live after a GC. V8's default (~4.3 GB on a 24 GB M4)
 * let each rebuild's garbage pile up to a 3.1 GB RSS before a collection (breaker W-B2, verification/bench/hmr/README.md).
 */
const watchHeapMb = 768

/** The arguments the watch child runs with, after the Node executable. */
export const webWatchArgs = (input: { readonly script: string; readonly outDir: string }) => [
  `--max-old-space-size=${watchHeapMb}`,
  input.script,
  '--watch',
  '--out-dir',
  input.outDir,
]

export const watchHotWeb = (options: {
  readonly kernel: KernelShape
  readonly report: (line: string) => Effect.Effect<void>
  /** Where the rebuild stands and its last change, for the open pages (`serve.hot`). */
  readonly update: (next: HotUpdatePatch) => Effect.Effect<void>
  /** Records the web sources this watcher rebuilds so a land can tell whether hot covers it. */
  readonly cover: (input: { readonly directories: ReadonlyArray<string>; readonly sourceFiles: boolean }) => Effect.Effect<void>
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const host = yield* Host
    const script = yield* path.fromFileUrl(new URL('../../web/src/build.ts', import.meta.url))
    if (!(yield* fs.exists(script))) return yield* options.report('hot: this build has no web UI sources; web edits need a new build and notre serve --restart')
    const override = yield* Config.option(Config.String('NOTRECODE_WEB_DIST'))
    const outDir = Option.isSome(override) ? override.value : yield* path.fromFileUrl(new URL('../../web/dist', import.meta.url))
    // The runtime checks the types of these saves (`hot-plugins.ts`); this watcher rebuilds them.
    const root = path.resolve(path.dirname(script), '..', '..', '..')
    const webSources = path.join(root, 'apps', 'web', 'src')
    if (yield* fs.exists(webSources)) yield* options.cover({ directories: [webSources], sourceFiles: false })
    yield* options.report(`hot: rebuilding the web UI into ${outDir} on every save`)
    const news = yield* makeWebBuildNews(options)
    /** One watch child, from its spawn until it exits: says how it ended. */
    const watchOnce = Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(host.execPath, webWatchArgs({ script, outDir }), {
          cwd: path.dirname(path.dirname(script)),
          extendEnv: true,
          // A pipe this server never writes or ends: the watcher exits when it closes, which is when this process is gone.
          stdin: { stream: Stream.never },
          stdout: 'pipe',
          stderr: 'pipe',
        }),
      )
      // The child is waited for, not only signalled: a watcher still flushing its compile cache after its server exited is
      // a process that outlived its owner (golden rule 13), and its last writes land in a home being removed.
      yield* Effect.addFinalizer(() =>
        child.kill({ forceKillAfter: '5 seconds' }).pipe(Effect.andThen(child.exitCode), Effect.timeout('10 seconds'), Effect.ignore),
      )
      yield* child.stderr.pipe(Stream.runDrain, Effect.forkScoped)
      yield* child.stdout.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.runForEach(line => {
          if (line === 'web build started') return news.started
          if (line.startsWith('web build failed:'))
            return news.failed({
              problem: `${line}; the open pages keep the build they have`,
              shown: line.slice('web build failed: '.length),
              hint: 'Fix the file the line names and save it: the next build that completes is swapped into the open pages.',
            })
          if (!line.startsWith('web build ready')) return Effect.void

          return news.ready({ line: `${line} ms, the open pages swap the views that changed`, millis: line.slice('web build ready '.length).trim() })
        }),
        Effect.withSpan('web build watch'),
      )
      return yield* child.exitCode.pipe(
        Effect.map(code => `code ${code}`),
        Effect.catch(error => Effect.succeed(error.message)),
      )
    }).pipe(Effect.scoped)
    // Breaker W-A (round 5): a child the OOM killer took ended this stream with no line, and every later save built nothing.
    // A child that keeps dying soon after it starts waits longer each time, up to a minute.
    let quickDeaths = 0
    while (true) {
      const started = yield* Clock.currentTimeMillis
      const ended = yield* watchOnce
      quickDeaths = (yield* Clock.currentTimeMillis) - started < 60_000 ? quickDeaths + 1 : 0
      const waitSeconds = Math.min(60, 2 ** quickDeaths)
      yield* news.failed({
        problem: `the web watch exited (${ended}); it restarts in ${waitSeconds} s and builds the saves it missed`,
        shown: `the web watch exited (${ended}); it restarts in ${waitSeconds} s`,
        hint: 'Nothing to do unless it keeps exiting; then read the server log for the watch child and restart notre serve --hot.',
      })
      yield* Effect.sleep(Duration.seconds(waitSeconds))
    }
  }).pipe(
    Effect.catch(error => options.report(`hot: the web UI is not rebuilt on save (${error.message}); restart notre serve --hot`)),
    Effect.scoped,
  )
