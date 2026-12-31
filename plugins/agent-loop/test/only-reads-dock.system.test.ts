import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schedule, Schema } from 'effect'
import { openSession, platform, seeGone, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * A person sets a thread to only read while a subagent below it is in the middle of a Claude Code turn that may write. In
 * the real page, on the thread and on the subagent's own: "Only reads: pending" with that agent, "Stop it now", and "on"
 * once its CLI ended. The runtime runs the stand-in `fake-claude-warm.mjs`, whose turns wait at a gate file.
 *
 * Then the same for a thread the person puts in plan mode in the middle of its own turn.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/agent-loop/artifacts/only-reads/{pending,below,on,plan}-{desktop,phone}.webp`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const Created = Schema.Struct({ id: Schema.String })
const notice = '[data-notice="only-reads"]'
const stop = `${notice} [data-notice-action]`
const on = '[data-only-reads-line]'
const chip = '[data-mode="plan"]'

const linesOf = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return (yield* fs.exists(file)) ? (yield* fs.readFileString(file)).split('\n').filter(line => /^\d+/u.test(line)) : []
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

describe('web: a thread that only reads says who can still change files', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'pending with the subagent that still writes, one press stops it, then on',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'only-reads-dock-' })
          const shims = path.join(scratch, 'bin')
          const login = path.join(scratch, 'login')
          const project = path.join(scratch, 'project')
          const spawns = path.join(scratch, 'spawns.log')
          const keepers = path.join(scratch, 'keepers.log')
          const gate = path.join(scratch, 'gate')
          for (const directory of [shims, path.join(login, '.claude'), project]) yield* fs.makeDirectory(directory, { recursive: true })
          const fake = path.join(import.meta.dirname, '..', '..', 'agent-runtimes', 'test', 'fixtures', 'fake-claude-warm.mjs')
          yield* fs.writeFileString(
            path.join(shims, 'claude'),
            `#!/bin/sh\n[ "$1" = "--version" ] && { echo '2.1.354 (Claude Code)'; exit 0; }\n[ "$1" = "auth" ] && { echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}'; exit 0; }\necho "$PPID" >> '${keepers}'\nexec env FAKE_CLI_SPAWNS='${spawns}' FAKE_WARM_GATE='${gate}' '${process.execPath}' '${fake}' "$@"\n`,
          )
          yield* fs.chmod(path.join(shims, 'claude'), 0o755)
          const artifacts = path.join(import.meta.dirname, '..', 'artifacts')
          yield* fs.makeDirectory(path.join(artifacts, 'only-reads'), { recursive: true })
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
          // The keepers leave before the server's home is removed: they still write into it.
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              yield* fs.writeFileString(gate, '')
              for (const line of yield* linesOf(spawns)) yield* Effect.ignore(Effect.try(() => process.kill(Number(line.split(' ')[0]))))
              yield* Effect.forEach(yield* linesOf(keepers), line => untilGone(Number(line)), { discard: true })
            }).pipe(Effect.ignore),
          )
          const create = (title: string) => Effect.flatMap(invoke('threads.create', { title }), Schema.decodeUnknownEffect(Created))
          const say = (thread: string, text: string) => invoke('messages.send', { thread, parts: [{ _tag: 'Text', text }] })

          for (const viewport of viewports) {
            const lead = yield* create('Plan the checkout page')
            const sub = yield* create('Try the new form')
            yield* say(lead.id, 'How should the checkout page read?')
            yield* say(sub.id, 'Try the new form')
            yield* invoke('threads.link', { threadId: sub.id, parentId: lead.id, kind: 'delegation' })
            yield* invoke('agent.run', { threadId: sub.id, agent: 'claude-code' })
            const page = yield* open(viewport)
            const show = (thread: string) => Effect.promise(() => page.goto(`${page.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(thread)}`))
            const textOf = (selector: string) => Effect.promise(() => page.locator(selector).first().innerText())
            const shoot = (name: string) => paths.shoot(page, `only-reads/${name}-${viewport.name}.png`)

            yield* show(sub.id)
            yield* seeVisible(page, '#messages :text("echo: Try the new form")', 30_000)
            yield* invoke('config.set', { key: 'approvals.onlyReads', value: true, scope: 'thread', thread: lead.id })
            // The subagent's own page was open when the person set the thread above it: it hears of it by itself.
            yield* seeVisible(page, notice, 30_000)
            assert.match(yield* textOf(notice), /Only reads: pending\. 1 agent started earlier and can still change files: claude-code in this thread/u)
            yield* shoot('below')

            yield* show(lead.id)
            yield* seeVisible(page, notice, 30_000)
            assert.match(yield* textOf(notice), /1 agent .* claude-code in “Try the new form”/u)
            const box = yield* Effect.promise(() => page.locator(stop).boundingBox())
            if (viewport.touch === true) assert.isAtLeast(box?.height ?? 0, 44, 'a finger finds the stop')
            const wide = yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
            assert.isAtMost(wide, 0, 'nothing runs out of the page')
            const hidden = yield* Effect.promise(() =>
              page.locator(notice).evaluate(node => {
                const dock = node.closest('[data-part="composer-dock"]')
                return dock === null ? 'no dock' : dock.scrollHeight - dock.clientHeight
              }),
            )
            assert.strictEqual(hidden, 0, 'the whole notice is in sight, its stop included')
            yield* shoot('pending')

            yield* Effect.promise(() => page.locator(stop).click())
            yield* seeVisible(page, on, 30_000)
            yield* seeGone(page, notice)
            assert.match(yield* textOf(on), /Only reads: agents here cannot change files\..*1 agent stopped: check the last changes\./u)
            yield* shoot('on')

            const planning = yield* create('Plan the receipt page')
            yield* say(planning.id, 'Plan the receipt page')
            yield* invoke('agent.run', { threadId: planning.id, agent: 'claude-code' })
            yield* show(planning.id)
            yield* seeVisible(page, '#messages :text("echo: Plan the receipt page")', 30_000)
            yield* invoke('agent.mode', { threadId: planning.id, mode: 'plan' })
            yield* seeVisible(page, notice, 30_000)
            assert.match(yield* textOf(notice), /Only reads: pending\. 1 agent started earlier and can still change files/u)
            yield* seeVisible(page, chip, 30_000)
            yield* shoot('plan')
            yield* Effect.promise(() => page.locator(stop).click())
            // From then on the composer's Plan chip says it: no second line repeats it.
            yield* seeGone(page, notice)
            yield* seeVisible(page, chip)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev server and Chromium, then two pages that each wait for two CLIs to start and to end.
      240_000,
    )
  })
})
