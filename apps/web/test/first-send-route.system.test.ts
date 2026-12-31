import { assert, describe, it } from '@effect/vitest'
import type { Page, WebSocket } from '@playwright/test'
import { Deferred, Effect, FileSystem, Path, Schema } from 'effect'
import { platform, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'
import { openFolds } from '@notrecode/web-testing/folds'

/**
 * QA 2026-12-11 row 2: with "Use for new threads" saved on a Claude Code route and no native model, a fresh page's first
 * Send saved the message, started no run and said "no model is connected yet". The new-thread composer named the default
 * agent agents.list returned (the native one, which has no model) and the server read that as a pick, so it skipped the
 * installation's route. The page here sends once its facts have arrived, which a new thread's composer never turns into a
 * route of its own: exactly one external run starts, on the fake `claude`, and the reply is drawn.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

const prompt = 'first send on the saved route'

/** Listen before navigation so even a list delivered during reload counts. Keep only envelope tags and sizes. */
const reloadUntilListed = (page: Page) =>
  Effect.gen(function* () {
    const listed = yield* Deferred.make<void>()
    const sockets: WebSocket[] = []
    const recent: string[] = []
    let frames = 0
    let loaded = false
    const received = ({ payload }: { readonly payload: string | Buffer }) => {
      const text = String(payload)
      frames++
      const tag = /"_tag":"([A-Za-z]{1,48})"/u.exec(text)?.[1] ?? 'untagged'
      recent.push(`${tag}(${text.length})`)
      if (recent.length > 12) recent.shift()
      if (text.includes('"isDefault":true')) Deferred.doneUnsafe(listed, Effect.void)
    }
    const connected = (socket: WebSocket) => {
      sockets.push(socket)
      socket.on('framereceived', received)
    }
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        page.off('websocket', connected)
        for (const socket of sockets) socket.off('framereceived', received)
      }),
    )
    page.on('websocket', connected)
    yield* Effect.gen(function* () {
      yield* Effect.promise(() => page.reload({ timeout: 0 }))
      loaded = true
      yield* Deferred.await(listed)
    }).pipe(
      Effect.timeoutOrElse({
        duration: '45 seconds',
        orElse: () =>
          Effect.die(
            new Error(
              `First send timed out waiting for ${loaded ? 'the default agent' : 'reload'}. ` +
                `Sockets: ${sockets.length}. Received frames: ${frames}. Recent tags (characters): ${recent.join(', ') || 'none'}`,
            ),
          ),
      }),
    )
  }).pipe(Effect.scoped)

/** Executable `claude` on `PATH`, answering from the agent-runtimes fixture: never a real provider CLI. */
const claudeShim = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(directory, { recursive: true })
    const fixture = path.join(import.meta.dirname, '..', '..', '..', 'plugins', 'agent-runtimes', 'test', 'fixtures', 'fake-cli.mjs')
    const file = path.join(directory, 'claude')
    yield* fs.writeFileString(file, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`)
    yield* fs.chmod(file, 0o755)
  })

const meta = (page: Page, name: string) =>
  Effect.map(
    Effect.promise(() => page.locator(`meta[name="${name}"]`).getAttribute('content')),
    value => value ?? '',
  )

const invoke = (options: { readonly server: string; readonly token: string; readonly operation: string; readonly input: Schema.Json }) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise(() =>
      fetch(`${options.server}/invoke/${options.operation}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(options.input),
      }),
    )
    const body = yield* Effect.tryPromise(() => response.text())
    if (response.status !== 200) return yield* Effect.die(new Error(`${options.operation} answered ${response.status}: ${body}`))

    return body
  })

const Threads = Schema.fromJsonString(Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String })) }))
const Runs = Schema.fromJsonString(Schema.Array(Schema.Struct({ kind: Schema.String, state: Schema.String })))

describe('web: the first send of a new thread', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'starts the saved installation route when nothing was picked, as exactly one external run',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-first-send-' })
          const shims = path.join(scratch, 'bin')
          const loginHome = path.join(scratch, 'login')
          yield* fs.makeDirectory(path.join(loginHome, '.claude'), { recursive: true })
          const project = path.join(scratch, 'project')
          yield* fs.makeDirectory(project, { recursive: true })
          yield* claudeShim(shims)

          const { open, pageErrors } = yield* openLiveSession('[]', {
            devArgs: ['--project', project],
            env: {
              HOME: loginHome,
              CLAUDE_CONFIG_DIR: path.join(loginHome, '.claude'),
              PATH: `${shims}:${process.env.PATH ?? ''}`,
              NOTRECODE_WEB_ENABLE: 'agent-runtimes',
              // The page is the owner's session: an external run kind is owner-only.
              NOTRECODE_WEB_OWNER: '1',
              // No native model, as on the QA host: the native default agent has nothing to run on its own.
              NOTRECODE_SCRIPTED_MODEL: undefined,
            },
          })
          const setup = yield* open(desktop)
          const server = yield* meta(setup, 'notrecode-server')
          const token = yield* meta(setup, 'notrecode-token')
          const call = (operation: string, input: Schema.Json) => invoke({ server, token, operation, input })
          yield* call('config.set', {
            key: 'agent-loop.modelRoute',
            value: { model: 'codex/gpt-6.1-sol', account: null, effort: null },
            scope: 'installation',
          })
          yield* Effect.promise(() => setup.reload())
          yield* seeText(setup, '#model-chip [data-part="chip-label"]', 'gpt-6.1-sol')
          yield* call('config.set', {
            key: 'agent-loop.modelRoute',
            value: { model: 'claude-code/sonnet', account: null, effort: null },
            scope: 'installation',
          })

          // A fresh page, as a fresh browser context: its first Send after the agent list arrived.
          const page = yield* open(desktop)
          // Reloaded with a listener on its socket: the send waits until the agent list (the default agent, which has no
          // model) has reached the page, the state the QA page was in. A send before it named no agent and always worked.
          yield* reloadUntilListed(page)
          yield* seeAttached(page, '#connection[data-status="connected"]')
          yield* seeAttached(page, '#message-draft')
          yield* seeText(page, '#model-chip [data-part="chip-label"]', 'sonnet')
          yield* Effect.promise(() => page.locator('#message-draft').fill(prompt))
          yield* Effect.promise(() => page.locator('#message-draft').press('Enter'))

          // Whichever comes first, the reply or the refusal: the refusal fails at once with what the person saw.
          const refusal = page.getByText('no model is connected yet')
          yield* Effect.promise(() => page.locator('#messages', { hasText: 'done' }).or(refusal).first().waitFor({ timeout: 45_000 }))
          assert.strictEqual(yield* Effect.promise(() => refusal.count()), 0, 'no false no-model refusal')
          yield* seeText(page, '#messages', 'done')
          yield* openFolds(page)
          yield* seeText(page, '#messages', `prompt:${prompt}`)
          const threads = (yield* Schema.decodeUnknownEffect(Threads)(yield* call('threads.list', {}))).threads
          assert.strictEqual(threads.length, 1, 'one thread was created')
          const runs = yield* Schema.decodeUnknownEffect(Runs)(yield* call('runs.list', { threadId: threads[0]?.id ?? '' }))
          assert.deepStrictEqual(
            runs.map(run => [run.kind, run.state]),
            [['agent.external.claude-code', 'completed']],
            'exactly one run, on the saved Claude Code route',
          )
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
