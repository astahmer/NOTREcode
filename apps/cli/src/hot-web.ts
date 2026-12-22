import { Host } from '@notrecode/host'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { startHotTypecheck, watchHotTypecheck } from '@notrecode/runtime/hot-typecheck'
import type { HotUpdatePatch } from '@notrecode/runtime-contracts/serve-restart'
import { Clock, Config, Duration, Effect, FileSystem, Option, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * `notre serve --hot`, the web half (plans/work/true-hmr.md S3): the web UI rebuilt on every save and swapped into the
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
 * let each rebuild's garbage pile up to a 3.1 GB RSS before a collection (breaker W-B2, plans/work/true-hmr.md).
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
    // Web sources are outside the runtime's built-in watch (`hot-plugins.ts`); the CLI checks and rebuilds them on saves.
    const root = path.resolve(path.dirname(script), '..', '..', '..')
    const webSources = path.join(root, 'apps', 'web', 'src')
    if (yield* fs.exists(webSources)) yield* options.cover({ directories: [webSources], sourceFiles: false })
    yield* options.report(`hot: rebuilding the web UI into ${outDir} on every save`)
    /** The failure `notre health list` shows now, answered by the next build that completes. */
    let failing: string | undefined
    // By id: the health plugin may be off, and the CLI imports no plugin's runtime (a missing one is only not recorded).
    const health = (input: {
      readonly source: string
      readonly problem: string
      readonly hint: string
      readonly error?: string
      readonly status?: 'recovered'
    }) => options.kernel.invokeEncoded('health.report', input).pipe(Effect.ignore)
    const typecheck = yield* startHotTypecheck({ root, report: options.report, reportHealth: health })
    if (yield* fs.exists(webSources))
      yield* watchHotTypecheck({ root, directory: webSources, typecheck }).pipe(
        Effect.catch(error => options.report(`hot: apps/web/src type checks stopped (${error.message})`)),
        Effect.forkScoped,
      )
    /** The file a build error names at the start of its line, when it names one. */
    const errorFileOf = (text: string): string | null => {
      const file = (text.split(' ')[0] ?? '').replace(/:\d+:\d+$/u, '')
      return /\.(?:[cm]?[jt]sx?|css|json|html|md)$/u.test(file) ? file : null
    }
    const fail = (input: { readonly problem: string; readonly shown: string; readonly hint: string }) =>
      Effect.gen(function* () {
        // oxlint-disable-next-line antislop/no-passthrough-variable -- snapshot: `failing` is replaced on the next line
        const previous = failing
        failing = input.problem
        const at = yield* Clock.currentTimeMillis
        yield* Effect.all([
          options.report(`hot: ${input.problem}`),
          options.update({
            phase: 'failed',
            problem: input.shown,
            last: { at, kind: 'web', what: 'Web UI', file: errorFileOf(input.shown), result: 'failed', detail: input.shown },
          }),
          previous === undefined || previous === input.problem
            ? Effect.void
            : health({ source: 'hot:web build', problem: previous, hint: 'A later save failed differently.', status: 'recovered' }),
          health({ source: 'hot:web build', problem: input.problem, hint: input.hint }),
        ])
      })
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
          if (line === 'web build started') return options.update({ phase: 'updating', problem: null })
          if (line.startsWith('web build failed:'))
            return fail({
              problem: `${line}; the open pages keep the build they have`,
              shown: line.slice('web build failed: '.length),
              hint: 'Fix the file the line names and save it: the next build that completes is swapped into the open pages.',
            })
          if (!line.startsWith('web build ready')) return Effect.void
          // oxlint-disable-next-line antislop/no-passthrough-variable -- snapshot: `failing` is cleared on the next line
          const answered = failing
          failing = undefined
          const recovered =
            answered === undefined ? Effect.void : health({ source: 'hot:web build', problem: answered, hint: 'A later save built.', status: 'recovered' })
          const millis = line.slice('web build ready '.length).trim()
          return Effect.andThen(recovered, options.kernel.refresh()).pipe(
            Effect.flatMap(() =>
              Effect.gen(function* () {
                const at = yield* Clock.currentTimeMillis
                yield* options.update({
                  phase: 'idle',
                  problem: null,
                  last: { at, kind: 'web', what: 'Web UI', file: null, result: 'built', detail: `${millis} ms` },
                })
                yield* options.report(`hot: ${line} ms, the open pages swap the views that changed`)
              }),
            ),
            Effect.catch(error =>
              Effect.gen(function* () {
                const at = yield* Clock.currentTimeMillis
                yield* options.update({
                  phase: 'failed',
                  problem: `the new build was not served: ${error.message}`,
                  last: { at, kind: 'web', what: 'Web UI', file: null, result: 'failed', detail: error.message },
                })
                yield* options.report(`hot: the new web build was not served: ${error.message}`)
              }),
            ),
          )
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
      yield* fail({
        problem: `the web watch exited (${ended}); it restarts in ${waitSeconds} s and builds the saves it missed`,
        shown: `the web watch exited (${ended}); it restarts in ${waitSeconds} s`,
        hint: 'Nothing to do unless it keeps exiting: then read the server log for the watch child, and restart notre serve --hot.',
      })
      yield* Effect.sleep(Duration.seconds(waitSeconds))
    }
  }).pipe(
    Effect.catch(error => options.report(`hot: the web UI is not rebuilt on save (${error.message}); restart notre serve --hot`)),
    Effect.scoped,
  )
