import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Schema, Schedule } from 'effect'
import { fill, notreCli, openSession, openThreads, platform, press, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * A working thread's subagents under its row in the thread list, in the real app at 1280 and 390 px (owner 2026-12-11,
 * dshfiles' list): the lead turn delegates a child and both hold on a gate file, the turn also carries a Claude Code style
 * `Agent` call, and the list draws both under the thread's row with their models; once the gates open the rows go.
 *
 * Screenshots under `plugins/delegation/artifacts/row-subagents/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const decodeRuns = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Struct({ runId: Schema.String }))))
const decodeThread = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

describe('web: a working thread lists its subagents under its row', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      "the thread list draws the running turn's delegated child and CLI subagent under the row, and drops them once it ends",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-row-subagents-' })
          const gate = (viewport: Viewport) => path.join(gates, `${viewport.name}.open`)
          const held = (viewport: Viewport) => `while [ ! -e ${gate(viewport)} ]; do sleep 0.05; done; echo released`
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
              // `delegation.handbackAdvice` is on by default (plans/32, owner 2026-12-20): one judge call reads the child's answer.
              { match: '^"Question: Did this subagent finish', text: ['{"verdict":"pass"}'] },
            ]),
          )
          yield* fs.makeDirectory(path.join(project, 'artifacts', 'row-subagents'), { recursive: true })
          const { open, paths, pageErrors, home } = yield* openSession(script, {
            devArgs: ['--project', project],
            artifacts: new URL('../artifacts', import.meta.url).pathname,
          })
          const agents = [
            { id: 'default', tools: ['shell.run', 'agent.delegate'] },
            // A child of another agent runs on that agent's own model, never the lead's (#59): the worker names the scripted one.
            { id: 'worker', tools: ['shell.run'], model: 'scripted/default' },
          ]
          for (const args of [
            ['config', 'set', 'agent-loop.agents', JSON.stringify(agents)],
            ['config', 'set', 'approvals.mode', 'full-access'],
          ])
            yield* notreCli(home, args)
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* fill(page, '#message-draft', `Lead on ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            // The lead holds its own turn: its gated command runs.
            yield* seeText(page, '#messages', 'while [')
            const threadId = new URL(page.url()).searchParams.get('thread') ?? ''
            const runs = yield* notreCli(home, ['ops', 'run', 'runs.list', JSON.stringify({ threadId, kind: 'agent.turn', limit: 1 }), '--json'])
            const runId = Option.getOrElse(
              Option.map(decodeRuns(runs.trim()), found => found[0]?.runId ?? ''),
              () => '',
            )
            // What an external runtime posts for Claude Code's own subagent: an `Agent` call stamped with the turn, and the
            // thread its work is mirrored into, linked under the lead's (owner 2026-12-14: it opens as any other thread).
            assert.notStrictEqual(runId, '', `the lead's turn is listed: ${runs}`)
            // A phone shows one view at a time: the list, before the lead's header turns into its family's breadcrumb.
            yield* openThreads(page, viewport)
            const made = yield* notreCli(home, ['ops', 'run', 'threads.create', JSON.stringify({ title: `Map the plugin on ${viewport.name}` }), '--json'])
            const subThread = Option.getOrElse(
              Option.map(decodeThread(made.trim()), found => found.id),
              () => '',
            )
            assert.notStrictEqual(subThread, '', `the subagent's thread is made: ${made}`)
            yield* notreCli(home, ['ops', 'run', 'threads.link', JSON.stringify({ threadId: subThread, parentId: threadId, kind: 'subagent' })])
            yield* notreCli(home, [
              'ops',
              'run',
              'messages.send',
              JSON.stringify({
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
              }),
            ])
            // Expand subagents is on by default: a running row opens its subagents by itself, with no press on its chevron.
            yield* seeVisible(page, `[data-row-children="${threadId}"][aria-expanded="true"]`, 30_000)
            yield* seeVisible(page, `[data-row-subagent="cli-${viewport.name}"]`, 30_000)
            // The row mounts again once the subagent's thread is linked under the lead's: read it once it settled.
            const listed = (texts: ReadonlyArray<string>) =>
              texts.some(text => text.includes('gated child')) && texts.some(text => text.includes('Map the plugin') && text.includes('haiku'))
            const names = yield* Effect.promise(() => page.locator('[data-row-subagent]').allInnerTexts()).pipe(
              Effect.repeat({ schedule: Schedule.spaced('200 millis'), until: listed }),
              Effect.timeout('20 seconds'),
              Effect.catch(() => Effect.promise(() => page.locator('[data-row-subagent]').allInnerTexts())),
            )
            assert.isTrue(
              names.some(text => text.includes('gated child')) && names.some(text => text.includes('Map the plugin') && text.includes('haiku')),
              `the delegated child and the CLI subagent are listed: ${names.join(' | ')}`,
            )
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
            yield* Effect.promise(() => page.locator(`[data-row-subagent="cli-${viewport.name}"]`).click())
            yield* Effect.promise(() => page.waitForURL(url => url.searchParams.get('thread') === subThread, { timeout: 30_000 }))
            yield* paths.shoot(page, `row-subagents/${viewport.name}-03-subagent-tab.png`)
            // A phone shows the opened thread alone, without the tab strip: only the desktop has a second tab to avoid.
            if (viewport.touch !== true) {
              const opened = yield* tabs()
              yield* Effect.promise(() => page.locator(`[data-row-subagent="cli-${viewport.name}"]`).click())
              yield* Effect.promise(() => page.waitForURL(url => url.searchParams.get('thread') === subThread, { timeout: 30_000 }))
              assert.strictEqual(yield* tabs(), opened, 'the second press focuses the tab already open')
            }

            yield* fs.writeFileString(gate(viewport), '')
            // A phone left the list for the subagent's thread: the rows settle there whether shown or not. The row folds
            // once its turn ends (it only opened because it ran), so its lines go with it.
            if (viewport.touch !== true)
              yield* Effect.promise(() =>
                page.waitForFunction(() => document.querySelectorAll('#threads [data-row-subagent]').length === 0, null, { timeout: 45_000 }),
              )
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, then per viewport one lead turn and one subagent turn, both held on a gate.
      240_000,
    )
  })
})
