import { assert, describe, it } from '@effect/vitest'
import { notreCli, openSession, platform, type Viewport } from '@notrecode/web-plugin/testing'
import { Deferred, Effect, FileSystem, Path, Schema, Stream } from 'effect'

/**
 * A person opens a thread after its turn already runs a command: the message box names that command at once. The turn is
 * a shell call held open by a gate file; the page is opened only once the call has started, so the page never hears the
 * call go out. The chip `[data-running-tool="late-held"]` shows; when the gate is written the command ends and the chip
 * goes (`[data-running-tool-idle]` attached).
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

const Created = Schema.Struct({ id: Schema.String })

describe('web: the message box names a command that started before the page opened', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'shows the running command of a turn opened late, and clears it when the command ends',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = path.resolve(import.meta.dirname, '..')
          const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-running-late-' })
          const started = path.join(gates, 'started')
          const gate = path.join(gates, 'gate')
          yield* Effect.addFinalizer(() => Effect.ignore(fs.writeFileString(gate, '')))

          const script = JSON.stringify([
            {
              match: 'Late call',
              toolCalls: [
                {
                  id: 'late-held',
                  name: 'shell_run',
                  params: {
                    command: `: > ${started}; while [ ! -e ${gate} ] && [ -d ${gates} ]; do sleep 0.05; done`,
                  },
                },
              ],
            },
            { match: 'Late call', text: ['Done.'] },
          ])
          yield* fs.makeDirectory(path.join(project, 'artifacts', 'running-tool-late'), { recursive: true })
          const { home, invoke, open, pageErrors } = yield* openSession(script, {
            devArgs: ['--project', project],
            artifacts: path.join(project, 'artifacts'),
          })
          for (const args of [
            ['config', 'set', 'agent-loop.agents', JSON.stringify([{ id: 'default', tools: ['shell.run'] }])],
            ['config', 'set', 'approvals.mode', 'full-access'],
            // The command stays in the turn however slow the host is: by default it leaves it after 30 s.
            ['config', 'set', 'tools.shellDetachAfterMs', '0'],
          ])
            yield* notreCli(home, args)

          const thread = yield* Effect.flatMap(invoke('threads.create', { title: 'Opened late' }), Schema.decodeUnknownEffect(Created))
          yield* invoke('messages.send', { thread: thread.id, parts: [{ _tag: 'Text', text: 'Late call' }] })
          yield* invoke('agent.run', { threadId: thread.id, wait: false })

          // Wait for the command to start: the folder's changes wake the check, which also runs once when the watch starts.
          const begun = yield* Deferred.make<void>()
          yield* fs.watch(gates).pipe(
            Stream.runForEach(() => Effect.flatMap(fs.exists(started), ok => (ok ? Deferred.succeed(begun, undefined) : Effect.void))),
            Effect.forkScoped,
          )
          // Once after the watch started: a file made before the watch subscribed is seen here.
          yield* Effect.flatMap(fs.exists(started), ok => (ok ? Deferred.succeed(begun, undefined) : Effect.void))
          yield* Deferred.await(begun).pipe(Effect.timeout('30 seconds'))

          const page = yield* open(desktop)
          yield* Effect.promise(() => page.goto(`${page.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(thread.id)}`))
          yield* Effect.promise(() => page.locator('[data-running-tool="late-held"]').waitFor({ state: 'attached', timeout: 30_000 }))

          yield* fs.writeFileString(gate, '')
          yield* Effect.promise(() => page.locator('[data-running-tool-idle]').waitFor({ state: 'attached', timeout: 30_000 }))
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, a turn that waits for a gate file, then one page that opens late.
      180_000,
    )
  })
})
