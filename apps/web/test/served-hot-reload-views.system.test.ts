import { assert, describe, it } from '@effect/vitest'
import { chromium } from '@playwright/test'
import { Clock, Effect, FileSystem, Schema, Stream } from 'effect'
import { ChildProcess } from 'effect/process'
import { HotUpdate } from '@notrecode/runtime-contracts/serve-restart'
import {
  HealthEntries,
  checkoutFile,
  composer,
  eventually,
  seen,
  servedHome,
  threadListView,
  hotLayerTimeout,
  webBuildLayer,
} from './served-hot-reload-harness.ts'

const HotInfo = Schema.fromJsonString(Schema.Struct({ hot: Schema.NullOr(HotUpdate) }))

/** A web view edited under `--hot` swaps into the open page, and a broken one is reported (plans/work/true-hmr.md; the shared harness and its checkout lock: `served-hot-reload-harness.ts`). */
describe('notre serve --hot: a web view edit swaps into the open page', () => {
  it.layer(webBuildLayer, { excludeTestServices: true, timeout: hotLayerTimeout })(it => {
    it.effect(
      'a web view edited under --hot swaps into the open page: no reload, the draft, the window and the socket kept, no server reload',
      () =>
        Effect.gen(function* () {
          const view = yield* checkoutFile(threadListView)
          const served = yield* servedHome({ args: ['--hot'], ownWebBuild: true })
          // The server's own build first: the page boots on what the watcher serves, so only the edit can differ.
          yield* eventually(
            Effect.map(served.serve.stderr, text => text.includes('web build ready')),
            '240 seconds',
            served.failure('the first web build of --hot'),
          )
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            instance => Effect.promise(() => instance.close()),
          )
          const page = yield* Effect.promise(() => browser.newPage({ viewport: { width: 1280, height: 800 } }))
          const sockets: Array<{ readonly url: string; closed: boolean }> = []
          page.on('websocket', socket => {
            const entry = { url: socket.url(), closed: false }
            sockets.push(entry)
            socket.on('close', () => (entry.closed = true))
          })
          yield* Effect.promise(() => page.goto(served.serve.url))
          yield* seen(composer(page), 'the composer')
          yield* seen(page.getByText('All threads').first(), 'the thread list')
          yield* seen(page.locator('#hot[data-phase="idle"]'), 'the --hot bolt beside the connection dot')
          const draft = 'a draft typed before the view edit'
          yield* Effect.promise(() => composer(page).fill(draft))
          yield* Effect.promise(() => page.evaluate(() => void (globalThis.window.__hotMarker = 1)))
          let loads = 0
          page.on('load', () => (loads += 1))
          const openBeforeEdit = sockets.filter(socket => !socket.closed)
          const builds = (yield* served.serve.stderr).split('web build ready').length

          const started = yield* Clock.currentTimeMillis
          yield* view.write(view.original.replaceAll("'All threads'", "'Every thread'"))
          yield* seen(page.getByText('Every thread').first(), 'the thread list from the rebuilt view')
          const elapsed = (yield* Clock.currentTimeMillis) - started
          yield* Effect.sync(() => {
            process.stdout.write(`[hmr] --hot view swap (write to rebuilt view drawn): ${elapsed} ms\n`)
          })

          assert.strictEqual(loads, 0, 'the page did not reload')
          assert.strictEqual(yield* Effect.promise(() => page.evaluate(() => globalThis.window.__hotMarker)), 1, 'the window kept its state')
          assert.include(yield* Effect.promise(() => composer(page).innerText()), draft, 'the draft is kept')
          assert.strictEqual(yield* Effect.promise(() => page.locator('#connection-notice[data-status="update"]').count()), 0, 'no Reload to update prompt')
          assert.isTrue(
            openBeforeEdit.some(socket => !socket.closed),
            `the page kept a connection it held before the edit: ${JSON.stringify(sockets)}`,
          )
          const stderr = yield* served.serve.stderr
          assert.isAbove(stderr.split('web build ready').length, builds, 'the watcher rebuilt the web UI')
          assert.notInclude(stderr, 'hot: reloaded @notrecode/threads', 'a view the server never imports reloads no server code')
        }).pipe(Effect.scoped),
      // The --hot server's first full web build, one rebuild and one browser.
      420_000,
    )

    // Page-side finding P4 (plans/work/true-hmr.md): a web syntax error logged only "web build failed", with no file or
    // line, and nothing reached the person outside the server's terminal. Breaker W-A (round 5): a watch child the OOM
    // killer took ended the stream with no line and no entry, and every later save built nothing.
    it.effect(
      'a web view saved with a syntax error, even while the first watch build runs, is reported with its file and line in health.list; the fix answers it; a web watch that dies is said, restarted, and builds the next save',
      () =>
        Effect.gen(function* () {
          const view = yield* checkoutFile(threadListView)
          const served = yield* servedHome({ args: ['--hot'], ownWebBuild: true })
          yield* eventually(
            Effect.map(served.serve.stderr, text => text.includes('hot: rebuilding the web UI')),
            '120 seconds',
            served.failure('the web watch child to start'),
          )
          const reported = Effect.map(served.call('health.list', { source: 'hot:web build' }), body => Schema.decodeUnknownSync(HealthEntries)(body).entries)
          // Breaker F1 (round 5): Rolldown watches only once its first bundle is done, so a save while it runs (here once
          // the view was read, ~8 s into a ~16 s build on an M4) built nothing until some later save.
          // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- the save must land after the child's bundler read the view and before its first bundle ends; the child says nothing in between
          yield* Effect.sleep('8 seconds')
          yield* view.write(`${view.original}\nconst = ;\n`)
          yield* eventually(
            Effect.map(reported, entries => entries.length > 0),
            '240 seconds',
            served.failure('the save made during the first build to be built and reported'),
          )
          const [entry] = yield* reported
          assert.match(entry?.problem ?? '', /thread-list\.ts:\d+:\d+/u, 'the entry names the file and line')
          const hot = Effect.map(served.call('runtime.info', {}), body => Schema.decodeUnknownSync(HotInfo)(body).hot)
          const failed = yield* hot
          assert.strictEqual(failed?.phase, 'failed', 'runtime.info says the rebuild failed')
          assert.match(failed?.problem ?? '', /thread-list\.ts:\d+:\d+/u, 'with the file and line')
          yield* view.write(view.original)
          yield* eventually(
            Effect.map(reported, entries => entries.length === 0),
            '120 seconds',
            served.failure('the next good build to answer the entry'),
          )
          // The health entry is answered before the build is served: the idle state follows the swap.
          yield* eventually(
            Effect.map(hot, update => update?.phase === 'idle' && update.problem === null),
            '60 seconds',
            served.failure('runtime.info to say the good build is served'),
          )

          // The watch child dies the way the OOM killer ends it.
          const watchChild = Effect.gen(function* () {
            const ps = yield* ChildProcess.make('ps', ['-A', '-o', 'pid=,ppid=,command='], { stdout: 'pipe', stderr: 'ignore' })
            const rows = (yield* ps.stdout.pipe(Stream.decodeText, Stream.mkString)).split('\n').map(row => row.trim().split(/\s+/u))

            return rows.find(([, ppid, ...command]) => Number(ppid) === served.serve.pid && command.join(' ').includes('build.ts --watch'))
          }).pipe(Effect.scoped, Effect.orDie)
          const dead = Number((yield* watchChild)?.[0])
          assert.isAbove(dead, 0, 'the server runs a web watch child')
          globalThis.process.kill(dead, 'SIGKILL')
          yield* eventually(
            Effect.map(reported, entries => entries.some(entry => entry.problem.includes('web watch'))),
            '60 seconds',
            served.failure('health.list to report the web watch that died'),
          )
          assert.match(yield* served.serve.stderr, /hot: the web watch exited/u, 'the server says the watch stopped')
          yield* eventually(
            Effect.map(watchChild, row => row !== undefined && Number(row[0]) !== dead),
            '60 seconds',
            served.failure('a new web watch child'),
          )
          yield* eventually(
            Effect.map(reported, entries => entries.length === 0),
            '240 seconds',
            served.failure('the restarted watch to build and answer the entry'),
          )
          yield* view.write(`${view.original}\nconst = ;\n`)
          yield* eventually(
            Effect.map(reported, entries => entries.some(entry => /thread-list\.ts:\d+:\d+/u.test(entry.problem))),
            '120 seconds',
            served.failure('the restarted watch to build a save'),
          )
          yield* view.write(view.original)
        }).pipe(Effect.scoped),
      // The --hot server's first full web build, three rebuilds, and a second watch child's first build.
      720_000,
    )

    // Breaker W-B1 (round 5, Linux): a source directory deleted and recreated under the watch kept the deleted one's watch,
    // so a save inside the new one built nothing, ever.
    it.effect(
      'a save inside a source directory deleted and recreated under --hot is built',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const view = yield* checkoutFile(threadListView)
          const directory = `${threadListView.replace(/[^/]+$/u, '')}hot-recreated`
          yield* Effect.addFinalizer(() => fs.remove(directory, { recursive: true, force: true }).pipe(Effect.orDie))
          const served = yield* servedHome({ args: ['--hot'], ownWebBuild: true })
          const builds = Effect.map(served.serve.stderr, text => text.split('hot: web build ready').length - 1)
          /** Counts the builds so far: the effect it gives waits for one more. */
          const nextBuild = (what: string) =>
            Effect.map(builds, before =>
              eventually(
                Effect.map(builds, after => after > before),
                '120 seconds',
                served.failure(what),
              ),
            )
          yield* eventually(
            Effect.map(builds, count => count > 0),
            '240 seconds',
            served.failure('the first web build of --hot'),
          )
          const reported = Effect.map(served.call('health.list', { source: 'hot:web build' }), body => Schema.decodeUnknownSync(HealthEntries)(body).entries)
          const nested = `${directory}/nested.ts`
          const wired = `${view.original}\nimport { hotRecreated } from './hot-recreated/nested.ts'\nglobalThis.hotRecreated = hotRecreated\n`
          const wire = Effect.gen(function* () {
            yield* fs.makeDirectory(directory)
            yield* fs.writeFileString(nested, "export const hotRecreated = 'built'\n")
            yield* view.write(wired)
          })
          const brokenSaveIsReported = (what: string) =>
            Effect.gen(function* () {
              yield* fs.writeFileString(nested, "export const hotRecreated = 'built'\nconst = ;\n")
              yield* eventually(
                Effect.map(reported, entries => entries.some(entry => /nested\.ts:\d+:\d+/u.test(entry.problem))),
                '120 seconds',
                served.failure(what),
              )
              yield* fs.writeFileString(nested, "export const hotRecreated = 'built'\n")
              yield* eventually(
                Effect.map(reported, entries => entries.length === 0),
                '120 seconds',
                served.failure('the fixed file to answer the entry'),
              )
            })
          const wiredBuild = yield* nextBuild('the build of the view importing the new directory')
          yield* wire
          yield* wiredBuild
          yield* brokenSaveIsReported('a save inside a new directory to be built')
          const unwiredBuild = yield* nextBuild('the build after the directory was deleted')
          yield* view.write(view.original)
          yield* fs.remove(directory, { recursive: true })
          yield* unwiredBuild
          const rewiredBuild = yield* nextBuild('the build of the view importing the recreated directory')
          yield* wire
          yield* rewiredBuild
          yield* brokenSaveIsReported('a save inside the recreated directory to be built')
        }).pipe(Effect.scoped),
      // The --hot server's first full web build, then six rebuilds and possibly a fresh watch.
      600_000,
    )

    // Type errors under --hot (owner, 2026-12-20): reported, not blocking. The save is served; a background check of the
    // saved package names the error in health.list, and the save that fixes it answers the entry.
    it.effect(
      'a view saved with a type error under --hot is served and its error is reported in health.list until a save fixes it',
      () =>
        Effect.gen(function* () {
          const view = yield* checkoutFile(threadListView)
          const served = yield* servedHome({ args: ['--hot'], ownWebBuild: true })
          yield* eventually(
            Effect.map(served.serve.stderr, text => text.includes('hot: watching the sources')),
            '240 seconds',
            served.failure('the --hot watchers'),
          )
          const typeErrors = Effect.map(served.call('health.list', {}), body =>
            Schema.decodeUnknownSync(HealthEntries)(body).entries.filter(entry => entry.source.startsWith('hot:types')),
          )
          yield* view.write(`${view.original}\nexport const hotTypeProbe: number = 'not a number'\n`)
          yield* eventually(
            Effect.map(typeErrors, entries => entries.some(entry => /thread-list\.ts:\d+:\d+ TS2322/u.test(entry.problem))),
            '180 seconds',
            served.failure('health.list to name the type error'),
          )
          assert.match(yield* served.serve.stderr, /hot: .* has type errors: .*thread-list\.ts/u, 'the server says it')
          yield* view.write(view.original)
          yield* eventually(
            Effect.map(typeErrors, entries => entries.length === 0),
            '180 seconds',
            served.failure('the fixing save to answer the type error'),
          )
        }).pipe(Effect.scoped),
      600_000,
    )
  })
})
