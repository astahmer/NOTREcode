import { assert, describe, it } from '@effect/vitest'
import type { Page, WebSocketRoute } from '@playwright/test'
import { Console, Effect, FileSystem, Path, Schedule, Schema } from 'effect'
import { fill, openSession, platform, press, seeGone, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * A person writes to a Claude Code turn that sits in a long command, in the real page. The `claude-code` runtime runs the
 * stand-in `fake-claude-warm.mjs`, whose every turn starts a command that never ends by itself, so each answer below
 * proves that the command was moved to the background, and the interrupt log proves that none was cut.
 *
 * 1. Sent for the turn's next step from outside the page, whose own presses all send at once: nobody presses Send now, and
 *    the message is answered.
 * 2. Steered in now (Alt+Enter): answered as well, and nothing is cut.
 * 3. Send now: "Sending…" by the next frame, gone once the message is delivered, and the page never says "Stopping".
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/threads/artifacts/claude-command-makes-way/{by-itself,sending}-{desktop,phone}.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const command = 'node --run merge'
const waits = 'How far is the merge?'
const now = 'Does it still merge?'
const pressed = 'Then read the release notes'

const Created = Schema.Struct({ id: Schema.String })

/** The page's socket: the Send now calls it wrote, and, while `holding`, what the server sent since the first of them. */
interface Wire {
  readonly pressed: PromiseWithResolvers<void>
  presses: number
  holding: boolean
  readonly held: Array<() => void>
}

/** From a Send now on, the page hears nothing from the server until `release`: what it shows then is its own answer. */
const holdAnswers = (page: Page, wire: Wire) =>
  Effect.promise(() =>
    page.routeWebSocket(
      () => true,
      (ws: WebSocketRoute) => {
        const server = ws.connectToServer()
        if (ws.protocols().includes('vite-hmr')) return
        ws.onMessage(message => {
          if (String(message).includes('"operation":"agent.steer.deliver"')) {
            wire.presses += 1
            wire.holding = true
            wire.pressed.resolve()
          }
          server.send(message)
        })
        server.onMessage(message => {
          if (wire.holding) wire.held.push(() => ws.send(message))
          else ws.send(message)
        })
      },
    ),
  )

const release = (wire: Wire) =>
  Effect.sync(() => {
    wire.holding = false
    for (const send of wire.held.splice(0)) send()
  })

/** Notes, for as long as the page lives, whether it ever said "Stopping". */
const watchStopping = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const note = () => {
        if (document.body.innerText.includes('Stopping')) document.body.dataset['saidStopping'] = 'yes'
      }
      new MutationObserver(note).observe(document.body, { subtree: true, childList: true, characterData: true })
      note()
    }),
  )

/**
 * Presses Send now under the message `text` in the frame its button appears, and reads the line two frames later. Pressed
 * from inside the page: 2 s after the message the command moves by itself, and the button would be gone.
 */
const pressOnceThere = (page: Page, text: string) =>
  Effect.promise(() =>
    page.evaluate(
      words =>
        new Promise<{ readonly word: string; readonly buttons: number }>(resolve => {
          const row = () => Array.from(document.querySelectorAll('#messages [data-turn="user"]')).find(node => (node.textContent ?? '').includes(words))
          const look = () => {
            const button = row()?.querySelector<HTMLElement>('[data-part="steer-send-now"]') ?? null
            if (button === null) return requestAnimationFrame(look)
            button.click()
            return requestAnimationFrame(() =>
              requestAnimationFrame(() =>
                resolve({
                  word: row()?.querySelector('[data-part="steer-word"]')?.textContent ?? '',
                  buttons: row()?.querySelectorAll('[data-part="steer-send-now"]').length ?? 0,
                }),
              ),
            )
          }
          look()
        }),
      text,
    ),
  )

const linesOf = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return (yield* fs.exists(file)) ? (yield* fs.readFileString(file)).split('\n').filter(Boolean) : []
  })

const alive = (pid: number) =>
  Effect.sync(() => {
    try {
      return process.kill(pid, 0)
    } catch {
      return false
    }
  })

const untilGone = (pid: number) =>
  alive(pid).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: running => running }), Effect.timeout('10 seconds'), Effect.ignore)

