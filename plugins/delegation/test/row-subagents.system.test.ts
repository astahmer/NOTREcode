import { assert, describe, it } from '@effect/vitest'
import { showModelNames } from './row-subagents-display.ts'
import { Effect, FileSystem, Path, Schema, Schedule } from 'effect'
import { RunStates } from '@notrecode/runs/contracts'
import { fill, liveTimeout, notreCli, openLiveSession, openThreads, platform, press, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * A working thread's subagents under its row in the thread list, in the real app at 1280 and 390 px (owner 2026-12-11,
 * dshfiles' list): the lead turn delegates a child and both hold on a gate file, the turn also carries a Claude Code style
 * `Agent` call, and the list draws both under the thread's row with their models; once the gates open the rows go.
 *
 * Screenshots under `plugins/delegation/artifacts/row-subagents/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const Runs = Schema.Array(Schema.Struct({ runId: Schema.String }))
const Started = Schema.Struct({ runId: Schema.String })
const Run = Schema.Struct({ runId: Schema.String, state: Schema.String })
const Created = Schema.Struct({ id: Schema.String })
const Working = Schema.Struct({ working: Schema.Number })
const Card = Schema.Struct({
  running: Schema.Number,
  waiting: Schema.Number,
  finished: Schema.Number,
  rows: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, openThreadId: Schema.NullOr(Schema.String) })),
})

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

describe('web: a working thread lists its subagents under its row', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      "the thread list draws the running turn's delegated child and CLI subagent under the row, and keeps the parent open when it ends",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-row-subagents-' })
          const gate = (viewport: Viewport) => path.join(gates, `${viewport.name}.open`)
          const held = (viewport: Viewport) => `while [ ! -e ${gate(viewport)} ] && [ -d ${gates} ]; do sleep 0.05; done; echo released`
          const script = JSON.stringify(
            viewports.flatMap(viewport => [
              {
                match: `Lead on ${viewport.name}`,
                toolCalls: [
                  { name: 'agent_delegate', params: { tasks: [{ task: `Gated child on ${viewport.name}`, agent: 'worker', title: 'gated child' }] } },
                ],
              },
              { match: `Lead on ${viewport.name}`, toolCalls: [{ name: 'shell_run', params: { command: held(viewport) } }] },
              { match: `Lead on ${viewport.name}`, text: ['Both done.'] },
              { match: `Gated child on ${viewport.name}`, toolCalls: [{ name: 'shell_run', params: { command: held(viewport) } }] },
              { match: `Gated child on ${viewport.name}`, text: ['Child done.'] },
            ]),
          )
          yield* fs.makeDirectory(path.join(project, 'artifacts', 'row-subagents'), { recursive: true })
          const { open, paths, pageErrors, home, invoke } = yield* openLiveSession(script, {
            devArgs: ['--project', project],
            artifacts: new URL('../artifacts', import.meta.url).pathname,
          })
          const agents = [
            { id: 'default', tools: ['shell.run', 'agent.delegate'] },
            // A child of another agent runs on that agent's own model, never the lead's (#59): the worker names the scripted one.
            { id: 'worker', tools: ['shell.run'], model: 'scripted/default' },
          ]
          yield* invoke('config.set', { key: 'agent-loop.agents', value: agents })
          yield* invoke('config.set', { key: 'approvals.mode', value: 'full-access' })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* showModelNames(page)
            yield* fill(page, '#message-draft', `Lead on ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            // The lead holds its own turn: its gated command runs.
            yield* seeText(page, '#messages', 'while [')
            const threadId = new URL(page.url()).searchParams.get('thread') ?? ''
            const runs = Schema.decodeUnknownSync(Runs)(yield* invoke('runs.list', { threadId, kind: 'agent.turn', limit: 1 }))
            const runId = runs[0]?.runId ?? ''
            // What an external runtime posts for Claude Code's own subagent: an `Agent` call stamped with the turn, and the
            // thread its work is mirrored into, linked under the lead's (owner 2026-12-14: it opens as any other thread).
            assert.notStrictEqual(runId, '', "the lead's turn is listed")
            // A phone shows one view at a time: the list, before the lead's header turns into its family's breadcrumb.
            yield* openThreads(page, viewport)
            const { id: subThread } = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title: `Map the plugin on ${viewport.name}` }))
            yield* notreCli(home, ['ops', 'run', 'threads.link', JSON.stringify({ threadId: subThread, parentId: threadId, kind: 'subagent' })])
            yield* invoke('messages.send', {
              thread: threadId,
              parts: [
                { _tag: 'Extension', kind: 'agent.step', data: { runId, step: 99 } },
                { _tag: 'ToolCall', callId: `cli-${viewport.name}`, tool: 'Agent', input: { description: 'Map the plugin', model: 'haiku' } },
                {
                  _tag: 'Extension',
                  kind: 'agent.subagent',
                  data: {
                    parent: `cli-${viewport.name}`,
                    activity: { _tag: 'Started', background: false, name: 'Map the plugin', task: null, model: 'haiku' },
                  },
                },
                { _tag: 'Extension', kind: 'agent.subagent-thread', data: { parent: `cli-${viewport.name}`, threadId: subThread } },
              ],
            })
            // Expand subagents is on by default: a running row opens its subagents by itself, with no press on its chevron.
            yield* seeVisible(page, `[data-row-children="${threadId}"][aria-expanded="true"]`, 30_000)
            const nested = `#threads [data-child-of="${threadId}"]`
            const mirror = `${nested}[data-thread="${subThread}"]`
            yield* seeVisible(page, mirror, 30_000)
            yield* seeText(page, nested, 'gated child')
            yield* seeText(page, mirror, 'Map the plugin')
            yield* seeText(page, `${mirror} [data-part="row-model"]`, 'Haiku')
            assert.strictEqual(yield* Effect.promise(() => page.locator(`#threads [data-thread="${subThread}"]`).count()), 1)
            assert.strictEqual(yield* Effect.promise(() => page.locator(`[data-row-subagent="cli-${viewport.name}"]`).count()), 0)
            const select = page.locator(`${mirror} [id="select-${subThread}"]`)
            yield* paths.shoot(page, `row-subagents/${viewport.name}-01-running.png`)
            // Owner 2026-12-13: the context column lists them too (desktop: the column shows beside the thread).
            if (viewport.touch !== true) {
              yield* seeVisible(page, '[data-context-card="delegation.subagents"]', 30_000)
              const folded = page.locator('[data-context-card="delegation.subagents"] [data-part="context-card-head"][aria-expanded="false"]')
              if ((yield* Effect.promise(() => folded.count())) > 0) yield* Effect.promise(() => folded.click())
              yield* seeText(page, '[data-context-card="delegation.subagents"]', 'Map the plugin')
              yield* paths.shoot(page, `row-subagents/${viewport.name}-02-context-card.png`)
            }
            // A press opens the subagent's own thread as any other thread; a second press focuses that tab, opening no other.
            const tabs = () => Effect.promise(() => page.locator('[role="tab"]', { hasText: `Map the plugin on ${viewport.name}` }).count())
            yield* Effect.promise(() => select.click())
            yield* Effect.promise(() => page.waitForURL(url => url.searchParams.get('thread') === subThread, { timeout: 30_000 }))
            yield* paths.shoot(page, `row-subagents/${viewport.name}-03-subagent-tab.png`)
            // A phone shows the opened thread alone, without the tab strip: only the desktop has a second tab to avoid.
            if (viewport.touch !== true) {
              const opened = yield* tabs()
              yield* Effect.promise(() => select.click())
              yield* Effect.promise(() => page.waitForURL(url => url.searchParams.get('thread') === subThread, { timeout: 30_000 }))
              assert.strictEqual(yield* tabs(), opened, 'the second press focuses the tab already open')
            }

            yield* fs.writeFileString(gate(viewport), '')
            // The parent stays open after its turn. The server, independent of the two-minute grace period, reports no work.
            yield* Effect.gen(function* () {
              return Schema.decodeUnknownSync(Card)(yield* invoke('delegation.threadSubagents', { threadId }))
            }).pipe(Effect.repeat({ schedule: Schedule.spaced('200 millis'), until: card => card.running === 0 }), Effect.timeout('45 seconds'))
            if (viewport.touch !== true) yield* seeVisible(page, `[data-row-children="${threadId}"][aria-expanded="true"]`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )

    // Owner 2026-12-23: under an idle parent, a subagent a message started again and one parked on its wake were drawn by
    // neither list: the filter said 10, the bar said 7, the row showed one.
    it.effect(
      'an idle parent lists its woken subagent as working and its parked one as waiting, once each, and the numbers agree',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-row-subagents-again-' })
          const gate = path.join(gates, 'again.open')
          const titles = ['Woken again', 'Parked on a wake', 'Counted apples', 'Counted pears']
          const script = JSON.stringify([
            {
              match: 'Lead the count',
              toolCalls: [{ name: 'agent_delegate', params: { tasks: titles.map(title => ({ task: `Quick: ${title}`, agent: 'worker', title })) } }],
            },
            ...Array.from({ length: 6 }, () => ({ match: 'Lead the count', text: ['All delegated.'] })),
            ...titles.map(title => ({ match: `Quick: ${title}`, text: ['Child done.'] })),
            // Started again, these three hold until the gate opens.
            ...['Woken again', 'Parked on a wake', 'Counted apples'].flatMap(title => [
              {
                match: `Quick: ${title}`,
                toolCalls: [{ name: 'shell_run', params: { command: `while [ ! -e ${gate} ] && [ -d ${gates} ]; do sleep 0.05; done; echo released` } }],
              },
              { match: `Quick: ${title}`, text: ['Done again.'] },
            ]),
          ])
          yield* fs.makeDirectory(path.resolve(import.meta.dirname, '..', 'artifacts', 'row-subagents'), { recursive: true })
          const { open, paths, pageErrors, invoke } = yield* openLiveSession(script, {
            devArgs: ['--project', path.resolve(import.meta.dirname, '..')],
            artifacts: new URL('../artifacts', import.meta.url).pathname,
          })
          yield* invoke('config.set', {
            key: 'agent-loop.agents',
            value: [
              { id: 'default', tools: ['agent.delegate'], model: 'scripted/default' },
              { id: 'worker', tools: ['shell.run'], model: 'scripted/default' },
            ],
          })
          yield* invoke('config.set', { key: 'approvals.mode', value: 'full-access' })
          const { id: lead } = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title: 'Orchestrator' }))
          const say = (thread: string, text: string, agent: string) =>
            Effect.andThen(
              invoke('messages.send', { thread, parts: [{ _tag: 'Text', text }] }),
              invoke('agent.run', { threadId: thread, agent, wait: agent === 'default' }),
            )
          const leadRun = Schema.decodeUnknownSync(Started)(yield* say(lead, 'Lead the count', 'default'))
          const read = Effect.map(invoke('delegation.threadSubagents', { threadId: lead }), Schema.decodeUnknownSync(Card))
          const settled = yield* read.pipe(
            Effect.repeat({ schedule: Schedule.spaced('200 millis'), until: card => card.finished === titles.length }),
            Effect.timeout('30 seconds'),
          )
          // The children's report wakes the coordinator once in a turn of its own: wait for that turn to rest, so an
          // idle parent stands under the numbers and the pages below.
          yield* Effect.gen(function* () {
            const runs = Schema.decodeUnknownSync(Schema.Array(Run))(yield* invoke('runs.list', { threadId: lead, kind: 'agent.turn', limit: 50 }))
            const wake = runs.find(run => run.runId !== leadRun.runId)

            return wake !== undefined && RunStates.isResting(wake.state)
          }).pipe(Effect.repeat({ schedule: Schedule.spaced('200 millis'), until: done => done }), Effect.timeout('30 seconds'))
          const childOf = (title: string) => settled.rows.find(row => row.name === title)?.openThreadId ?? ''
          const [woken, parked] = [childOf('Woken again'), childOf('Parked on a wake')]
          yield* say(woken, 'Hold the line', 'worker')
          yield* invoke('wake.me', { threadId: parked, on: 'timer', target: '30m', message: 'Check the count.' })

          const live = yield* read.pipe(
            Effect.repeat({ schedule: Schedule.spaced('200 millis'), until: card => card.running === 1 && card.waiting === 1 }),
            Effect.timeout('30 seconds'),
          )
          assert.strictEqual(live.finished, 2, 'the server reads one child at work, one parked and two finished')

          assert.strictEqual(Schema.decodeUnknownSync(Working)(yield* invoke('threads.counts', {})).working, 1, 'the Running filter counts the row at work')
          assert.strictEqual(Schema.decodeUnknownSync(Working)(yield* invoke('runs.statusLines', {})).working, 1, '"N running" is the same number')

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openThreads(page, viewport)
            const once = (where: string, titles: ReadonlyArray<string>) =>
              Effect.gen(function* () {
                for (const title of titles) {
                  yield* seeText(page, '#threads', title)
                  // Read now: a delegation follows its child's newest run, and its row's id is that run's.
                  const child = (yield* read).rows.find(row => row.name === title)
                  const rows = page.locator(`#threads [data-thread="${child?.openThreadId}"], #threads [data-row-subagent="${child?.id}"]`)
                  const drawn = yield* Effect.promise(() => rows.count())
                  assert.strictEqual(drawn, 1, `${title} is drawn once ${where} on ${viewport.name}`)
                }
                const finished = yield* Effect.promise(() => page.locator('#threads').getByText('Counted apples', { exact: true }).count())
                assert.strictEqual(finished, 0, 'a finished subagent stays folded away')
              })
            // The idle parent opens by itself while a subagent of it works, and draws that one (owner 2026-12-26). The one that
            // waits on its own is behind its parent's "1 waiting" line.
            yield* once('under Running', ['Woken again'])
            assert.strictEqual(yield* Effect.promise(() => page.locator(`#threads [data-thread="${parked}"]`).count()), 0, 'a parked one is not under Running')
            yield* seeVisible(page, `[data-row-children="${lead}"][aria-expanded="true"]`, 30_000)
            yield* seeText(page, `[data-row-children-waiting="${lead}"]`, '1 waiting')
            yield* seeText(page, '#threads', '2 finished')
            yield* paths.shoot(page, `row-subagents/${viewport.name}-03-waiting-folded.png`)
            yield* Effect.promise(() => page.locator(`[data-row-children-waiting="${lead}"]`).click())
            yield* once('under its parent', ['Woken again', 'Parked on a wake'])
            yield* seeText(page, '#threads', 'Wakes in')
            yield* paths.shoot(page, `row-subagents/${viewport.name}-04-woken-and-parked.png`)
            yield* Effect.promise(() => page.close())
          }
          // A folded one that starts to work again comes back into view by itself: the parent is open, its line never pressed.
          // One page is open at a time, so each viewport watches a subagent of its own wake up.
          const sleepers = [parked, childOf('Counted apples')]
          for (const [index, viewport] of viewports.entries()) {
            const sleeper = sleepers[index] ?? ''
            if (sleeper !== parked) yield* invoke('wake.me', { threadId: sleeper, on: 'timer', target: '30m', message: 'Check the count.' })
            yield* read.pipe(
              Effect.repeat({ schedule: Schedule.spaced('200 millis'), until: card => card.running === index + 1 && card.waiting === 1 }),
              Effect.timeout('30 seconds'),
            )
            const page = yield* open(viewport)
            yield* openThreads(page, viewport)
            yield* seeVisible(page, `[data-row-children="${lead}"][aria-expanded="true"]`, 30_000)
            yield* seeText(page, `[data-row-children-waiting="${lead}"]`, '1 waiting')
            const folded = page.locator(`#threads [data-thread="${sleeper}"]`)
            assert.strictEqual(yield* Effect.promise(() => folded.count()), 0, `the parked one is folded on ${viewport.name}`)
            yield* say(sleeper, 'Count them now', 'worker')
            // The list draws it, or the item under its parent once that has read it: which one is first is a matter of time.
            const again = yield* read.pipe(
              Effect.repeat({ schedule: Schedule.spaced('200 millis'), until: card => card.running === index + 2 }),
              Effect.timeout('30 seconds'),
            )
            const line = again.rows.find(each => each.openThreadId === sleeper)?.id
            const row = page.locator(`#threads [data-thread="${sleeper}"], #threads [data-row-subagent="${line}"]`)
            yield* Effect.promise(() => row.waitFor({ state: 'visible', timeout: 30_000 }))
            assert.strictEqual(yield* Effect.promise(() => row.count()), 1, `the one at work again is drawn once on ${viewport.name}`)
            yield* seeText(page, `[data-row-children-waiting="${lead}"]`, '0 waiting')
            yield* paths.shoot(page, `row-subagents/${viewport.name}-05-back-at-work.png`)
            yield* Effect.promise(() => page.close())
          }
          yield* fs.writeFileString(gate, '')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