describe('web: a person writes to Claude Code while it runs a long command', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the command goes to the background by itself, and Send now says Sending… until the message is delivered',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'claude-command-makes-way-' })
          const shims = path.join(scratch, 'bin')
          const login = path.join(scratch, 'login')
          const project = path.join(scratch, 'project')
          const interrupts = path.join(scratch, 'interrupts.log')
          const backgrounds = path.join(scratch, 'backgrounds.log')
          const spawns = path.join(scratch, 'spawns.log')
          const keepers = path.join(scratch, 'keepers.log')
          const gate = path.join(scratch, 'gate')
          for (const directory of [shims, path.join(login, '.claude'), project]) yield* fs.makeDirectory(directory, { recursive: true })
          const fake = path.join(import.meta.dirname, '..', '..', 'agent-runtimes', 'test', 'fixtures', 'fake-claude-warm.mjs')
          const settings = [
            `FAKE_WARM_COMMAND='${command}'`,
            `FAKE_WARM_BACKGROUNDS='${backgrounds}'`,
            `FAKE_WARM_INTERRUPTS='${interrupts}'`,
            `FAKE_CLI_SPAWNS='${spawns}'`,
            // Written only once the test is over: until then only a move ends the command a turn is in.
            `FAKE_WARM_GATE='${gate}'`,
          ].join(' ')
          yield* fs.writeFileString(
            path.join(shims, 'claude'),
            `#!/bin/sh\n[ "$1" = "--version" ] && { echo '2.1.354 (Claude Code)'; exit 0; }\n[ "$1" = "auth" ] && { echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}'; exit 0; }\necho "$PPID" >> '${keepers}'\nexec env ${settings} '${process.execPath}' '${fake}' "$@"\n`,
          )
          yield* fs.chmod(path.join(shims, 'claude'), 0o755)
          const artifacts = path.join(import.meta.dirname, '..', 'artifacts')
          yield* fs.makeDirectory(path.join(artifacts, 'claude-command-makes-way'), { recursive: true })

          const { invoke, open, pageErrors, paths } = yield* openSession('[]', {
            devArgs: ['--project', project],
            env: {
              HOME: login,
              CLAUDE_CONFIG_DIR: path.join(login, '.claude'),
              PATH: `${shims}:${process.env.PATH ?? ''}`,
              NOTRECODE_WEB_ENABLE: 'agent-runtimes',
              // An external CLI turn is owner-only (`runs/granted-kind`): the page speaks as this scratch home's owner.
              NOTRECODE_WEB_OWNER: '1',
            },
            artifacts,
          })
          // The last turn is let out of its command first: killed inside a turn, the CLI is started again by the server, and
          // that one outlives the test. The keepers leave before the server's home is removed: they still write into it.
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              yield* fs.writeFileString(gate, '')
              yield* invoke('runs.list', { kind: 'agent.external.claude-code', states: ['queued', 'running'], limit: 10 }).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Unknown))),
                Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: runs => runs.length === 0 }),
                Effect.timeout('10 seconds'),
                Effect.ignore,
              )
              for (const line of yield* linesOf(spawns)) yield* Effect.ignore(Effect.try(() => process.kill(Number(line.split(' ')[0]))))
              yield* Effect.forEach(yield* linesOf(keepers), line => untilGone(Number(line)), { discard: true })
            }).pipe(Effect.ignore),
          )

          for (const viewport of viewports) {
            const thread = (yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title: `Merge on ${viewport.name}` }))).id
            yield* invoke('messages.send', { thread, parts: [{ _tag: 'Text', text: 'Run the long merge' }] })
            yield* invoke('agent.run', { threadId: thread, agent: 'claude-code' })
            const page = yield* open(viewport)
            const wire: Wire = { pressed: Promise.withResolvers<void>(), presses: 0, holding: false, held: [] }
            yield* holdAnswers(page, wire)
            yield* Effect.promise(() => page.goto(`${page.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(thread)}`))
            yield* seeVisible(page, '#messages :text("echo: Run the long merge")', 30_000)
            yield* watchStopping(page)
            const shoot = (name: string) => paths.shoot(page, `claude-command-makes-way/${name}-${viewport.name}.png`)

            /** Puts a message behind the command, for the turn's next step: what `notre` or another client of this person does. */
            const steerIn = (text: string) =>
              invoke('agent.queue.add', { threadId: thread, text }).pipe(Effect.andThen(invoke('agent.queue.sendAll', { threadId: thread })))

            // 1. Nobody presses Send now: the command makes way.
            yield* steerIn(waits)
            yield* seeVisible(page, `#messages :text("echo: ${waits}")`, 30_000)
            assert.strictEqual(wire.presses, 0, 'nobody pressed Send now')
            assert.isNotEmpty(yield* linesOf(backgrounds), 'the command was asked to move')
            yield* shoot('by-itself')

            // 2. Steered in now: the command moves at once.
            const before = (yield* linesOf(backgrounds)).length
            yield* fill(page, '#message-draft', now)
            yield* press(page, '#message-draft', 'Alt+Enter')
            yield* seeVisible(page, `#messages :text("echo: ${now}")`, 30_000)
            assert.isAbove((yield* linesOf(backgrounds)).length, before, 'the command was asked to move')

            // 3. Send now, with everything the server says held back: the page answers the press by itself.
            // The page watches for the button before the message is sent: it stands for 2 s only.
            const [answer] = yield* Effect.all([pressOnceThere(page, pressed), steerIn(pressed)], { concurrency: 'unbounded' })
            yield* Console.log(`claude-command-makes-way ${viewport.name}: "${answer.word}"`)
            assert.deepStrictEqual(answer, { word: 'Sending…', buttons: 0 }, 'the press is answered by the next frame')
            // The optimistic frame can precede the socket write. Releasing first would let a late press hold every reply forever.
            yield* Effect.promise(() => wire.pressed.promise).pipe(Effect.timeout('30 seconds'))
            yield* shoot('sending')
            yield* release(wire)
            yield* seeVisible(page, `#messages :text("echo: ${pressed}")`, 30_000)
            yield* seeGone(page, '#messages :text("Sending…")')
            assert.strictEqual(wire.presses, 1)
            assert.isUndefined(yield* Effect.promise(() => page.evaluate(() => document.body.dataset['saidStopping'])), 'the page never says Stopping')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(yield* linesOf(interrupts), [], 'no command was cut')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev server and Chromium, then two threads whose command makes way after 2 s each.
      180_000,
    )
  })
})
